# TheWavly MCP server

Lets any AI agent that speaks the Model Context Protocol check a purchase against what the user approved, before it pays. Works with Claude Desktop, Claude Code, Cursor and other MCP clients.

## Install

Node 20 or newer is required. `npx` fetches the server from npm and runs it; it has no dependencies.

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

**No key yet? It runs as a sandbox.** Leave `WAVLY_API_KEY` out and the server applies the same mandate rules on your machine, in memory, so you can see proceed, ask and stop in your own agent before signing up. Every answer is marked SANDBOX: nothing is recorded or signed, there is no approval link, and everything is gone when the server stops. After the local server is installed, its keyless sandbox checks run locally and do not contact the hosted TheWavly API. Each answer ends with a link to a [free test key](https://thewavly.com/app?signup), which adds signed receipts, approval links, the dashboard and an audit history of every check. A key that is set but malformed is an error, never a quiet sandbox.

**Which key to give the agent.** In production, give the agent an **Agent** key (the default in the dashboard's key form). With it, the agent can check purchases and read mandates, but it never sees an approval link, so it cannot approve its own purchase: the link reaches your app through the `approval.requested` webhook, and your app sends it to the person. An Agent key cannot create mandates, so record what the person approved from your own server with a full-access key, and `wavly_create_mandate` will answer that the key may not do that. A full-access key in the agent works for trying things out, but the agent can then see approval links.

In Claude Code, one command adds it:

```bash
claude mcp add --env WAVLY_API_KEY=sk_test_… --transport stdio wavly -- npx -y @thewavly/mcp
```

Then ask your agent to buy something: before it pays, it calls `wavly_check_purchase`.

**Errors the agent can act on.** Every tool's arguments are checked against its input schema before anything runs. A missing, unknown or wrongly typed argument comes back as one sentence naming the argument (for example `Invalid arguments for wavly_check_purchase: amount must be above 0`), so the agent can fix the call. A setting that is wrong, such as a malformed key or a plain-http `WAVLY_BASE_URL`, does not stop the server from starting: it still lists its tools, and every call says which setting to fix. The server never writes the key to its output or logs.

Tools:

| Tool | What the agent does with it |
| --- | --- |
| `wavly_create_mandate` | Records what the user approved: items, most per purchase, an optional budget, and anything else they asked for: stores, UPI payees, quantity, number of purchases and terms such as a refundable room |
| `wavly_check_purchase` | Called right before paying. Returns PROCEED, ASK FIRST (with a link for the user) or STOP, in words the agent follows |
| `wavly_get_check` | Looks up a check, for example to see whether the user approved |
| `wavly_report_payment` | Records paid, failed or cancelled, so the budget stays correct |
| `wavly_watch_report` | Watch mode only: what TheWavly would have asked about or stopped, with the reasons and receipts |

**Watch mode, for a pilot.** Set `WAVLY_MODE=watch` and nothing is blocked: `wavly_check_purchase` records the check as watch-only and tells the agent to pay exactly as it would have without TheWavly, and `wavly_watch_report` shows what TheWavly would have asked about or stopped. The mode is your setting, never a tool argument, so an agent cannot switch itself to watch. If TheWavly cannot be reached, the agent is told to carry on, and the reason goes to the server's stderr. See the [watch mode guide](https://thewavly.com/docs/guides/watch-mode).

**A registered agent.** If your agent is in TheWavly's [public registry](https://thewavly.com/agents), give the server its identity. Set `WAVLY_AGENT` to its handle and `WAVLY_AGENT_KEY_FILE` to its private key (a JWK file), or put the JWK itself in `WAVLY_AGENT_KEY`. Every check is then signed and counts toward the agent's public record.

On PROCEED, the agent is also told which headers to send a store that takes TheWavly: `Wavly-Agent` and `Wavly-Payment-Token`. Such a store verifies them before it charges; see [For merchants](https://thewavly.com/developers#merchants).

Amounts are in the main unit of the mandate's currency for the agent's convenience (2500 for ₹2,500, 40 for $40), and the server converts them to the smallest unit for the API. A mandate is in INR unless `wavly_create_mandate` is given another `currency`: USD, EUR, GBP, AUD, CAD, SGD or AED. The older `max_amount_rupees`, `budget_rupees` and `amount_rupees` fields still work. Set `WAVLY_BASE_URL` to point at another TheWavly deployment; it must be an `https://` URL (plain `http://` is accepted only for `localhost`), so the key is never sent unencrypted.

Using a test key (`sk_test_…`) is free and never moves money. Get one at [thewavly.com/app](https://thewavly.com/app?signup).

**Advisory or enforced.** This server gives the agent a check to call. An agent that has been talked into something can skip it. To enforce checks on configured order calls, put [TheWavly Guard](../guard) in front of the MCP server that places the order. Direct calls and unconfigured tools can bypass it; the checkout must still enforce the final approved order.
