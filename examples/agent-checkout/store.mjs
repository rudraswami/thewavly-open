// A small store that takes orders from AI agents through TheWavly. One checkout endpoint:
//   GET  /.well-known/wavly-merchant.json   tells agents the store takes TheWavly payment tokens
//   GET  /products                          the catalogue, with the store's UPI payee
//   POST /checkout { product, quantity }    unverified agent orders are refused in require mode
// Orders without either Wavly header go through as independent human orders.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { wavlyMerchant, WavlyMerchantError } from "../../sdk/merchant/merchant.mjs";

export const PRODUCTS = [{ id: "dosa-kit", name: "Masala dosa kit", price_paise: 56100 }, { id: "filter-coffee", name: "Filter coffee, 500 g", price_paise: 42000 }];
export const PAYEE = "demokitchen@okhdfc";

export function createStore({ wavlyBaseUrl, mode = "require", allowTest = true, fetch } = {}) {
  const wavly = wavlyMerchant({ baseUrl: wavlyBaseUrl, payees: [PAYEE], merchant: "Demo Kitchen", mode, allowTest, ...(fetch ? { fetch } : {}) });
  const orders = [];
  // One demo instance only. Keep completed and uncertain checkouts for its lifetime.
  // V1 identifies a payment by its opaque token. It cannot bind the first submission to a SKU.
  const attempts = new Map();
  function checkout(order, product, quantity, total) {
    const key = order?.payment_token && createHash("sha256").update(order.payment_token).digest("hex");
    const fingerprint = JSON.stringify([order?.agent, product, quantity, total]);
    let attempt = key && attempts.get(key);
    if (attempt && attempt.fingerprint !== fingerprint) return [409, { error: "checkout_conflict" }];
    if (!attempt) {
      attempt = { id: "ord_" + randomUUID(), fingerprint };
      if (key) attempts.set(key, attempt);
    }
    // Publish one shared result before verification starts. A caller disconnecting cannot cancel it.
    if (attempt.result) return attempt.result;
    attempt.result = Promise.resolve().then(async () => {
      const { id } = attempt;
      const recovering = !!attempt.answer;
      let answer = attempt.answer;
      if (!recovering) {
        try { answer = await wavly.check(order, { amount_paise: total }); }
        catch {
          if (key) attempts.delete(key);
          return [503, { error: "verification_unavailable" }];
        }
      }
      if (wavly.refuse(answer)) {
        if (key) attempts.delete(key); // No redemption attempted. A corrected request can try again.
        return [403, { error: "agent_order_refused", reasons: answer.reasons }];
      }
      let paid;
      if (order && answer.accept) {
        // After dispatch, verification alone would reject an already redeemed token. Retry only
        // this reference through the same SDK instance, which retains the token's release key.
        attempt.answer = answer;
        try {
          paid = await wavly.redeem(order, { amount_paise: total, payment_reference: id });
        } catch (e) {
          // An explicit refusal of the first request is terminal. A later error cannot
          // establish whether an earlier request committed.
          if (!recovering && e instanceof WavlyMerchantError && e.code && e.code !== "redemption_unbound" &&
              [401, 403, 409, 410, 422].includes(e.status)) return [403, { error: "agent_order_refused" }];
        }
        if (paid?.status !== "paid" || paid.release_key_bound !== true || !paid.check ||
            paid.check !== answer.payment?.check || paid.payment_reference !== id || paid.amount_paise !== total) {
          attempt.result = null; // Keep ownership and allow a matching retry to reconcile.
          return [503, { error: "checkout_pending", id }];
        }
      }
      const placed = { id, product, quantity, total_paise: total, agent: answer.agent?.handle || null,
        wavly_check: paid?.check ?? null, approval_proof: paid?.verify_url || null, verified: !!paid };
      orders.push(placed); // Simulated placement only. No provider debit.
      return [200, placed];
    });
    return attempt.result;
  }
  const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://store").pathname;
      if (req.method === "GET" && path === "/.well-known/wavly-merchant.json") return send(res, 200, wavly.discovery());
      if (req.method === "GET" && path === "/products") return send(res, 200, { merchant: "Demo Kitchen", payee: PAYEE, products: PRODUCTS });
      if (req.method !== "POST" || path !== "/checkout") return send(res, 404, { error: "not found" });
      let raw = ""; for await (const c of req) raw += c;
      const { product, quantity = 1 } = JSON.parse(raw || "{}");
      const p = PRODUCTS.find(x => x.id === product);
      if (!p || !Number.isInteger(quantity) || quantity < 1 || quantity > 10) return send(res, 422, { error: "unknown product or quantity" });
      return send(res, ...await checkout(wavly.read(req.headers), product, quantity, p.price_paise * quantity));
    } catch { return send(res, 500, { error: "checkout_failed" }); }
  });
  return { server, orders };
}
