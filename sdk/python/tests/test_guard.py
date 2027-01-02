"""Tests for thewavly.guard: the payment function runs only when TheWavly says proceed, or after the user approves.

The live tests run when WAVLY_TEST_BASE_URL and WAVLY_TEST_KEY (a test key) are set.
"""
import asyncio
import inspect
import io
import json
import os
import sys
import threading
import time
import unittest
import urllib.request
from unittest.mock import Mock, patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from thewavly import Wavly  # noqa: E402
from thewavly.guard import guard, checkout_headers, current_check  # noqa: E402

BASE, KEY = os.environ.get("WAVLY_TEST_BASE_URL"), os.environ.get("WAVLY_TEST_KEY")
CARTS = {"c1": {"store": "Demo Kitchen", "upi_id": "demokitchen@okhdfc", "total_paise": 56100},
         "c2": {"store": "Shake Partner", "upi_id": "partner@okaxis", "total_paise": 30000}}


def from_cart(cart_id: str, **_):
    c = CARTS[cart_id]
    return {"item": "Food order", "amount_paise": c["total_paise"], "merchant": c["store"], "payee": c["upi_id"]}


class Offline(unittest.TestCase):
    def test_keeps_the_signature_and_docstring_frameworks_read(self):
        @guard(object(), mandate="mdt_x", purchase=from_cart)
        def place_order(cart_id: str, note: str = "") -> dict:
            """Place the order for a cart and pay for it."""
            return {}
        self.assertEqual(place_order.__name__, "place_order")
        self.assertEqual(place_order.__doc__, "Place the order for a cart and pay for it.")
        self.assertEqual(list(inspect.signature(place_order).parameters), ["cart_id", "note"])

    def test_needs_a_mandate_from_configuration(self):
        with self.assertRaises(ValueError):
            guard(object(), mandate="", purchase=from_cart)
        with self.assertRaises(ValueError):
            guard(None, mandate="mdt_x", purchase=from_cart)

    def test_fails_closed_without_wavly(self):
        class Down:
            class checks:
                @staticmethod
                def create(body):
                    raise ConnectionError("network down")
        orders = []

        @guard(Down(), mandate="mdt_x", purchase=from_cart)
        def place_order(cart_id: str):
            orders.append(cart_id)
        self.assertEqual(place_order("c1")["decision"], "error")
        self.assertEqual(place_order("nope")["decision"], "error")
        self.assertEqual(orders, [])


    def test_a_cart_is_sent_whole_and_an_unreadable_line_blocks_it(self):
        sent, orders = [], []

        class Yes:
            class checks:
                @staticmethod
                def create(body):
                    sent.append(body["purchase"])
                    return {"id": "chk_1", "decision": "proceed", "status": "held", "hold_expires_at": time.time() + 600}

                @staticmethod
                def report_outcome(*a, **k):
                    return None

        def order(purchase):
            return guard(Yes(), mandate="mdt_x", purchase=lambda: purchase)(lambda: orders.append(1) or "ordered")()
        milk = {"item": "Milk", "item_id": "sku_1", "quantity": 2}
        cart = {"items": [milk, {"item": "Bread"}], "amount_paise": 900, "currency": "USD"}
        self.assertEqual(order(cart), "ordered")
        self.assertEqual(sent, [cart])
        for lines in ([], "Milk", [milk, "Bread"], [milk, {"item": ""}], [milk, {"item_id": "sku_2"}], [milk, {"item": "Bread", "quantity": 0}],
                      [milk, {"item": "Bread", "quantity": True}], [milk, {"item": "Bread", "quantity": "2"}]):
            self.assertEqual(order({**cart, "items": lines})["decision"], "error", lines)
        self.assertEqual((len(sent), len(orders)), (1, 1))

    def test_watch_mode_fails_open(self):
        class Down:
            mode = "watch"
            errors = []

            def _watch_error(self, e):
                self.errors.append(str(e))

            class checks:
                @staticmethod
                def create(body):
                    raise ConnectionError("network down")
        orders = []
        down = Down()

        @guard(down, mandate="mdt_x", purchase=from_cart)
        def place_order(cart_id: str):
            orders.append(cart_id)
            return "ok " + cart_id
        self.assertEqual(place_order("c1"), "ok c1")
        self.assertEqual(place_order("nope"), "ok nope", "an unreadable order still goes through in watch mode")
        self.assertEqual(orders, ["c1", "nope"])
        self.assertEqual(len(down.errors), 2)

        @guard(down, mandate="mdt_x", purchase=from_cart, mode="watch")
        async def pay(cart_id: str) -> str:
            return "paid " + cart_id
        self.assertEqual(asyncio.run(pay("c2")), "paid c2")
        with self.assertRaises(ValueError):
            guard(down, mandate="mdt_x", purchase=from_cart, mode="shadow")

    def test_client_watch_mode_never_raises(self):
        seen = []
        wavly = Wavly("sk_test_x", base_url="http://127.0.0.1:9", mode="watch", on_watch_error=seen.append)
        self.assertEqual((wavly.timeout, wavly.max_retries), (3.0, 1))
        c = wavly.checks.create({"mandate": "mdt_x", "purchase": {"item": "x", "amount_paise": 100}})
        self.assertEqual((c["mode"], c["status"], c["id"]), ("watch", "unchecked", None))
        self.assertIsNone(wavly.checks.report_outcome(None, {"status": "paid"}))
        self.assertEqual(len(seen), 1)
        self.assertTrue(Wavly.allows_payment(c))
        self.assertFalse(Wavly.allows_payment({"mode": "enforce", "status": "blocked"}))
        with self.assertRaises(ValueError):
            Wavly("sk_test_x", mode="shadow")


class Boundary(unittest.TestCase):
    def setUp(self):
        self.cart = {"item": "Food order", "amount_paise": 56100, "terms": {"refundable": True}}
        self.purchase = Mock(return_value=self.cart)
        self.orders = []
        self.check = {"id": "chk_1", "decision": "proceed", "status": "held", "hold_expires_at": int(time.time()) + 60}
        self.requests = []
        self.client = Wavly("sk_test_x", opener=self.respond, max_retries=0)

    def respond(self, req, timeout):
        self.requests.append((req.selector, json.loads(req.data) if req.data else None))
        return io.BytesIO(json.dumps(self.check).encode())

    def order(self, cart_id):
        self.orders.append(cart_id)
        return "paid"

    def tool(self, **options):
        return guard(self.client, mandate="mdt_x", purchase=self.purchase, **options)(self.order)

    def assert_blocked(self, result):
        self.assertEqual(self.orders, [])
        self.assertEqual((result["ordered"], result["decision"], result["check_id"]), (False, "stop", "chk_1"))
        self.assertEqual(self.requests[-1], ("/v1/checks/chk_1/outcome", {"status": "cancelled"}))
        self.assertEqual(len(self.requests), 2)

    def test_changed_terms_during_check(self):
        def respond(req, timeout):
            response = self.respond(req, timeout)
            self.cart["terms"] = {"refundable": False}
            return response
        self.client._open = respond
        self.assert_blocked(self.tool()("c1"))

    def test_in_place_mutation_during_check(self):
        def respond(req, timeout):
            response = self.respond(req, timeout)
            self.cart["terms"]["refundable"] = False
            return response
        self.client._open = respond
        self.assert_blocked(self.tool()("c1"))

    def test_delayed_create_consumes_original_terms_even_if_cart_changes_back(self):
        create = self.client.checks.create

        def delayed(body):
            self.cart["terms"]["refundable"] = False
            try:
                return create(body)
            finally:
                self.cart["terms"]["refundable"] = True

        self.client.checks.create = delayed
        self.assertEqual(self.tool()("c1"), "paid")
        self.assertEqual(self.requests[0][1]["purchase"]["terms"], {"refundable": True})
        self.assertEqual(self.orders, ["c1"])
        self.assertEqual(self.purchase.call_count, 2)

    def test_sdk_retry_reuses_serialized_bytes_and_idempotency_key(self):
        attempts = []

        def retry(req, timeout):
            if req.selector == "/v1/checks":
                attempts.append((req.data, req.get_header("Idempotency-key")))
                if len(attempts) == 1:
                    self.cart["terms"]["refundable"] = False
                    raise ConnectionError("retry")
                self.cart["terms"]["refundable"] = True
            return self.respond(req, timeout)

        self.client = Wavly("sk_test_x", opener=retry, max_retries=1)
        with patch("thewavly.time.sleep"):
            self.assertEqual(self.tool()("c1"), "paid")
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0], attempts[1])
        self.assertTrue(attempts[0][1])
        self.assertEqual(json.loads(attempts[0][0])["purchase"]["terms"], {"refundable": True})
        self.assertEqual(self.orders, ["c1"])

    def test_approved_retry_checks_again_after_header_lookup(self):
        self.check.update(decision="ask", status="awaiting_approval", approval={"status": "pending", "url": "/approve"})
        pay = self.tool(agent="shopbot")
        self.assertEqual(pay("c1")["decision"], "ask")
        self.assertEqual(pay("c1")["decision"], "ask")
        with patch.object(self.client.checks, "retrieve", side_effect=ConnectionError("offline")):
            self.assertEqual(pay("c1")["decision"], "error")
        self.assertEqual(self.purchase.call_count, 3)
        self.assertEqual(self.orders, [])

        def issue_token(check_id):
            self.cart["terms"]["refundable"] = False
            return {"token": "test"}

        self.check.update(status="held", approval={"status": "approved"})
        self.client.checks.payment_token = issue_token
        result = pay("c1")
        self.assertEqual(self.orders, [])
        self.assertEqual((result["ordered"], result["decision"]), (False, "stop"))
        self.assertEqual(self.requests[-2:], [("/v1/checks/chk_1", None), ("/v1/checks/chk_1/outcome", {"status": "cancelled"})])
        self.assertEqual(self.purchase.call_count, 5)

        self.cart["terms"]["refundable"] = True
        self.check.update(id="chk_2", status="awaiting_approval", approval={"status": "pending"})
        self.assertEqual(pay("c1")["check_id"], "chk_2")
        self.assertEqual(self.requests[-1][0], "/v1/checks")
        self.assertEqual(self.orders, [])

    def test_wrong_check_cannot_claim_an_ask_and_denial_clears_it(self):
        self.check.update(decision="ask", status="awaiting_approval", approval={"status": "pending"})
        pay = self.tool()
        self.assertEqual(pay("c1")["check_id"], "chk_1")
        self.check.update(id="other", status="held", approval={"status": "approved"})
        self.assertEqual(pay("c1")["decision"], "stop")
        self.check.update(id="chk_1", status="declined", approval={"status": "declined"})
        self.assertEqual(pay("c1")["decision"], "stop")
        self.check.update(id="chk_2", status="awaiting_approval", approval={"status": "pending"})
        self.assertEqual(pay("c1")["check_id"], "chk_2")
        self.assertEqual([path for path, _ in self.requests],
                         ["/v1/checks", "/v1/checks/chk_1", "/v1/checks/chk_1", "/v1/checks"])
        self.assertEqual(self.orders, [])

    def test_approved_retry_requires_a_live_hold(self):
        for status in ("expired", "held"):
            with self.subTest(status=status):
                self.requests.clear()
                self.check.update(decision="ask", status="awaiting_approval", approval={"status": "pending"})
                pay = self.tool()
                self.assertEqual(pay("c1")["decision"], "ask")
                self.check.update(status=status, approval={"status": "approved"}, hold_expires_at=1)
                result = pay("c1")
                self.assertEqual(self.orders, [])
                self.assertEqual((result["ordered"], result["decision"]), (False, "stop"))
                self.assertIn("expired", result["message"])
                if status == "held":
                    self.assertEqual(self.requests[-1], ("/v1/checks/chk_1/outcome", {"status": "cancelled"}))
                else:
                    self.assertEqual(len(self.requests), 2, "the server already expired this hold")

    def test_expiry_at_end_of_final_read(self):
        self.check["hold_expires_at"] = 100
        with patch("thewavly.guard.time.time", return_value=99) as clock:
            def read(cart_id):
                if self.purchase.call_count == 2:
                    clock.return_value = 100
                return self.cart
            self.purchase.side_effect = read
            result = self.tool()("c1")
        self.assert_blocked(result)
        self.assertIn("expired", result["message"])

    def test_invalid_expiry_or_inactive_hold(self):
        for expiry in (None, True, "9999999999", float("inf"), float("nan"), 1):
            with self.subTest(expiry=expiry):
                self.requests.clear()
                self.check["hold_expires_at"] = expiry
                self.assert_blocked(self.tool()("c1"))
        self.requests.clear()
        self.check.update(status="paid", hold_expires_at=int(time.time()) + 60)
        self.assertEqual(self.tool()("c1")["decision"], "stop")
        self.assertEqual(self.orders, [])
        self.assertEqual(len(self.requests), 1, "do not cancel a paid check")

    def test_final_read_failure_or_invalid_purchase_cancels(self):
        for final in (ConnectionError("shop offline"), None, {"ordered": False},
                      dict(self.cart, terms={"fee": object()}), dict(self.cart, amount_paise=False)):
            with self.subTest(final=final):
                self.requests.clear()
                self.purchase.side_effect = [self.cart, final]
                self.assert_blocked(self.tool()("c1"))

    def test_check_and_cancellation_outages_never_place_an_order(self):
        pay = self.tool()
        with patch.object(self.client.checks, "create", side_effect=ConnectionError("offline")):
            self.assertEqual(pay("c1")["decision"], "error")
        self.purchase.side_effect = [self.cart, dict(self.cart, amount_paise=70000)]
        with patch.object(self.client.checks, "report_outcome", side_effect=ConnectionError("offline")) as report:
            result = pay("c1")
        report.assert_called_once_with("chk_1", {"status": "cancelled"})
        self.assertEqual((result["ordered"], result["decision"]), (False, "stop"))
        self.assertEqual(self.orders, [])

    def test_unserializable_purchase_never_reaches_check(self):
        self.cart["terms"]["fee"] = float("nan")
        self.assertEqual(self.tool()("c1")["decision"], "error")
        self.assertEqual((self.requests, self.orders), ([], []))

    def test_equivalent_normalized_purchase_keeps_receipt_and_reference(self):
        self.purchase.side_effect = [{"item": "Food order", "terms": self.cart["terms"], "amount_rupees": "561"}, self.cart]
        self.check["verify_url"] = "/verify#receipt"
        pay = self.tool(reference=lambda result, cart_id: "ref-" + cart_id)
        self.assertIn("/verify#receipt", pay("c1"))
        self.assertEqual(self.orders, ["c1"])
        self.assertEqual(self.requests[0][1]["purchase"], self.cart)
        self.assertEqual(self.requests[-1][1], {"status": "paid", "payment_reference": "ref-c1"})
        self.assertIsNone(current_check())

    def test_watch_reads_once_and_leaves_result_unchanged(self):
        self.check.update(mode="watch", decision="stop", status="watched", hold_expires_at=None, verify_url="/verify")
        self.assertEqual(self.tool(mode="watch")("c1"), "paid")
        self.purchase.assert_called_once_with("c1")
        self.assertEqual(self.orders, ["c1"])
        self.assertEqual(self.requests[0][1]["mode"], "watch")
        self.assertEqual(self.requests[-1][1]["status"], "paid")


class AsyncBoundary(Boundary):
    def test_cancelled_final_read_releases_hold_and_propagates(self):
        self.purchase.side_effect = [self.cart, asyncio.CancelledError()]
        with self.assertRaises(asyncio.CancelledError):
            self.tool()("c1")
        self.assertEqual(self.orders, [])
        self.assertEqual(self.requests[-1], ("/v1/checks/chk_1/outcome", {"status": "cancelled"}))

    def tool(self, **options):
        async def read(cart_id):
            await asyncio.sleep(0)
            return self.purchase(cart_id)

        @guard(self.client, mandate="mdt_x", purchase=read, **options)
        async def place_order(cart_id):
            return self.order(cart_id)
        return lambda cart_id: asyncio.run(place_order(cart_id))


class ApprovalRetries(unittest.IsolatedAsyncioTestCase):
    async def test_simultaneous_first_calls(self):
        for asynchronous in (False, True):
            for initial in ("ask", "proceed", "stop", "outage", "watch"):
                with self.subTest(asynchronous=asynchronous, initial=initial):
                    await self.first_calls(asynchronous, initial)

    async def first_calls(self, asynchronous, initial):
        entered, release = threading.Event(), threading.Event()
        creates, orders, outcomes = [], [], []
        client = Mock(agent=None)
        held = {"status": "held", "hold_expires_at": time.time() + 60}
        approved = False

        def create(body):
            amount = body["purchase"]["amount_paise"]
            creates.append(amount)
            check_id = "chk_%d" % len(creates)
            if len(creates) == 1:
                entered.set()
                if not release.wait(5):
                    raise TimeoutError("other calls blocked")
                if initial == "outage":
                    raise ConnectionError("offline")
                if initial == "stop":
                    return {"id": check_id, "decision": "stop"}
            if body.get("mode") == "watch":
                return {"id": check_id, "status": "watched"}
            if amount == 30000 or initial == "proceed":
                return {"id": check_id, "decision": "proceed", **held}
            url = None if initial == "stop" else "/approve/" + check_id
            return {"id": check_id, "decision": "ask", "approval": {"status": "pending", "url": url}}

        def retrieve(check_id):
            if approved:
                return {"id": check_id, **held, "approval": {"status": "approved"}}
            return {"id": check_id, "status": "awaiting_approval", "approval": {"status": "pending"}}

        client.checks.create = create
        client.checks.retrieve = retrieve
        client.checks.report_outcome = lambda check_id, body: outcomes.append((check_id, body["status"]))

        def order(cart_id):
            orders.append((cart_id, current_check()["id"]))
            return cart_id

        async def async_order(cart_id):
            return order(cart_id)

        mode = "watch" if initial == "watch" else "enforce"
        pay = guard(client, mandate="mdt_x", purchase=from_cart, mode=mode)(async_order if asynchronous else order)

        async def call(cart_id="c1"):
            return await pay(cart_id) if asynchronous else await asyncio.to_thread(pay, cart_id)

        owner = asyncio.create_task(call())
        try:
            self.assertTrue(await asyncio.to_thread(entered.wait, 5))
            duplicate = await call()
            self.assertEqual(await call("c2"), "c2")
        finally:
            release.set()
        first = await owner
        if initial == "watch":
            self.assertEqual(creates, [56100, 56100, 30000])
            self.assertEqual(len(orders), 3)
            return
        self.assertEqual(creates, [56100, 30000])
        self.assertEqual((duplicate["ordered"], duplicate["decision"]), (False, "stop"))
        self.assertNotIn("approval_url", duplicate)
        self.assertNotIn("check_id", duplicate)
        if initial == "proceed":
            self.assertEqual(first, "c1")
            self.assertEqual(await call(), "c1")
            self.assertEqual(orders, [("c2", "chk_2"), ("c1", "chk_1"), ("c1", "chk_3")])
        else:
            self.assertEqual(first["decision"], "error" if initial == "outage" else initial)
            ask = first if initial == "ask" else await call()
            self.assertEqual(ask["decision"], "ask")
            if initial == "stop":
                self.assertNotIn("approval_url", ask)
                self.assertNotIn("this link", ask["message"])
            else:
                self.assertEqual(ask["approval_url"], "/approve/" + ask["check_id"])
            pending = await call()
            self.assertEqual((pending["decision"], pending["check_id"]), ("ask", ask["check_id"]))
            self.assertNotIn("approval_url", pending)
            self.assertNotRegex(pending["message"], "None|/approve/")
            self.assertEqual(orders, [("c2", "chk_2")])
            approved = True
            self.assertEqual(await call(), "c1")
            self.assertEqual(orders, [("c2", "chk_2"), ("c1", ask["check_id"])])
            replacement = await call()
            self.assertEqual(replacement["decision"], "ask")
            self.assertNotEqual(replacement["check_id"], ask["check_id"])
        self.assertEqual(outcomes, [(check_id, "paid") for _, check_id in orders])

    async def test_overlapping_retries_claim_one_approval(self):
        for asynchronous in (False, True):
            for late in (None, "approved", "declined"):
                with self.subTest(asynchronous=asynchronous, late=late):
                    await self.run_retries(asynchronous, late)

    async def run_retries(self, asynchronous, late):
        both = threading.Barrier(2, timeout=5)
        release = threading.Event()
        orders, outcomes, retrieved = [], [], []
        client = Mock(agent=None)
        held = {"status": "held", "hold_expires_at": time.time() + 60}
        client.checks.create.side_effect = [
            {"id": "a", "decision": "ask"},
            {"id": "other", "decision": "proceed", **held},
            {"id": "b", "decision": "ask"},
        ]

        def retrieve(check_id):
            retrieved.append(check_id)
            # Both workers must enter retrieve. In replacement cases, keep one there until B exists.
            if check_id == "a" and both.wait() == 0 and late:
                if not release.wait(5):
                    raise TimeoutError("replacement ask never arrived")
                if late == "declined":
                    return {"id": check_id, "status": "declined", "approval": {"status": "declined"}}
            return {"id": check_id, **held, "approval": {"status": "approved"}}

        client.checks.retrieve = retrieve
        client.checks.report_outcome = lambda check_id, body: outcomes.append((check_id, body["status"]))

        def order(cart_id):
            orders.append((cart_id, current_check()["id"]))
            return "paid"

        async def async_order(cart_id):
            return order(cart_id)

        pay = guard(client, mandate="mdt_x", purchase=from_cart)(async_order if asynchronous else order)

        async def call(cart_id="c1"):
            return await pay(cart_id) if asynchronous else await asyncio.to_thread(pay, cart_id)

        self.assertEqual((await call())["check_id"], "a")
        retries = [asyncio.create_task(call()) for _ in range(2)]
        if late:
            try:
                await asyncio.wait(retries, return_when=asyncio.FIRST_COMPLETED)
                self.assertEqual(await call("c2"), "paid")
                self.assertEqual((await call())["check_id"], "b")
            finally:
                release.set()
        results = await asyncio.gather(*retries)
        self.assertEqual(retrieved, ["a", "a"])
        self.assertEqual(results.count("paid"), 1)
        refused = next(r for r in results if r != "paid")
        self.assertEqual((refused["ordered"], refused["decision"], refused.get("check_id")), (False, "stop", "a"))
        expected = [("c1", "a")]
        if late:
            self.assertEqual(await call(), "paid")
            expected.extend([("c2", "other"), ("c1", "b")])
        self.assertEqual(orders, expected)
        self.assertEqual(outcomes, [(check_id, "paid") for _, check_id in expected])


@unittest.skipUnless(BASE and KEY, "set WAVLY_TEST_BASE_URL and WAVLY_TEST_KEY to run against a live TheWavly instance")
class Live(unittest.TestCase):
    def setUp(self):
        self.wavly = Wavly(KEY, base_url=BASE)

    def mandate(self, max_rupees):
        return self.wavly.mandates.create({"instruction": "Two shakes from Demo Kitchen, up to ₹%d" % max_rupees, "approved_by": "py_guard",
                                           "rules": {"items": ["Food order"], "max_amount_paise": max_rupees * 100, "payees": ["demokitchen@okhdfc"]}})["id"]

    def test_proceed_stop_and_ask_then_approve(self):
        orders = []

        @guard(self.wavly, mandate=self.mandate(600), purchase=from_cart, reference=lambda o, *a, **k: o["id"])
        def place_order(cart_id: str) -> dict:
            orders.append(cart_id)
            return {"id": "ord_%d" % len(orders)}
        ok = place_order(cart_id="c1")
        self.assertEqual(ok["id"], "ord_1")
        self.assertIn("/verify#", ok["wavly"]["verify_url"])
        self.assertEqual(self.wavly.checks.retrieve(ok["wavly"]["check_id"])["payment_reference"], "ord_1")
        self.assertEqual(place_order("c2")["decision"], "stop")
        self.assertEqual(orders, ["c1"])

        @guard(self.wavly, mandate=self.mandate(500), purchase=from_cart)
        def pay(cart_id: str) -> str:
            orders.append(cart_id)
            return "Paid"
        ask = pay("c1")
        self.assertEqual((ask["ordered"], ask["decision"]), (False, "ask"))
        self.assertEqual(pay("c1")["decision"], "ask")
        self.assertEqual(len(orders), 1)
        req = urllib.request.Request(ask["approval_url"], data=b"decision=approve", method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded"})
        with urllib.request.urlopen(req) as res:
            self.assertEqual(res.status, 200)
        self.assertRegex(pay("c1"), r"^Paid\n\nChecked by TheWavly before payment\. Proof for the user: .*/verify#")
        self.assertEqual(len(orders), 2)

    def test_changed_cart_after_approval_releases_hold(self):
        orders = []
        terms = {"refundable": True}

        async def purchase(cart_id):
            return {**from_cart(cart_id), "terms": terms}

        @guard(self.wavly, mandate=self.mandate(500), purchase=purchase)
        async def place_order(cart_id):
            orders.append(cart_id)

        ask = asyncio.run(place_order("c1"))
        req = urllib.request.Request(ask["approval_url"], data=b"decision=approve", method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded"})
        with urllib.request.urlopen(req) as res:
            self.assertEqual(res.status, 200)

        retrieve = self.wavly.checks.retrieve

        def change_cart(check_id):
            check = retrieve(check_id)
            terms["refundable"] = False
            return check

        with patch.object(self.wavly.checks, "retrieve", change_cart):
            result = asyncio.run(place_order("c1"))
        self.assertEqual(orders, [])
        self.assertEqual((result["decision"], result["check_id"]), ("stop", ask["check_id"]))
        checked = retrieve(ask["check_id"])
        self.assertEqual(checked["purchase"]["terms"], {"refundable": True})
        self.assertEqual((checked["status"], checked["payment"]["confirmation"]), ("released", "cancelled"))

    def test_async_functions_and_failures(self):
        @guard(self.wavly, mandate=self.mandate(600), purchase=from_cart)
        async def place_order(cart_id: str) -> str:
            return "Ordered " + cart_id
        self.assertTrue(asyncio.run(place_order("c1")).startswith("Ordered c1\n\nChecked by TheWavly"))
        self.assertEqual(asyncio.run(place_order("c2"))["decision"], "stop")

        seen = {}
        real = self.wavly.checks.create

        def spy(body, *a, **k):
            c = real(body, *a, **k)
            seen["id"] = c["id"]
            return c
        self.wavly.checks.create = spy

        @guard(self.wavly, mandate=self.mandate(600), purchase=from_cart)
        def broken(cart_id: str):
            raise RuntimeError("gateway down")
        with self.assertRaises(RuntimeError):
            broken("c1")
        self.assertEqual(self.wavly.checks.retrieve(seen["id"])["status"], "released")

    def test_checkout_headers_inside_the_guarded_call(self):
        from test_wavly import _keypair
        handle = "py-guard-%d" % int(time.time() * 1000 % 10 ** 9)
        self.wavly.registry.register({"handle": handle, "name": "Py Guard", "website": "py-guard.in"})
        jwk = _keypair("ed25519")
        self.wavly.registry.add_key(handle, {"jwk": {k: v for k, v in jwk.items() if k != "d"}})
        agent = Wavly(KEY, base_url=BASE, agent={"id": handle, "private_key": jwk})
        seen = {}
        self.assertIsNone(checkout_headers())

        @guard(agent, mandate=self.mandate(600), purchase=from_cart)
        def place_order(cart_id: str) -> dict:
            seen["headers"], seen["check"] = checkout_headers(), current_check()
            return {"id": "ord_py"}
        place_order("c1")
        self.assertEqual(seen["headers"]["Wavly-Agent"], handle)
        self.assertTrue(seen["check"]["agent_verification"]["registry"])
        answer = Wavly.verify_order(handle, seen["headers"]["Wavly-Payment-Token"], base_url=BASE)
        self.assertTrue(answer["payment"]["valid"] or answer["payment"]["status"] == "redeemed")
        self.assertIsNone(checkout_headers(), "the headers do not leak out of the call")

        @guard(agent, mandate=self.mandate(600), purchase=from_cart)
        async def place_async(cart_id: str) -> str:
            return checkout_headers()["Wavly-Agent"]
        self.assertTrue(asyncio.run(place_async("c1")).startswith(handle))

    def test_watch_mode_records_and_never_blocks(self):
        watcher = Wavly(KEY, base_url=BASE, mode="watch")
        orders = []

        @guard(watcher, mandate=self.mandate(500), purchase=from_cart, reference=lambda o, *a, **k: o["id"])
        def place_order(cart_id: str) -> dict:
            orders.append(cart_id)
            return {"id": "ord_w%d" % len(orders)}
        a = place_order("c1")   # over ₹500: would ask
        b = place_order("c2")   # another payee: would stop
        self.assertEqual(orders, ["c1", "c2"])
        self.assertNotIn("wavly", a, "the result is returned unchanged in watch mode")
        listed = self.wavly.checks.list(check_mode="watch", limit=10)["data"]
        mine = {c["payment_reference"]: c for c in listed if c.get("payment_reference") in ("ord_w1", "ord_w2")}
        self.assertEqual(mine["ord_w1"]["decision"], "ask")
        self.assertEqual(mine["ord_w2"]["decision"], "stop")
        self.assertEqual({c["mode"] for c in mine.values()}, {"watch"})
        self.assertEqual({c["status"] for c in mine.values()}, {"paid"})
        self.assertIsNone(mine["ord_w1"].get("approval"))
        report = watcher.reports.checks(check_mode="watch")
        self.assertGreaterEqual(report["totals"]["watch"]["would_ask"], 1)
        self.assertGreaterEqual(report["totals"]["watch"]["would_stop"], 1)


if __name__ == "__main__":
    unittest.main()
