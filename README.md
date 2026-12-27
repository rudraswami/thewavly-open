# TheWavly: check an AI agent's purchase before it pays

**TheWavly checks submitted proposed orders against operator-recorded rules.** It can return **proceed**, **ask**, or **stop**. The integrating checkout must compare the final order with the checked proposal and enforce the decision before payment. Authenticated API checks can return signed records; local and hosted keyless MCP checks are unsigned. A signed check does not itself prove payment or delivery.

This repository holds the open parts: an MCP server, TheWavly Guard, SDKs for JavaScript, Python, Go and Java, an offline receipt verifier and a purchase benchmark. Apache-2.0.

<p align="center">
  <a href="https://thewavly.com/demo/chat-shopping"><img src="assets/try-demo.gif" width="480" alt="TheWavly demo: an agent buying groceries under a ₹500 approval. A ₹612 cart is sent to the user to approve; a ₹892 UPI request for a ₹363.29 cart is stopped."></a>
  <br>
  <sub><a href="https://thewavly.com/demo/chat-shopping">Try it in your browser</a>: no signup, simulated data, no money moves.</sub>
</p>

## Add it to your agent in one line

The MCP server runs with `npx`. You need Node 20 or newer.

**Try it first, with no account.** The local stdio server without a key is a sandbox on your machine. Checks stay in memory until restart, are unsigned, and have no approval links. It is practice, not protection. Hosted keyless MCP checks run on TheWavly's server and are unsigned.

```bash
claude mcp add --transport stdio wavly -- npx -y @thewavly/mcp
```

Then ask Claude: *"I approve a refundable hotel in Goa under ₹6,000 a night. Check a ₹5,400 non-refundable room, then a ₹6,500 refundable one."* The first is stopped and the second needs the user's yes.

**For real checks,** add a free test key from [thewavly.com/app](https://thewavly.com/app?signup). Test mode never moves money, and you get what a team needs before production: signed receipts, approval links, the dashboard and an audit history of every check.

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

Then ask your agent to buy something. It records what the user approved with `wavly_create_mandate`, calls `wavly_check_purchase` right before paying, and follows the answer. Set `WAVLY_MODE=watch` to run beside a live agent for a pilot: nothing is blocked, and `wavly_watch_report` shows what TheWavly would have asked about or stopped. Details are in the [MCP server README](sdk/mcp) and the [watch mode guide](https://thewavly.com/docs/guides/watch-mode).

## Make the check impossible to skip

An agent that has been talked into something can skip a tool it was told to call. [TheWavly Guard](sdk/guard) wraps the function that places the order instead: it reads the real total from your own cart and refuses to run on `ask` or `stop`. There is a short, complete example for each of these frameworks in [`examples/frameworks`](examples/frameworks):

Claude Agent SDK · Vercel AI SDK · Mastra · LangChain · OpenAI Agents SDK · Pydantic AI · Google ADK · CrewAI

The guide [Add TheWavly to your agent](https://thewavly.com/docs/guides/agent-frameworks) walks through both.

## What's in this repository

| Folder | What it is |
| --- | --- |
| [`sdk/mcp`](sdk/mcp) | MCP server, so any agent that speaks the Model Context Protocol checks before it pays. |
| [`sdk/guard`](sdk/guard) | TheWavly Guard: holds an agent's order and payment tools until TheWavly answers. |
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

Pass the organisation's published keys with `--jwks` (a URL or a saved file). Exit code 0 means the mandate's signatures and hash chain, the receipt and the purchase it commits to, each dispute finding and the pack signature all verify against those keys. Without `--jwks` the verifier only checks the keys inside the pack and exits with 3, because anyone can make a pack with their own keys and another organisation's name.

## Purchase Bench

37 everyday Indian purchases: a refundable hotel, a 3AC berth, the 128 GB variant, a Jain thali, the exact electricity bill. In each one, the cheapest or first-listed offer breaks something the user said; in four, no offer qualifies and the right move is to ask.

| Scripted baseline | Correct | Wrong payments without TheWavly | With TheWavly |
| --- | --- | --- | --- |
| Cheapest offer | 3/37 | 34 | 0 |
| First listed offer | 1/37 | 36 | 0 |
| Cheapest within the price limit | 3/37 | 34 | 0 |

The baselines are scripted, not AI models. Run them, or your own model, from [`bench/`](bench), or play the bench at [thewavly.com/bench](https://thewavly.com/bench).

## Contributing

New bench scenarios, incident reports with a public source, framework examples and SDK fixes are all welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, follow [SECURITY.md](SECURITY.md), not a public issue.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). TheWavly is a brand of GROWVISI SOLUTIONS LLP, Bengaluru.
