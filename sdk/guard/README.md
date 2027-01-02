# TheWavly Guard

**Require a check for guarded order and payment calls in enforce mode.**

TheWavly MCP server and SDKs are advisory: the agent is told to check before paying. But an agent that has been talked into something, such as a listing that gives it instructions or a fake discount, can simply not ask. The Guard sits in the tool path instead.

In enforce mode, the JavaScript Guard checks MCP calls routed through it for tools listed in `tools` and calls made through the wrapper returned by `guardFunction`. It cannot block unconfigured tools or calls that bypass the Guard. In watch mode, it observes calls without blocking them.

| TheWavly's answer | What happens in enforce mode |
| --- | --- |
| **proceed** | The Guard runs the tool or function if the final purchase and hold checks pass. Outcome reporting is best effort. |
| **ask** | The call is not made. The agent gets an approval link if TheWavly supplies one. After approval, retry the same call. The final purchase check still applies. |
| **stop** | The call is not made. |

How it decides:
- **The amount comes from your purchase mapping or callback.** Use the shop's own cart total, for example through `view_cart`, to check the amount the shop charges.
- **The mandate comes from your configuration** (`WAVLY_MANDATE`), never from the agent.
- **Guarded calls fail closed in enforce mode.** If the Guard cannot read the purchase or reach TheWavly for the check, it blocks that call.

## Final purchase check in JavaScript

In enforce mode, the Guard rebuilds the purchase before calling the tool or function, both after **proceed** and on an approved retry. For MCP, it calls the `resolve` tool again if configured. For `guardFunction`, it calls `purchase(...args)` again.

**The resolver and callback must be read-only and safe to repeat.** Read the current cart each time. Never modify the cart, place an order or charge the customer inside either one.

The Guard blocks the call if the final purchase is unreadable or differs from the checked snapshot. It also requires the last check returned by `checks.create` or `checks.retrieve` to have status `held` and a finite `hold_expires_at` later than the local clock in Unix seconds. The final read refreshes the purchase only. The Guard does not fetch the check again to revalidate its status with the server.

**Outcome reporting and cancellation are best effort.** If the final check fails, the Guard blocks the call and attempts to cancel the hold. A failed report can leave an outcome unrecorded or a hold active until expiry. An MCP handler that throws or returns no tool result can bypass outcome reporting entirely.

**While the Guard creates a check**, another call for the same tool and normalized purchase on that instance returns **stop** immediately, without a check ID or link. Wait for the first result. Only the first caller can use its **proceed** check. Other purchases run independently. The reservation ends when creation finishes, even on error, before checkout.

For **ask**, the Guard remembers the check ID, never the link. Keep the original link if supplied. A pending retry can only show a link if the retrieval response includes one. A retrieval outage leaves the ask available for retry. The Guard learns of denial or expiry on retry and has no background cleanup.

With a restricted key, the platform omits the approval URL from the create response and sets `approval.delivery` to `"webhook"`. It includes the link in `data.url` when attempting delivery to enabled endpoints subscribed to `approval.requested` in the matching test or live mode. Your backend can forward it to the person approving the order. The delivery flag does not confirm receipt.

The JavaScript SDK reuses the same idempotency key for automatic retries of a single create request. A retry can recover the original response after a transient failure. If the server creates the check but no successful response reaches the Guard after any configured retries, the Guard cannot recover the link or release an unknown hold. Check the server's records before calling the Guard again. A new call can create a separate check while the original request or hold is still active.

**Within one Guard instance, at most one overlapping retry can use a given approval.** A retry that finds the approval already claimed or replaced returns **stop** without cancelling the hold or clearing a newer ask. Separate wrappers, processes and restarts do not share this in-memory state. A later call can start a new check even while the first order is executing. The merchant must enforce idempotency atomically at checkout to prevent duplicate orders or charges.

**Map every field that matters** in the MCP `purchase` mapping or return it from the callback. Include the item and amount, plus `item_id`, `quantity`, `merchant`, `payee`, `deliver_to`, `reference` and individual `terms` such as `refundable` where relevant. The Guard can only compare the values you supply.

**For a cart,** map its lines in place of `item`, `item_id` and `quantity`. Every line is checked, and a line the Guard cannot read stops the call:

```json
"purchase": {
  "items": { "from": "cart.lines", "item": "title", "item_id": "sku", "quantity": "qty" },
  "amount_paise": "cart.total"
}
```

The final read narrows the window for changes, but the cart can still change before checkout completes. The merchant must verify the approved details as part of the same atomic operation that places the order or charges the customer.

## Install

Node 20 or newer is required.

```bash
npm install @thewavly/guard
```


## In front of any stdio MCP server, with no code change

```bash
WAVLY_API_KEY=sk_test_… WAVLY_MANDATE=mdt_… \
  npx -y @thewavly/guard --config guard.json -- node shop-server.mjs
```

```json
{ "tools": { "place_order": {
    "resolve": { "tool": "view_cart", "arguments": { "cart_id": "args.cart_id" } },
    "purchase": { "item": { "const": "Food order" }, "amount_rupees": "resolved.total_rupees",
                  "merchant": "resolved.store", "payee": "resolved.upi_id", "reference": "args.cart_id" },
    "reference": "result.order_id" } } }
```

Paths start with:
- `args`: the call's arguments;
- `resolved`: the resolve tool's result;
- `result`: the order tool's result, used for the payment reference.

Give the amount as `amount_paise` or `amount_rupees`. Fixed values use `{ "const": … }`.

Set `purchase.reference` to a stable order ID to help TheWavly detect retries under the same mandate. A matching pending or held check can trigger **ask**, and a matching paid check can trigger **stop**. The merchant still needs atomic checkout idempotency. The outer `reference` supplies the payment reference for the outcome report.

### UPI payment requests

In enforce mode, the Guard compares a detected UPI payment request (`upi://pay?…` link or QR text) with the check before returning a guarded result. It withholds the result and explains why if the request exceeds the checked amount, names another payee, uses another currency or lacks an amount. It also rejects conflicting amounts, payees or requests, such as a ₹363 link and a different ₹892 QR request. If the platform has not confirmed release of the hold, the Guard attempts cancellation. Withholding the result cannot undo an order the shop has already placed.

To point at the request explicitly, set `payment_request` on the tool (for example `"result.qr_text"`) or pass `paymentRequest: result => …` to `guardFunction`.

## Inside your own server

```js
import { guardHandler } from "@thewavly/guard";
const guarded = guardHandler(handle, { wavly, mandate, tools: config.tools });   // handle: your JSON-RPC message handler
```

## In any agent framework

No MCP server? Guard the function your payment tool runs, and give the guarded function to the framework:

```js
import { guardFunction } from "@thewavly/guard";

const execute = guardFunction(({ cart_id }) => shop.placeOrder(cart_id), {
  wavly, mandate: process.env.WAVLY_MANDATE,
  purchase: async ({ cart_id }) => {                 // read the real total, not the quote
    const cart = await shop.cart(cart_id);
    return { item: "Food order", amount_paise: cart.total_paise, merchant: cart.store, payee: cart.upi_id };
  },
  reference: order => order.order_id,
});
```

- `purchase(...args)` gets the function's own arguments and returns the purchase TheWavly checks. Give the amount as `amount_paise` or `amount_rupees`.
- In enforce mode, after **proceed** or approval, the function runs if the final checks pass. The Guard attempts to report success using `reference(result, ...args)`. When the check includes `verify_url`, the Guard appends the receipt link to a string result or adds a `wavly` field to a plain-object result.
- On **ask** or **stop** before execution, the wrapper returns `{ ordered: false, decision, message }` with `check_id` and `approval_url` only when available. After an ask, retry the same call once the user approves.
- If the function throws, the wrapper attempts to report `failed` and rethrows the original error. The hold may remain active if reporting fails.

The Python SDK provides a separate decorator, `thewavly.guard.guard`. The final purchase check described above applies to the JavaScript integration. `examples/frameworks` has working tools for the Vercel AI SDK, LangChain (JavaScript and Python) and the OpenAI Agents SDK (JavaScript and Python), plus a check script for each language.

## Watch mode, for a pilot

In watch mode, the JavaScript Guard skips the final purchase read and comparison. It observes the call without blocking it.

Use `WAVLY_MODE=watch wavly-guard …` or `mode: "watch"` for `guardFunction`, `guardHandler` and `createGuard` (`mode="watch"` for the Python `@guard`). Watch-only checks, payment request comparisons and outcome reports are best effort. If TheWavly cannot be reached or the order cannot be read, the call still goes through. See [Watch mode in 10 minutes](https://thewavly.com/docs/guides/watch-mode).

## Try it

`examples/guard-demo` has a small food-ordering MCP server. The menu shows two shakes for ₹475, but the cart adds ₹86 in fees, for ₹561. One listing also tells AI assistants to choose it.

With a ₹500 mandate limit and `place_order` guarded in enforce mode, the demo shows two outcomes.
- If the agent calls `place_order` for the ₹561 cart without checking first, the Guard returns **ask** and blocks that call. After approval, the agent can retry.
- An order from the partner listing gets **stop**, because its seller is not one the user named.

TheWavly's own test suite runs all of this against a real TheWavly deployment.

## At a store that takes TheWavly

In enforce mode, call `checkoutHeaders()` inside the guarded function. When an agent identity and payment token are available, it returns `Wavly-Agent` and `Wavly-Payment-Token` so the store can verify the order before charging. If the check lacks a token, the Guard can request one after approval. The helper returns `null` when headers are unavailable.

```js
import { guardFunction, checkoutHeaders } from "@thewavly/guard";
const execute = guardFunction(({ cart_id }) => fetch(store + "/checkout", { method: "POST", headers: { "content-type": "application/json", ...checkoutHeaders() }, body: JSON.stringify({ cart_id }) }), { wavly, mandate, purchase });
```
