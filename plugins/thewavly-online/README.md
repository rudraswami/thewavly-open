# TheWavly for Claude

You ask Claude to buy something. Before it pays, this plugin has Claude check the exact order against what you approved: the item, the price, the shop and the terms.

| Answer | Meaning |
| --- | --- |
| **Proceed** | The order matches what you approved |
| **Ask first** | It goes beyond what you approved, so Claude asks you |
| **Stop** | It is not what you approved, so Claude does not pay |

TheWavly never pays, never moves money and never asks for your card or bank details.

## Try it in one minute

You need no account and no key. Add the plugin, leave the key empty and say: "Show me the TheWavly demo."

Claude checks three made-up hotel bookings. One matches, one is over the limit and one is the right price but not refundable. Nothing is booked.

## Use it

Tell Claude what you want and your limit. For example:

- "Buy running shoes, UK 9, up to ₹5,000. Check it with TheWavly before you pay."
- "Find a refundable hotel in Goa for up to ₹6,000 a night, and check the booking before you pay."
- "Renew my domain only if it costs 20 dollars or less."

## Where it works

The checks run on TheWavly's server, through a connector named `wavly` that comes with the plugin.

| App | How to connect |
| --- | --- |
| Claude Code | It connects when you add the plugin. You can add a key |
| Claude chat and Cowork | Connect it on the plugin's Connectors tab. These apps do not ask for a key, so checks there are practice |

If the connector is not connected, Claude is told to say that nothing was checked.

## Options

In Claude Code, open the plugin's options and choose TheWavly.

| Option | What it does |
| --- | --- |
| Secret key (optional) | Empty: practice. With a key: signed receipts, approval links and a dashboard. A [test key](https://thewavly.com/app?signup) is free. Claude Code stores the key as a secret |
| Mode | `enforce` is the default. `watch` only records checks and blocks nothing |

## What it sends, and what is kept

The plugin is text and the address of TheWavly's server. It puts no program on your computer, and it does not read your files.

**Every check goes to [TheWavly](https://thewavly.com) over an encrypted connection, with or without a key.** It holds:

- what you approved, in your words, and your limits;
- the order being checked: item, amount, shop, payee, terms and delivery details if they are given;
- the result and payment reference Claude reports;
- your key, if you added one.

Hosted keyless practice compares submitted purchase details against practice rules and keeps no server-side purchase records. The practice rules travel in the returned mandate ID, which can stay in your Claude conversation. Practice looks at one purchase at a time, so it cannot hold a total budget. To limit repeated requests, TheWavly counts them by network address; the stored counter keys are hashed. The web host keeps request logs. The [privacy notice](https://thewavly.com/privacy) says how both are handled.

**With a key**, TheWavly stores check records in your workspace. The owner can delete the workspace and its operational records. End-user erasure redacts selected personal details while retaining parts of the purchase and audit records.

It sends this nowhere else. Do not put names, phone numbers or card details in your request. TheWavly does not sell this data, show advertising or train AI models on it. See the [terms](https://thewavly.com/terms). TheWavly is not meant for anyone under 18.

## What it cannot do

This plugin gives Claude a check and tells it to follow the answer. It does not control your card or the shop, so it cannot physically block a payment.

It compares the details Claude gives it. It does not confirm that a shop is honest or that a product is genuine.

## Help

[Open an issue](https://github.com/rudraswami/thewavly-open/issues) or use the [contact page](https://thewavly.com/contact). Please never include your key.
