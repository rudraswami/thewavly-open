# TheWavly purchase receipt, version 2

**Draft for review · 19 December 2026.** Issued by the TheWavly API for every check from this version on. Not yet linked from thewavly.com: it joins [TheWavly formats, version 1](wavly-formats-v1.md) after review. Anyone may implement it. No permission is needed.

A receipt is TheWavly's signed record of one check: an AI agent's purchase compared, before payment, with what the person approved. Version 2 lets a stranger (a bank's dispute team, a merchant, an insurer, an auditor) confirm, without trusting TheWavly and without calling it:

1. **Who signed it and that nothing changed since.** Ed25519, against the organisation's published keys, as a TheWavly token or a standard JWS.
2. **What was checked against what, with each result.** It also lists what was not checked and why.
3. **Which exact approval it was checked against.** The receipt carries the hash of the signed mandate.
4. **Any single field of the order, without the rest.** The item, size, quantity or payee can be shown without the delivery address.
5. **Whether a payment request matches it.** A `upi://pay` request can be compared with the checked amount and payee.
6. **That it was not quietly removed, reordered or replaced.** Every receipt goes into an append-only Merkle log with signed checkpoints, and each receipt chains to the one before it under the same approval.

It never says a purchase is safe. It says what was checked, by whom, when, and with what result.

Reference verifiers, with no dependencies:

```bash
node sdk/verify/wavly-receipt.mjs --bundle receipt.json --jwks https://thewavly.com/v1/orgs/org_…/jwks
python3 sdk/verify/wavly_receipt.py --bundle receipt.json --jwks jwks.json --payment "upi://pay?pa=shop@okicici&am=1499.00&cu=INR"
```

`receipt.json` is the response of `GET /v1/checks/{id}/receipt`. Exit code 0 means everything verifies and every comparison asked for matches. 1 means something failed. 4 means nothing failed but something asked about could not be confirmed, such as a payee that was not disclosed.

## 1. Notation

- `b64u(x)` is base64url without padding. `H(x)` is SHA-256 of the UTF-8 bytes of the string `x`, written as `b64u`.
- `C(x)` is the JSON Canonicalization Scheme, [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785). Object keys are sorted by UTF-16 code units, there is no whitespace, and numbers and strings are serialised as ECMAScript does. For the values used here (strings, integers, booleans, null and arrays of them) it equals `JSON.stringify` with sorted keys. Verifiers never re-canonicalise: they hash what they are given.
- Times are Unix seconds. Amounts are integer paise. Currency is ISO 4217.
- **Strict base64url.** Every base64url value (token parts, signatures, disclosures, hashes) must use only the URL-safe alphabet, carry no padding and be the one canonical encoding of its bytes (unused trailing bits zero). Verifiers, and TheWavly itself, refuse anything else. Otherwise one signed receipt could be written as many strings with different hashes, and a copy would look missing from the log.

## 2. Keys

Each organisation signs with Ed25519 keys and publishes them, with no authentication, at `GET /v1/orgs/{org}/jwks`:

```json
{"keys":[{"kty":"OKP","crv":"Ed25519","x":"…","kid":"key_…","alg":"EdDSA","use":"sig","status":"active"}]}
```

| `status` | Meaning for a verifier |
|---|---|
| `active` | Signs new records. |
| `retired` | Replaced by a newer key. Records it signed stay valid. Keys are rotated without notice, so verifiers must not reject a retired key. |
| `revoked` | The organisation believes the key may have leaked. Refuse everything it signed, genuine records included, because forgeries cannot be told apart (section 8.4). |

Fetch keys over HTTPS from the organisation's own `jwks_url`, or from a copy you saved earlier. A copy of the keys inside a document proves nothing about who signed it.

**Custody.** Each private key is generated on the server, sealed with AES-256-GCM under a key derived (HKDF-SHA-256) from a master secret held only in the hosting provider's secret store, and stored sealed. The purpose (`signing-key:{org}:{kid}`) is bound in as additional data. Private keys never leave the server and are never exported or logged. Replacing the master secret re-seals every key without changing any signature. A hardware or cloud KMS is on the roadmap (section 10).

## 3. The receipt

### 3.1 Two encodings of the same claims

```
TheWavly token = b64u(payload) "." b64u(Ed25519(b64u(payload)))
JWS            = b64u(header) "." b64u(payload) "." b64u(Ed25519(b64u(header) "." b64u(payload)))
header         = {"alg":"EdDSA","typ":"wavly-receipt+jwt","kid":"key_…"}
```

The JWS payload is byte for byte the token's payload, so the two are the same receipt. Use the token with the reference verifiers and the [/verify](https://thewavly.com/verify) page. Use the JWS with any JOSE library that supports EdDSA (RFC 8037). A JWS verifier must require `alg` `EdDSA` and `typ` `wavly-receipt+jwt`, must reject `crit`, and must check that the header's `kid` equals the payload's. Ed25519 signatures are deterministic, so TheWavly can produce the JWS again at any time and it is always identical.

### 3.2 Claims

Every version 1 claim keeps its meaning, so version 1 verifiers keep working.

| Claim | Meaning |
|---|---|
| `typ`, `v` | `"receipt"`, `2`. |
| `org`, `kid` | The organisation and the key that signed. |
| `id` | The check id. |
| `mandate`, `ver` | The mandate and version checked against. |
| `approved` | `H(mandate token)`: the exact signed approval. An erased mandate is kept as `"erased:" + H(token)`, which still matches. |
| `decision` | `proceed`, `ask` or `stop`. |
| `basis`, `approval` | `rules`, or `user_approval` with the approval id when the person approved an ask. The receipt is then issued again. Its `checked` list still shows the `ask` results the person answered. |
| `mode` | `"watch"` for a watch-only check: TheWavly recorded what it would have said and nothing acted on it. **Never permission to pay**, whatever `decision` says. |
| `livemode` | `false` for test mode, where no real money moves. |
| `amount_paise`, `currency` | The amount checked, in the clear. |
| `iat` | When TheWavly signed the receipt. |
| `checked` | Every comparison made, in order, as `{f, r}`. `f` names the field and `r` is `match`, `ask` or `stop`. Values are left out. The approval's values are in the mandate, and the purchase's are in the disclosures. |
| `not_checked` | Checks a stricter approval would have made, as `{f, why}`. `why` is `not_in_approval` (the person set no rule for it), `any_allowed` (the approval allows any item) or `not_signed` (the agent did not sign the request, so its identity is a claim). |
| `order.sd` | Sorted `H(disclosure)` for every field of the order (section 4). |
| `prev` | `H(previous receipt token under the same mandate)`, or `null` for the first. One person's receipts form a chain that cannot be reordered, and none can be taken out of the middle. |
| `cert` | The checkout's certification status at the time of purchase: `{status}`, one of `not_assessed`, `certified`, `suspended` or `revoked`, with `ref` when assessed. It is always `not_assessed` today. Recording it now means a later suspension can never rewrite what an earlier receipt said. |
| `agent`, `agent_kid` | Present only when a registered agent key signed the check. |
| `purchase` | Version 1: `H(JSON of the purchase as stored)`. It is kept for compatibility. Prefer `order.sd`. |

What `checked` covers is listed in [formats v1 section 2.1](wavly-formats-v1.md): item, quantity, merchant, payee (UPI addresses compared as ASCII, so look-alikes never match), delivery, currency, each condition on the terms the agent was shown, amount, budget and purchase count, plus the mandate's own status (active, not expired, not withdrawn) and the agent's signature.

## 4. Disclosures

Each field of the order is committed separately:

```
disclosure = b64u( C([salt, field, value]) )
order.sd   = sorted list of H(disclosure)
```

- The fields are `item`, `quantity`, `amount_paise`, `currency`, `merchant`, `payee`, `deliver_to` and `reference`, plus `item_id` when the agent sent one, one field per term as `terms.<name>` (for example `terms.size`), and `agent`, the agent named in the check. `merchant`, `payee`, `deliver_to`, `reference` and `agent` are committed as `null` when empty, so "no payee was given" is provable too.
- Each check has its own random 256-bit salt seed. TheWavly stores it sealed under the master secret (AES-256-GCM, purpose `receipt-salt:{check}`), and replacing the master secret moves it with the signing keys. A field's `salt` is the first 128 bits of HMAC-SHA-256(seed, field name), as 22 base64url characters. Nobody without the disclosure can confirm a guess, such as a phone number, an address or a common item name.
- The organisation receives the disclosures with each check (`receipt_disclosures`) and from `GET /v1/checks/{id}/receipt`. It decides who sees which. To show a bank the size and the payee, it hands over those two strings.
- To verify a disclosure, hash the string exactly as received and look for it in `order.sd`. Decode it to `[salt, field, value]`. A field disclosed twice with different values is a failure. A disclosed `amount_paise` must equal the signed `amount_paise`.
- Erasing a person's data (formats v1 section 5) deletes the salt seed of each of their checks. Their receipts still verify, and disclosures handed out earlier still verify, but no field can be disclosed again, and no one, TheWavly's operators included, can confirm a guess about a hidden field.

The design follows Selective Disclosure for JWTs (SD-JWT): salted hashes of `[salt, name, value]`, revealed one at a time. It is not an SD-JWT: disclosures travel beside the receipt, not appended with `~`.

## 5. Comparing a payment request

Given a `upi://pay?…` request, a verifier:

1. Reads `pa`, `am` and `cu`, and refuses a request that repeats any of them.
2. Converts `am` (rupees) to paise without floating point. A missing `am` fails: the payer could then send any amount.
3. Requires the amount and currency to equal the receipt's `amount_paise` and `currency`.
4. Compares `pa` with the disclosed `payee` as printable ASCII (0x21 to 0x7E), ignoring ASCII case and only ASCII spaces and tabs around it. Any other character, including a non-breaking space or a byte-order mark, fails. If the payee was not disclosed, the result is "could not be confirmed", not a pass. If `not_checked` lists `payee`, the approval named no payee: a request to the payee the agent named is "could not be confirmed", because TheWavly did not check it, and a request to anyone else fails.
5. Requires `decision` `proceed` and no `mode` `watch`.

## 6. The receipt log

Every receipt TheWavly signs is appended to the organisation's log in the same transaction, as the leaf `H(receipt token)`. Test mode and live mode have separate logs.

- **Tree.** The Merkle tree of [RFC 9162](https://www.rfc-editor.org/rfc/rfc9162) section 2.1 (Certificate Transparency): leaf hash `SHA-256(0x00 || leaf bytes)` and node hash `SHA-256(0x01 || left || right)`. The test suite checks it against the published RFC 6962 reference roots.
- **Places.** A receipt gets its place (`seq`) when the next checkpoint is made. That happens under the organisation's exclusive lock, so every transaction that appended earlier has committed and a place, once given, never changes.
- **Checkpoint.** A TheWavly token with `typ` `receipt_log_checkpoint` and the claims `livemode`, `size`, `root` (`b64u` of the tree head) and `iat`.
- **When.** A checkpoint is made when one is asked for (`GET /v1/checks/{id}/receipt` or `GET /v1/receipt_log`), receipts are waiting for a place and the last checkpoint is older than a short interval (10 seconds by default). It is also made when the last checkpoint was signed by a key that is no longer active: after a rotation or revocation the same tree head is signed again by the new key. Those routes are otherwise reads and are rate-limited, so they cannot hold the organisation's lock.
- **Inclusion proof** (RFC 9162 section 2.1.3) of one receipt against a checkpoint: `{leaf, index, size, path, checkpoint}`, where `index` and `size` are integers and each hash is 32 bytes. It is returned by `GET /v1/checks/{id}/receipt`, or `log_status: "pending"` until the receipt has a place.
- **Consistency proof** (RFC 9162 section 2.1.4) between two checkpoints: `GET /v1/receipt_log/consistency?from=&to=`. `GET /v1/receipt_log` returns the newest checkpoint. All need a key with `checks:read`.

**Why it matters.** Anyone who keeps a checkpoint (a bank that received a receipt, an auditor, an outside witness) can later demand a consistency proof to a newer one. If TheWavly removed, reordered or replaced a receipt, no valid proof exists. Two checkpoints that cannot both be true are proof of the rewrite in TheWavly's own signature. A receipt shown with an inclusion proof against a checkpoint that someone kept from time T cannot have been made after T.

## 7. Verifying a receipt

1. Split the token. Decode the payload. Find the key by `kid` in the organisation's JWKS. Refuse unknown or revoked keys. Verify Ed25519 over the first part exactly as received. Only then read the claims.
2. Require `typ` `receipt`. Treat `mode` `watch` as never permission to pay, and `livemode` `false` as test mode.
3. If `v` is 2 or more, read `checked`, `not_checked` and `cert`. Ignore claims you do not know.
4. For each disclosure, apply section 4. Compare any order you hold field by field. Fields you hold but that were not disclosed are "could not be confirmed".
5. For a payment request, apply section 5.
6. For a mandate token, verify it and require `H(token)` to equal `approved`, its `id` to equal `mandate` and its `ver` to equal `ver`.
7. For a JWS, apply section 3.1 and require its payload part to equal the token's.
8. For a log proof, verify the checkpoint's signature, its `org` and `livemode`, that `leaf` is `H(token)`, and that the inclusion path leads to the checkpoint's `root`.
9. Given the receipt before it under the same approval, verify it, require the same `org` and `mandate`, require `prev` to equal its hash and its `iat` to be no later. A gap means a receipt is missing between them.
10. When comparing values, keep JSON types apart (`true` is not `1`, `"2"` is not `2`). Compare numbers by value (`2` equals `2.0`). Refuse integers beyond 2^53 − 1, which JSON parsers read differently.

## 8. Threat model

**Assets.** The integrity of what TheWavly said about a purchase, the privacy of the order and the person, and the meaning of a receipt (that it is not mistaken for permission to pay).

**Parties.** The organisation running the agent (TheWavly's customer), its agent, the person, the merchant and payment providers, the relying party (bank, insurer, auditor), and TheWavly itself.

**Trust assumptions.** TheWavly's check logic runs as published. The organisation authenticates the person and passes on the purchase the agent proposed. Cryptography cannot prove what a merchant shipped: that is what fulfilment reports and payment records are for (formats v1 section 2.4).

| # | Threat | Defence | What remains |
|---|---|---|---|
| 8.1 | Someone changes a field after signing, such as the amount or the decision | Ed25519 over the exact payload bytes. Any change fails. | None |
| 8.2 | A forged receipt carrying the organisation's name | Keys come only from the organisation's `jwks_url` over HTTPS or a saved copy. Keys carried inside a document are never trusted for who signed it. | A verifier that trusts embedded keys |
| 8.3 | Algorithm or format confusion, such as `alg: none`, a different `typ` or a header key swap | One algorithm (EdDSA) and one `typ`. `crit` is refused. The header `kid` must equal the payload `kid`. A TheWavly token has exactly two parts and a JWS three. | None |
| 8.4 | A leaked signing key | Revocation, published at `jwks_url`. Everything the key signed is refused, because forgeries cannot be told apart. Rotation retires a key without invalidating its records. | Genuine receipts signed by a revoked key need re-issuing. With witnessed checkpoints, a receipt included before the leak could be honoured: a future policy |
| 8.5 | A receipt for order A shown for order B (a swap or replay) | `reference`, `item_id`, `terms.*` and `payee` are committed. The verifier compares the order and the payment request with them. | A relying party that does not ask for the disclosures it needs |
| 8.6 | A receipt used as permission to pay for a stopped or watched purchase | `decision` and `mode` are signed. The payment comparison fails unless `proceed` and not `watch`. Payment tokens (formats v1 section 3) are separate, single use and bound to amount and payee. | None |
| 8.7 | A look-alike payee, such as full-width letters or hidden spaces | Payees are compared as printable ASCII, trimming only ASCII spaces and tabs. Any other character fails. | Look-alikes made of ASCII characters only, such as `sharma@okhdfc` and `sharrna@okhdfc`. Approvals should list exact payees |
| 8.8 | Guessing a hidden field from its hash | A 128-bit salt per field, from a random seed per check, sealed. Erasure deletes the seed. | Until erasure, whoever holds the master secret and the database can derive the salts |
| 8.9 | Disclosing a field from another receipt | Each disclosure must be in this receipt's `order.sd`. The salt is bound to the check id. | None |
| 8.10 | TheWavly removes, reorders or back-dates a receipt | The per-mandate `prev` chain, which verifiers check when given the previous receipt. The append-only Merkle log, with checkpoints that third parties keep and consistency proofs. Strict base64url, so a copy cannot be respelled to look missing. | Until outside witnesses or a trusted timestamp exist, protection depends on someone having kept an earlier checkpoint. `iat` is TheWavly's own clock (section 10) |
| 8.11 | TheWavly signs a false receipt at the time of the purchase | The log makes it permanent and visible. The evidence pack shows the mandate, the results and the events behind it. | A dishonest issuer can lie once, in the open. Outside assessment and the published rules limit this |
| 8.12 | A personal-data leak through receipts | No order value is in the token. Disclosures are chosen by the organisation. Erasure removes the person's data and the salt seed, and the receipt still verifies. | Field names, such as `terms.size`, are readable. The `checked` list shows which rules the person set |
| 8.13 | Double issuance on a retried request | Idempotency keys return the same check and receipt. Each issued receipt is one leaf. | Retries without an idempotency key create a new check, and the duplicate-order rule then stops or asks |
| 8.14 | Denial of service on the log | The log endpoints need an API key, are per organisation and rate-limited, and take the organisation's exclusive lock only when a checkpoint is due. | Making a checkpoint is linear in the log's size: very large logs need cached subtrees (section 10) |
| 8.15 | Clock skew between parties | Times are signed Unix seconds. Verifiers print them in UTC. | None |

## 9. Test vectors

[sdk/verify/receipt-vectors.json](../sdk/verify/receipt-vectors.json) holds receipts, disclosures, JWS forms, an approval, a log of five receipts with checkpoints at sizes 3 and 5, inclusion and consistency proofs, and 24 cases with their expected answers (`complete`, `incomplete` or `fail`). It is signed with a **test key whose seed is published in the file**: never trust that key for anything else. It is generated by TheWavly's issuing code itself, and TheWavly's test suite fails if it drifts. The Node and Python verifiers both pass every case. The Python verifier also checks its Ed25519 code against RFC 8032 test 1. Another implementation conforms if it gives the same answer for every case.

## 10. Known limits and roadmap

- **Outside witnesses.** A public, read-only checkpoint endpoint would let anyone keep checkpoints, but it publishes each organisation's receipt count, so it is a per-organisation choice. Until then, checkpoints travel with the receipts handed to relying parties.
- **Trusted timestamps.** Anchor each checkpoint with an RFC 3161 timestamp authority, or in a public transparency log, so back-dating is bounded by a clock TheWavly does not control.
- **Hardware keys.** Move signing into a cloud KMS or HSM, with the key never extractable. The receipt format does not change.
- **Multi-line orders.** The [strict checkout v2](../docs/strict-checkout-v2/README.md) order (lines with SKU, variant, quantity, unit price, tax, shipping and fees) becomes a committed field with its own `D("strict-order", order)` digest once that contract is approved.
- **Certification.** `cert` becomes `certified`, `suspended` or `revoked` with a reference to a public certificate log once assessments exist.
- **Dispute-rule mapping.** A table mapping receipt claims to card reason codes, UPI dispute flows and the RBI authentication directions, so a reviewer knows where each field fits.
- **Log scale.** Cached subtree hashes, so a checkpoint costs O(log n) rather than O(n).

## Versioning

Fields may be added. Verifiers ignore claims they do not know. A change to an existing claim's meaning gets a new `typ` or a new version of this document.
