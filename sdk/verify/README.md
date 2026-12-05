# @thewavly/verify

Verifies a TheWavly evidence pack completely offline. There are no dependencies and no call to TheWavly.

```bash
npx @thewavly/verify wavly-evidence-chk_123.json --jwks https://thewavly.com/v1/orgs/org_…/jwks
npx @thewavly/verify pack.json --jwks jwks.json      # keys you saved yourself
```

Exit code 0: everything verifies against the keys you passed. 1: something does not verify. 3: the pack is intact, but was checked only against the keys inside it, which does not show who signed it. Always pass the organisation's keys. The format is described in [spec/wavly-formats-v1.md](../../spec/wavly-formats-v1.md).
