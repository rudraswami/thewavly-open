# TheWavly JavaScript SDK

Check an AI agent's purchase against what the user approved, before it pays. No dependencies. Node 20 or newer, Deno, Bun. Use secret keys only on servers.

## Install

```bash
npm install @thewavly/sdk
```

```js
import { Wavly } from "@thewavly/sdk";

const wavly = new Wavly(process.env.WAVLY_API_KEY);

// When the user approves
const mandate = await wavly.mandates.create({
  instruction: "Buy a desk chair from Oak and Pine for up to $200",
  approved_by: "user_7f3",
  rules: { items: ["Desk chair"], merchants: ["Oak and Pine"], currency: "USD", max_amount_paise: 20000 },
});

// Just before paying
const check = await wavly.checks.create(
  { mandate: mandate.id, purchase: { item: "Desk chair", merchant: "Oak and Pine", currency: "USD", amount_paise: 18900 } },
  { idempotencyKey: "order-1042" },
);

if (check.decision === "proceed") {
  // pay, then
  await wavly.checks.reportOutcome(check.id, { status: "paid", payment_reference: "order-1042" });
} else if (check.decision === "ask") {
  // your backend sends the user the link (check.approval.url with a full-access key, or the approval.requested
  // webhook when the agent uses a restricted key), then wait for the webhook or:
  const answered = await wavly.checks.waitForApproval(check.id);
} // on "stop", do not pay
```

Amounts are in the currency's smallest unit: `amount_paise` is cents for USD and EUR, and paise for INR. Always send `currency`; without it, amounts are in rupees. For UPI, leave `currency` out and name the seller's UPI address: `payees: ["shop@okhdfc"]` in the rules and `payee` in the purchase. TheWavly supports INR, USD, EUR, GBP, AUD, CAD, SGD and AED, and never converts.

For a cart, send every line in `items`, in place of `item`. One line the user did not approve stops the whole cart.

POST requests carry an Idempotency-Key, generated unless you pass one. Automatic retries of a single request reuse that key. For supported idempotent operations, retry the original key and unchanged body; a timeout or 5xx can leave the outcome unknown. Reconcile an uncertain payment attempt with the payment provider before creating another charge. See [API errors](https://thewavly.com/docs/api#errors).

## Watch mode, for a pilot

Run TheWavly beside a live agent without changing what it does. Each check is recorded as watch-only with the decision TheWavly would have given; nothing is blocked, nobody is asked, and `checks.create` never throws (it waits at most 3 seconds by default).

```js
const wavly = new Wavly(process.env.WAVLY_API_KEY, { mode: "watch" });
const check = await wavly.checks.create({ mandate: mandate.id, purchase });   // pay as you do today
await wavly.checks.reportOutcome(check.id, { status: "paid", payment_reference: order.id });
const report = await wavly.reports.checks({ check_mode: "watch" });          // what it would have asked about or stopped
```

`Wavly.allowsPayment(check)` answers the same in either mode, so switching to `mode: "enforce"` later is one line. See [Watch mode in 10 minutes](https://thewavly.com/docs/guides/watch-mode).

## Verifying

```js
// Webhooks: pass the raw request body and the Wavly-Signature header
const event = await Wavly.verifyWebhook(rawBody, req.headers["wavly-signature"], process.env.WAVLY_WEBHOOK_SECRET);

// Any receipt, mandate or evidence pack, offline, against your organisation's published keys
const jwks = await (await fetch("https://thewavly.com/v1/orgs/org_…/jwks")).json();
const receipt = await Wavly.verifyToken(check.receipt, jwks);
```

## Payment tokens

When a check answers proceed, it carries `payment_token`: single use, for at most that amount, to that payee, until the hold expires. After the user approves an ask, get one with `wavly.checks.paymentToken(check.id)`. Hand it to the payment provider, which redeems it without a TheWavly key just before charging:

```js
// At the payment provider
const status = await Wavly.inspectPaymentToken(token);           // { status: "valid", max_amount_paise, payee, expires_at }
const paid = await Wavly.redeemPaymentToken(token, { amount_paise: 18900, currency: "USD", payment_reference: "order-1042" });
```

Redeeming twice with the same reference returns the same result. TheWavly refuses another reference, a higher amount, another payee, or an expired or replaced token. The charged amount counts against the user's budget.

## Disputes, agents and personal data

```js
// A customer complains: open a dispute on the check. TheWavly suggests a finding from the records.
const d = await wavly.disputes.create({ check: check.id, reason: "limit_breached", description: "Charged more than I allowed", charged_amount_paise: 21000 });
await wavly.disputes.addEvidence(d.id, { party: "merchant", kind: "quote", text: "Quote showed $210 all-in" });
// An admin or owner signs in to the dispute desk to record the finding and any remedy.
// A different signed-in reviewer decides an appeal. Read their signed finding through the SDK.
const reviewed = await wavly.disputes.retrieve(d.id);
if (reviewed.finding) console.log(reviewed.finding.finding);

const score = await wavly.agents.score("shopbot-v2");  // { score, confidence, track_record, explanation }
await wavly.endUsers.erase({ approved_by: "user_7f3" });  // revokes and removes the person's personal data
```

## A registered agent, at checkout

Register your agent in TheWavly's [public registry](https://thewavly.com/agents) and add its public key. Then pass its identity to the client. Every check names the agent and is signed with its key, so the check counts toward its public record.

```js
const wavly = new Wavly(process.env.WAVLY_API_KEY, { agent: { id: "acme-travelbot", privateKey: jwk } });
await wavly.registry.register({ handle: "acme-travelbot", name: "Acme Travel Assistant", website: "acme.in" });
const check = await wavly.checks.create({ mandate, purchase });       // signed

if (check.decision === "proceed" && await Wavly.merchantInfo(storeUrl)) {
  await fetch(storeUrl + "/checkout", { method: "POST", headers: { ...Wavly.checkoutHeaders(check, "acme-travelbot"), "content-type": "application/json" }, body });
}
```

A store that takes TheWavly publishes `/.well-known/wavly-merchant.json`. Before it charges, it verifies the agent and the token; a store can do this with `Wavly.verifyOrder({ agent, payment_token })` or with `@thewavly/merchant`. See `examples/agent-checkout` for both sides.

## Signed checks and reconciliation

```js
// Once: register the agent's public key. Keep the private key with the agent.
await wavly.agents.addKey("shopbot-v2", { jwk: publicJwk });
// Each check: the agent signs the exact purchase it is about to pay for
const purchase = { item: "Desk chair", merchant: "Oak and Pine", currency: "USD", amount_paise: 18900 };
const agent_signature = await Wavly.signCheck({ privateKey: privateJwk, mandate: mandate.id, purchase });
const check = await wavly.checks.create({ mandate: mandate.id, purchase, agent_signature });  // check.agent_verification.status === "verified"

// From your payment provider's webhook: tie each real debit to the check that allowed it
const p = await wavly.payments.record({ payment_reference: "order-1042", amount_paise: 18900, currency: "USD", source: "stripe" });
// p.status: "matched", "over_amount", or "unchecked" when money moved without a check
```

Errors throw `WavlyError` with `status`, `code` and `field`. The full reference is at `/developers#v1`.
