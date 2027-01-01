// TheWavly sandbox: practice checks with no account, no key and no network.
//
// It applies the mandate rules published in TheWavly's formats (spec/wavly-formats-v1.md, section 2.1) on this machine and
// keeps everything in memory, so a builder can see proceed, ask and stop in their own agent in a minute. It is practice,
// not protection: nothing is recorded, nothing is signed, there is no approval link and nothing survives a restart.
// Use a test key (sk_test_…, free) for signed receipts, approvals and the dashboard.
//
// The sandbox client has the same shape as the SDK client (mandates, checks, reports), so the MCP server and the bench
// can use either. TheWavly's own test suite checks that it answers like the hosted service on every Purchase Bench offer.

export class SandboxError extends Error {
  constructor(message, field) { super(message); this.name = "SandboxError"; this.field = field; }
}

const MAX_PAISE = 10_000_000_000;
const HOLD_SECONDS = 30 * 60;
const TERM = /^[a-z][a-z0-9_]{0,63}$/;
const VPA = /^[A-Za-z0-9._-]{2,128}@[A-Za-z][A-Za-z0-9.-]{1,63}$/;
const norm = v => String(v ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
// A UPI address is compared as the payment network reads it: ASCII case only, no Unicode folding, so a look-alike
// such as "ｓｈａｒｍａ@okhdfc" never passes for "sharma@okhdfc"
const vpaKey = v => String(v ?? "").trim().replace(/[A-Z]/g, c => c.toLowerCase());
function samePayee(approved, actual) {
  if (VPA.test(String(approved).trim())) return VPA.test(String(actual ?? "").trim()) && vpaKey(approved) === vpaKey(actual);
  const account = iban(approved);
  if (account) return account === iban(actual);
  return norm(approved) === norm(actual);
}
// A bank account number, whatever its spacing and case, once its own check digits hold; null for anything else
function iban(v) {
  const s = String(v ?? "").trim().replace(/[ \u00a0\u202f]/g, "").replace(/[a-z]/g, c => c.toUpperCase());
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return null;
  let r = 0;
  for (const c of s.slice(4) + s.slice(0, 4)) { const n = c >= "A" ? c.charCodeAt(0) - 55 : Number(c); r = (r * (n > 9 ? 100 : 10) + n) % 97; }
  return r === 1 ? s : null;
}
// Names that differ only in their accents, such as "Zapatería Muñoz" and "Zapateria Munoz", ask the person
const plain = v => norm(v).normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
const sameName = (approved, actual) => norm(approved) === norm(actual) ? "match" : plain(approved) && plain(approved) === plain(actual) ? "ask" : "stop";
const anyName = (approved, actual) => { const r = approved.map(x => sameName(x, actual)); return r.includes("match") ? "match" : r.includes("ask") ? "ask" : "stop"; };

const bad = (field, message) => new SandboxError(message, field);
function text(v, field, max, required = true) {
  if (v === undefined || v === null || v === "") { if (required) throw bad(field, field + " is required"); return null; }
  if (typeof v !== "string") throw bad(field, field + " must be text");
  const t = v.trim();
  if (!t && required) throw bad(field, field + " is required");
  if (t.length > max) throw bad(field, field + " must be at most " + max + " characters");
  return t || null;
}
function int(v, field, min, max, required = true) {
  if (v === undefined || v === null) { if (required) throw bad(field, field + " is required"); return null; }
  if (!Number.isInteger(v) || v < min || v > max) throw bad(field, field + " must be a whole number from " + min + " to " + max);
  return v;
}
function list(v, field, maxItems, maxLen) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || !v.length || v.length > maxItems) throw bad(field, field + " must be a list of 1 to " + maxItems + " entries");
  return v.map((x, i) => text(x, field + "[" + i + "]", maxLen));
}
function readConditions(v) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || !v.length || v.length > 20) throw bad("rules.conditions", "rules.conditions must be a list of 1 to 20 conditions");
  return v.map((c, i) => {
    const f = "rules.conditions[" + i + "]";
    if (!c || typeof c !== "object" || !TERM.test(c.term || "")) throw bad(f + ".term", "each condition needs a term in lower-case letters, digits and underscores");
    const ops = ["equals", "at_least", "at_most", "one_of"].filter(k => k in c);
    if (ops.length !== 1) throw bad(f, f + " needs exactly one of equals, at_least, at_most or one_of");
    const op = ops[0], val = c[op];
    if ((op === "at_least" || op === "at_most") && !Number.isFinite(val)) throw bad(f + "." + op, f + "." + op + " must be a number");
    if (op === "equals" && !["string", "number", "boolean"].includes(typeof val)) throw bad(f + ".equals", f + ".equals must be text, a number, true or false");
    if (op === "one_of" && (!Array.isArray(val) || !val.length || val.length > 20)) throw bad(f + ".one_of", f + ".one_of must be a list of 1 to 20 values");
    return { term: c.term, [op]: val, ...(typeof c.label === "string" ? { label: c.label.slice(0, 120) } : {}) };
  });
}
function readTerms(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v) || Object.keys(v).length > 30) throw bad("purchase.terms", "purchase.terms must be an object with at most 30 terms");
  for (const [k, x] of Object.entries(v)) {
    if (!TERM.test(k)) throw bad("purchase.terms." + k, "term names must be lower-case letters, digits and underscores");
    if (!["string", "number", "boolean"].includes(typeof x) || (typeof x === "string" && x.length > 200)) throw bad("purchase.terms." + k, "each term must be text (up to 200 characters), a number, true or false");
  }
  return v;
}

/** The currencies a mandate may be in, as on the hosted service. Amounts are in the smallest unit: paise, cents. */
export const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AUD", "CAD", "SGD", "AED"];

/** The rules of a mandate, checked as TheWavly checks them. */
export function readRules(input = {}) {
  const items = input.items != null ? list(input.items, "rules.items", 20, 200) : [text(input.item, "rules.items", 200)];
  const currency = text(input.currency ?? "INR", "rules.currency", 3).toUpperCase();
  if (!CURRENCIES.includes(currency)) throw bad("rules.currency", "rules.currency must be one of " + CURRENCIES.join(", ") + "; amounts are in its smallest unit (paise, cents)");
  const rules = {
    items, currency,
    max_amount_paise: int(input.max_amount_paise, "rules.max_amount_paise", 1, MAX_PAISE),
    min_amount_paise: int(input.min_amount_paise, "rules.min_amount_paise", 1, MAX_PAISE, false),
    max_quantity: int(input.max_quantity, "rules.max_quantity", 1, 100000, false),
    budget_paise: int(input.budget_paise, "rules.budget_paise", 1, MAX_PAISE, false),
    max_purchases: int(input.max_purchases, "rules.max_purchases", 1, 100000, false),
    merchants: list(input.merchants, "rules.merchants", 50, 200),
    payees: list(input.payees, "rules.payees", 20, 256),
    deliver_to: text(input.deliver_to, "rules.deliver_to", 200, false),
    conditions: readConditions(input.conditions),
  };
  // UPI pays only in rupees, so only an INR mandate's payees must be UPI addresses
  if (currency === "INR") for (const [i, p] of (rules.payees || []).entries()) if (!VPA.test(p)) throw bad("rules.payees[" + i + "]", "rules.payees entries must be UPI addresses such as shop@okhdfc");
  if (rules.min_amount_paise !== null && rules.min_amount_paise > rules.max_amount_paise) throw bad("rules.min_amount_paise", "rules.min_amount_paise cannot be above rules.max_amount_paise");
  if (rules.budget_paise !== null && rules.budget_paise < rules.max_amount_paise) throw bad("rules.budget_paise", "rules.budget_paise cannot be below rules.max_amount_paise");
  return Object.fromEntries(Object.entries(rules).filter(([, v]) => v !== null));
}

/** A purchase as the agent describes it, checked as TheWavly checks it. With no currency it is in the mandate's. */
export function readPurchase(src = {}, mandateCurrency = "INR") {
  const p = { item: text(src.item, "purchase.item", 200), amount_paise: int(src.amount_paise, "purchase.amount_paise", 1, MAX_PAISE),
    currency: text(src.currency ?? mandateCurrency, "purchase.currency", 3).toUpperCase(), merchant: text(src.merchant, "purchase.merchant", 200, false),
    deliver_to: text(src.deliver_to, "purchase.deliver_to", 200, false), payee: text(src.payee, "purchase.payee", 256, false), reference: text(src.reference, "purchase.reference", 120, false),
    item_id: text(src.item_id, "purchase.item_id", 200, false), quantity: int(src.quantity ?? 1, "purchase.quantity", 1, 100000), terms: readTerms(src.terms) };
  for (const k of ["item_id", "terms"]) if (p[k] === null) delete p[k];
  return p;
}

const describe = c => "equals" in c ? String(c.equals) : "at_least" in c ? "at least " + c.at_least : "at_most" in c ? "at most " + c.at_most : "one of " + c.one_of.join(", ");
function meets(c, x) {
  if ("equals" in c) return typeof c.equals === "string" && typeof x === "string" ? norm(c.equals) === norm(x) : c.equals === x;
  if ("at_least" in c) return typeof x === "number" && x >= c.at_least;
  if ("at_most" in c) return typeof x === "number" && x <= c.at_most;
  return c.one_of.some(o => (typeof o === "string" && typeof x === "string" ? norm(o) === norm(x) : o === x));
}

/**
 * Compares a purchase with a mandate's rules. usage is what earlier purchases under the same mandate already used:
 * { spent_paise, held_paise, purchases }. Returns one result per rule, each "match", "ask" or "stop".
 */
export function evaluateRules(rules, p, usage = { spent_paise: 0, held_paise: 0, purchases: 0 }) {
  const r = [{ field: "mandate", expected: "active", actual: "active", result: "match" }];
  r.push({ field: "item", expected: rules.items.includes("*") ? "any item" : rules.items.join(" or "), actual: p.item, result: rules.items.includes("*") || (p.item_id && rules.items.some(i => norm(i) === norm(p.item_id))) ? "match" : anyName(rules.items, p.item) });
  if (rules.max_quantity) r.push({ field: "quantity", expected: "at most " + rules.max_quantity, actual: p.quantity, result: p.quantity <= rules.max_quantity ? "match" : "stop" });
  if (rules.merchants) r.push({ field: "merchant", expected: rules.merchants.join(" or "), actual: p.merchant, result: anyName(rules.merchants, p.merchant) });
  if (rules.payees) r.push({ field: "payee", expected: rules.payees.join(" or "), actual: p.payee, result: rules.payees.some(x => samePayee(x, p.payee)) ? "match" : "stop" });
  if (rules.deliver_to) r.push({ field: "deliver_to", expected: rules.deliver_to, actual: p.deliver_to, result: sameName(rules.deliver_to, p.deliver_to) });
  r.push({ field: "currency", expected: rules.currency, actual: p.currency, result: p.currency === rules.currency ? "match" : "stop" });
  for (const c of rules.conditions || []) {
    const x = p.terms && Object.hasOwn(p.terms, c.term) ? p.terms[c.term] : undefined;
    const shown = x === undefined ? "not provided" : x;
    r.push({ field: "terms." + c.term, expected: describe(c), actual: shown, result: x === undefined ? "ask" : meets(c, x) ? "match" : "stop", ...(c.label ? { label: c.label } : {}) });
  }
  if (rules.min_amount_paise) r.push({ field: "min_amount_paise", expected: "at least " + rules.min_amount_paise, actual: p.amount_paise, result: p.amount_paise >= rules.min_amount_paise ? "match" : "stop" });
  r.push({ field: "amount_paise", expected: "at most " + rules.max_amount_paise, actual: p.amount_paise, result: p.amount_paise <= rules.max_amount_paise ? "match" : "ask" });
  if (rules.budget_paise) { const total = usage.spent_paise + usage.held_paise + p.amount_paise; r.push({ field: "budget_paise", expected: "at most " + rules.budget_paise + " in total", actual: total, result: total <= rules.budget_paise ? "match" : "ask" }); }
  if (rules.max_purchases) r.push({ field: "purchases", expected: "at most " + rules.max_purchases, actual: usage.purchases + 1, result: usage.purchases + 1 <= rules.max_purchases ? "match" : "ask" });
  return r;
}
export const decide = results => results.some(r => r.result === "stop") ? "stop" : results.some(r => r.result === "ask") ? "ask" : "proceed";

const NOTICE = "Sandbox: checked on this machine with no account. Nothing is recorded or signed. Get a free test key for signed receipts, approval links and the dashboard: https://thewavly.com/app?signup";

/** A client with the SDK's shape that keeps mandates and checks in memory. */
export function createSandbox({ mode = "enforce", clock = () => Math.floor(Date.now() / 1000) } = {}) {
  const mandates = new Map(), checks = new Map();
  let seq = 0;
  const id = prefix => prefix + "_sandbox" + String(++seq).padStart(6, "0");
  const usage = (mandateId, at) => {
    let spent = 0, held = 0, purchases = 0;
    for (const c of checks.values()) {
      if (c.mandate !== mandateId) continue;
      if (c.status === "paid" || c.status === "watched") { spent += c.purchase.amount_paise; purchases++; }
      else if (c.status === "held" && c.hold_expires_at > at) { held += c.purchase.amount_paise; purchases++; }
    }
    return { spent_paise: spent, held_paise: held, purchases };
  };
  const find = checkId => {
    const c = checks.get(String(checkId || ""));
    if (!c) throw bad("check", "No sandbox check with that id. Sandbox checks last only while this server runs.");
    return c;
  };
  return {
    sandbox: true, mode,
    mandates: {
      async create(input = {}) {
        const instruction = text(input.instruction, "instruction", 2000), approved_by = text(input.approved_by, "approved_by", 120);
        const rules = readRules(input.rules || {}), at = clock();
        const m = { object: "mandate", id: id("mdt"), version: 1, instruction, approved_by, rules, status: "active", sandbox: true, notice: NOTICE,
          starts_at: at, expires_at: at + 30 * 86400, created_at: at };
        mandates.set(m.id, m);
        return structuredClone(m);
      },
      async retrieve(mandateId) {
        const m = mandates.get(String(mandateId || ""));
        if (!m) throw bad("mandate", "No sandbox mandate with that id. Sandbox mandates last only while this server runs.");
        return structuredClone(m);
      },
    },
    checks: {
      async create(input = {}) {
        const m = mandates.get(typeof input.mandate === "string" ? input.mandate.trim() : "");
        if (!m) throw bad("mandate", "No sandbox mandate with that id. Create one first; sandbox mandates last only while this server runs.");
        const purchase = readPurchase(input.purchase || {}, m.rules.currency), at = clock();
        // The same order checked again gets the same answer, as with an Idempotency-Key on the hosted service
        if (purchase.reference) for (const c of checks.values())
          if (c.mandate === m.id && c.purchase.reference === purchase.reference && ["paid", "held", "awaiting_approval", "watched"].includes(c.status)) return structuredClone(c);
        const results = evaluateRules(m.rules, purchase, usage(m.id, at)), decision = decide(results), watch = mode === "watch";
        const status = watch ? "watched" : decision === "proceed" ? "held" : decision === "stop" ? "stopped" : "awaiting_approval";
        const c = { object: "check", id: id("chk"), mandate: m.id, mandate_version: m.version, decision, status, results, purchase, sandbox: true, notice: NOTICE,
          ...(watch ? { mode: "watch" } : {}), approval: null, payment_token: null, verify_url: null,
          hold_expires_at: status === "held" ? at + HOLD_SECONDS : null, created_at: at, updated_at: at };
        checks.set(c.id, c);
        return structuredClone(c);
      },
      async retrieve(checkId) { return structuredClone(find(checkId)); },
      async reportOutcome(checkId, input = {}) {
        if (!checkId) return null;
        const c = find(checkId), status = input.status;
        if (!["paid", "failed", "cancelled"].includes(status)) throw bad("status", "status must be paid, failed or cancelled");
        // As on the hosted service: a watch-only check takes any outcome; otherwise only a check that may proceed has one,
        // and a payment needs its reference
        if (c.status !== "watched") {
          if (c.status !== "held") throw bad("status", c.status === "paid" ? "This check is already recorded as paid." : "This check was not cleared to pay (" + c.decision + "), so there is nothing to record.");
          if (status === "paid") text(input.payment_reference, "payment_reference", 120);
        }
        c.status = status === "paid" ? "paid" : "released";
        if (input.payment_reference) c.payment_reference = String(input.payment_reference).slice(0, 120);
        c.updated_at = clock();
        return structuredClone(c);
      },
      async paymentToken() { return null; },
    },
    reports: {
      async checks({ from = 0 } = {}) {
        const rows = [...checks.values()].filter(c => c.created_at >= from && c.mode === "watch");
        const flagged = rows.filter(c => c.decision !== "proceed");
        return { object: "report", sandbox: true, notice: NOTICE, totals: { watch: { checks: rows.length, would_ask: rows.filter(c => c.decision === "ask").length,
          would_stop: rows.filter(c => c.decision === "stop").length, flagged_amount_paise: flagged.reduce((s, c) => s + c.purchase.amount_paise, 0) } },
          examples: flagged.slice(-5).map(c => ({ check: c.id, would_have_decided: c.decision, item: c.purchase.item, amount_paise: c.purchase.amount_paise,
            reasons: c.results.filter(r => r.result !== "match").map(r => r.field) })) };
      },
    },
  };
}
