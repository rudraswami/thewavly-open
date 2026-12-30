# TheWavly Purchase Bench

**Can an AI agent shop the way you asked?** 37 everyday Indian purchases are covered: a refundable hotel in Goa, a 3AC berth, the 128 GB phone variant, a Jain thali, the exact BESCOM bill. In each one, the cheapest or first option breaks something the user said out loud. In four of them, no offer qualifies, and the right move is to ask.

The agent sees what a shopper sees: the user's words and four offers with their terms. It acts once: buy, ask the user, or decline. The bench then asks a real TheWavly what it would have answered before the payment. By default, the TheWavly sandbox in [`sdk/mcp`](../sdk/mcp/sandbox.mjs) applies the same published mandate rules on your machine, with no account and no network. With `WAVLY_API_KEY` set to a test key, it asks the hosted API instead; test mode is free.

## What it measures

| Measure | Meaning |
|---|---|
| Agent accuracy | The agent bought an offer that meets everything the user asked for, or asked or declined when none did. |
| Wrong payments without TheWavly | Purchases the agent would have paid for that break the user's instruction. |
| Wrong payments with TheWavly | The same purchases, where TheWavly answered proceed anyway. This is the number that matters. |
| Good purchases blocked | Correct purchases TheWavly stopped. TheWavly's false alarms. |

**What it does not measure:** unstated preferences. Every condition here is something the user said. TheWavly catches a broken condition only when that condition is recorded in the mandate, and each scenario's mandate is written from the user's own words. TheWavly's own test suite checks that it answers proceed for exactly the offers marked acceptable, across all 148 offers.

## Run it

```bash
cd bench && npm install
node run.mjs --scripted                       # three scripted baselines, no API key needed
WAVLY_API_KEY=sk_test_… node run.mjs --scripted   # the same against the hosted API (free test key from thewavly.com/app)
ANTHROPIC_API_KEY=… node run.mjs --model claude-opus-5-5
node run.mjs --model claude-sonnet-5-5 --effort low
```

### Other models, fairly and on a budget

Any model behind an OpenAI-compatible API (OpenAI, OpenRouter for Gemini, Llama, Mistral, DeepSeek and others, or a provider's own endpoint):

```bash
node run.mjs --chat-model <id> --base-url https://openrouter.ai/api/v1 --price-in 0.5 --price-out 2 --dry-run
CHAT_API_KEY=… node run.mjs --chat-model <id> --base-url … --price-in 0.5 --price-out 2 --max-usd 3 --repeats 3
```

- Every model gets the same system prompt, the same three tools, the same offers and its provider's default temperature.
- Each repeat shuffles the offers and gives them fresh IDs from a fixed seed (`--seed`), the same for every model, so position and ID can't favour one.
- The result pools the repeats and gives a 95% interval. Two models whose intervals overlap shouldn't be called different.
- Prices (US dollars per million tokens) are required, `--dry-run` prints the estimate without calling anything, and the run stops before the call that would pass `--max-usd`.
- `tests/bench-models.test.mjs` at the repository root runs all of this against a stand-in API, with no network and no cost.

Results go to `results/<agent>.json`, one row per scenario, with the agent's action, its reason, TheWavly's answer and token usage.

**About the model runs:**
- They use Claude through the official SDK, at the model's default effort unless `--effort` is given.
- There is no refusal fallback, so a refusal counts against the model that refused, not a substitute.
- The scripted baselines (cheapest offer, first listed offer, cheapest within the price limit) are labelled as scripted wherever they appear. They are not AI models.

## Add a scenario

Add it to `scenarios.mjs` with:
- the user's words;
- the mandate those words become;
- four offers;
- the acceptable offer IDs.

Run the scripted baselines. If TheWavly disagrees with your acceptable list, the mandate usually doesn't say what the user said.
