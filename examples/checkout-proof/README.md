# Checkout proof: same price, wrong size

A buyer approved **one size M shirt, up to $20**. The proposed cart is $18. A size L shirt costs exactly the same. Would an amount-only rule catch that?

This short runner creates fictional mandates with the version-pinned TheWavly local sandbox and routes a mock capture callback through the published JavaScript Guard. No account, API key, model, merchant connection, personal data or real charge is involved.

## Run it

Use Node 20+ and npm. From the repository root:

```sh
cd examples/checkout-proof
npm ci --ignore-scripts --no-audit --no-fund
npm test -- --json
```

The install fetches two public, pinned packages from npm. The run uses only local code and in-memory fictional data. It prints a table, exits nonzero if an assertion fails and writes `checkout-proof-result.json` when `--json` is specified. The report contains the fictional inputs' outcomes, not personal information.

| Case | Expected wrapper result | Mock capture calls |
| --- | --- | ---: |
| Approved M at $18 | proceed | 1 |
| Wrong L at $18 | stop | 0 |
| Size absent at $18 | ask | 0 |
| M changes to L after initial check | stop | 0 |
| Final cart cannot be read | stop | 0 |
| Last held check is expired | stop | 0 |
| Simulated check service failure | error (no call) | 0 |
| Watch mode, wrong L | proceeds without blocking | 1 |

The amount-only column is a deliberately simplified example, not a comparison against an actual provider or protocol. The sandbox decision is advisory; the wrapper is what withholds the configured callback in enforce mode. The late-change case checks M initially, then reads L before invoking the mock. Watch mode is a non-blocking control. The pinned sandbox helper is an internal test module, not a supported production integration API.

## Use the same test on your checkout

In a local or staging environment with a mock payment function, implement a positive control and change only the size field while preserving the price, seller, quantity and currency. Record the final order fields you compare, the actual callback count and the decision/reason. If the cart can change after the final check, verify the approved details atomically when creating the order or charging the customer. Test native checkout controls first; if they already reject this change and preserve evidence, do not add another payment check just to duplicate them.

See [Test my checkout](https://thewavly.com/checkout-challenge) for the existing expanded fictional test flow, and [integration guide](https://thewavly.com/docs/guides/agent-frameworks) for supported SDK/MCP integration.

This is a reproducible test, not a certification, production readiness verdict, payment or delivery proof, signed receipt, AP2/UCP/ACP conformance test, or independent adoption claim. Results apply only to these fixtures and the configured wrapper. Do not publish customer data, secrets or real order records.
