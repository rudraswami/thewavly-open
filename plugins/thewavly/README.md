# TheWavly for Claude

You ask Claude to buy something. Before it pays, this plugin has Claude check the exact order against what you approved: the item, the price, the shop and the terms.

![TheWavly](./logo.png)

| Answer | Meaning |
| --- | --- |
| **Proceed** | The order matches what you approved |
| **Ask first** | It goes beyond what you approved, so Claude asks you |
| **Stop** | It is not what you approved, so Claude does not pay |

TheWavly never pays, never moves money and never asks for your card or bank details.

## Try it in one minute

You need Node 20 or newer. No account or key is needed.

1. Install the plugin and leave the key empty. In Claude Code:

   ```
   /plugin install thewavly --marketplace rudraswami/thewavly-open
   ```

2. Run `/thewavly:try-demo`.

Claude checks three made-up hotel bookings. One matches, one is over the limit and one is the right price but not refundable. Nothing is booked.

## Use it

Tell Claude what you want and your limit, for example: "Buy running shoes, UK 9, up to ₹5,000. Check it with TheWavly before you pay."

## Where it works

The check runs as a small program on your computer, so it works in Claude Code and in Cowork sessions on your own computer. In Claude chat on the web or phone the instructions load but the check cannot run, and Claude is told to say so.

## Settings

To change these later in Claude Code, run `/plugin configure` and choose TheWavly.

| Setting | What it does |
| --- | --- |
| Secret key (optional) | Empty: practice on your computer. With a key: signed receipts, approval links and a dashboard. A [test key](https://thewavly.com/app?signup) is free. Claude keeps the key in its credential store |
| Mode | `enforce` is the default. `watch` only records checks and blocks nothing |

## What it runs and what it sends

**It runs** one local program, `server/server.mjs`, with Node. It is plain, readable JavaScript with no dependencies. It downloads nothing and does not read your project files.

**Without a key, it sends nothing.** Checks run in memory and are gone when Claude closes.

**With a key, it sends these to `https://thewavly.com` over HTTPS:**

- what you approved, in your words, and your limits;
- the order being checked: item, amount, shop, payee, terms and delivery details if they are given;
- the result and payment reference Claude reports;
- your key, to identify your workspace.

Do not put names, phone numbers or card details in your request. TheWavly does not sell this data, show advertising or train AI models on it. The checks stay in your workspace until its owner deletes it. See the [privacy notice](https://thewavly.com/privacy) and [terms](https://thewavly.com/terms). TheWavly is not meant for anyone under 18.

**Advanced settings.** If you have set `WAVLY_BASE_URL`, `WAVLY_AGENT`, `WAVLY_AGENT_KEY` or `WAVLY_AGENT_KEY_FILE` on your computer, the program uses them: the first sends checks to another TheWavly address, and the others sign checks as your registered agent.

## What it cannot do

This plugin gives Claude a check and tells it to follow the answer. It does not control your card or the shop, so it cannot physically block a payment. If you build agents and need a check that cannot be skipped, use [TheWavly Guard](https://thewavly.com/guard).

It compares the details Claude gives it. It does not confirm that a shop is honest or that a product is genuine.

## Help

[Open an issue](https://github.com/rudraswami/thewavly-open/issues) or write to rudraswami@thewavly.com. Please never include your key.

Apache-2.0 licence.
