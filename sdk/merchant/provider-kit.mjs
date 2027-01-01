// The test every payment provider adapter must pass before agentCheckout() may use it with real money.
//
// An adapter connects one provider to TheWavly's checkout (gateways.mjs has Razorpay's and Cashfree's). The ways it can go
// wrong are the same everywhere: charge twice after a lost answer, give an approval back while the order can still be paid,
// take another order for this one, or trust a forged webhook. Each is a case here. No network, no account, no money:
//
//   import { test } from "node:test";
//   import { providerCases } from "@thewavly/merchant/provider-kit";
//   for (const c of providerCases({ connect, provider, webhook })) test(c.name, c.run);
//
//   connect(fetch)   returns your adapter, using that fetch and test credentials
//   provider()       returns a fresh stand-in for the provider: { fetch, pay(order_id), fail(order_id) }. fetch answers your
//                    adapter's requests and keeps the orders it is sent; pay and fail mark one paid, or one attempt failed
//   webhook()        returns a failed-payment event as the provider signs it: { raw, proof: [...], reference }, where proof is
//                    what verifyWebhook takes after the body and reference is the provider's id of the order it is about
//   currency         a currency the adapter is set up for (INR when left out); customer, when your provider needs one
//
// An adapter has: name, currencies, createOrder, matchesOrder, findOrder, disposition, isPaid, reference, verifyWebhook,
// failedOrderId and, if it must refuse a checkout before the approval is used, validate.
import assert from "node:assert/strict";
import { CURRENCIES } from "./merchant.mjs";
import { agentCheckout, recoverCheckout, confirmUnpaidCheckout, CheckoutPendingError } from "./gateways.mjs";

const PARTS = ["createOrder", "matchesOrder", "findOrder", "disposition", "isPaid", "reference", "verifyWebhook", "failedOrderId"];
const HEADERS = { "wavly-agent": "kit-agent", "wavly-payment-token": "kit-token" };

// TheWavly, as far as a checkout can tell: one approval, used once by whoever holds its release key
function approval(currency) {
  const seen = { redeemed: 0, released: 0 }; let key = null;
  return { seen, currency, mode: "require",
    read: h => h["wavly-payment-token"] ? { agent: h["wavly-agent"], payment_token: h["wavly-payment-token"] } : null,
    check: async order => ({ accept: true, agent_order: !!order, reasons: [], agent: order && { handle: order.agent } }), refuse: () => false,
    redeem: async (_order, { releaseKey }) => {
      if (key && key !== releaseKey) throw Object.assign(new Error("already redeemed"), { status: 409, code: "already_redeemed" });
      if (!key) seen.redeemed++;
      key = releaseKey;
      return { check: "chk_kit", receipt: "kit-receipt", release_key: releaseKey };
    },
    release: async () => { seen.released++; return { status: "released" }; } };
}
function records() {
  const rows = new Map(), at = (g, id) => g + "\n" + id, copy = v => JSON.parse(JSON.stringify(v));
  return { get: (g, id) => rows.has(at(g, id)) ? copy(rows.get(at(g, id))) : null,
    insert: r => !rows.has(at(r.gateway, r.order_id)) && !!rows.set(at(r.gateway, r.order_id), copy(r)),
    transition: (from, r) => rows.get(at(r.gateway, r.order_id))?.state === from && !!rows.set(at(r.gateway, r.order_id), copy(r)) };
}

export function providerCases({ connect, provider, webhook, currency = "INR", customer, amount = 56149 }) {
  // One checkout with a stand-in provider whose line can be cut: "lost" (it got the order, we got no answer), "refused"
  // (wrong credentials) or "down" (it got nothing)
  const setup = () => {
    const line = { state: "ok", orders: 0 }, remote = provider();
    const gateway = connect(async (url, init = {}) => {
      const creates = (init.method || "GET").toUpperCase() === "POST";
      if (line.state === "refused") return new Response(JSON.stringify({ message: "Authentication failed" }), { status: 401 });
      if (line.state === "down") return new Response("", { status: 500 });
      if (creates) line.orders++;
      const answer = await remote.fetch(url, init);
      if (creates && line.state === "lost") throw new Error("The connection closed before the answer came");
      return answer;
    });
    const wavly = approval(currency), journal = records();
    const options = { wavly, gateway, journal, headers: HEADERS, amount_paise: amount, currency, order_id: "KIT-1001", customer };
    return { line, remote, gateway, wavly, journal, options };
  };
  const pending = e => e instanceof CheckoutPendingError || assert.fail("expected the order to be kept pending, got: " + e);

  return [
    ["has every part of an adapter, and says which currencies it charges in", async () => {
      const { gateway } = setup();
      assert.match(gateway.name, /^[a-z][a-z0-9_]{1,39}$/, "name is a short lower-case word");
      for (const p of PARTS) assert.equal(typeof gateway[p], "function", "the adapter needs " + p + "()");
      assert.ok(Array.isArray(gateway.currencies) && gateway.currencies.length && gateway.currencies.every(c => CURRENCIES.includes(c)), "currencies lists those TheWavly supports");
      assert.ok(gateway.currencies.includes(currency), "the adapter is set up for " + currency);
    }],
    ["creates one order, for the exact amount and currency, tagged with the check", async () => {
      const { gateway, journal, line, options, wavly } = setup(), r = await agentCheckout(options), attempt = journal.get(gateway.name, options.order_id);
      assert.equal(r.accepted, true); assert.equal(line.orders, 1); assert.deepEqual(wavly.seen, { redeemed: 1, released: 0 });
      assert.ok(gateway.reference(r.gateway_order), "the order has the provider's reference");
      const found = await gateway.findOrder(attempt);
      assert.equal(gateway.matchesOrder(found, attempt), true, "the order found again is this checkout's");
      const other = { amount_paise: amount + 1 }, otherCurrency = { currency: CURRENCIES.find(c => c !== currency) };
      for (const change of [other, { amount_paise: amount - 1 }, otherCurrency, { order_id: "KIT-1002" }, { wavly: { ...attempt.wavly, check: "chk_other" } }])
        assert.ok(!gateway.matchesOrder(found, { ...attempt, ...change }), "an order is not this checkout's when it differs in " + Object.keys(change)[0]);
    }],
    ["charges an order from a person without using an approval", async () => {
      const { line, options, wavly } = setup(), r = await agentCheckout({ ...options, headers: {} });
      assert.equal(r.agent_order, false); assert.ok(r.gateway_order); assert.equal(line.orders, 1); assert.deepEqual(wavly.seen, { redeemed: 0, released: 0 });
    }],
    ["refuses a currency it is not set up for, before the approval is used", async () => {
      const { gateway, line, options, wavly } = setup();
      for (const c of [...CURRENCIES, "JPY"].filter(c => !gateway.currencies.includes(c))) await assert.rejects(agentCheckout({ ...options, currency: c }), /not set up to charge in/);
      assert.equal(line.orders, 0); assert.equal(wavly.seen.redeemed, 0);
    }],
    ["keeps the approval when an answer is lost, finds the order again and never creates a second", async () => {
      const { line, options, wavly } = setup();
      line.state = "lost"; await assert.rejects(agentCheckout(options), pending);
      assert.equal(wavly.seen.released, 0, "the order may exist, so the approval stays used");
      line.state = "ok";
      assert.equal((await recoverCheckout(options)).state, "created");
      const again = await agentCheckout(options);
      assert.ok(again.gateway_order); assert.equal(line.orders, 1, "one order, however often checkout is repeated"); assert.equal(wavly.seen.redeemed, 1);
    }],
    ["gives the approval back when the provider refuses the store's credentials", async () => {
      const { line, options, wavly } = setup();
      line.state = "refused"; await assert.rejects(agentCheckout(options), e => e.status === 401 || assert.fail("throw GatewayError with the provider's status, got: " + e));
      assert.deepEqual(wavly.seen, { redeemed: 1, released: 1 });
    }],
    ["keeps the approval when the provider is down, and does not take silence for an answer", async () => {
      const { gateway, journal, line, options, wavly } = setup();
      line.state = "down"; await assert.rejects(agentCheckout(options), pending);
      await assert.rejects(Promise.resolve().then(() => gateway.findOrder(journal.get(gateway.name, options.order_id))), undefined, "a failed look-up is an error, never \"no such order\"");
      await assert.rejects(recoverCheckout(options), pending);
      line.state = "ok";
      assert.equal(await gateway.findOrder(journal.get(gateway.name, options.order_id)), null, "an order the provider does not have is null");
      assert.equal((await recoverCheckout(options)).state, "pending"); assert.equal(wavly.seen.released, 0);
    }],
    ["knows a paid order, and never gives its approval back", async () => {
      const { options, remote, wavly } = setup();
      await agentCheckout(options); await remote.pay(options.order_id);
      await assert.rejects(confirmUnpaidCheckout({ ...options, evidence_reference: "kit-closure" }));
      assert.equal((await recoverCheckout(options)).state, "paid"); assert.equal(wavly.seen.released, 0);
    }],
    ["keeps the approval after one failed attempt, because the order can still be paid", async () => {
      const { options, remote, wavly } = setup();
      await agentCheckout(options); await remote.fail(options.order_id);
      const { state } = await recoverCheckout(options);
      assert.ok(["created", "pending", "closure_review"].includes(state), "not " + state); assert.equal(wavly.seen.released, 0);
      await remote.pay(options.order_id); assert.equal((await recoverCheckout(options)).state, "paid", "a later attempt can succeed");
    }],
    ["accepts a webhook only as the provider signed it, and names the order a failure is about", async () => {
      const { gateway } = setup(), { raw, proof, reference } = await webhook();
      assert.equal(gateway.verifyWebhook(raw, ...proof), true);
      assert.ok(!gateway.verifyWebhook(raw + " ", ...proof), "a changed body");
      proof.forEach((_, i) => { for (const bad of ["0".repeat(String(proof[i]).length), "", undefined]) assert.ok(!gateway.verifyWebhook(raw, ...proof.with(i, bad)), "a wrong or missing signature value"); });
      assert.equal(gateway.failedOrderId(JSON.parse(raw)), reference);
      for (const event of [{}, null, { event: "something.else" }]) assert.equal(gateway.failedOrderId(event), null, "any other event is about no failed order");
    }],
  ].map(([name, run]) => ({ name, run }));
}
