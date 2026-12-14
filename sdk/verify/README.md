# @thewavly/verify

Verifies a TheWavly evidence pack completely offline. There are no dependencies and no call to TheWavly.

It is not on npm yet, so run it from a copy of this repository (Node 20 or newer):

```bash
git clone --depth 1 https://github.com/rudraswami/thewavly-open
node thewavly-open/sdk/verify/wavly-verify.mjs wavly-evidence-chk_123.json --jwks https://thewavly.com/v1/orgs/org_…/jwks
node thewavly-open/sdk/verify/wavly-verify.mjs pack.json --jwks jwks.json      # keys you saved yourself
```

Keys given as a URL are fetched over https only, with a 15-second limit.

Exit code 0: everything verifies against the keys you passed. 1: something does not verify. 2: the command, the pack or the keys could not be read. 3: the pack is intact, but was checked only against the keys inside it, which does not show who signed it. Always pass the organisation's keys. The format is described in [spec/wavly-formats-v1.md](../../spec/wavly-formats-v1.md).
