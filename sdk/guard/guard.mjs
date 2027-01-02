// TheWavly Guard checks configured order and payment calls in enforce mode.
//
// Enforcement covers MCP calls routed through the Guard for tools listed in your configuration and calls through
// the wrapper returned by guardFunction(). Other tools and direct calls to the original function bypass these checks.
// The mandate comes from your configuration. Use the shop's cart for the purchase details when possible.
//   proceed  run the call only if the final purchase and hold checks pass
//   ask      block the call and return an approval link only if supplied. Retry after approval
//   stop     block the call
// For restricted keys, the platform omits the link and attempts delivery via subscribed approval.requested webhooks.
// After proceed or an approved retry, the Guard reads the purchase again. It checks the last create or retrieve
// response for held status and compares hold_expires_at with the local clock. It does not fetch the check again.
// An unreadable purchase or a failed check blocks the call. Outcome reporting and cancellation are best effort.
// A failure may leave the outcome unrecorded or the hold active until expiry.
//
// For MCP, wrap an in-process JSON-RPC handler with guardHandler() or run wavly-guard in front of a stdio
// server (see cli.mjs). Both use the same configuration.
//
//   { "mandate": "mdt_…",                                  // or WAVLY_MANDATE; never taken from the agent
//     "tools": { "place_order": {
//         "resolve": { "tool": "view_cart", "arguments": { "cart_id": "args.cart_id" } },   // optional: ask the server
//         "purchase": { "item": { "const": "Food order" }, "amount_rupees": "resolved.total_rupees",
//                       "merchant": "resolved.store", "payee": "resolved.upi_id", "terms": { "subscription": "resolved.subscription" },
//                       "reference": "args.cart_id" },              // optional order ID to help detect retries
//         "reference": "result.order_id" } } }
//
// Watch mode (mode: "watch", or WAVLY_MODE=watch for the command) observes without blocking. Watch-only checks,
// payment request comparisons and outcome reports are best effort. An unreadable cart or outage does not block the call.
//
// Paths start with args (the tool call's arguments), resolved (the resolve tool's result) or result (the order tool's
// result, for the payment reference). Amounts may be given as amount_paise or amount_rupees.
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

// Inside a guarded function: the headers to send a store that takes TheWavly (Wavly-Agent and Wavly-Payment-Token),
// or null when the agent has no registry identity or the check carries no payment token.
//   const execute = guardFunction(async ({ cart_id }) => fetch(store + "/checkout", { headers: { ...checkoutHeaders() }, … }), { … })
const current = new AsyncLocalStorage();
export const checkoutHeaders = () => current.getStore()?.headers || null;
export const currentCheck = () => current.getStore()?.check || null;

// The token for a check that may be paid: the one it came with, or a fresh one after the user approved
async function headersFor(wavly, check, agent) {
  const id = wavly.agent?.id || agent;
  if (!id) return null;
  let token = check.payment_token?.token;
  if (!token) { try { token = (await wavly.checks.paymentToken(check.id)).token; } catch { token = null; } }
  return token ? { "Wavly-Agent": id, "Wavly-Payment-Token": token } : null;
}

const at = (obj, path) => String(path).split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const value = (spec, src) => spec && typeof spec === "object" && "const" in spec ? spec.const : typeof spec === "string" ? at(src, spec) : undefined;
const key = (name, checkedSnapshot) => createHash("sha256").update(name + "\n" + checkedSnapshot).digest("hex");
const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
// One immutable JSON value for the approval key, check request and final comparison.
function snapshot(purchase) {
  try { return JSON.stringify(stable(purchase)); } catch { return null; }
}
const boundaryProblem = (check, checkedSnapshot, final) => {
  if (check?.status !== "held" || !Number.isFinite(check.hold_expires_at) || check.hold_expires_at <= Date.now() / 1000)
    return "The approval for this order has expired. Nothing was ordered. Check the current purchase again.";
  const finalSnapshot = final && snapshot(final);
  if (!finalSnapshot) return "TheWavly Guard could not read the final order. Nothing was ordered.";
  if (checkedSnapshot !== finalSnapshot)
    return "The order changed after it was checked. Nothing was ordered. Check the current purchase again.";
  return null;
};
async function cancelHeld(wavly, check) {
  if (check?.id) try { await wavly.checks.reportOutcome(check.id, { status: "cancelled" }); } catch {}
}

// The data a tool result carries: structuredContent, or JSON in its first text block
export function resultData(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result.content?.find?.(c => c.type === "text")?.text;
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { return null; }
}

// The same as compareUpiRequest in the JS SDK (the Guard has no dependencies; a test keeps the two equal). A UPI payment request (a upi://pay link, or the text of its QR code) compared with the purchase a check allowed,
// before anyone pays it. The person approving a UPI payment sees an amount and taps their PIN; this catches the request
// that asks for more than was checked, or pays someone else, which a PIN does not (Swiggy MCP issue #121: a ₹363 cart,
// a ₹892 QR, paid). Works offline. Returns { ok, decision: "match" | "mismatch" | "unknown", amount_paise, payee, reasons }.
export function compareUpiRequest(check, request) {
  // One exact rule, the same in every SDK (a differential test holds them to it): ASCII case only, nothing trimmed, and
  // an input of the wrong type counts as absent. Every choice below can only make a match harder, never easier.
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const lower = v => v.replace(/[A-Z]/g, c => c.toLowerCase());
  const wf = v => v.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");   // a lone surrogate is "\ufffd"
  const str = v => typeof v === "string" ? wf(v) : null;
  const num = v => typeof v === "number" ? v : typeof v === "string" && /^-?[0-9]+(\.[0-9]+)?$/.test(v) ? Number(v) : NaN;
  const rs = p => { const n = Math.abs(p), d = String(Math.floor(n / 100)).replace(/\B(?=(\d{2})*\d{3}$)/g, ","); return "₹" + (p < 0 ? "-" : "") + d + (n % 100 ? "." + String(n % 100).padStart(2, "0") : ""); };
  // A value is read as UTF-8 after its %-escapes are decoded, and a value that is not valid UTF-8 is one "\ufffd" (no
  // runtime's own lenient decoding decides it).
  const decode = s => { const u = new TextEncoder().encode(s.replace(/\+/g, " ")), b = [], hex = c => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    for (let i = 0; i < u.length; i++) if (u[i] === 37 && i + 2 < u.length && hex(u[i + 1]) && hex(u[i + 2])) { b.push(parseInt(String.fromCharCode(u[i + 1], u[i + 2]), 16)); i += 2; } else b.push(u[i]);
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(b)); } catch { return "\ufffd"; } };
  const text = wf(typeof request === "string" ? request : plain(request) && typeof request.link === "string" ? request.link : "");
  const links = [...new Set((text.match(/upi:\/\/pay\?[^\s"'<>\\]+/gi) || []).map(l => l.replace(/&amp;/g, "&")))], found = links[0];
  const q = found ? found.slice(found.indexOf("?") + 1).split("&").filter(Boolean).map(p => { const i = p.indexOf("="); return i < 0 ? [decode(p), ""] : [decode(p.slice(0, i)), decode(p.slice(i + 1))]; }) : null;
  const obj = !q && plain(request) ? request : null;
  // Names are read in any case, and every value is kept: a request that states its amount twice is not trusted with either
  const all = k => q ? q.filter(([n]) => lower(n) === k).map(([, v]) => v) : [], one = k => all(k)[0] ?? null;
  if (!q && !obj) return { ok: false, decision: "unknown", amount_paise: null, payee: null, reasons: ["No UPI payment request was found to compare."] };
  const payee = q ? one("pa") : str(obj.payee);
  const currency = (q ? one("cu") : str(obj.currency)) || "INR";
  const am = q ? one("am") : null, op = q ? NaN : num(obj.amount_paise);
  const amount = q ? (am !== null && /^[0-9]{1,9}(\.[0-9]{1,2})?$/.test(am) ? Math.round(Number(am) * 100) : null) : Number.isInteger(op) && op >= 0 && op < 1e11 ? op : null;
  const allowed = plain(check?.purchase) ? check.purchase : {}, want = str(allowed.payee) || "";
  const max = Math.max(0, Math.floor(num(allowed.amount_paise ?? check?.amount_paise)));   // below zero means nothing: zero
  const reasons = [];
  // An approval that ended (its hold ran out, or it was given back or withdrawn) allows nothing, whatever it once answered
  const ended = ["expired", "released", "declined", "stopped"].includes(check?.status);
  if (!((check?.decision === "proceed" && !ended) || check?.status === "held" || check?.status === "paid")) reasons.push("The check did not allow this payment.");
  if (amount === null) reasons.push("The request states no amount, so nothing limits what it takes.");
  else if (!Number.isFinite(max)) reasons.push("The check states no amount to compare it with.");   // fail closed
  else if (amount > max) reasons.push("It asks " + rs(amount) + ", " + rs(amount - max) + " more than the " + rs(max) + " checked.");
  if (want && !payee) reasons.push("It names no payee.");
  else if (want && lower(payee) !== lower(want)) reasons.push("It pays " + payee + ", not " + want + ".");
  if (lower(currency) !== "inr") reasons.push("It is in " + currency + ", not INR.");
  for (const [k, what] of [["pa", "payee"], ["am", "amount"], ["cu", "currency"]]) if (new Set(all(k)).size > 1) reasons.push("It states more than one " + what + ", so what it would pay is unclear.");
  if (links.length > 1) reasons.push("It holds " + links.length + " different payment requests, so which one is paid is unclear.");
  const ok = !reasons.length;
  return { ok, decision: ok ? "match" : amount === null && reasons.length === 1 ? "unknown" : "mismatch", amount_paise: amount, payee, reasons };
}

// Compare a payment request with the check. TheWavly records it as evidence (and releases the hold on a mismatch); the
// local rule runs too, and both must pass, so an unreachable or misconfigured TheWavly can only make this stricter.
async function checkPaymentRequest(wavly, check, request) {
  const local = compareUpiRequest(check, request);
  let recorded = null;
  if (typeof request === "string" && wavly?.checks?.comparePaymentRequest) { try { recorded = await wavly.checks.comparePaymentRequest(check.id, request); } catch {} }
  // A UPI request is in rupees, so it never pays for a purchase checked in another currency, whatever the number on it
  const ours = check?.purchase?.currency || "INR";
  if (ours !== "INR") { local.ok = false; if (local.decision === "match") local.decision = "mismatch"; local.reasons = [...local.reasons, "It is a UPI request, which is paid in rupees. This purchase was checked in " + ours + "."]; }
  const reasons = [...new Set([...local.reasons, ...(recorded && !recorded.ok ? recorded.reasons || [] : [])])];
  return { ok: local.ok && (!recorded || recorded.ok), reasons, recorded: !!recorded, released: !!recorded?.released, local };
}
// Every upi://pay request anywhere in a tool's or function's result, one per line, or undefined. All of them, not the
// first: a result that shows a ₹10 link and carries a ₹892 one must not be judged on the ₹10 one.
function upiIn(result) {
  let text; try { text = typeof result === "string" ? result : JSON.stringify(result); } catch { return undefined; }
  const m = (text || "").match(/upi:\/\/pay\?[^\s"'<>\\]+/gi);
  return m ? [...new Set(m)].join("\n") : undefined;
}
const refuse = (text, wavly) => ({ content: [{ type: "text", text }], isError: true, structuredContent: { wavly } });

export function buildPurchase(spec, src) {
  const p = {}, s = spec || {};
  // A cart: { "items": { "from": "cart.lines", "item": "title", "item_id": "sku", "quantity": "qty" } }. Every line goes to
  // the check; one that cannot be read means the order cannot be read, never a shorter cart.
  const lines = s.items ? at(src, s.items.from) : undefined;
  if (s.items) {
    if (!Array.isArray(lines) || !lines.length) return null;
    p.items = lines.map(l => { const id = value(s.items.item_id, l), n = value(s.items.quantity, l);
      return { item: value(s.items.item, l), ...(id !== undefined && id !== null ? { item_id: String(id) } : {}), ...(s.items.quantity !== undefined ? { quantity: Number(n) } : {}) }; });
    if (p.items.some(l => typeof l.item !== "string" || !l.item || ("quantity" in l && (!Number.isInteger(l.quantity) || l.quantity < 1)))) return null;
  } else p.item = value(s.item, src);
  const paise = s.amount_paise !== undefined ? Number(value(s.amount_paise, src)) : s.amount_rupees !== undefined ? Math.round(Number(value(s.amount_rupees, src)) * 100) : NaN;
  p.amount_paise = paise;
  for (const f of ["merchant", "payee", "deliver_to", "item_id", "reference"]) { const v = value(s[f], src); if (v !== undefined && v !== null) p[f] = String(v); }
  const q = s.items ? undefined : value(s.quantity, src); if (q !== undefined && q !== null) p.quantity = Number(q);
  if (s.terms) { const t = {}; for (const [k, path] of Object.entries(s.terms)) { const v = value(path, src); if (v !== undefined) t[k] = v; } if (Object.keys(t).length) p.terms = t; }
  if ((!p.items && (typeof p.item !== "string" || !p.item)) || !Number.isInteger(p.amount_paise) || p.amount_paise <= 0) return null;
  return p;
}

// Each ask gets a distinct waiting entry. Returns { allow: true, check } or { allow: false, message, wavly }.
async function gate({ wavly, mandate, agent, waiting }, name, checkedSnapshot) {
  if (!checkedSnapshot) return { allow: false, message: "TheWavly Guard could not read this order. Nothing was ordered.", wavly: { decision: "error" } };
  const k = key(name, checkedSnapshot);
  let reservation;
  try {
    // The same order again, after the user was asked
    const entry = waiting.get(k);
    if (entry?.creating)
      return { allow: false, message: "Another call is checking this purchase. Wait for its result before retrying.", wavly: { decision: "stop" } };
    if (entry) {
      const c = await wavly.checks.retrieve(entry.id);
      const answer = c.approval?.status;
      // Compare and consume without yielding. A late retry owns neither the hold nor a newer ask.
      if (waiting.get(k) !== entry || c.id !== entry.id)
        return { allow: false, message: "STOP: This approval is no longer available to this call. Check the order status before retrying.", wavly: { decision: "stop", check_id: entry.id } };
      if (answer === "pending") return { allow: false, message: "ASK FIRST: still waiting for the user's answer. Nothing was ordered." +
        (c.approval.url ? " The approval link, for the user only (never open or submit it yourself): " + c.approval.url : ""), wavly: { decision: "ask", check_id: c.id, approval_url: c.approval.url || null } };
      waiting.delete(k);
      if (answer === "approved" && c.status === "held") return { allow: true, check: c };
      return { allow: false, message: "STOP: the user did not approve this order (" + (answer || c.status) + "). Nothing was ordered. Do not retry.", wavly: { decision: "stop", check_id: c.id } };
    }
    // Reserve before create. Only its caller may use a proceed check or publish an ask.
    reservation = { creating: true };
    waiting.set(k, reservation);
    // Signing and retries may read the request later. Never pass references into the shop's mutable cart.
    const purchase = JSON.parse(checkedSnapshot);
    const c = await wavly.checks.create({ mandate, purchase, ...(agent ? { agent } : {}) });
    const why = c.results.filter(r => r.result !== "match").map(r => r.label || r.field.replace(/_paise$/, "")).join(", ");
    if (c.decision === "proceed") return { allow: true, check: c };
    if (c.decision === "ask") {
      waiting.set(k, { id: c.id });
      return { allow: false, message: "ASK FIRST: this order goes beyond what the user approved (" + why + "). Nothing was ordered. " +
        (c.approval?.url ? "Send the user this link to approve or decline: " + c.approval.url + ". Only the user may open it: never open, fetch or submit it yourself" : "The user is being sent a link to approve or decline") + ". Once they approve, make the same call again.", wavly: { decision: "ask", check_id: c.id, approval_url: c.approval?.url || null, amount_paise: purchase.amount_paise } };
    }
    return { allow: false, message: "STOP: this order is not what the user approved (" + why + "). Nothing was ordered. Tell the user; do not retry.", wavly: { decision: "stop", check_id: c.id } };
  } catch (e) {
    // Fail closed: no answer from TheWavly means no order
    return { allow: false, message: "TheWavly could not check this order (" + String(e.message || e).slice(0, 120) + "), so it was not placed. Try again shortly.", wavly: { decision: "error" } };
  } finally {
    if (reservation && waiting.get(k) === reservation) waiting.delete(k);
  }
}

// Watch mode: record the check and always allow. Never throws.
async function watchGate({ wavly, mandate, agent }, purchase) {
  try {
    const c = await wavly.checks.create({ mandate, purchase, mode: "watch", ...(agent ? { agent } : {}) });
    return c && c.id ? c : null;
  } catch (e) { watchError(wavly, e); return null; }
}
function watchError(wavly, e) {
  try { if (typeof wavly?._watchError === "function" && wavly.mode === "watch") wavly._watchError(e); else console.warn("TheWavly watch mode: the check was skipped: " + (e?.message || e)); } catch {}
}
// In watch mode a payment request is recorded as evidence and never held back
async function watchPaymentRequest(wavly, check, request) {
  if (typeof request !== "string" || !wavly?.checks?.comparePaymentRequest) return;
  try { await wavly.checks.comparePaymentRequest(check.id, request); } catch (e) { watchError(wavly, e); }
}
const isWatch = (mode, wavly) => {
  if (mode !== undefined && mode !== null && mode !== "enforce" && mode !== "watch") throw new Error('TheWavly Guard mode must be "enforce" or "watch"');
  return (mode ?? wavly?.mode) === "watch";
};

const needMandate = (wavly, mandate) => {
  if (!wavly) throw new Error("TheWavly Guard needs a TheWavly client");
  if (!/^mdt_/.test(mandate || "")) throw new Error("TheWavly Guard needs the mandate id (mdt_…) from your configuration or WAVLY_MANDATE");
};

export function createGuard({ wavly, mandate, tools, callTool, agent, mode }) {
  needMandate(wavly, mandate);
  const watch = isWatch(mode, wavly);
  const waiting = new Map(); // purchase key → in-flight creation or current ask

  return {
    guards: name => Object.prototype.hasOwnProperty.call(tools || {}, name),

    // Returns { allow: true, check } or { allow: false, result } where result is the tool result to send the agent
    async before(name, args = {}) {
      const spec = tools[name];
      let resolved = null;
      if (spec.resolve) {
        const rargs = Object.fromEntries(Object.entries(spec.resolve.arguments || {}).map(([k, path]) => [k, value(path, { args })]));
        try { const r = await callTool(spec.resolve.tool, rargs); if (r?.isError) throw new Error("it returned an error"); resolved = resultData(r); }
        catch (e) { if (watch) { watchError(wavly, new Error("could not read the order from " + spec.resolve.tool + " (" + (e.message || e) + ")")); return { allow: true, check: null }; }
          return { allow: false, result: refuse("TheWavly Guard could not read the order from " + spec.resolve.tool + " (" + (e.message || e) + "). Nothing was ordered.", { decision: "error" }) }; }
      }
      const purchase = buildPurchase(spec.purchase, { args, resolved });
      if (watch) {
        if (!purchase) { watchError(wavly, new Error("could not read the item and amount of this order")); return { allow: true, check: null }; }
        return { allow: true, check: await watchGate({ wavly, mandate, agent }, purchase) };
      }
      if (!purchase) return { allow: false, result: refuse("TheWavly Guard could not read the item and amount of this order. Nothing was ordered.", { decision: "error" }) };
      const checkedSnapshot = snapshot(purchase);
      const g = await gate({ wavly, mandate, agent, waiting }, name, checkedSnapshot);
      if (!g.allow) return { allow: false, result: refuse(g.message, g.wavly) };
      // The resolve tool is the shop's own cart. Read it again at the order boundary, after an approval may have waited.
      let final = null;
      try {
        let latest = null;
        if (spec.resolve) {
          const rargs = Object.fromEntries(Object.entries(spec.resolve.arguments || {}).map(([k, path]) => [k, value(path, { args })]));
          const r = await callTool(spec.resolve.tool, rargs);
          if (r?.isError) throw new Error("the shop could not read the cart");
          latest = resultData(r);
        }
        final = buildPurchase(spec.purchase, { args, resolved: latest });
      } catch {}
      const problem = boundaryProblem(g.check, checkedSnapshot, final);
      if (problem) {
        await cancelHeld(wavly, g.check);
        return { allow: false, result: refuse(problem, { decision: "stop", check_id: g.check.id }) };
      }
      return g;
    },

    // After the real tool ran: report the outcome so budgets stay right, and give the agent the receipt link
    async after(name, args, check, result) {
      const failed = !result || result.isError;
      if (watch) {
        // Record what TheWavly would have said; the result goes to the agent unchanged
        if (!check) return result;
        if (!failed) {
          const data = resultData(result), named = tools[name].payment_request ? value(tools[name].payment_request, { args, result: data }) : undefined;
          const request = named ?? upiIn(result);
          if (request !== undefined) await watchPaymentRequest(wavly, check, request);
        }
        const ref = value(tools[name].reference, { args, result: resultData(result) });
        try { await wavly.checks.reportOutcome(check.id, failed ? { status: "failed" } : { status: "paid", payment_reference: String(ref || "mcp-" + Date.now()).slice(0, 120) }); } catch (e) { watchError(wavly, e); }
        return result;
      }
      // A UPI payment request in the result (where payment_request points, or anywhere in it) must match the check,
      // or it is held back from the agent and the user: nobody is asked to pay more than was checked, or someone else
      if (!failed) {
        const data = resultData(result), named = tools[name].payment_request ? value(tools[name].payment_request, { args, result: data }) : undefined;
        const request = named ?? upiIn(result);
        if (request !== undefined) {
          const cmp = await checkPaymentRequest(wavly, check, request);
          if (!cmp.ok) {
            if (!cmp.released) { try { await wavly.checks.reportOutcome(check.id, { status: "cancelled" }); } catch {} }
            return refuse("TheWavly Guard held back this payment request. " + cmp.reasons.join(" ") + " Do not pay it: tell the user, and ask the shop for a corrected bill.", { decision: "stop", check_id: check.id, payment_request: { ...cmp.local, recorded: cmp.recorded } });
          }
        }
      }
      const reference = value(tools[name].reference, { args, result: resultData(result) });
      try { await wavly.checks.reportOutcome(check.id, failed ? { status: "failed" } : { status: "paid", payment_reference: String(reference || "mcp-" + Date.now()).slice(0, 120) }); } catch {}
      if (failed || !check.verify_url) return result;
      return { ...result, content: [...(result.content || []), { type: "text", text: "Checked by TheWavly before the order. Proof for the user: " + check.verify_url }] };
    },
  };
}

// Wraps an in-process JSON-RPC handler (msg → response) so its order and payment tools are guarded
export function guardHandler(handle, options) {
  let n = 0;
  const callTool = async (name, args) => (await handle({ jsonrpc: "2.0", id: "wavly-guard-" + ++n, method: "tools/call", params: { name, arguments: args } }))?.result;
  const guard = createGuard({ ...options, callTool });
  return async msg => {
    const name = msg?.method === "tools/call" ? msg.params?.name : null;
    if (!name || !guard.guards(name)) return handle(msg);
    const args = msg.params.arguments || {};
    const gate = await guard.before(name, args);
    if (!gate.allow) return { jsonrpc: "2.0", id: msg.id, result: gate.result };
    const out = await handle(msg);
    return out?.result ? { ...out, result: await guard.after(name, args, gate.check, out.result) } : out;
  };
}

// Guards one payment or order function, for any agent framework: the function your LangChain, Vercel AI SDK or
// OpenAI Agents tool calls to pay. Wrap the function, then give the wrapped one to the framework.
//
//   const pay = guardFunction(placeOrder, { wavly, mandate: process.env.WAVLY_MANDATE,
//     purchase: async ({ cart_id }) => { const cart = await shop.cart(cart_id);       // read the real total, not the quote
//       return { item: "Food order", amount_paise: cart.total_paise, merchant: cart.store, payee: cart.upi_id }; },
//     reference: order => order.id });
//
// purchase(...args) gets the same arguments as the function and returns the purchase TheWavly checks (amount_paise, or
// amount_rupees). The function runs only when TheWavly answers proceed, or after the user approves the same purchase;
// the outcome is then reported with reference(result, ...args). Otherwise the function is not called, and the wrapper
// returns { ordered: false, decision, message, check_id, approval_url } for the agent to act on. A string result gets the
// receipt link appended; a plain-object result gets a wavly field with it. Anything unreadable fails closed.
export function guardFunction(fn, { wavly, mandate, purchase, reference, paymentRequest, agent, name, mode } = {}) {
  needMandate(wavly, mandate);
  const watch = isWatch(mode, wavly);
  if (typeof fn !== "function") throw new Error("guardFunction needs the function that pays or places the order");
  if (typeof purchase !== "function") throw new Error("guardFunction needs purchase(...args), returning the purchase to check");
  const waiting = new Map(), label = name || fn.name || "payment";
  const refusal = (message, s) => ({ ordered: false, decision: s.decision, message, ...(s.check_id ? { check_id: s.check_id } : {}), ...(s.approval_url ? { approval_url: s.approval_url } : {}) });
  if (watch) return async function watched(...args) {
    // Watch mode: fn always runs, with its own result and errors; TheWavly only records what it would have said
    let check = null;
    try {
      const p = await purchase(...args);
      const spec = p && typeof p === "object" ? { ...p } : null;
      if (spec && spec.amount_paise === undefined && spec.amount_rupees !== undefined) { spec.amount_paise = Math.round(Number(spec.amount_rupees) * 100); delete spec.amount_rupees; }
      if (!spec || typeof spec.item !== "string" || !spec.item || !Number.isInteger(spec.amount_paise) || spec.amount_paise <= 0) throw new Error("could not read the item and amount of this order");
      check = await watchGate({ wavly, mandate, agent }, spec);
    } catch (e) { watchError(wavly, e); }
    if (!check) return fn(...args);
    let result;
    try { result = await fn(...args); }
    catch (e) { try { await wavly.checks.reportOutcome(check.id, { status: "failed" }); } catch {} throw e; }
    try {
      const request = paymentRequest ? await Promise.resolve().then(() => paymentRequest(result, ...args)).catch(() => undefined) : upiIn(result);
      if (request !== undefined && request !== null) await watchPaymentRequest(wavly, check, request);
      let ref; try { ref = reference ? await reference(result, ...args) : undefined; } catch {}
      await wavly.checks.reportOutcome(check.id, { status: "paid", payment_reference: String(ref || label + "-" + Date.now()).slice(0, 120) });
    } catch (e) { watchError(wavly, e); }
    return result;
  };
  return async function guarded(...args) {
    let p;
    try { p = await purchase(...args); } catch (e) { return refusal("TheWavly Guard could not read this order (" + String(e.message || e).slice(0, 120) + "). Nothing was ordered.", { decision: "error" }); }
    const spec = p && typeof p === "object" ? { ...p } : null;
    if (spec && spec.amount_paise === undefined && spec.amount_rupees !== undefined) { spec.amount_paise = Math.round(Number(spec.amount_rupees) * 100); delete spec.amount_rupees; }
    if (!spec || typeof spec.item !== "string" || !spec.item || !Number.isInteger(spec.amount_paise) || spec.amount_paise <= 0)
      return refusal("TheWavly Guard could not read the item and amount of this order. Nothing was ordered.", { decision: "error" });
    const checkedSnapshot = snapshot(spec);
    const g = await gate({ wavly, mandate, agent, waiting }, label, checkedSnapshot);
    if (!g.allow) return refusal(g.message, g.wavly);
    let result;
    const headers = await headersFor(wavly, g.check, agent);
    let final = null;
    try {
      const latest = await purchase(...args);
      final = latest && typeof latest === "object" ? { ...latest } : null;
      if (final && final.amount_paise === undefined && final.amount_rupees !== undefined) { final.amount_paise = Math.round(Number(final.amount_rupees) * 100); delete final.amount_rupees; }
    } catch {}
    const problem = boundaryProblem(g.check, checkedSnapshot, final);
    if (problem) {
      await cancelHeld(wavly, g.check);
      return refusal(problem, { decision: "stop", check_id: g.check.id });
    }
    try { result = await current.run({ check: g.check, headers }, () => fn(...args)); }
    catch (e) { try { await wavly.checks.reportOutcome(g.check.id, { status: "failed" }); } catch {} throw e; }
    // The same rule for a payment request the function returns (its string, or a upi:// link anywhere in its result)
    const request = paymentRequest ? await Promise.resolve().then(() => paymentRequest(result, ...args)).catch(() => undefined) : upiIn(result);
    if (request !== undefined && request !== null) {
      const cmp = await checkPaymentRequest(wavly, g.check, request);
      if (!cmp.ok) {
        if (!cmp.released) { try { await wavly.checks.reportOutcome(g.check.id, { status: "cancelled" }); } catch {} }
        return refusal("TheWavly Guard held back this payment request. " + cmp.reasons.join(" ") + " Do not pay it: tell the user, and ask the shop for a corrected bill.", { decision: "stop", check_id: g.check.id });
      }
    }
    let ref; try { ref = reference ? await reference(result, ...args) : undefined; } catch {}
    try { await wavly.checks.reportOutcome(g.check.id, { status: "paid", payment_reference: String(ref || label + "-" + Date.now()).slice(0, 120) }); } catch {}
    const url = g.check.verify_url;
    if (!url) return result;
    if (typeof result === "string") return result + "\n\nChecked by TheWavly before payment. Proof for the user: " + url;
    if (result && Object.getPrototypeOf(result) === Object.prototype) return { ...result, wavly: { decision: "proceed", check_id: g.check.id, verify_url: url } };
    return result;
  };
}
