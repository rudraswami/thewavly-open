# TheWavly Java SDK

Check an AI agent's purchase against what the user approved, before it pays. Java 11 or newer, no dependencies.

## Install from the SDK bundle

Download the Apache-2.0 SDK bundle into your application directory and extract it:

```bash
curl -fL https://thewavly.com/sdk/thewavly-open.tar.gz -o thewavly-open.tar.gz
tar -xzf thewavly-open.tar.gz
```

Compile the dependency-free client with JDK 11 or newer, then add the resulting JAR to your application's classpath:

```bash
mkdir -p wavly-java-classes
javac --release 11 -d wavly-java-classes thewavly-open/sdk/java/src/main/java/io/github/rudraswami/thewavly/Wavly.java
jar --create --file wavly-sdk.jar -C wavly-java-classes .
```


```java
import io.github.rudraswami.thewavly.Wavly;

Wavly wavly = new Wavly(System.getenv("WAVLY_API_KEY"));
Map<String, Object> m = wavly.mandates().create(Wavly.obj(
    "instruction", "Buy a desk chair from Oak and Pine for up to $200", "approved_by", "user_7f3",
    "rules", Wavly.obj("items", List.of("Desk chair"), "merchants", List.of("Oak and Pine"), "currency", "USD", "max_amount_paise", 20000)));
Map<String, Object> c = wavly.checks().create(Wavly.obj("mandate", m.get("id"),
    "purchase", Wavly.obj("item", "Desk chair", "merchant", "Oak and Pine", "currency", "USD", "amount_paise", 18900)));
switch ((String) c.get("decision")) {
  case "proceed": /* pay, then */ wavly.checks().reportOutcome((String) c.get("id"), Wavly.obj("status", "paid", "payment_reference", ref)); break;
  case "ask": /* send the user ((Map) c.get("approval")).get("url") */ break;
  default: /* stop: do not pay */
}
```

- **Amounts:** in the currency's smallest unit: `amount_paise` is cents for USD and EUR, and paise for INR. Always send `currency`; without it, amounts are in rupees. For UPI, name the seller's UPI address in `payees` and `payee`.
- **Carts:** send every line in `items`, in place of `item`. One line the user did not approve stops the whole cart.
- **Retries:** writes carry an `Idempotency-Key`. Network errors, 429, 5xx and "busy" answers are retried, honouring `Retry-After`.
- **Errors:** failures throw `Wavly.WavlyException`, with `status`, `code`, `field` and `requestId`.
- **Webhooks:** `Wavly.verifyWebhook(rawBody, signatureHeader, secret, 300)` checks the signature and the time window, then returns the event.
- **Build:** use the `javac` and `jar` commands above; the client is a single source file.
- **Tests:** `src/test/java/.../WavlyTest.java` runs without a test framework. Set `WAVLY_TEST_BASE_URL` and `WAVLY_TEST_KEY` to also run against a live TheWavly deployment.

## A registered agent, at checkout

```java
Wavly agent = new Wavly(key).withAgent("acme-travelbot", privateJwk);   // Ed25519 (Java 15+) or P-256 JWK with "d"
Map<String, Object> c = agent.checks().create(Wavly.obj("mandate", mandateId, "purchase", purchase));   // signed
Map<String, String> headers = Wavly.checkoutHeaders(c, "acme-travelbot");   // Wavly-Agent and Wavly-Payment-Token
```

`registry()` registers the agent, proves its website and adds its keys.

For merchants, no key needed: call `Wavly.verifyOrder(null, agent, token)` before charging, then redeem the token once. Give the approval back if the charge then fails:

```java
Map<String, Object> paid = Wavly.redeemPaymentToken(null, token, Wavly.obj("amount_paise", 18900, "currency", "USD", "payment_reference", orderId));   // just before charging
Wavly.releasePaymentToken(null, token, (String) paid.get("release_key"), "card declined");   // only if the charge failed for good
```

## Check a UPI payment request before anyone pays it

A UPI PIN confirms a payment; it does not check it. Compare the `upi://pay` link or QR text the shop produced with the check first:

```java
Map<String, Object> r = Wavly.compareUpiRequest(c, qrTextOrUpiLink);   // offline
if (!Boolean.TRUE.equals(r.get("ok"))) { /* do not show or pay it: r.get("reasons") says why, e.g. "It asks ₹892, ₹528.71 more than the ₹363.29 checked." */ }
Map<String, Object> saved = wavly.checks().comparePaymentRequest((String) c.get("id"), qrTextOrUpiLink);   // recorded as evidence; a mismatch releases the hold
```

It checks the amount, the payee, the currency and that the check allowed paying. A request with no amount is `unknown`, never a match; one that states its amount, payee or currency twice, or a text with two different requests, is a `mismatch`. A test keeps its answers identical to the JavaScript, Python and Go SDKs.
