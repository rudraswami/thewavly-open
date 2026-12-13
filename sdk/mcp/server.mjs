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
const paise = amount => Math.round(Number(amount) * 100);
const rupees = (p, cur = "INR") => !cur || cur === "INR" ? "₹" + (p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })
  : new Intl.NumberFormat("en-US", { style: "currency", currency: cur, maximumFractionDigits: 2, minimumFractionDigits: p % 100 ? 2 : 0 }).format(p / 100);
const amountOf = (a, name, field) => {
  const v = a[name] ?? a[name.replace(/^(max_amount|budget|amount)$/, "$1_rupees")];
  if (v === undefined || v === null) return undefined;
  if (!(Number(v) > 0)) throw new Error(field + " must be a number above 0, in the mandate's currency (for example 12.5 for $12.50)");
  return paise(v);
};

export const TOOLS = [
  { name: "wavly_create_mandate", description: "Record what the user approved before shopping for them: which items, the most per purchase, an optional total budget, and anything else they asked for, such as the stores, the UPI payees or terms like a refundable booking. Returns a mandate id to use with wavly_check_purchase.",
    inputSchema: { type: "object", required: ["instruction", "approved_by", "items"], properties: {
      instruction: { type: "string", description: "The user's words, verbatim" }, approved_by: { type: "string", description: "Your reference for the user (not their phone number or name)" },
      items: { type: "array", items: { type: "string" }, description: "Items the user allowed" },
      currency: { type: "string", enum: CURRENCIES, description: "The currency the user's limits are in. The default is INR. A purchase in another currency is stopped: TheWavly never converts." },
      max_amount: { type: "number", description: "The most per purchase, in the mandate's currency, such as 2500 for ₹2,500 or 40 for $40. Required." }, budget: { type: "number", description: "An optional total across purchases, in the mandate's currency" },
      max_amount_rupees: { type: "number", description: "Older name for max_amount, for INR" }, budget_rupees: { type: "number", description: "Older name for budget, for INR" },
      payees: { type: "array", items: { type: "string" }, description: "Payees allowed. For INR these are UPI addresses such as shop@okhdfc; in other currencies, the payee ids your payment provider uses" }, deliver_to: { type: "string" },
      merchants: { type: "array", items: { type: "string" }, description: "Stores the user allowed, if they named any" },
      max_quantity: { type: "integer", description: "The most units of an item in one purchase" }, max_purchases: { type: "integer", description: "The most purchases under this approval" },
      conditions: { type: "array", description: "Terms the user asked for, each with exactly one of equals, at_least, at_most or one_of. Examples: {\"term\": \"refundable\", \"equals\": true, \"label\": \"a refundable room\"}, {\"term\": \"storage_gb\", \"at_least\": 128}. If the seller does not show a term, TheWavly asks the user.",
        items: { type: "object", required: ["term"], properties: { term: { type: "string", description: "lower_case_with_underscores" }, equals: {}, at_least: { type: "number" }, at_most: { type: "number" },
          one_of: { type: "array" }, label: { type: "string", description: "How to say it to the user" } } } } } } },
  { name: "wavly_check_purchase", description: "Call this immediately before paying. It compares the purchase with what the user approved. Pay only if the decision is proceed. If it is ask, give the user the approval link and wait for their answer with wavly_get_check. If it is stop, do not pay and tell the user why.",
    inputSchema: { type: "object", required: ["mandate_id", "item"], properties: {
      mandate_id: { type: "string" }, item: { type: "string" }, amount: { type: "number", description: "The price about to be paid, in the main unit of its currency, such as 24.99. Required." },
      currency: { type: "string", enum: CURRENCIES, description: "The currency of the price. The default is the mandate's currency" }, amount_rupees: { type: "number", description: "Older name for amount, for INR" }, quantity: { type: "integer", description: "Units being bought. The default is 1." }, payee: { type: "string", description: "Who is being paid: a UPI address for INR, or the payee id your payment provider uses" },
      merchant: { type: "string" }, deliver_to: { type: "string" }, order_reference: { type: "string", description: "Your order id; makes a repeated call safe" },
      terms: { type: "object", description: "The terms you were shown, such as {\"refundable\": true, \"free_cancellation_hours\": 48}. Send exactly what the seller showed." } } } },
  { name: "wavly_get_check", description: "Look up a check, for example to see whether the user has approved an ask.",
    inputSchema: { type: "object", required: ["check_id"], properties: { check_id: { type: "string" } } } },
  { name: "wavly_report_payment", description: "After paying (or giving up), record what happened so the user's budget stays correct.",
    inputSchema: { type: "object", required: ["check_id", "status"], properties: { check_id: { type: "string" }, status: { type: "string", enum: ["paid", "failed", "cancelled"] }, payment_reference: { type: "string", description: "Required when status is paid: the UPI reference number, or the store's order or payment id" } } } },
];

// In watch mode the check tool says what it does there, and a report tool shows what TheWavly would have asked about or
// stopped. The mode is the operator's setting (WAVLY_MODE), never a tool argument: an agent cannot switch itself to watch.
const WATCH_CHECK = "Call this immediately before paying. Watch mode: TheWavly records whether the purchase matches what the user approved and what it would have said, but it never blocks. After calling it, pay exactly as you would have without it, then call wavly_report_payment.";
const WATCH_REPORT = { name: "wavly_watch_report", description: "Summarise the watch-only checks: how many purchases TheWavly would have let through, asked the user about or stopped, the money involved, the main reasons and the latest examples with their receipts.",
  inputSchema: { type: "object", properties: { days: { type: "number", description: "How many days back to look. The default is 7." } } } };
export function toolsFor(mode = "enforce") {
  if (mode !== "watch") return TOOLS;
  return [...TOOLS.map(t => t.name === "wavly_check_purchase" ? { ...t, description: WATCH_CHECK } : t), WATCH_REPORT];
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
  const head = "Watch-only checks in the last " + days + " day" + (days === 1 ? "" : "s") + ": " + (w.checks ?? 0) + " checked, " + (w.would_ask ?? 0) + " TheWavly would have asked the user about, " + (w.would_stop ?? 0) + " it would have stopped" +
    (w.flagged_amount_paise ? ", " + rupees(w.flagged_amount_paise) + " in flagged purchases" : "") + ".";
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
    ask: "ASK FIRST. Do not pay yet. The purchase goes beyond what the user approved: " + failed.join(", ") + ". " + (c.approval?.url ? "Send the user this link to approve or decline: " + c.approval.url + " . " : "The user is being sent a link to approve or decline. ") + "Then call wavly_get_check until approval.status is approved or declined.",
    stop: "STOP. Do not pay. This is not what the user approved: " + failed.join(", ") + ". Tell the user." }[c.decision];
  // On proceed, the agent can show the user proof that the purchase was checked
  // At a store that takes TheWavly, the agent sends its identity and the token with the order
  const headers = c.decision === "proceed" && c.payment_token && agent ? "\n\nIf the store takes TheWavly (it serves /.well-known/wavly-merchant.json, or its checkout asks for these), send these HTTP headers with the order: Wavly-Agent: " + agent + " and Wavly-Payment-Token: " + c.payment_token.token + " . The token pays once, for at most " + rupees(c.payment_token.max_amount_paise, c.payment_token.currency || c.purchase.currency) + "." : "";
  const proof = c.decision === "proceed" && c.verify_url ? "\n\nAfter paying, you can give the user this link, which proves the purchase was checked against what they approved: " + c.verify_url : "";
  return head + headers + proof + "\n\n" + JSON.stringify({ check_id: c.id, decision: c.decision, status: c.status, amount: rupees(c.purchase.amount_paise, c.purchase.currency), approval: c.approval || null, verify_url: c.verify_url || null }, null, 2);
}

export function createHandlers(client) {
  const call = {
    async wavly_create_mandate(a) {
      const m = await client.mandates.create({ instruction: a.instruction, approved_by: a.approved_by, rules: { items: a.items, ...(a.currency ? { currency: a.currency } : {}),
        max_amount_paise: amountOf(a, "max_amount", "max_amount") ?? (() => { throw new Error("max_amount is required: the most per purchase, in the mandate's currency"); })(),
        ...(amountOf(a, "budget", "budget") ? { budget_paise: amountOf(a, "budget", "budget") } : {}), ...(a.payees?.length ? { payees: a.payees } : {}), ...(a.deliver_to ? { deliver_to: a.deliver_to } : {}),
        ...(a.merchants?.length ? { merchants: a.merchants } : {}), ...(a.max_quantity ? { max_quantity: a.max_quantity } : {}), ...(a.max_purchases ? { max_purchases: a.max_purchases } : {}),
        ...(a.conditions?.length ? { conditions: a.conditions } : {}) } });
      return "Mandate recorded. Use mandate_id " + m.id + " when checking purchases." + (m.sandbox ? "\n\n" + SANDBOX_NOTE : "") + "\n\n" + JSON.stringify({ mandate_id: m.id, version: m.version, expires_at: new Date(m.expires_at * 1000).toISOString(), rules: m.rules, ...(m.sandbox ? { sandbox: true } : {}) }, null, 2);
    },
    async wavly_check_purchase(a) {
      const watch = client.mode === "watch";
      const c = await client.checks.create({ mandate: a.mandate_id, purchase: { item: a.item, amount_paise: amountOf(a, "amount", "amount") ?? (() => { throw new Error("amount is required: the price about to be paid"); })(), ...(a.currency ? { currency: a.currency } : {}), ...(a.quantity ? { quantity: a.quantity } : {}), ...(a.payee ? { payee: a.payee } : {}), ...(a.merchant ? { merchant: a.merchant } : {}), ...(a.deliver_to ? { deliver_to: a.deliver_to } : {}), ...(a.order_reference ? { reference: a.order_reference } : {}), ...(a.terms ? { terms: a.terms } : {}) } },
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
    const reply = result => ({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return reply({ protocolVersion: msg.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "wavly", version: "0.3.0" },
      instructions: (client.sandbox ? "Sandbox: no TheWavly key is set, so checks run on this machine as practice and nothing is recorded. " : "") + (watch ? "Watch mode: before paying for anything on the user's behalf, call wavly_check_purchase so TheWavly records it, then pay as you normally would. It never blocks a payment."
        : "Before paying for anything on the user's behalf, call wavly_check_purchase and follow its decision.") });
    if (msg.method === "ping") return reply({});
    if (msg.method === "tools/list") return reply({ tools });
    if (msg.method === "tools/call") {
      const fn = Object.hasOwn(call, msg.params?.name ?? "") ? call[msg.params.name] : null;
      if (!fn) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown tool: " + msg.params?.name } };
      try { return reply({ content: [{ type: "text", text: await fn(msg.params.arguments || {}) }] }); }
      catch (e) { return reply({ isError: true, content: [{ type: "text", text: (e instanceof WavlyError ? "TheWavly said: " : e instanceof SandboxError ? "TheWavly sandbox said: " : "Error: ") + e.message }] }); }
    }
    if (msg.id === undefined) return null; // a notification
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } };
  };
}

// The agent's identity in TheWavly's registry: WAVLY_AGENT (handle or id) and its private key, as a JWK in WAVLY_AGENT_KEY
// or in the file WAVLY_AGENT_KEY_FILE. With them every check is signed and counts toward the agent's public record.
export function agentFromEnv(env) {
  if (!env.WAVLY_AGENT) return null;
  const text = env.WAVLY_AGENT_KEY || (env.WAVLY_AGENT_KEY_FILE ? readFileSync(env.WAVLY_AGENT_KEY_FILE, "utf8") : null);
  let privateKey = null;
  if (text) { try { privateKey = JSON.parse(text); } catch { throw new Error("WAVLY_AGENT_KEY must be the agent's private key as a JWK (JSON)"); } }
  if (privateKey && !privateKey.d) throw new Error("WAVLY_AGENT_KEY is a public key; the agent signs with its private key");
  return { id: env.WAVLY_AGENT, privateKey };
}

function keyless(mode) {
  // Any method, at any depth (client.checks.create), fails with the same plain message.
  const missing = new Proxy(function () {}, {
    get: (t, p) => (p === "then" ? undefined : missing),
    apply: () => { throw new Error("WAVLY_API_KEY is set but is not a TheWavly secret key (sk_test_... or sk_live_...). Fix it, or remove it to practise in the sandbox. A free test key is at https://thewavly.com/app"); }
  });
  return new Proxy({ mode }, { get: (t, p) => (p in t ? t[p] : p === "then" ? undefined : missing) });
}

// Local npm installs and command shims may invoke this file through a symlink.
function isMain() {
  try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}
if (isMain()) {
  const mode = process.env.WAVLY_MODE || "enforce";
  if (mode !== "enforce" && mode !== "watch") { process.stderr.write('WAVLY_MODE must be "enforce" or "watch"\n'); process.exit(2); }
  // Without a key the server runs as a sandbox: the same rules, checked on this machine and kept in memory, so a builder
  // (or a directory inspecting the server) can call every tool before signing up. Every answer says it is a sandbox.
  // A key that is set but malformed is a mistake, not a choice: each call says how to fix it.
  // An MCP Bundle host leaves an optional setting it has no value for as the literal "${user_config.api_key}": treat that as no key
  const rawKey = (process.env.WAVLY_API_KEY || "").trim(), key = /^\$\{[^}]*\}$/.test(rawKey) ? "" : rawKey;
  if (!key) process.stderr.write("TheWavly: no WAVLY_API_KEY, so running as a sandbox. Checks run on this machine and nothing is recorded or signed. A free test key is at https://thewavly.com/app\n");
  const client = !key ? createSandbox({ mode }) : !/^sk_(test|live)_/.test(key) ? keyless(mode) : new Wavly(key, { ...(process.env.WAVLY_BASE_URL ? { baseUrl: process.env.WAVLY_BASE_URL } : {}), agent: agentFromEnv(process.env), mode,
    // stdout carries the protocol, so watch-mode warnings go to stderr, where MCP clients log them
    onWatchError: e => process.stderr.write("TheWavly watch mode: the check was skipped: " + (e?.message || e) + "\n") });
  const handle = createHandlers(client);
  createInterface({ input: process.stdin }).on("line", async line => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"); }
    const out = await handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
}
