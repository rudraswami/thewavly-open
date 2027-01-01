// Pine Labs P3P and TheWavly. P3P moves the money: a customer pre-authorises a mandate (UPI Reserve Pay, OTM or a card),
// the agent answers the store's HTTP 402 challenge with a P3P credential, and the store's server debits it through
// Pine Labs (POST /mpp/v1/debit). P3P bounds the money; it does not record what the customer asked the agent to buy.
// TheWavly adds that check, before the debit, plus the signed record and the dispute process.
//
// Written against p3p-server-sdk 1.3.0 (MIT, Pine Labs Online), without depending on it: you pass your own
// decidePayment() call, so the adapter keeps working as that SDK changes. Three parts:
//
//   p3pCheckout()           on the store's server: check and redeem TheWavly's token, then let P3P debit
//   p3pReconcile()          on the store's server: settle a debit P3P left pending or unclear (getDebitStatus)
//   mandateFromP3P()        for the agent company: turn a P3P pre-authorisation (and RAP intent constraints) into a
//                           TheWavly mandate, so its checks enforce the same bounds plus what the customer asked for
//   paymentFromP3PDebit()   for whoever reconciles: a P3P debit as a TheWavly payment (POST /v1/payments)

export const P3P_CREDENTIAL_HEADER = "p3p-credential";
// From p3p-server-sdk 1.3.0: PENDING_DEBIT_STATUSES. "SUCCESS" and "FAILED" are the terminal statuses Pine Labs documents.
export const P3P_PENDING = ["PENDING", "CREATED", "OMS_PAYMENT_SUBMITTED", "PROCESSING"];
// decidePayment() actions that end before any debit is sent to Pine Labs
const NO_DEBIT = new Set(["challenge", "invalid", "grant_required", "grant_invalid"]);

const header = (headers, name) => typeof headers?.get === "function" ? headers.get(name) : headers?.[name] ?? headers?.[name.toLowerCase()] ??
  Object.entries(headers || {}).find(([k]) => k.toLowerCase() === name)?.[1];
const problem = (status, title, detail, extra = {}) => ({ action: "refused", status, headers: { "Content-Type": "application/problem+json" },
  problemDetails: { type: "https://thewavly.com/docs/guides/pine-labs-p3p#refused", title, status, detail, ...extra } });

/**
 * Run one paid P3P request through TheWavly, then P3P.
 *
 * - No P3P credential yet (the first request, which gets the 402 challenge): P3P answers, untouched.
 * - A credential and a TheWavly payment token: TheWavly checks the agent and the token against the amount; a refusal
 *   ends the request with 403 and nothing is debited. An accepted token is redeemed once, bound to
 *   chargeOptions.merchantOrderReference (which P3P also uses as the debit's idempotency key), and only then is
 *   decide() called, so Pine Labs debits.
 * - The debit: "proceed" is paid (and confirmed from your TheWavly account when the merchant client has apiKey).
 *   A decision that ends before the debit gives the approval back. Anything else ("pending", "failed", "error") keeps
 *   the approval held: a 4xx or 5xx from the debit does not prove no money moved. Keep `record` with the order and call
 *   p3pReconcile() with getDebitStatus(record.idempotency_key).
 *
 * @param {object} o
 * @param {ReturnType<import("./merchant.mjs").wavlyMerchant>} o.wavly
 * @param {Headers|object} o.headers           the incoming request's headers
 * @param {{ amount: { value: number, currency: string }, merchantOrderReference?: string }} o.chargeOptions  P3P ChargeOptions
 * @param {() => Promise<object>} o.decide     your call: () => decidePayment({ credentialHeader, config, chargeOptions, grantexTokenHeader })
 * @param {"allow"|"refuse"} [o.withoutTheWavly="allow"]  a P3P payment that carries no TheWavly token
 * @param {(record: object) => Promise<void>} [o.onRedeemed]  save the record with the order BEFORE the debit; if it
 *   throws, the approval is given back and nothing is debited. Without it, a crash during the debit loses the release key.
 * @param {object} [o.final_order]  the order you are about to place, from your own cart: { item, item_id, quantity, terms,
 *   deliver_to }. If anything in it changed after the user approved, redeem() throws order_changed before any debit.
 */
export async function p3pCheckout({ wavly, headers, chargeOptions, decide, withoutTheWavly = "allow", onRedeemed, final_order }) {
  if (typeof decide !== "function") throw new TypeError("decide must be a function that calls p3p-server-sdk's decidePayment()");
  if (!["allow", "refuse"].includes(withoutTheWavly)) throw new TypeError('withoutTheWavly must be "allow" or "refuse"');
  const amount = chargeOptions?.amount;
  if (!Number.isSafeInteger(amount?.value) || amount.value <= 0) throw new TypeError("chargeOptions.amount.value must be a whole number of paise");
  // Any credential at all counts: auth schemes are case-insensitive, and a header TheWavly does not recognise must never
  // reach the debit unchecked. Only a request with no credential (the one that gets the 402 challenge) passes straight on.
  if (!String(header(headers, P3P_CREDENTIAL_HEADER) ?? "").trim()) return { ...(await decide()), wavly: null };

  const order = wavly.read(headers);
  if (!order?.payment_token) {
    if (withoutTheWavly === "refuse") return problem(403, "TheWavly payment token required", "This store takes P3P payments from AI agents only with a TheWavly payment token (header Wavly-Payment-Token).");
    return { ...(await decide()), wavly: null };
  }
  if (amount.currency !== "INR") return problem(422, "Unsupported currency", "TheWavly checks payments in INR.");
  // The same exact string goes to TheWavly and to P3P, so getDebitStatus(record.idempotency_key) finds the debit
  const reference = typeof chargeOptions.merchantOrderReference === "string" ? chargeOptions.merchantOrderReference : "";
  if (!reference || reference.length > 120 || reference !== reference.trim()) throw new TypeError("chargeOptions.merchantOrderReference is required (1 to 120 characters, no surrounding spaces): TheWavly binds the redemption to it, and P3P uses it as the debit's idempotency key");

  const answer = await wavly.check(order, { amount_paise: amount.value, currency: "INR" });
  if (!answer.accept) {
    if (wavly.refuse(answer)) return problem(403, "Agent payment refused", answer.reasons.join(" ") || "TheWavly did not accept this agent payment.", { reasons: answer.reasons });
    return { ...(await decide()), wavly: { accepted: false, reasons: answer.reasons } }; // "label" mode: recorded, never blocked
  }

  const paid = await wavly.redeem(order, { amount_paise: amount.value, currency: "INR", payment_reference: reference, final_order });
  const record = { payment_token: order.payment_token, release_key: paid.release_key, check: paid.check, amount_paise: amount.value,
    payment_reference: reference, idempotency_key: reference, verify_url: paid.verify_url || null };
  if (onRedeemed) {
    try { await onRedeemed({ ...record, state: "redeemed" }); }
    catch (e) { await wavly.release(order, { releaseKey: record.release_key, reason: "The store could not save the order before the debit" }); throw e; }
  }

  let decision;
  try { decision = await decide(); }
  catch (e) { return { action: "error", status: 502, headers: { "content-type": "application/json" }, problemDetails: { code: "CAPTURE_UNKNOWN", message: "The payment step failed; reconcile before releasing." }, wavly: { ...record, state: "reconcile" }, cause: e }; }

  if (decision.action === "proceed") {
    const debitRef = debitReference(decision.captureResult) || reference;
    let confirmed = null;
    if (wavly.canConfirm?.(order)) confirmed = await wavly.confirm(order, { amount_paise: debitAmount(decision.captureResult) ?? amount.value, payment_reference: debitRef, releaseKey: record.release_key }).catch(() => null);
    return { ...decision, wavly: { ...record, state: "paid", debit_reference: debitRef, confirmed: !!confirmed } };
  }
  if (NO_DEBIT.has(decision.action)) {
    await wavly.release(order, { releaseKey: record.release_key, reason: "P3P ended before the debit: " + decision.action });
    return { ...decision, wavly: { ...record, state: "released" } };
  }
  return { ...decision, wavly: { ...record, state: "reconcile" } };
}

/**
 * Settle a P3P debit that p3pCheckout() left in "reconcile": pass the record you kept and the result of
 * p3p.getDebitStatus(record.idempotency_key). SUCCESS keeps the approval as paid; FAILED gives it back; anything
 * else stays held. Safe to call again.
 */
export async function p3pReconcile({ wavly, record, debit }) {
  if (!record?.payment_token || !record?.release_key) throw new TypeError("record must be the wavly record p3pCheckout() returned");
  const status = String(debit?.status ?? "").trim().toUpperCase();
  const order = { payment_token: record.payment_token };
  if (status === "SUCCESS") {
    const debitRef = debitReference(debit) || record.payment_reference;
    let confirmed = null;
    if (wavly.canConfirm?.(order)) confirmed = await wavly.confirm(order, { amount_paise: debitAmount(debit) ?? record.amount_paise, payment_reference: debitRef, releaseKey: record.release_key }).catch(() => null);
    return { ...record, state: "paid", debit_reference: debitRef, confirmed: !!confirmed };
  }
  if (status === "FAILED") {
    await wavly.release(order, { releaseKey: record.release_key, reason: "P3P debit failed" + (debit.failure_reason ? ": " + String(debit.failure_reason).slice(0, 150) : "") });
    return { ...record, state: "released" };
  }
  return { ...record, state: "reconcile", debit_status: status || null };
}

const debitReference = d => String(d?.capture_id || d?.merchant_payment_debit_reference || d?.debit_id || "").trim().slice(0, 120) || null;
const debitAmount = d => { const v = Number(d?.amount?.value ?? d?.payment_amount?.value); return Number.isSafeInteger(v) && v > 0 ? v : null; };
// A date as P3P might send it: an ISO 8601 string, or epoch seconds or milliseconds as a number or a string of digits
const seconds = v => {
  if (v === undefined || v === null || v === "") return null;
  if (/^\d{9,13}$/.test(String(v))) { const n = Number(v); return n > 1e12 ? Math.floor(n / 1000) : n; }
  const t = Date.parse(String(v)); return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};
const minor = (v, name) => { if (v === undefined || v === null || v === "") return null; const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError(name + " must be a whole number of paise"); return n; };
const scopeCap = scopes => { for (const s of scopes || []) { const m = /^mpp:payment:max_txn_paise:(\d+)$/.exec(String(s)); if (m) return Number(m[1]); } return null; };

/**
 * A TheWavly mandate (the body for POST /v1/mandates) from a P3P pre-authorisation, so TheWavly's checks enforce the
 * same money bounds as P3P plus what the customer asked the agent to buy. P3P carries no items, so you supply them,
 * with the customer's instruction and your reference for the customer.
 *
 * Mapping (ours, not Pine Labs'):
 *   pre-authorisation amount            → rules.budget_paise (the most the mandate can ever debit)
 *   RAP maxTotalMinor                   → rules.budget_paise, when lower
 *   RAP maxPerDrawMinor, or the Grantex scope mpp:payment:max_txn_paise:<n> → rules.max_amount_paise (lowest wins)
 *   RAP quotedAmount ± tolerance        → rules.max_amount_paise at most quoted + tolerance; rules.min_amount_paise
 *   RAP maxDraws                        → rules.max_purchases
 *   RAP boundVerifiedNames              → rules.merchants
 *   RAP validFrom / validTill, or the pre-authorisation's expiry → starts_at / expires_at
 *
 * @param {object} o
 * @param {object} o.preAuthorization   P3P PreAuthorization, Mandate or MandateBalanceResult (needs amount)
 * @param {object} [o.rap]              RAPAutonomousRegistrationDetails, when the store registered intent constraints
 * @param {string[]} [o.grantScopes]    the verified Grantex grant's scopes
 * @param {string[]} o.items            what the customer approved buying
 * @param {string} o.instruction        the customer's words
 * @param {string} o.approved_by        your reference for the customer (not their phone number)
 */
export function mandateFromP3P({ preAuthorization, rap, grantScopes, items, instruction, approved_by, merchants = [], payees, agent, metadata = {} }) {
  if (!Array.isArray(items) || !items.length) throw new TypeError("items is required: P3P bounds the money, not what the customer asked for");
  if (!instruction || !approved_by) throw new TypeError("instruction and approved_by are required");
  if (/^\+?\d{10,13}$/.test(String(approved_by).replace(/\s/g, ""))) throw new TypeError("approved_by must be your reference for the customer, not their phone number");
  const p = preAuthorization || {}, amount = p.amount || {};
  if (amount.currency && amount.currency !== "INR") throw new TypeError("TheWavly mandates are in INR");
  const block = minor(amount.value, "preAuthorization.amount.value");
  const c = rap?.intentConstraints;
  if (rap && rap.operation && rap.operation !== "AUTONOMOUS_REGISTRATION") throw new TypeError("rap must be the AUTONOMOUS_REGISTRATION details, whose intentConstraints bound each draw");

  const caps = [minor(c?.maxPerDrawMinor, "rap.intentConstraints.maxPerDrawMinor"), scopeCap(grantScopes)].filter(Boolean);
  const total = [block, minor(c?.maxTotalMinor, "rap.intentConstraints.maxTotalMinor")].filter(Boolean);
  const budget = total.length ? Math.min(...total) : null;
  const quoted = minor(c?.quotedAmount, "rap.intentConstraints.quotedAmount"), tolerance = c?.tolerance === undefined || c?.tolerance === "" ? null : Number(c.tolerance);
  if (tolerance !== null && (!Number.isSafeInteger(tolerance) || tolerance < 0)) throw new TypeError("rap.intentConstraints.tolerance must be a whole number of paise");
  if (quoted) caps.push(quoted + (tolerance ?? 0));
  let max = caps.length ? Math.min(...caps) : budget;
  if (!max) throw new TypeError("No amount bound found: pass a pre-authorisation with an amount, RAP intent constraints or the grant's scopes");
  if (budget && max > budget) max = budget;
  const rules = { items: items.map(String), max_amount_paise: max, currency: "INR" };
  if (budget) rules.budget_paise = budget;
  if (quoted && tolerance !== null && quoted - tolerance > 0) {
    // A quoted range that sits wholly above the other caps allows no amount at all: refuse rather than invent one
    if (quoted - tolerance > max) throw new TypeError("The quoted amount less its tolerance is above the per-draw or total cap, so no amount satisfies both");
    rules.min_amount_paise = quoted - tolerance;
  }
  const hasDraws = c?.maxDraws !== undefined && c?.maxDraws !== null && c?.maxDraws !== "";
  if (hasDraws) { const draws = Number(c.maxDraws); if (!Number.isSafeInteger(draws) || draws < 1) throw new TypeError("rap.intentConstraints.maxDraws must be a whole number of at least 1"); rules.max_purchases = draws; }
  const names = [...new Set([...String(c?.boundVerifiedNames || "").split(",").map(s => s.trim()).filter(Boolean), ...merchants])];
  if (names.length) rules.merchants = names;
  if (payees?.length) rules.payees = payees;

  const starts = seconds(c?.validFrom);
  const ends = seconds(c?.validTill) ?? seconds(p.expiry_at ?? p.expires_at)
    ?? (p.validity_in_days && seconds(p.created_at) ? seconds(p.created_at) + Number(p.validity_in_days) * 86400 : null);
  const md = { p3p_payment_method: String(p.payment_method || ""), p3p_reference: String(p.payment_method_reference_id || p.mandate_id || ""),
    ...(rap ? { p3p_rap_intent: String(rap.intentId || ""), p3p_rap_draw_confirmation: String(c?.drawConfirmation || "") } : {}), ...metadata };
  return { instruction: String(instruction), approved_by: String(approved_by), rules,
    ...(starts ? { starts_at: starts } : {}), ...(ends ? { expires_at: ends } : {}), ...(agent ? { agent } : {}),
    metadata: Object.fromEntries(Object.entries(md).filter(([, v]) => v !== "").map(([k, v]) => [k, String(v).slice(0, 500)])) };
}

/** A P3P debit (the debit or getDebitStatus result) as the body for TheWavly's POST /v1/payments, source "pine_labs". */
export function paymentFromP3PDebit(debit, { payee, merchant, check } = {}) {
  if (String(debit?.status ?? "").toUpperCase() !== "SUCCESS") throw new TypeError("Only a SUCCESS debit is a payment");
  // p3pCheckout() redeems TheWavly's token under the merchant order reference, which P3P sends with the debit; report the
  // payment under the same reference so it matches the check. Pine Labs' own debit id is the fallback.
  const reference = String(debit?.merchant_order_reference || "").trim().slice(0, 120) || debitReference(debit), amount = debitAmount(debit);
  if (!reference || !amount) throw new TypeError("The debit has no reference or amount");
  if ((debit.amount?.currency ?? debit.payment_amount?.currency ?? "INR") !== "INR") throw new TypeError("TheWavly reconciles INR payments");
  const paid = seconds(debit.settled_at) ?? seconds(debit.created_at);
  return { payment_reference: reference, amount_paise: amount, currency: "INR", source: "pine_labs",
    ...(payee ? { payee } : {}), ...(merchant ? { merchant } : {}), ...(paid ? { paid_at: paid } : {}), ...(check ? { check } : {}) };
}
