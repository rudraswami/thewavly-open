# TheWavly in Claude and ChatGPT

You tell your assistant what to buy and your limit. Before anyone pays, TheWavly compares the actual order with what you said and gives one of three answers.

| Answer | Meaning |
| --- | --- |
| **Proceed** | The order matches what you approved |
| **Ask first** | It costs more than your limit, or a detail you asked for is not shown. You decide |
| **Stop** | It is not what you approved: another item, store, size, quantity or currency |

It never buys, pays or places an order, and it never asks for your card, bank details, name or street address. There is no account and nothing to install.

## Connect it

The server address is `https://thewavly.com/mcp/check`. It needs no sign-in.

**Claude.** Open **Customize > Connectors**, add a custom connector and paste the address. In a chat, turn TheWavly on under **+ > Connectors**.

**ChatGPT.** Once it is listed, find TheWavly in ChatGPT's directory and connect it.

**Other apps that support remote MCP servers.** Add the same address as a Streamable HTTP server with no authentication.

## Try it

Each of these works as written. The orders are made up.

1. "I want a black hoodie, size M, from Acme, up to $40 in total. The cart has a black hoodie, size M, from Acme for $38.50. Check it with TheWavly." The answer is **proceed**.
2. "I approved a coffee grinder for up to $80. With delivery, checkout now says $92.40. Check it with TheWavly before I pay." The answer is **ask first**: the total is above your limit.
3. "I asked for running shoes in UK 9, up to ₹5,000. The order says UK 8 for ₹4,499. Check it with TheWavly." The answer is **stop**: the size is different.

## The two tools

Both only compute an answer. They change nothing and contact no other service.

**`prepare_approval`** (Set what you approve) turns your limits into an approval code.

| Input | What it is |
| --- | --- |
| `items` | What may be bought |
| `max_total`, `currency` | The most to pay for one order. INR, USD, EUR, GBP, AUD, CAD, SGD or AED |
| `stores`, `max_quantity`, `delivery_area`, `payees` | Optional, when you named them. The area is a city or postcode, not a street address |
| `requirements` | Optional details, such as size M, refundable, or at least 128 GB |

**`check_purchase`** (Check an order) compares an order with the code. It returns the decision, a one-line summary, each difference (what you approved and what the order shows) and the details that match.

If you accept a difference, say so. Your assistant makes a new approval with your new limit.

## What is sent and kept

The assistant sends the limits and the order details to `https://thewavly.com` over HTTPS. TheWavly uses them to answer and does not store them. Your limits travel inside the approval code, which stays in your conversation and works for 30 days.

To limit abuse, a hash of the network address a check came from is counted and kept for up to a day. The web host logs that a request was made, not what was in it. TheWavly does not sell this data, show advertising or train AI models on it. See the [privacy notice](https://thewavly.com/privacy) and [terms](https://thewavly.com/terms).

If something that looks like a card number is sent by mistake, the check is refused and the number is not repeated.

## What it cannot do

- It compares the details your assistant gives it. It does not open the store's page, or confirm that a store is honest or a product is genuine.
- It looks at one order at a time. It does not add up what you spent before.
- It gives an answer. It cannot block a payment.

If an answer looks wrong, check that the item, total and details in the order are the ones on the store's page.

## Help

Use the [contact page](https://thewavly.com/contact) or [open an issue](https://github.com/rudraswami/thewavly-open/issues). To report a security problem, see [SECURITY.md](../SECURITY.md).

Businesses that build agents can use [the API and SDKs](../README.md), which add signed receipts, approval links and a dashboard.
