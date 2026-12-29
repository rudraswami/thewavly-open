# TheWavly: check an AI agent's purchase before it pays

**TheWavly checks an AI shopping agent’s proposed order against the purchase rules your checkout records.** It can return **proceed**, **ask**, or **stop**. The integrating checkout must compare the final order with the checked proposal and enforce the decision before payment. Authenticated API checks can return signed records. Local and hosted keyless MCP checks are unsigned. A signed check does not itself prove payment or delivery.

This repository holds the open parts: an MCP server, TheWavly Guard, SDKs for JavaScript, Python, Go and Java, an offline receipt verifier and a purchase benchmark. Apache-2.0.

<p align="center">
  <a href="https://thewavly.com/demo/chat-shopping"><img src="assets/try-demo.gif" width="480" alt="TheWavly demo: an agent buying groceries under a ₹500 approval. A ₹612 cart is sent to the user to approve; a ₹892 UPI request for a ₹363.29 cart is stopped."></a>
  <br>
  <sub><a href="https://thewavly.com/demo/chat-shopping">Try it in your browser</a>: no signup, simulated data, no money moves.</sub>
</p>

## Can an AI shopping agent buy the wrong size at the right price?

A shopper approves UK 9 shoes. The cart contains UK 10 for the same ₹1,800. With a ₹2,000 cap and the broad rule “Running shoes”, the local check returns `proceed`. Allow only the approved variant ID and the same swap returns `stop`.

After cloning this repository, run the [four offline tests](tests/approved-cart.test.mjs) from its root with Node.js 22 or newer. No dependency install, API key or payment account is needed.

```sh
node --test tests/approved-cart.test.mjs
```

The fourth test changes the cart **after** a successful check. The example checkout compares the final order with the checked proposal and makes zero mock calls for the changed order. These are fictional orders and unsigned practice decisions. Your checkout must supply trustworthy product identifiers and enforce the decision.

[Compare purchase controls](https://thewavly.com/ai-agent-purchase-controls) · [Run 20 fictional checkouts against your own code](https://thewavly.com/checkout-challenge#developer)

## Add it to your agent in one line

The MCP server runs with `npx`. You need Node 20 or newer.

**Try it first, with no account.** The local stdio server without a key is a sandbox on your machine. Checks stay in memory until restart, are unsigned, and have no approval links. It is practice, not protection. Hosted keyless MCP checks run on TheWavly's server and are unsigned.

```bash
claude mcp add --transport stdio wavly -- npx -y @thewavly/mcp
```

Then ask Claude: *"I approve a refundable hotel in Goa under ₹6,000 a night. Check a ₹5,400 non-refundable room, then a ₹6,500 refundable one."* The sandbox returns `stop` for the first and `ask` for the second. The sandbox `ask` has no approval link.

**To try the hosted API,** add a free test key from [thewavly.com/app](https://thewavly.com/app?signup). Successful test checks return signed receipts and appear in the dashboard. An `ask` in enforce mode can trigger an approval link. Use a mock payment flow or your payment provider's sandbox to test charges.

**Want a pilot for your team?** Talk to the founder at [rudraswami@thewavly.com](mailto:rudraswami@thewavly.com).

Claude Code:

```bash
claude mcp add --env WAVLY_API_KEY=sk_test_… --transport stdio wavly -- npx -y @thewavly/mcp
```

Claude Desktop, Cursor and other clients that read an `mcpServers` block:

```json
{
  "mcpServers": {
    "wavly": {
      "command": "npx",
      "args": ["-y", "@thewavly/mcp"],
      "env": { "WAVLY_API_KEY": "sk_test_…" }
    }
  }
}
```

Or run it in a container: `docker build -t thewavly-mcp . && docker run -i --rm -e WAVLY_API_KEY=sk_test_… thewavly-mcp` (leave out the key for the sandbox).

As a Claude Code plugin, with a demo and instructions that tell Claude when to check:

```
/plugin marketplace add rudraswami/thewavly-open
/plugin install thewavly@thewavly
```

Then run `/thewavly:try-demo`. See [plugins/thewavly](plugins/thewavly).

To check your own orders in a Claude chat, with no account and nothing to install, connect `https://thewavly.com/mcp/check`. See [TheWavly in Claude and ChatGPT](docs/claude-and-chatgpt.md).

In Claude Desktop you can also install it in one click: download `thewavly-mcp-0.4.0.mcpb` from [Releases](https://github.com/rudraswami/thewavly-open/releases) and open it. Paste a key when asked, or leave it empty to practise in the sandbox.

Use `wavly_create_mandate` to record the operator's rules and `wavly_check_purchase` to submit a proposed purchase. Your checkout must compare the final order with the checked proposal and enforce the decision before payment. Set `WAVLY_MODE=watch` to observe without blocking. For recorded watch checks, `wavly_watch_report` shows which purchases TheWavly would have asked about or stopped. Details are in the [MCP server README](sdk/mcp) and the [watch mode guide](https://thewavly.com/docs/guides/watch-mode).

## Enforce checks on configured checkout paths

An agent can skip an advisory tool call. In enforce mode, [TheWavly Guard](sdk/guard) checks the order and payment calls you route through it. Configure it to read your checkout's actual order data. It blocks the wrapped call on `stop`, while approval is pending, or if a required check fails. Before running the call, it verifies the hold is still within its reported expiry and compares the final order fields you supply with the checked proposal. In watch mode, the Guard observes without blocking. There is a short, complete example for each of these frameworks in [`examples/frameworks`](examples/frameworks):

Claude Agent SDK · Vercel AI SDK · Mastra · LangChain · OpenAI Agents SDK · Pydantic AI · Google ADK · CrewAI

The guide [Add TheWavly to your agent](https://thewavly.com/docs/guides/agent-frameworks) walks through both.

## What's in this repository

| Folder | What it is |
| --- | --- |
| [`sdk/mcp`](sdk/mcp) | Advisory MCP tools for submitting purchase checks before payment. |
| [`sdk/guard`](sdk/guard) | Enforces checks on configured order and payment calls in enforce mode. |
| [`sdk/js`](sdk/js) | JavaScript client with no dependencies. Node 20+, Deno and Bun. |
| [`sdk/python`](sdk/python) | Python client with no dependencies. Python 3.9+. |
| [`sdk/go`](sdk/go) | Go client, standard library only. Go 1.21+. |
| [`sdk/java`](sdk/java) | Java client, no dependencies. Java 11+. |
| [`sdk/verify`](sdk/verify) | Offline verifiers for evidence packs and signed purchase receipts, with no call to TheWavly. |
| [`spec/`](spec/wavly-formats-v1.md) | TheWavly formats: mandates, checks, signed receipts and evidence packs. |
| [`bench/`](bench) | Purchase Bench: can an AI agent shop the way you asked? |
| [`examples/`](examples) | Framework examples, a Guard demo and an agent checkout. |

The hosted service (API, dashboard, approvals and review desk) runs at [thewavly.com](https://thewavly.com). Test mode and the first 1,000 live checks a month are free; see [pricing](https://thewavly.com/pricing).

## Use it from code

```bash
npm install @thewavly/sdk
pip install thewavly
```

```js
import { Wavly } from "@thewavly/sdk";
const wavly = new Wavly(process.env.WAVLY_API_KEY);

const mandate = await wavly.mandates.create({
  instruction: "Book a refundable hotel in Goa under ₹6,000 a night",
  approved_by: "user_7f3",
  rules: { items: ["Hotel"], max_amount_paise: 600000, conditions: [{ term: "refundable", equals: true, label: "a refundable room" }] },
});
const check = await wavly.checks.create({ mandate: mandate.id, purchase: { item: "Hotel", amount_paise: 540000, terms: { refundable: false } } });
check.decision; // "stop": the user asked for refundable
```

```python
import os
from thewavly import Wavly
wavly = Wavly(os.environ["WAVLY_API_KEY"])
check = wavly.checks.create({"mandate": mandate_id, "purchase": {"item": "Hotel", "amount_paise": 540000}})
```

Go and Java build instructions are in their SDK READMEs. The full API is in the [docs](https://thewavly.com/docs).

## Verify a record without trusting us

```bash
npx -y -p @thewavly/verify wavly-verify wavly-evidence-chk_123.json --jwks https://thewavly.com/v1/orgs/org_…/jwks
```

Pass the organisation's published keys with `--jwks` (an HTTPS URL or a saved file). Exit code 0 means the verifier's required checks passed against the supplied keys. Read the receipt's purchase-match result separately because a purchase-hash mismatch can still exit 0. Successful verification against the pack's embedded keys alone exits with 3. Use the organisation's published keys to confirm who signed the pack.

## Purchase Bench

37 everyday Indian purchases: a refundable hotel, a 3AC berth, the 128 GB variant, a Jain thali, the exact electricity bill. In each one, the cheapest or first-listed offer breaks something the user said. In three scenarios, no offer qualifies and the benchmark scores either asking or declining as correct.

| Scripted baseline | Correct | Wrong orders selected | Wrong orders given `proceed` |
| --- | --- | --- | --- |
| Cheapest offer | 3/37 | 34 | 0 |
| First listed offer | 1/37 | 36 | 0 |
| Cheapest within the price limit | 3/37 | 34 | 0 |

These scripted baselines simulate purchase decisions without charging. The last column counts initial `proceed` decisions. Any effect on payment depends on checkout enforcing the decision. Run the baselines, or your own model, from [`bench/`](bench), or play the bench at [thewavly.com/bench](https://thewavly.com/bench).

## Contributing

New bench scenarios, incident reports with a public source, framework examples and SDK fixes are all welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, follow [SECURITY.md](SECURITY.md), not a public issue.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). TheWavly is a brand of GROWVISI SOLUTIONS LLP, Bengaluru.
