"""TheWavly Guard for any agent framework: hold a payment or order function until TheWavly answers.

A TheWavly check the agent is told to make is advisory: an agent that has been talked into something can skip it. Guard
the function your tool calls to pay instead, and give the guarded function to LangChain, CrewAI, the OpenAI Agents SDK
or your own loop. The signature, type hints and docstring are kept, so frameworks build the same tool schema.

    from thewavly import Wavly
    from thewavly.guard import guard

    wavly = Wavly(os.environ["WAVLY_API_KEY"])

    def cart_purchase(cart_id: str):                     # read the real total from the shop, not the quote
        cart = shop.cart(cart_id)
        return {"item": "Food order", "amount_paise": cart.total_paise, "merchant": cart.store, "payee": cart.upi_id}

    @guard(wavly, mandate=os.environ["WAVLY_MANDATE"], purchase=cart_purchase, reference=lambda order, *a, **k: order["id"])
    def place_order(cart_id: str) -> dict:
        \"\"\"Place the order for a cart and pay for it.\"\"\"
        return shop.place_order(cart_id)

In enforce mode, Guard handles each decision as follows.

- **proceed** runs the function after the final purchase and hold check. Guard reports the outcome with
  ``reference(result, *args, **kwargs)``. A string result gets the receipt link appended. A dict gets a ``wavly`` key.
- **ask** returns the approval link when available. Retry after approval. The final check still applies.
- **stop** blocks the function call.

When the function is not called, the guarded function returns ``{"ordered": False, "decision": ..., "message": ...}``
with ``check_id`` and ``approval_url`` where there are any. The mandate comes from your code, never from the agent's
arguments. Anything the Guard cannot read or check fails closed: nothing is ordered.

Watch mode, for a pilot beside a live agent: ``@guard(wavly, mode="watch", ...)`` (or a client made with
``Wavly(key, mode="watch")``). The function always runs and its result and errors are returned unchanged; each order is
recorded as a watch-only check, so the report shows what TheWavly would have asked about or stopped. If the order cannot
be read or TheWavly cannot be reached, the function still runs (fail open) and the check is skipped.
"""
from __future__ import annotations

import asyncio
import contextvars
import functools
import hashlib
import inspect
import json
import logging
import re
import threading
import time
from typing import Any, Callable, Dict, Optional

__all__ = ["guard"]
JSON = Dict[str, Any]


def _refusal(message: str, decision: str, check_id: Optional[str] = None, approval_url: Optional[str] = None) -> JSON:
    out: JSON = {"ordered": False, "decision": decision, "message": message}
    if check_id:
        out["check_id"] = check_id
    if approval_url:
        out["approval_url"] = approval_url
    return out


def _normalise(p: Any) -> Optional[JSON]:
    if not isinstance(p, dict):
        return None
    spec = dict(p)
    if "amount_paise" not in spec and "amount_rupees" in spec:
        try:
            spec["amount_paise"] = int(round(float(spec.pop("amount_rupees")) * 100))
        except (TypeError, ValueError):
            return None
    amount = spec.get("amount_paise")
    if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
        return None
    if spec.get("items") is None:
        return spec if isinstance(spec.get("item"), str) and spec["item"] else None
    # A cart: every line must be readable, or the whole order is not. A line is never skipped.
    lines = spec["items"]
    if not isinstance(lines, (list, tuple)) or not lines or not all(_line(x) for x in lines):
        return None
    return spec


def _line(x: Any) -> bool:
    if not isinstance(x, dict) or not isinstance(x.get("item"), str) or not x["item"]:
        return False
    n = x.get("quantity", 1)
    return type(n) is int and n >= 1


def _snapshot(raw: Any) -> Optional[str]:
    """Freeze the normalized JSON before handing control to the SDK or a worker thread."""
    try:
        spec = _normalise(raw)
        if spec is not None and spec.get("ordered") is not False:
            return json.dumps(spec, sort_keys=True, allow_nan=False)
    except Exception:
        pass
    return None


def _held(check: JSON) -> bool:
    return bool(check.get("id")) and check.get("status") == "held" and check.get("mode") != "watch"


def _final_refusal(check: JSON, checked: str, raw: Any) -> Optional[JSON]:
    final = _snapshot(raw)
    expires = check.get("hold_expires_at")
    if not _held(check):
        message = "This order has no active hold."
    elif type(expires) not in (int, float) or not time.time() < expires < float("inf"):
        message = "The hold for this order has expired or has no valid expiry."
    elif final is None:
        message = "TheWavly Guard could not read the final order."
    elif checked != final:
        message = "The order changed after it was checked."
    else:
        return None
    return _refusal(message + " Nothing was ordered. Check the current purchase again.", "stop", check.get("id"))


class _Gate:
    """The decision for one purchase, remembering purchases the user is being asked about."""

    def __init__(self, wavly: Any, mandate: str, agent: Optional[str], name: str):
        self.wavly, self.mandate, self.agent, self.name = wavly, mandate, agent, name
        self.waiting: Dict[str, JSON] = {}  # In-flight creation or current ask, by purchase key.
        self._lock = threading.Lock()

    def decide(self, snapshot: str):
        """Returns (check, None) to go ahead, or (None, refusal)."""
        key = hashlib.sha256((self.name + "\n" + snapshot).encode()).hexdigest()
        reservation = None
        try:
            with self._lock:
                entry = self.waiting.get(key)
                if entry is None:
                    reservation = {"creating": True}
                    self.waiting[key] = reservation
                elif entry.get("creating"):
                    return None, _refusal("Another call is checking this purchase. Wait for its result before retrying.", "stop")
            if entry is not None:
                c = self.wavly.checks.retrieve(entry["id"])
                answer = (c.get("approval") or {}).get("status")
                # Sync callers and asyncio workers share this gate. Lock only the map, never the SDK call.
                with self._lock:
                    if self.waiting.get(key) is not entry or c.get("id") != entry["id"]:
                        return None, _refusal("STOP: This approval is no longer available to this call. Check the order status before retrying.", "stop", entry["id"])
                    if answer != "pending":
                        del self.waiting[key]
                if answer == "approved":
                    if _held(c):
                        return c, None
                    return None, _refusal("The approved order no longer has an active hold (%s). Nothing was ordered." % c.get("status"), "stop", c["id"])
                if answer == "pending":
                    url = c["approval"].get("url")
                    return None, _refusal("ASK FIRST: still waiting for the user's answer. Nothing was ordered." +
                                          (" The approval link: " + url if url else ""), "ask", c["id"], url)
                return None, _refusal("STOP: the user did not approve this order (%s). Nothing was ordered. Do not retry." % (answer or c.get("status")), "stop", c["id"])
            # The approval key, signature input and request must all describe the same value.
            body: JSON = {"mandate": self.mandate, "purchase": json.loads(snapshot)}
            if self.agent:
                body["agent"] = self.agent
            c = self.wavly.checks.create(body)
            why = ", ".join(r.get("label") or re.sub(r"_paise$", "", r.get("field", "")) for r in c.get("results", []) if r.get("result") != "match")
            if c["decision"] == "proceed":
                return c, None
            if c["decision"] == "ask":
                with self._lock:
                    self.waiting[key] = {"id": c["id"]}
                url = (c.get("approval") or {}).get("url")
                delivery = "Send the user this link to approve or decline: " + url if url else "Wait for the user's answer"
                return None, _refusal("ASK FIRST: this order goes beyond what the user approved (%s). Nothing was ordered. %s. Once they approve, make the same call again."
                                      % (why, delivery), "ask", c["id"], url)
            return None, _refusal("STOP: this order is not what the user approved (%s). Nothing was ordered. Tell the user; do not retry." % why, "stop", c["id"])
        except Exception as e:  # fail closed: no answer from TheWavly means no order
            return None, _refusal("TheWavly could not check this order (%s), so it was not placed. Try again shortly." % str(e)[:120], "error")
        finally:
            if reservation is not None:
                with self._lock:
                    if self.waiting.get(key) is reservation:
                        del self.waiting[key]

    def watch(self, purchase: Optional[JSON]) -> Optional[JSON]:
        """Watch mode: record a watch-only check and return it, or None. Never raises."""
        try:
            if purchase is None:
                raise ValueError("could not read the item and amount of this order")
            body: JSON = {"mandate": self.mandate, "purchase": purchase, "mode": "watch"}
            if self.agent:
                body["agent"] = self.agent
            c = self.wavly.checks.create(body)
            return c if isinstance(c, dict) and c.get("id") else None
        except Exception as e:
            _watch_error(self.wavly, e)
            return None

    def cancel(self, check: JSON) -> None:
        if _held(check):
            try:
                self.wavly.checks.report_outcome(check["id"], {"status": "cancelled"})
            except Exception:
                pass  # A reporting outage must never turn a refusal into an order.

    def report(self, check: JSON, ok: bool, reference: Any = None) -> None:
        try:
            if ok:
                ref = str(reference or "%s-%d" % (self.name, int(time.time() * 1000)))[:120]
                self.wavly.checks.report_outcome(check["id"], {"status": "paid", "payment_reference": ref})
            else:
                self.wavly.checks.report_outcome(check["id"], {"status": "failed"})
        except Exception:
            pass


def _watch_error(wavly: Any, e: Exception) -> None:
    try:
        if getattr(wavly, "mode", None) == "watch" and callable(getattr(wavly, "_watch_error", None)):
            wavly._watch_error(e)
        else:
            logging.getLogger("thewavly").warning("TheWavly watch mode: the check was skipped: %s", e)
    except Exception:
        pass


_current: "contextvars.ContextVar[Optional[JSON]]" = contextvars.ContextVar("wavly_guard_current", default=None)


def checkout_headers() -> Optional[Dict[str, str]]:
    """Inside a guarded function: the headers to send a store that takes TheWavly (Wavly-Agent and Wavly-Payment-Token),
    or None when the client has no agent identity or the check carries no payment token."""
    cur = _current.get()
    return dict(cur["headers"]) if cur and cur.get("headers") else None


def current_check() -> Optional[JSON]:
    """Inside a guarded function: the TheWavly check that allowed this call."""
    cur = _current.get()
    return cur["check"] if cur else None


def _headers_for(wavly: Any, check: JSON, agent: Optional[str]) -> Optional[Dict[str, str]]:
    ident = (getattr(wavly, "agent", None) or {}).get("id") or agent
    if not ident:
        return None
    token = (check.get("payment_token") or {}).get("token")
    if not token:
        try:
            token = wavly.checks.payment_token(check["id"])["token"]
        except Exception:
            token = None
    return {"Wavly-Agent": ident, "Wavly-Payment-Token": token} if token else None


def _with_receipt(result: Any, check: JSON) -> Any:
    url = check.get("verify_url")
    if not url:
        return result
    if isinstance(result, str):
        return result + "\n\nChecked by TheWavly before payment. Proof for the user: " + url
    if type(result) is dict:
        return {**result, "wavly": {"decision": "proceed", "check_id": check["id"], "verify_url": url}}
    return result


def guard(wavly: Any, *, mandate: str, purchase: Callable[..., Any], reference: Optional[Callable[..., Any]] = None,
          agent: Optional[str] = None, name: Optional[str] = None, mode: Optional[str] = None) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """A decorator that holds a payment or order function until TheWavly answers. Works on sync and async functions.

    ``purchase(*args, **kwargs)`` receives the function's own arguments and returns the purchase to check: ``item`` (or
    ``items`` for a cart: a list of ``{"item", "item_id", "quantity"}``), ``amount_paise`` in the currency's smallest unit,
    ``currency``, and every relevant field, including ``merchant``, ``payee`` and ``terms``.
    Make this a repeatable, read-only lookup. In enforce mode Guard reads it again after proceed or approval
    and requires the same normalized JSON and an unexpired hold. The merchant must still verify the approved
    details atomically at checkout. Watch mode reads once.
    """
    if wavly is None:
        raise ValueError("TheWavly Guard needs a TheWavly client")
    if not str(mandate or "").startswith("mdt_"):
        raise ValueError("TheWavly Guard needs the mandate id (mdt_…) from your configuration, never from the agent")
    if not callable(purchase):
        raise ValueError("TheWavly Guard needs purchase(*args, **kwargs), returning the purchase to check")
    if mode not in (None, "enforce", "watch"):
        raise ValueError('TheWavly Guard mode must be "enforce" or "watch"')
    watch = (mode or getattr(wavly, "mode", "enforce")) == "watch"

    def wrap(fn: Callable[..., Any]) -> Callable[..., Any]:
        gate = _Gate(wavly, mandate, agent, name or getattr(fn, "__name__", "payment"))

        def read(args: tuple, kwargs: dict) -> Any:
            try:
                return purchase(*args, **kwargs)
            except Exception as e:
                return _refusal("TheWavly Guard could not read this order (%s). Nothing was ordered." % str(e)[:120], "error")

        def unreadable() -> JSON:
            return _refusal("TheWavly Guard could not read the item and amount of this order. Nothing was ordered.", "error")

        def ref(result: Any, args: tuple, kwargs: dict) -> Any:
            try:
                return reference(result, *args, **kwargs) if reference else None
            except Exception:
                return None

        def watch_spec(raw: Any) -> Optional[JSON]:
            return None if isinstance(raw, dict) and raw.get("ordered") is False else _normalise(raw)

        if watch and inspect.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def watched_async(*args: Any, **kwargs: Any) -> Any:
                raw = read(args, kwargs)
                if inspect.isawaitable(raw):
                    try:
                        raw = await raw
                    except Exception:
                        raw = None
                check = await asyncio.to_thread(gate.watch, watch_spec(raw))
                if not check:
                    return await fn(*args, **kwargs)
                token = _current.set({"check": check, "headers": None})
                try:
                    result = await fn(*args, **kwargs)
                except BaseException:
                    _current.reset(token)
                    await asyncio.to_thread(gate.report, check, False)
                    raise
                _current.reset(token)
                await asyncio.to_thread(gate.report, check, True, ref(result, args, kwargs))
                return result
            return watched_async

        if watch:
            @functools.wraps(fn)
            def watched(*args: Any, **kwargs: Any) -> Any:
                check = gate.watch(watch_spec(read(args, kwargs)))
                if not check:
                    return fn(*args, **kwargs)
                token = _current.set({"check": check, "headers": None})
                try:
                    result = fn(*args, **kwargs)
                except BaseException:
                    gate.report(check, False)
                    raise
                finally:
                    _current.reset(token)
                gate.report(check, True, ref(result, args, kwargs))
                return result
            return watched

        if inspect.iscoroutinefunction(fn):
            async def read_async(args: tuple, kwargs: dict) -> Any:
                raw = read(args, kwargs)
                if inspect.isawaitable(raw):
                    try:
                        raw = await raw
                    except Exception as e:
                        raw = _refusal("TheWavly Guard could not read this order (%s). Nothing was ordered." % str(e)[:120], "error")
                return raw

            @functools.wraps(fn)
            async def guarded_async(*args: Any, **kwargs: Any) -> Any:
                raw = await read_async(args, kwargs)
                if isinstance(raw, dict) and raw.get("ordered") is False:
                    return raw
                snapshot = _snapshot(raw)
                if snapshot is None:
                    return unreadable()
                check, refusal = await asyncio.to_thread(gate.decide, snapshot)
                if refusal:
                    return refusal
                try:
                    headers = await asyncio.to_thread(_headers_for, wavly, check, agent)
                    refusal = _final_refusal(check, snapshot, await read_async(args, kwargs))
                except BaseException:
                    await asyncio.to_thread(gate.cancel, check)
                    raise
                if refusal:
                    await asyncio.to_thread(gate.cancel, check)
                    return refusal
                token = _current.set({"check": check, "headers": headers})
                try:
                    result = await fn(*args, **kwargs)
                except BaseException:
                    _current.reset(token)
                    await asyncio.to_thread(gate.report, check, False)
                    raise
                _current.reset(token)
                await asyncio.to_thread(gate.report, check, True, ref(result, args, kwargs))
                return _with_receipt(result, check)
            return guarded_async

        @functools.wraps(fn)
        def guarded(*args: Any, **kwargs: Any) -> Any:
            raw = read(args, kwargs)
            if isinstance(raw, dict) and raw.get("ordered") is False:
                return raw
            snapshot = _snapshot(raw)
            if snapshot is None:
                return unreadable()
            check, refusal = gate.decide(snapshot)
            if refusal:
                return refusal
            try:
                headers = _headers_for(wavly, check, agent)
                refusal = _final_refusal(check, snapshot, read(args, kwargs))
            except BaseException:
                gate.cancel(check)
                raise
            if refusal:
                gate.cancel(check)
                return refusal
            token = _current.set({"check": check, "headers": headers})
            try:
                result = fn(*args, **kwargs)
            except BaseException:
                gate.report(check, False)
                raise
            finally:
                _current.reset(token)
            gate.report(check, True, ref(result, args, kwargs))
            return _with_receipt(result, check)
        return guarded

    return wrap
