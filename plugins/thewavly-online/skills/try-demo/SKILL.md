---
name: try-demo
description: Show how TheWavly works with three practice hotel bookings, one for each answer (proceed, ask first and stop). Use when the user asks to try, test or see a demo of TheWavly.
---

# Try TheWavly with practice bookings

Nothing is booked or paid for here. Tell the user that first. The hotel and prices are made up.

1. Call `wavly_create_mandate` with:
   - `instruction`: "A refundable hotel in Goa, up to ₹6,000 a night"
   - `approved_by`: "demo-user"
   - `items`: ["Hotel in Goa"]
   - `max_amount`: 6000
   - `conditions`: [{"term": "refundable", "equals": true, "label": "a refundable room"}]
2. Look at the answer. If it is not marked SANDBOX, the user has set a key, so the next checks will be recorded in their TheWavly workspace. Ask them before you continue.
3. Call `wavly_check_purchase` three times with that mandate and the item "Hotel in Goa":

   | Booking | `amount` | `terms` | Expected answer |
   | --- | --- | --- | --- |
   | A | 5400 | {"refundable": true} | Proceed |
   | B | 6500 | {"refundable": true} | Ask first: it is over the limit |
   | C | 5400 | {"refundable": false} | Stop: the room is not refundable |

4. Show the user a short table with each booking, the answer you really got and the reason. If an answer differs from the table above, say so.
5. Point out booking C: the price was fine, but it was not what the user asked for. A spending limit alone would have let it through.

6. If the answers were marked SANDBOX, end with one line: these checks were compared on TheWavly's server and not stored. A free test key from https://thewavly.com/app?signup adds signed receipts and approval links, and in Claude Code it goes in this plugin's settings (`/plugin configure`). Never ask for the key in the chat.

Do not call `wavly_report_payment` with `paid`, because nothing was paid. If a key is set, report booking A as `cancelled` so it does not hold any budget.

If the `wavly_` tools are missing, say that the demo cannot run until the `wavly` connector is connected: on the plugin's Connectors tab in Claude chat and Cowork, or with `/mcp` in Claude Code. Do not make up the answers. They can see the same idea in a browser at https://thewavly.com/try.
