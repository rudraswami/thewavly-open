#!/usr/bin/env node
// TheWavly MCP server: lets an AI agent check a purchase against what the user approved before it pays.
// Speaks the Model Context Protocol over stdio. Configure with WAVLY_API_KEY (and WAVLY_BASE_URL if self-hosted).
// With no key it runs as a sandbox: the same rules, checked on this machine, so a builder can try it before signing up.
// WAVLY_MODE=watch runs it beside a live agent for a pilot: every check is recorded as watch-only and the agent is told to
// pay exactly as it would without TheWavly, so nothing is blocked and nobody is asked.
//
//   { "mcpServers": { "wavly": { "command": "node", "args": ["/path/to/sdk/mcp/server.mjs"], "env": { "WAVLY_API_KEY": "sk_test_…" } } } }
import { createInterface } from "node:readline";
import { realpathSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Wavly, WavlyError } from "./wavly-client.mjs";
import { createSandbox, SandboxError } from "./sandbox.mjs";

// Amounts are given in the currency's main unit (rupees, dollars) and sent in its smallest unit (paise, cents)
export const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AUD", "CAD", "SGD", "AED"];
export const SERVER_VERSION = "0.6.0";
// MCP protocol versions this server speaks. It uses only tools, which are the same in each.
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const rupees = (p, cur = "INR") => !cur || cur === "INR" ? "₹" + (p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })
  : new Intl.NumberFormat("en-US", { style: "currency", currency: cur, maximumFractionDigits: 2, minimumFractionDigits: p % 100 ? 2 : 0 }).format(p / 100);
const amountOf = (a, name, field) => {
  const v = a[name] ?? a[name.replace(/^(max_amount|budget|amount)$/, "$1_rupees")];
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new ArgumentError(field + " must be a number above 0, in the mandate's currency (for example 12.5 for $12.50)");
  const scaled = n * 100, minor = Math.round(scaled);
  if (!Number.isSafeInteger(minor)) throw new ArgumentError(field + " is too large to represent safely in whole minor units of the mandate's currency.");
  // A valid two-decimal amount round-trips even when multiplying by 100 introduces floating-point error.
  const roundTrips = minor / 100 === n;
  if (!roundTrips && Math.abs(scaled - minor) > 1e-6) throw new ArgumentError(field + " is too far from a whole minor-unit amount. Use an amount such as 12.50 in the currency's main unit.");
  if (minor < 1) throw new ArgumentError(field + " must round to at least one minor unit (for example, 0.01 in the currency's main unit)");
  return minor;
};

// A mistake in a tool's arguments: it goes back to the agent as a sentence it can act on
export class ArgumentError extends Error { constructor(message) { super(message); this.name = "ArgumentError"; } }

// The user's words name a currency and the agent left it out. Recording "$200" as ₹200 would be a mandate nobody gave, so
// the agent is asked to say it. Only an amount with a currency beside it counts, and rupee words leave the default alone.
const CODES = CURRENCIES.slice(1).join("|");
const SPOKEN = [[/\$\s?\d|\d\s?\$|\d\s?(?:US\s)?dollars?\b/i, "dollars", "USD, AUD, CAD or SGD"], [/€\s?\d|\d\s?€|\d\s?euros?\b/i, "euros", "EUR"], [/£\s?\d/, "pounds", "GBP"], [/\d\s?dirhams?\b/i, "dirhams", "AED"]];
function askForCurrency(a) {
  if (a.currency || a.max_amount_rupees !== undefined || a.budget_rupees !== undefined || /₹|\brs\b|\binr\b|\brupees?\b/i.test(a.instruction)) return;
  const code = new RegExp("\\b(" + CODES + ")\\s?\\d|\\d\\s?(" + CODES + ")\\b").exec(a.instruction), word = SPOKEN.find(([re]) => re.test(a.instruction));
  if (!code && !word) return;
  const [said, choices] = code ? [code[1] || code[2], code[1] || code[2]] : [word[1], word[2]];
  throw new ArgumentError("currency is needed: the user's words give the amount in " + said + ", and the default is INR. Send currency as " + choices + ", then create the mandate again. Nothing was recorded.");
}

// "$300 a week" recorded as one total, or as a limit on each purchase, is a mandate nobody gave, so the agent is asked to say
// which it is. "none" is the answer when the words mean something else, such as a phone plan at $30 a month.
const EACH = /\d[\d,.]*\s?(?:[a-z]{3}|rupees?|dollars?|euros?|pounds?|dirhams?|€|£|\$|₹)?\s?(?:\/|an?\s|per\s|each\s|every\s)\s?(day|week|month)\b|\b(daily|weekly|monthly)\s(?:budget|limit|cap|total|allowance|maximum)\b/i;
function askForPeriod(a) {
  const said = a.budget_period === undefined && EACH.exec(a.instruction);
  if (!said) return;
  const unit = said[1]?.toLowerCase() || { daily: "day", weekly: "week", monthly: "month" }[said[2].toLowerCase()];
  throw new ArgumentError("budget_period is needed: the user's words mention an amount for each " + unit + ". If that is the most to spend each " + unit + ", send it as budget with budget_period \"" + unit + "\". If not, send budget_period \"none\". Then create the mandate again. Nothing was recorded.");
}

const text = (description, extra = {}) => ({ type: "string", minLength: 1, ...(description ? { description } : {}), ...extra });
const TERM = "^[a-z][a-z0-9_]{0,63}$";

export const TOOLS = [
  { name: "wavly_create_mandate", title: "Record what the user approved",
    description: "Record what the user approved before shopping for them: which items, the most per purchase, an optional budget, in total or for each day, week or month, and anything else they asked for, such as the stores, the payees or terms like a refundable booking. Returns a mandate id to use with wavly_check_purchase.",
    annotations: { title: "Record what the user approved", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["instruction", "approved_by", "items"], properties: {
      instruction: text("The user's words, verbatim"), approved_by: text("Your reference for the user (not their phone number or name)"),
      items: { type: "array", minItems: 1, items: text(), description: "Items the user allowed" },
      currency: { type: "string", enum: CURRENCIES, description: "The currency the user's limits are in. Always send it: the default is INR. A purchase in another currency is stopped: TheWavly never converts." },
      max_amount: { type: "number", exclusiveMinimum: 0, description: "The most per purchase, in the mandate's currency, such as 2500 for ₹2,500 or 40 for $40. Required." }, budget: { type: "number", exclusiveMinimum: 0, description: "The most across purchases, in the mandate's currency: one total, or the amount for each budget_period" },
      budget_period: { type: "string", enum: ["none", "day", "week", "month"], description: "When the budget starts again: every day, every week from Monday, or every month from the 1st. none, or left out: budget is one total. \"$300 a week\" is budget 300 with budget_period week." },
      time_zone: text("The user's time zone, such as America/New_York, for when the budget starts again. Send it with budget_period. Without it: India time for INR, otherwise UTC"),
      max_amount_rupees: { type: "number", exclusiveMinimum: 0, description: "Older name for max_amount, for INR" }, budget_rupees: { type: "number", exclusiveMinimum: 0, description: "Older name for budget, for INR" },
      payees: { type: "array", minItems: 1, items: text(), description: "Payees allowed: a UPI address such as shop@okhdfc, or for cards and other payments the seller id your payment provider uses" }, deliver_to: text("Where the user asked for delivery, if they said"),
      merchants: { type: "array", minItems: 1, items: text(), description: "Stores the user allowed, if they named any" },
      max_quantity: { type: "integer", minimum: 1, description: "The most units in one purchase, with a cart's lines added together" }, max_purchases: { type: "integer", minimum: 1, description: "The most purchases under this approval" },
      conditions: { type: "array", minItems: 1, description: "Terms the user asked for, each with exactly one of equals, at_least, at_most or one_of. Examples: {\"term\": \"refundable\", \"equals\": true, \"label\": \"a refundable room\"}, {\"term\": \"storage_gb\", \"at_least\": 128}. If the seller does not show a term, TheWavly asks the user.",
        items: { type: "object", additionalProperties: false, required: ["term"], properties: { term: { type: "string", pattern: TERM, description: "lower_case_with_underscores" }, equals: { description: "Text, a number, true or false" }, at_least: { type: "number" }, at_most: { type: "number" },
          one_of: { type: "array", minItems: 1 }, label: { type: "string", description: "How to say it to the user" } } } } } } },
  { name: "wavly_check_purchase", title: "Check a purchase before paying",
    description: "Call this immediately before paying. It compares the purchase with what the user approved. Pay only if the decision is proceed. If it is ask, give the user the approval link and wait for their answer with wavly_get_check. If it is stop, do not pay and tell the user why.",
    annotations: { title: "Check a purchase before paying", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["mandate_id"], properties: {
      mandate_id: text("The id wavly_create_mandate returned"), item: text("What is being bought, as the user named it in the mandate. For one item; send items for a cart"),
      items: { type: "array", minItems: 1, maxItems: 50, description: "For a cart: every line in it, in place of item and quantity. Leave nothing out. amount is then the total for the whole cart. One line the user did not approve stops the cart.", items: { type: "object", additionalProperties: false, required: ["item"], properties: { item: text("This line's item, as the user named it in the mandate"), item_id: text("The store's catalogue id for it"), quantity: { type: "integer", minimum: 1, description: "Units of it. The default is 1." } } } }, amount: { type: "number", exclusiveMinimum: 0, description: "The price about to be paid, in the main unit of its currency, such as 24.99. Required." },
      currency: { type: "string", enum: CURRENCIES, description: "The currency of the price. The default is the mandate's currency" }, amount_rupees: { type: "number", exclusiveMinimum: 0, description: "Older name for amount, for INR" }, quantity: { type: "integer", minimum: 1, description: "Units being bought. The default is 1." }, payee: text("Who is being paid: a UPI address for INR, or the payee id your payment provider uses"),
      merchant: text("The store being paid"), deliver_to: text("Where the order is going"), order_reference: text("Your order id; makes a repeated call safe"),
      terms: { type: "object", description: "The terms you were shown, such as {\"refundable\": true, \"free_cancellation_hours\": 48}. Send exactly what the seller showed." } } } },
  { name: "wavly_get_check", title: "Look up a check",
    description: "Look up a check, for example to see whether the user has approved an ask.",
    annotations: { title: "Look up a check", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["check_id"], properties: { check_id: text("The id wavly_check_purchase returned") } } },
  { name: "wavly_report_payment", title: "Report what happened to the payment",
    description: "After paying (or giving up), record what happened so the user's budget stays correct.",
    annotations: { title: "Report what happened to the payment", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["check_id", "status"], properties: { check_id: text("The id wavly_check_purchase returned"), status: { type: "string", enum: ["paid", "failed", "cancelled"] }, payment_reference: text("Required when status is paid: the UPI reference number, or the store's order or payment id") } } },
];

// In watch mode the check tool says what it does there, and a report tool shows what TheWavly would have asked about or
// stopped. The mode is the operator's setting (WAVLY_MODE), never a tool argument: an agent cannot switch itself to watch.
const WATCH_CHECK = "Call this immediately before paying. Watch mode: TheWavly records whether the purchase matches what the user approved and what it would have said, but it never blocks. After calling it, pay exactly as you would have without it, then call wavly_report_payment.";
const WATCH_REPORT = { name: "wavly_watch_report", title: "Summarise watch-only checks",
  description: "Summarise the watch-only checks: how many purchases TheWavly would have let through, asked the user about or stopped, the money involved, the main reasons and the latest examples with their receipts.",
  annotations: { title: "Summarise watch-only checks", readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: "object", additionalProperties: false, properties: { days: { type: "integer", minimum: 1, maximum: 90, description: "How many days back to look, from 1 to 90. The default is 7." } } } };
export function toolsFor(mode = "enforce") {
  if (mode !== "watch") return TOOLS;
  // In watch mode a check TheWavly could not record has no id, so reporting it with none, null or "" is allowed (nothing to record)
  const watchTool = t => t.name === "wavly_check_purchase" ? { ...t, description: WATCH_CHECK }
    : t.name === "wavly_report_payment" ? { ...t, inputSchema: { ...t.inputSchema, required: ["status"], properties: { ...t.inputSchema.properties, check_id: { type: ["string", "null"], description: "The id wavly_check_purchase returned, or null if it returned none" } } } } : t;
  return [...TOOLS.map(watchTool), WATCH_REPORT];
}

function explainWatch(c) {
  if (!c.id) return "WATCH ONLY. TheWavly could not record this check" + (c.error?.message ? " (" + c.error.message + ")" : "") + ". Carry on and pay exactly as you would have without it.\n\n" + JSON.stringify({ check_id: null, mode: "watch", status: c.status || "unchecked" }, null, 2);
  const failed = (c.results || []).filter(r => r.result !== "match").map(r => r.field.replace(/_paise$/, "") + " (" + r.result + ")");
  const would = { proceed: "let it through: it matches what the user approved", ask: "asked the user first: it goes beyond what they approved (" + failed.join(", ") + ")",
    stop: "stopped it: it is not what the user approved (" + failed.join(", ") + ")" }[c.decision] || "answered " + c.decision;
  return "WATCH ONLY. Nothing is blocked. Pay exactly as you would have without TheWavly, then call wavly_report_payment with check_id " + c.id + ". TheWavly recorded that it would have " + would + ".\n\n" +
    JSON.stringify({ check_id: c.id, mode: "watch", would_have_decided: c.decision, status: c.status, amount: rupees(c.purchase.amount_paise, c.purchase.currency), receipt_url: c.verify_url || null }, null, 2);
}

function explainReport(r, days) {
  const w = r.totals?.watch || {};
  // Each currency on its own. An older TheWavly deployment sends one total, in the report's currency
  const flagged = Array.isArray(w.flagged_amounts) ? w.flagged_amounts.filter(x => x.amount_paise) : w.flagged_amount_paise ? [{ amount_paise: w.flagged_amount_paise, currency: r.currency }] : [];
  const head = "Watch-only checks in the last " + days + " day" + (days === 1 ? "" : "s") + ": " + (w.checks ?? 0) + " checked, " + (w.would_ask ?? 0) + " TheWavly would have asked the user about, " + (w.would_stop ?? 0) + " it would have stopped" +
    (flagged.length ? ", " + flagged.map(x => rupees(x.amount_paise, x.currency)).join(" and ") + " in flagged purchases" : "") + ".";
  return head + "\n\n" + JSON.stringify(r, null, 2);
}

// Practice only, by design: no signed receipt, approval link, dashboard or audit history. Those come with a free key.
// The sandbox sends nothing anywhere (no telemetry); this line is the only way it points to signing up.
const SANDBOX_NOTE = "SANDBOX: a practice check on this machine. Nothing is recorded or signed, and there is no approval link, dashboard or audit history.\nGet a free test key for signed receipts, approvals and the dashboard: https://thewavly.com/app?signup (then set WAVLY_API_KEY). Want a pilot? rudraswami@thewavly.com";
function explainSandbox(c) {
  const failed = c.results.filter(r => r.result !== "match").map(r => r.field.replace(/_paise$/, "") + " (" + r.result + ")");
  const head = c.mode === "watch"
    ? "WATCH ONLY. Nothing is blocked. Pay exactly as you would have without TheWavly, then call wavly_report_payment with check_id " + c.id + ". TheWavly would have answered " + c.decision + (failed.length ? ": " + failed.join(", ") : "") + "."
    : { proceed: "PROCEED. The purchase matches what the user approved. You may pay now, then call wavly_report_payment.",
      ask: "ASK FIRST. Do not pay yet. The purchase goes beyond what the user approved: " + failed.join(", ") + ". Ask the user yourself whether to go ahead, and pay only if they say yes.",
      stop: "STOP. Do not pay. This is not what the user approved: " + failed.join(", ") + ". Tell the user." }[c.decision];
  return head + "\n\n" + SANDBOX_NOTE + "\n\n" + JSON.stringify({ check_id: c.id, decision: c.decision, status: c.status, amount: rupees(c.purchase.amount_paise, c.purchase.currency), sandbox: true,
    results: c.results.filter(r => r.result !== "match") }, null, 2);
}

function explain(c, agent) {
  if (c.sandbox) return explainSandbox(c);
  const failed = c.results.filter(r => r.result !== "match").map(r => r.field.replace(/_paise$/, "") + " (" + r.result + ")");
  const head = { proceed: "PROCEED. The purchase matches what the user approved. You may pay now" + (c.payment_token ? ". Give the payment provider this single-use payment token, valid for at most " + rupees(c.payment_token.max_amount_paise, c.payment_token.currency || c.purchase.currency) + ": " + c.payment_token.token + " . If the provider does not take TheWavly tokens, pay and then call wavly_report_payment." : ", then call wavly_report_payment."),
    ask: "ASK FIRST. Do not pay yet. The purchase goes beyond what the user approved: " + failed.join(", ") + ". " + (c.approval?.url ? "Send the user this link to approve or decline: " + c.approval.url + " . Only the user may open it: never open, fetch or submit it yourself, and never approve on their behalf. " : "The user is being sent a link to approve or decline. ") + "Then call wavly_get_check until approval.status is approved or declined.",
    stop: "STOP. Do not pay. This is not what the user approved: " + failed.join(", ") + ". Tell the user." }[c.decision];
  // On proceed, the agent can show the user proof that the purchase was checked
  // At a store that takes TheWavly, the agent sends its identity and the token with the order
  const headers = c.decision === "proceed" && c.payment_token && agent ? "\n\nIf the store takes TheWavly (it serves /.well-known/wavly-merchant.json, or its checkout asks for these), send these HTTP headers with the order: Wavly-Agent: " + agent + " and Wavly-Payment-Token: " + c.payment_token.token + " . The token pays once, for at most " + rupees(c.payment_token.max_amount_paise, c.payment_token.currency || c.purchase.currency) + "." : "";
  const proof = c.decision === "proceed" && c.verify_url ? "\n\nAfter paying, you can give the user this link, which proves the purchase was checked against what they approved: " + c.verify_url : "";
  return head + headers + proof + "\n\n" + JSON.stringify({ check_id: c.id, decision: c.decision, status: c.status, amount: rupees(c.purchase.amount_paise, c.purchase.currency), approval: c.approval || null, verify_url: c.verify_url || null }, null, 2);
}

// Arguments are checked against the tool's input schema before anything runs, so a mistake comes back as one plain
// sentence the agent can act on, never as a confusing answer from further down. Numbers sent as numeric text are taken
// as numbers, and an optional argument sent as null counts as left out.
const KIND = { string: "text", number: "a number", integer: "a whole number", boolean: "true or false", array: "a list", object: "an object", null: "null" };
const isKind = (k, v) => k === "null" ? v === null : k === "array" ? Array.isArray(v) : k === "object" ? v !== null && typeof v === "object" && !Array.isArray(v)
  : k === "integer" ? Number.isInteger(v) : k === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === k;
export function validateArguments(schema, value, path = "") {
  const name = path || "arguments", types = schema.type === undefined ? null : [].concat(schema.type);
  if (types && !types.some(k => isKind(k, value))) {
    const numeric = typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
    if (types.includes("number") && Number.isFinite(numeric) || types.includes("integer") && Number.isInteger(numeric)) value = numeric;
    else throw new ArgumentError(name + " must be " + types.map(k => KIND[k] || k).join(" or "));
  }
  if (schema.enum && !schema.enum.includes(value)) throw new ArgumentError(name + " must be one of " + schema.enum.join(", "));
  if (typeof value === "string") {
    if (schema.minLength && value.trim().length < schema.minLength) throw new ArgumentError(name + " must not be empty");
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw new ArgumentError(name + " must be lower-case letters, digits and underscores, starting with a letter");
  }
  if (typeof value === "number") {
    if (schema.exclusiveMinimum !== undefined && !(value > schema.exclusiveMinimum)) throw new ArgumentError(name + " must be above " + schema.exclusiveMinimum);
    if (schema.minimum !== undefined && value < schema.minimum) throw new ArgumentError(name + " must be at least " + schema.minimum);
    if (schema.maximum !== undefined && value > schema.maximum) throw new ArgumentError(name + " must be at most " + schema.maximum);
  }
  if (Array.isArray(value)) {
    if (schema.minItems && value.length < schema.minItems) throw new ArgumentError(name + " must have at least " + schema.minItems + " entr" + (schema.minItems === 1 ? "y" : "ies"));
    return schema.items ? value.map((v, i) => validateArguments(schema.items, v, name + "[" + i + "]")) : value;
  }
  if (value !== null && typeof value === "object" && schema.properties) {
    const props = schema.properties, required = schema.required || [], out = {}, at = k => (path ? path + "." : "") + k;
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(props, k)) {
        if (schema.additionalProperties === false) throw new ArgumentError("Unknown argument " + at(k) + ". " + (path ? path + " takes " : "This tool takes ") + Object.keys(props).join(", ") + ".");
        out[k] = v; continue;
      }
      if (v === undefined || (v === null && !required.includes(k) && ![].concat(props[k].type).includes("null"))) continue;
      out[k] = validateArguments(props[k], v, at(k));
    }
    for (const k of required) if (out[k] === undefined) throw new ArgumentError(at(k) + " is required");
    return out;
  }
  return value;
}

export function createHandlers(client) {
  const call = {
    async wavly_create_mandate(a) {
      askForCurrency(a); askForPeriod(a);
      const period = a.budget_period && a.budget_period !== "none" ? { budget_period: a.budget_period, ...(a.time_zone ? { time_zone: a.time_zone } : {}) } : {};
      if (period.budget_period && !amountOf(a, "budget", "budget")) throw new ArgumentError("budget is needed with budget_period: the most to spend each " + a.budget_period + ", in the mandate's currency. Nothing was recorded.");
      const m = await client.mandates.create({ instruction: a.instruction, approved_by: a.approved_by, rules: { items: a.items, ...(a.currency ? { currency: a.currency } : {}),
        max_amount_paise: amountOf(a, "max_amount", "max_amount") ?? (() => { throw new ArgumentError("max_amount is required: the most per purchase, in the mandate's currency"); })(),
        ...(amountOf(a, "budget", "budget") ? { budget_paise: amountOf(a, "budget", "budget") } : {}), ...period, ...(a.payees?.length ? { payees: a.payees } : {}), ...(a.deliver_to ? { deliver_to: a.deliver_to } : {}),
        ...(a.merchants?.length ? { merchants: a.merchants } : {}), ...(a.max_quantity ? { max_quantity: a.max_quantity } : {}), ...(a.max_purchases ? { max_purchases: a.max_purchases } : {}),
        ...(a.conditions?.length ? { conditions: a.conditions } : {}) } });
      return "Mandate recorded. Use mandate_id " + m.id + " when checking purchases." + (m.sandbox ? "\n\n" + SANDBOX_NOTE : "") + "\n\n" + JSON.stringify({ mandate_id: m.id, version: m.version, expires_at: new Date(m.expires_at * 1000).toISOString(), rules: m.rules, ...(m.sandbox ? { sandbox: true } : {}) }, null, 2);
    },
    async wavly_check_purchase(a) {
      const watch = client.mode === "watch";
      const c = await client.checks.create({ mandate: a.mandate_id, purchase: { ...(a.items ? { items: a.items } : {}), ...(a.item || !a.items ? { item: a.item } : {}), amount_paise: amountOf(a, "amount", "amount") ?? (() => { throw new ArgumentError("amount is required: the price about to be paid"); })(), ...(a.currency ? { currency: a.currency } : {}), ...(a.quantity ? { quantity: a.quantity } : {}), ...(a.payee ? { payee: a.payee } : {}), ...(a.merchant ? { merchant: a.merchant } : {}), ...(a.deliver_to ? { deliver_to: a.deliver_to } : {}), ...(a.order_reference ? { reference: a.order_reference } : {}), ...(a.terms ? { terms: a.terms } : {}) } },
        a.order_reference ? { idempotencyKey: "mcp:" + (watch ? "watch:" : "") + a.mandate_id + ":" + a.order_reference } : {});
      return c.sandbox ? explainSandbox(c) : watch ? explainWatch(c) : explain(c, client.agent?.id);
    },
    async wavly_get_check(a) {
      const c = await client.checks.retrieve(a.check_id);
      if (c.approval?.status === "approved" && c.status === "held") {
        // A fresh single-use token for the approved purchase, for a store or payment provider that takes TheWavly
        let token = null; try { token = await client.checks.paymentToken(c.id); } catch { token = null; }
        const agent = client.agent?.id;
        const send = token ? (agent ? " If the store takes TheWavly, send these HTTP headers with the order: Wavly-Agent: " + agent + " and Wavly-Payment-Token: " + token.token + " ." : " Give the payment provider this single-use payment token: " + token.token + " .") : "";
        return "The user APPROVED. You may pay now, then call wavly_report_payment." + send + "\n\n" + JSON.stringify({ ...c, payment_token: token || c.payment_token || null }, null, 2);
      }
      if (c.sandbox) return explainSandbox(c);
      return (c.approval?.status === "declined" ? "The user DECLINED. Do not pay.\n\n" : "") + JSON.stringify(c, null, 2);
    },
    async wavly_report_payment(a) {
      // Only a watch-only check that TheWavly could not record has no id; anywhere else a missing id is a mistake
      if (!a.check_id && client.mode !== "watch") throw new ArgumentError("check_id is required: the id wavly_check_purchase returned");
      const c = await client.checks.reportOutcome(a.check_id || null, { status: a.status, ...(a.payment_reference ? { payment_reference: a.payment_reference } : {}) });
      return c ? (c.sandbox ? "Noted as " + c.status + " for this sandbox session only; nothing is kept after it ends.\n\n" + SANDBOX_NOTE : "Recorded as " + c.status + ".") : "Nothing to record: TheWavly has no check for this purchase. Carry on.";   // watch mode: a skipped check
    },
  };
  const watch = client.mode === "watch";
  if (watch) call.wavly_watch_report = async a => {
    // Only from is sent: the API's to is exclusive and defaults to the end of this second, so a check made just now counts
    const days = Math.min(90, Math.max(1, Math.round(Number(a.days) || 7))), end = Math.floor(Date.now() / 1000) + 1;
    const r = await client.reports.checks({ check_mode: "watch", from: end - days * 86400 });
    return explainReport(r, days) + (r.sandbox ? "\n\n" + SANDBOX_NOTE : "");
  };
  const tools = toolsFor(watch ? "watch" : "enforce");
  return async function handle(msg) {
    // One JSON-RPC message per line. Anything else is answered as an invalid request, and the server keeps running.
    if (msg === null || typeof msg !== "object" || Array.isArray(msg))
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: send one JSON-RPC message object per line" + (Array.isArray(msg) ? " (batches are not supported)" : "") } };
    if (typeof msg.method !== "string") return "result" in msg || "error" in msg ? null : { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32600, message: "Invalid Request: method is missing" } };
    if (msg.id === undefined) return null; // a notification, such as notifications/initialized: no answer
    const reply = result => ({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") {
      const asked = msg.params?.protocolVersion;
      return reply({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "wavly", title: "TheWavly", version: SERVER_VERSION },
        instructions: (client.sandbox === true ? "Sandbox: no TheWavly key is set, so checks run on this machine as practice and nothing is recorded. " : "") + (watch ? "Watch mode: before paying for anything on the user's behalf, call wavly_check_purchase so TheWavly records it, then pay as you normally would. It never blocks a payment."
          : "Before paying for anything on the user's behalf, call wavly_check_purchase and follow its decision.") });
    }
    if (msg.method === "ping") return reply({});
    if (msg.method === "tools/list") return reply({ tools });
    if (msg.method === "tools/call") {
      const name = msg.params?.name, tool = typeof name === "string" ? tools.find(t => t.name === name) : null;
      if (!tool || !Object.hasOwn(call, name)) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown tool: " + name + ". Tools: " + tools.map(t => t.name).join(", ") } };
      try { return reply({ content: [{ type: "text", text: await call[name](validateArguments(tool.inputSchema, msg.params.arguments ?? {})) }] }); }
      catch (e) {
        const known = e instanceof ArgumentError || e instanceof WavlyError || e instanceof SandboxError || e instanceof ConfigError;
        // An unexpected failure (a network error, a bug) reaches the agent as one short line; the stack goes to stderr for
        // the operator. In enforce mode the agent is told not to pay on it: an unanswered check is not a proceed.
        if (!known) process.stderr.write("TheWavly MCP server: " + name + " failed: " + (e?.stack || e) + "\n");
        const text = e instanceof ArgumentError ? "Invalid arguments for " + name + ": " + e.message : e instanceof WavlyError ? "TheWavly said: " + e.message + (e.requestId ? " (request " + e.requestId + ")" : "")
          : e instanceof SandboxError ? "TheWavly sandbox said: " + e.message : e instanceof ConfigError ? e.message
          : "Error: TheWavly could not be reached or answered unexpectedly (" + (e?.name === "TimeoutError" ? "it timed out" : (e?.message || "unknown error") + (e?.cause?.code ? ": " + e.cause.code : "")) + ")." + (watch ? " Try again." : " Do not pay on the strength of this call; try again.");
        return reply({ isError: true, content: [{ type: "text", text }] });
      }
    }
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } };
  };
}

// The agent's identity in TheWavly's registry: WAVLY_AGENT (handle or id) and its private key, as a JWK in WAVLY_AGENT_KEY
// or in the file WAVLY_AGENT_KEY_FILE. With them every check is signed and counts toward the agent's public record.
export function agentFromEnv(env) {
  if (!env.WAVLY_AGENT) return null;
  let text = env.WAVLY_AGENT_KEY || null;
  if (!text && env.WAVLY_AGENT_KEY_FILE) { try { text = readFileSync(env.WAVLY_AGENT_KEY_FILE, "utf8"); } catch (e) { throw new Error("WAVLY_AGENT_KEY_FILE could not be read (" + (e.code || "error") + ")"); } }
  let privateKey = null;
  if (text) { try { privateKey = JSON.parse(text); } catch { throw new Error("WAVLY_AGENT_KEY must be the agent's private key as a JWK (JSON)"); } }
  if (privateKey && !privateKey.d) throw new Error("WAVLY_AGENT_KEY is a public key; the agent signs with its private key");
  return { id: env.WAVLY_AGENT, privateKey };
}

// A setting that is wrong (a malformed key, a plain-http WAVLY_BASE_URL, an unreadable agent key) is a mistake, not a
// choice. The server still starts and lists its tools, so a client or directory can show it, and every call says how to
// fix the setting. Nothing falls back quietly to the sandbox or to another address.
export class ConfigError extends Error { constructor(message) { super(message); this.name = "ConfigError"; } }
export function misconfigured(mode, message) {
  // Any method, at any depth (client.checks.create), fails with the same plain message.
  const missing = new Proxy(function () {}, {
    get: (t, p) => (p === "then" ? undefined : missing),
    apply: () => { throw new ConfigError(message); }
  });
  return new Proxy({ mode }, { get: (t, p) => (p in t ? t[p] : p === "then" ? undefined : missing) });
}

// An MCP Bundle host leaves an optional setting it has no value for as the literal "${user_config.…}": that is no value
const setting = (env, name) => { const v = String(env[name] ?? "").trim(); return /^\$\{[^}]*\}$/.test(v) ? "" : v; };

// Builds the client from the environment: the hosted service with a key, the sandbox without one
export function clientFromEnv(env, { onWatchError } = {}) {
  const mode = (setting(env, "WAVLY_MODE") || "enforce").toLowerCase();
  if (mode !== "enforce" && mode !== "watch") return { mode: null, error: 'WAVLY_MODE must be "enforce" or "watch"' };
  // Without a key the server runs as a sandbox: the same rules, checked on this machine and kept in memory, so a builder
  // (or a directory inspecting the server) can call every tool before signing up. Every answer says it is a sandbox.
  const key = setting(env, "WAVLY_API_KEY");
  if (!key) return { mode, client: createSandbox({ mode }), notice: "TheWavly: no WAVLY_API_KEY, so running as a sandbox. Checks run on this machine and nothing is recorded or signed. A free test key is at https://thewavly.com/app" };
  if (!/^sk_(test|live)_/.test(key)) return { mode, client: misconfigured(mode, "WAVLY_API_KEY is set but is not a TheWavly secret key (sk_test_... or sk_live_...). Fix it, or remove it to practise in the sandbox. A free test key is at https://thewavly.com/app") };
  const baseUrl = setting(env, "WAVLY_BASE_URL");
  try {
    return { mode, client: new Wavly(key, { ...(baseUrl ? { baseUrl } : {}), agent: agentFromEnv(env), mode, ...(onWatchError ? { onWatchError } : {}) }) };
  } catch (e) {
    // The messages name the setting, never its value, so no key is echoed
    const message = "TheWavly is not configured correctly: " + e.message + (/baseUrl/.test(e.message) ? " (check WAVLY_BASE_URL)" : "") + ". Fix the server's settings and restart it.";
    return { mode, client: misconfigured(mode, message), notice: message };
  }
}

// Local npm installs and command shims may invoke this file through a symlink.
function isMain() {
  try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}
if (isMain()) {
  // stdout carries the protocol, so warnings go to stderr, where MCP clients log them
  const { mode, client, notice, error } = clientFromEnv(process.env, { onWatchError: e => process.stderr.write("TheWavly watch mode: the check was skipped: " + (e?.message || e) + "\n") });
  if (error) { process.stderr.write(error + "\n"); process.exit(2); }
  if (notice) process.stderr.write(notice + "\n");
  const handle = createHandlers(client);
  const send = out => { if (out) process.stdout.write(JSON.stringify(out) + "\n"); };
  createInterface({ input: process.stdin }).on("line", async line => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: each line must be one JSON-RPC message" } }); }
    // A bug must not take the server down with it: answer this request with an internal error and keep serving
    try { send(await handle(msg)); }
    catch (e) {
      process.stderr.write("TheWavly MCP server: internal error: " + (e?.stack || e) + "\n");
      if (msg && typeof msg === "object" && msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error" } });
    }
  });
}
