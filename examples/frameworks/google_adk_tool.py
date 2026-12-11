"""TheWavly Guard with Google's Agent Development Kit (google-adk)."""
import os

from thewavly import Wavly
from thewavly.guard import guard

import shop

# WAVLY_MODE=watch for a pilot: every order goes through and TheWavly only records what it would have said
wavly = Wavly(os.environ["WAVLY_API_KEY"], base_url=os.environ.get("WAVLY_BASE_URL", "https://thewavly.com"),
              mode=os.environ.get("WAVLY_MODE", "enforce"))


@guard(wavly, mandate=os.environ["WAVLY_MANDATE"], purchase=shop.cart_purchase,
       reference=lambda order, *a, **k: order["order_id"])
def place_order(cart_id: str) -> dict:
    """Place the order for a cart and pay for it.

    Args:
        cart_id: The cart to order.
    """
    return shop.place_order(cart_id)

# Use it:  Agent(name="shopper", model=…, instruction=…, tools=[place_order])   # ADK wraps it as a FunctionTool
