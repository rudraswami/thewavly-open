# TheWavly Python SDK

Check an AI agent's purchase against what the user approved, before it pays. Python 3.9 or newer, no dependencies for the API. Verifying signed tokens offline needs the optional `cryptography` extra. Use secret keys only on servers.

## Install

```bash
pip install thewavly
# Optional: verify signed records offline
pip install 'thewavly[verify]'
```

```python
import os
from thewavly import Wavly, WavlyError

wavly = Wavly(os.environ["WAVLY_API_KEY"])

# When the user approves
mandate = wavly.mandates.create({
    "instruction": "Buy a desk chair from Oak and Pine for up to $200",
    "approved_by": "user_7f3",
    "agent": "shopbot-v2",
    "rules": {"items": ["Desk chair"], "merchants": ["Oak and Pine"], "currency": "USD", "max_amount_paise": 20000},
})

# Just before paying
check = wavly.checks.create(
    {"mandate": mandate["id"], "purchase": {"item": "Desk chair", "merchant": "Oak and Pine", "currency": "USD", "amount_paise": 18900}},
    idempotency_key="order-1042",
)
if check["decision"] == "proceed":
    # pay, or hand check["payment_token"]["token"] to the payment provider, then
    wavly.checks.report_outcome(check["id"], {"status": "paid", "payment_reference": "order-1042"})
elif check["decision"] == "ask":
    # Send the approval URL to the user if supplied, then wait for the webhook or poll.
    answered = wavly.checks.wait_for_approval(check["id"])
# on "stop", do not pay
```

Amounts are in the currency's smallest unit: `amount_paise` is cents for USD and EUR, and paise for INR. Always send `currency`; without it, amounts are in rupees. For UPI, leave `currency` out and name the seller's UPI address: `"payees": ["shop@okhdfc"]` in the rules and `"payee"` in the purchase. TheWavly supports INR, USD, EUR, GBP, AUD, CAD, SGD and AED, and never converts.

For a cart, send every line in `items`, in place of `item`. One line the user did not approve stops the whole cart.

POST requests carry an Idempotency-Key, generated unless you pass one. Automatic retries of a single request reuse that key. For supported idempotent operations, retry the original key and unchanged body; a timeout or 5xx can leave the outcome unknown. Reconcile an uncertain payment attempt with the payment provider before creating another charge. See [API errors](https://thewavly.com/docs/api#errors). Errors raise `WavlyError` with `status`, `code` and `field`.

## Guard an order or payment function with `thewavly.guard`

An agent that has been told to check can skip the check. Guard the function your payment tool runs instead:

```python
from thewavly.guard import guard

@tool                                  # LangChain; or @function_tool (OpenAI Agents SDK), or none
@guard(wavly, mandate=os.environ["WAVLY_MANDATE"], purchase=cart_purchase,
       reference=lambda order, *a, **k: order["order_id"])
def place_order(cart_id: str) -> dict:
    """Place the order for a cart and pay for it."""
    return shop.place_order(cart_id)
```

The decorator protects calls through the wrapped function. It preserves the signature, type hints and docstring for tool frameworks. Keep the mandate in your own configuration and give the agent only the guarded tool.

### What happens in enforce mode

Guard calls `cart_purchase(cart_id)` and sends a detached snapshot of the normalized purchase to TheWavly. On **ask**, the tool returns `ordered=False` with an approval link when available. Retry the same purchase after approval. A **stop**, an unreadable purchase or a check outage blocks the call.

**While Guard creates a check**, another call to the same decorated function for the same normalized purchase returns `stop` immediately, without a check ID or link. Wait for the first result. Only the first caller can use its `proceed` check. Other purchases run independently. The reservation ends when creation finishes, even on error, before checkout.

For `ask`, Guard remembers the check ID, never the link. Keep the original link if supplied. With a restricted key, the platform omits the link from the create response and attempts delivery in `data.url` to matching `approval.requested` webhook subscribers. A pending retry can only show a link if the retrieval response includes one. A retrieval outage leaves the ask available for retry. Guard learns of denial or expiry on retry and has no background cleanup.

The Python SDK reuses the same idempotency key for automatic retries of a single create request. A retry can recover the original response after a transient failure. If the server creates the check but no successful response reaches Guard after any configured retries, Guard cannot recover the link or release an unknown hold. Check the server's records before calling Guard again. A new call can create a separate check while the original request or hold is still active.

**Through one decorated function, at most one overlapping retry can use a given approval.** This applies to threads and async tasks. A retry that finds the approval already claimed or replaced returns `stop` without cancelling the hold or clearing a newer ask. Separate wrappers, processes and restarts do not share this in-memory state. A later call can start a new check even while the first order is executing. The merchant must enforce idempotency atomically at checkout to prevent duplicate orders or charges.

After **proceed** or an approved retry, Guard prepares any checkout headers and reads the purchase again immediately before calling the function. The two snapshots must match. Guard checks the last response from `checks.create` or `checks.retrieve` for a check ID, a non-watch check with status `held` and a finite `hold_expires_at` later than the local clock in Unix seconds. It does not fetch the check again to revalidate its status with the server.

**Outcome reporting and cancellation are best effort.** If the final check fails, Guard returns `ordered=False` and attempts cancellation when the last response indicates a held check. If the function runs, Guard attempts to report `paid` on return or `failed` on an exception. A reporting failure can leave the outcome unrecorded or the hold active until expiry.

**Make the purchase callback read-only and safe to repeat.** Read the current cart from your own system each time. Keep cart mutations, reservations, orders and charges out of this callback. Use a synchronous reader for a synchronous tool. An async tool can use either a synchronous or an awaitable reader. Watch mode reads once and skips the final comparison.

Return a JSON-compatible dictionary with `amount_paise` and `item`, or `items` for a cart: a list of `{"item", "item_id", "quantity"}`. If any line cannot be read, the order is not placed. Include every relevant field, such as `currency`, `item_id`, `quantity`, `merchant`, `payee`, `deliver_to`, the order `reference` and individual `terms` such as `{"refundable": true}`. Guard compares all returned fields after normalization, ignoring dictionary key order. Omitted details and tool arguments outside that purchase are invisible to the comparison. The decorator's `reference` callback supplies the payment reference after success.

**Checkout still needs a merchant-side check.** The two reads cannot detect a change that is reversed between them or prevent a change after the final read. Have the merchant verify the approved details or enforce a matching cart version in the same atomic operation that places the order or charges the customer.

Working examples are in `examples/frameworks`.

Inside a guarded function, `thewavly.guard.checkout_headers()` returns the `Wavly-Agent` and `Wavly-Payment-Token` headers for a store that takes TheWavly. It needs a client created with `agent=`. `current_check()` returns the check that allowed the call.

## Watch mode, for a pilot

Use `@guard(..., mode="watch")` to observe a guarded function without blocking it or requesting approval. The SDK attempts to record watch-only checks and outcomes. If the service is unavailable, the guarded function still runs.

```python
wavly = Wavly(os.environ["WAVLY_API_KEY"], mode="watch")
check = wavly.checks.create({"mandate": mandate["id"], "purchase": purchase})   # pay as you do today
wavly.checks.report_outcome(check["id"], {"status": "paid", "payment_reference": order["id"]})
report = wavly.reports.checks(check_mode="watch")                                 # what it would have asked about or stopped
```

See [Watch mode in 10 minutes](https://thewavly.com/docs/guides/watch-mode).

## Disputes, agents and personal data

```python
d = wavly.disputes.create({"check": check["id"], "reason": "not_as_ordered", "description": "Arrived torn"})
print(d["suggestion"]["finding"], d["suggestion"]["explanation"])
wavly.disputes.add_evidence(d["id"], {"party": "merchant", "kind": "delivery_record", "text": "Courier photo"})
# An admin or owner records the finding in the dispute desk. A different person decides an appeal.
reviewed = wavly.disputes.retrieve(d["id"])
if reviewed["finding"]:
    print(reviewed["finding"]["finding"])

wavly.agents.score("shopbot-v2")                    # score, confidence and the track record behind it
wavly.end_users.erase({"approved_by": "user_7f3"})  # revokes and removes the person's personal data
```

## A registered agent, at checkout

Register your agent in TheWavly's [public registry](https://thewavly.com/agents) and add its public key. Then pass its identity to the client. Every check is then signed with its key, which needs `cryptography`, and counts toward its public record.

```python
wavly = Wavly(os.environ["WAVLY_API_KEY"], agent={"id": "acme-travelbot", "private_key": jwk})
check = wavly.checks.create({"mandate": mandate_id, "purchase": purchase})   # signed
if check["decision"] == "proceed" and Wavly.merchant_info(store_url):
    headers = Wavly.checkout_headers(check, "acme-travelbot")   # Wavly-Agent and Wavly-Payment-Token
```

A store that takes TheWavly publishes `/.well-known/wavly-merchant.json`. Before it charges, it calls `Wavly.verify_order(agent, payment_token)` and then `Wavly.redeem_payment_token(...)`. `wavly.registry` registers agents, proves their website and manages their keys. `thewavly.sign_check` and `thewavly.key_id` are there if you sign checks yourself.

## Signed checks and reconciliation

```python
wavly.agents.add_key("shopbot-v2", {"jwk": public_jwk})          # once; the private key stays with the agent
purchase = {"item": "Desk chair", "merchant": "Oak and Pine", "currency": "USD", "amount_paise": 18900}
check = wavly.checks.create({"mandate": mandate["id"], "purchase": purchase,
                             "agent_signature": Wavly.sign_check(private_jwk, mandate["id"], purchase)})

wavly.payments.record({"payment_reference": "order-1042", "amount_paise": 18900, "currency": "USD", "source": "stripe"})
```

## Verifying and payment providers

```python
event = Wavly.verify_webhook(raw_body, headers["Wavly-Signature"], os.environ["WAVLY_WEBHOOK_SECRET"])
payload = Wavly.verify_token(check["receipt"], jwks)   # jwks from /v1/orgs/<org>/jwks

# At the payment provider, with no API key: the token is the permission
Wavly.inspect_payment_token(token)
Wavly.redeem_payment_token(token, 18900, currency="USD", payment_reference="order-1042")
```

Tests: `python -m unittest discover -s tests`. Set `WAVLY_TEST_BASE_URL` and `WAVLY_TEST_KEY` to run the end-to-end test against a live TheWavly deployment.
