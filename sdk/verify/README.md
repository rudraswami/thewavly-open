# @thewavly/verify

Verifies a TheWavly evidence pack completely offline. There are no dependencies and no call to TheWavly.

```bash
npx -y -p @thewavly/verify wavly-verify wavly-evidence-chk_123.json --jwks https://thewavly.com/v1/orgs/org_…/jwks
npx -y -p @thewavly/verify wavly-verify pack.json --jwks jwks.json      # keys you saved yourself
```

Keys given as a URL are fetched over https only, with a 15-second limit.

Exit code 0: everything verifies against the keys you passed. 1: something does not verify. 2: the command, the pack or the keys could not be read. 3: the pack is intact, but was checked only against the keys inside it, which does not show who signed it. Always pass the organisation's keys. The format is described in [spec/wavly-formats-v1.md](../../spec/wavly-formats-v1.md).

## One purchase receipt

`wavly-receipt.mjs` (Node) and `wavly_receipt.py` (Python 3.8+, Ed25519 included, nothing to install) verify one receipt: its signature, its standard JWS form, the order fields its holder chose to disclose, a UPI payment request, the approval it was checked against and its place in the organisation's append-only receipt log.

```bash
npx -y -p @thewavly/verify wavly-receipt --bundle receipt.json --jwks https://thewavly.com/v1/orgs/org_…/jwks
python3 sdk/verify/wavly_receipt.py --bundle receipt.json --jwks jwks.json --payment "upi://pay?pa=shop@okicici&am=1499.00&cu=INR"
python3 sdk/verify/wavly_receipt.py --vectors sdk/verify/receipt-vectors.json   # the shared test vectors
```

`receipt.json` is the response of `GET /v1/checks/{id}/receipt`. Exit code 0: everything verifies and matches. 1: something fails. 4: nothing failed, but something you asked about was not disclosed. TypeScript types are in `wavly-receipt.d.mts`. The format and its threat model are in [spec/wavly-receipt-v2.md](../../spec/wavly-receipt-v2.md).
