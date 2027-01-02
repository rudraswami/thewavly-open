"""TheWavly Python SDK: check every agent purchase against what the user approved.

No dependencies for the API. Verifying signed tokens offline needs the `cryptography` package
(``pip install "thewavly[verify]"``).

    from thewavly import Wavly
    wavly = Wavly(os.environ["WAVLY_API_KEY"])
    mandate = wavly.mandates.create({"instruction": "Buy Amma a saree for up to ₹2,500", "approved_by": "user_7f3",
                                     "rules": {"items": ["Saree"], "max_amount_paise": 250000}})
    check = wavly.checks.create({"mandate": mandate["id"], "purchase": {"item": "Saree", "amount_paise": 249900}},
                                idempotency_key="order-1042")
    if check["decision"] == "proceed":
        pay()
        wavly.checks.report_outcome(check["id"], {"status": "paid", "payment_reference": "RRN 4416"})

Watch mode, for a pilot beside a live agent: every check is recorded as watch-only, nothing is blocked and nobody is
asked, and an error never reaches your checkout (the check is skipped instead). Pay exactly as you do today:

    wavly = Wavly(key, mode="watch")
    wavly.checks.create({"mandate": mandate_id, "purchase": purchase})      # never raises
    report = wavly.reports.checks(check_mode="watch")                        # what it would have asked about or stopped

An agent in TheWavly's public registry passes its identity once; every check is then signed with its key and counts
toward its public record. At a store that takes TheWavly, send ``Wavly.checkout_headers(check, agent)`` with the order:

    wavly = Wavly(key, agent={"id": "acme-travelbot", "private_key": jwk})   # signing needs ``cryptography``
    check = wavly.checks.create({"mandate": mandate_id, "purchase": purchase})
    requests.post(store + "/checkout", headers=Wavly.checkout_headers(check, "acme-travelbot"), json=order)
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import random
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Optional

import logging

__all__ = ["Wavly", "WavlyError", "DEFAULT_BASE_URL", "canonical", "sign_check", "key_proof", "key_id", "__version__"]
_log = logging.getLogger("thewavly")
__version__ = "0.6.0"
DEFAULT_BASE_URL = "https://thewavly.com"
JSON = Dict[str, Any]


class WavlyError(Exception):
    """An error answer from TheWavly. ``status`` is the HTTP status; ``code`` and ``field`` come from the body."""

    def __init__(self, status: int, body: Optional[JSON]):
        err = (body or {}).get("error") or {}
        super().__init__(err.get("message") or "TheWavly request failed with HTTP %d" % status)
        self.status, self.code, self.field, self.body = status, err.get("code"), err.get("field"), body
        self.request_id = err.get("request_id")


def _b64u(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def _q(params: Optional[JSON]) -> str:
    clean = {k: v for k, v in (params or {}).items() if v is not None}
    return "?" + urllib.parse.urlencode(clean) if clean else ""


def _id(value: str) -> str:
    return urllib.parse.quote(str(value), safe="")


def _api_base(base_url: str) -> str:
    """The secret key (or a payment token) goes with every request, so a base URL must be HTTPS. Plain HTTP is allowed
    only to this machine, for a local TheWavly in development."""
    try:
        u = urllib.parse.urlsplit(str(base_url))
        host = (u.hostname or "").lower()
    except ValueError:
        raise ValueError("TheWavly base_url must be a full URL, such as https://thewavly.com") from None
    if not u.scheme or not host:
        raise ValueError("TheWavly base_url must be a full URL, such as https://thewavly.com")
    local = host in ("localhost", "::1") or (host.startswith("127.") and host.replace(".", "").isdigit())
    if u.scheme != "https" and not (u.scheme == "http" and local):
        raise ValueError("TheWavly base_url must use https (plain http only for localhost), so the secret key is never sent unencrypted")
    if u.username or u.password or u.query or u.fragment:
        raise ValueError("TheWavly base_url must not contain a user name, password, query or fragment")
    return str(base_url).rstrip("/")


class _SameOriginRedirects(urllib.request.HTTPRedirectHandler):
    """urllib's default handler follows a redirect to any site and sends the Authorization header along. A redirect is
    followed only within the same scheme, host and port; any other is refused, so the secret key never leaves."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old, new = urllib.parse.urlsplit(req.full_url), urllib.parse.urlsplit(urllib.parse.urljoin(req.full_url, newurl))
        if (old.scheme, old.netloc) != (new.scheme, new.netloc):
            return None  # not followed: the 3xx answer is raised as an HTTPError
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_opener = urllib.request.build_opener(_SameOriginRedirects())


class _Resource:
    def __init__(self, client: "Wavly"):
        self._c = client


class _Mandates(_Resource):
    def create(self, body: JSON, idempotency_key: Optional[str] = None) -> JSON:
        return self._c.request("POST", "/v1/mandates", body, idempotency_key)

    def import_(self, body: JSON, idempotency_key: Optional[str] = None) -> JSON:
        """Import an AP2 or Verifiable Intent open mandate."""
        return self._c.request("POST", "/v1/mandates/import", body, idempotency_key)

    def retrieve(self, mandate_id: str) -> JSON:
        return self._c.request("GET", "/v1/mandates/" + _id(mandate_id))

    def list(self, **params: Any) -> JSON:
        return self._c.request("GET", "/v1/mandates" + _q(params))

    def revoke(self, mandate_id: str, body: Optional[JSON] = None) -> JSON:
        return self._c.request("POST", "/v1/mandates/" + _id(mandate_id) + "/revoke", body or {})


class _Checks(_Resource):
    def create(self, body: JSON, idempotency_key: Optional[str] = None) -> JSON:
        """With an agent identity, the check names the agent and is signed with its key (unless already signed).

        In watch mode the check is recorded as watch-only and never raises: if it cannot be made, on_watch_error hears
        why and you get ``{"object": "check", "mode": "watch", "id": None, "decision": None, "status": "unchecked", "error": …}``."""
        watch = (body.get("mode") or self._c.mode) == "watch"

        def make() -> JSON:
            b = body
            agent = self._c.agent
            if agent and b.get("agent_signature") is None:
                b = dict(b)
                b.setdefault("agent", agent["id"])
                if agent.get("private_key"):
                    b["agent_signature"] = sign_check(agent["private_key"], b["mandate"], b["purchase"])
            if self._c.mode == "watch" and b.get("mode") is None:
                b = {**b, "mode": "watch"}
            return self._c.request("POST", "/v1/checks", b, idempotency_key)

        if not watch:
            return make()
        try:
            return make()
        except Exception as e:  # watch mode: never break the checkout
            self._c._watch_error(e)
            return {"object": "check", "mode": "watch", "id": None, "decision": None, "status": "unchecked",
                    "error": {"message": str(e), "status": getattr(e, "status", None), "code": getattr(e, "code", None)}}

    def retrieve(self, check_id: str) -> JSON:
        return self._c.request("GET", "/v1/checks/" + _id(check_id))

    def list(self, **params: Any) -> JSON:
        return self._c.request("GET", "/v1/checks" + _q(params))

    def report_outcome(self, check_id: Optional[str], body: JSON, idempotency_key: Optional[str] = None) -> Optional[JSON]:
        """In watch mode, best effort: a skipped check (id None) is ignored, and an error never raises."""
        if self._c.mode != "watch":
            return self._c.request("POST", "/v1/checks/" + _id(check_id) + "/outcome", body, idempotency_key)
        if not check_id:
            return None
        try:
            return self._c.request("POST", "/v1/checks/" + _id(check_id) + "/outcome", body, idempotency_key)
        except Exception as e:
            self._c._watch_error(e)
            return None

    def compare_payment_request(self, check_id: str, request: "str | JSON") -> JSON:
        """What the shop asks to be paid, compared with the check and recorded as evidence: a upi://pay link or QR text,
        or for a card or any other payment {"amount_paise": ..., "currency": ..., "merchant": ...} as its payment page
        shows. A mismatch releases the check's hold. Offline, use Wavly.compare_upi_request(check, request)."""
        return self._c.request("POST", "/v1/checks/" + _id(check_id) + "/payment_request", {"request": request})

    def evidence(self, check_id: str) -> JSON:
        return self._c.request("GET", "/v1/checks/" + _id(check_id) + "/evidence")

    def report_fulfilment(self, check_id: str, status: str, idempotency_key: Optional[str] = None, **fields: Any) -> JSON:
        """Report what happened to the order: delivered, partially_delivered, not_delivered, returned, refunded (with
        amount_paise) or cancelled. Optional: party, items, amount_paise, occurred_at, carrier, tracking_reference, note."""
        return self._c.request("POST", "/v1/checks/" + _id(check_id) + "/fulfilment", {"status": status, **fields}, idempotency_key)

    def fulfilment(self, check_id: str) -> JSON:
        return self._c.request("GET", "/v1/checks/" + _id(check_id) + "/fulfilment")

    def payment_token(self, check_id: str) -> JSON:
        return self._c.request("POST", "/v1/checks/" + _id(check_id) + "/payment_token", {})

    def wait_for_approval(self, check_id: str, interval: float = 3.0, timeout: float = 900.0) -> JSON:
        """Polls until the user answers an ask, or the request expires. Prefer webhooks in production."""
        until = time.monotonic() + timeout
        while True:
            c = self.retrieve(check_id)
            if not c.get("approval") or c["approval"]["status"] != "pending" or time.monotonic() > until:
                return c
            time.sleep(interval)


class _Disputes(_Resource):
    def _p(self, dispute_id: str, action: str = "") -> str:
        return "/v1/disputes/" + _id(dispute_id) + ("/" + action if action else "")

    def create(self, body: JSON, idempotency_key: Optional[str] = None) -> JSON:
        return self._c.request("POST", "/v1/disputes", body, idempotency_key)

    def retrieve(self, dispute_id: str) -> JSON:
        return self._c.request("GET", self._p(dispute_id))

    def list(self, **params: Any) -> JSON:
        return self._c.request("GET", "/v1/disputes" + _q(params))

    def add_evidence(self, dispute_id: str, body: JSON) -> JSON:
        return self._c.request("POST", self._p(dispute_id, "evidence"), body)

    def resolve(self, dispute_id: str, body: JSON) -> JSON:
        """Retained for older clients. Deciding a finding requires a signed-in admin in the dispute desk."""
        return self._c.request("POST", self._p(dispute_id, "resolve"), body)

    def appeal(self, dispute_id: str, body: JSON) -> JSON:
        return self._c.request("POST", self._p(dispute_id, "appeal"), body)

    def assign(self, dispute_id: str, assignee: Optional[str]) -> JSON:
        """Assign to a member by id or email; ``None`` unassigns. An appeal cannot go to its first reviewer."""
        return self._c.request("POST", self._p(dispute_id, "assign"), {"assignee": assignee})

    def invite_party(self, dispute_id: str, party: str, name: str, **fields: Any) -> JSON:
        """Ask the merchant, agent operator or payment provider to respond through a link. The link is returned once.
        Optional: email, include_evidence, expires_in_days."""
        return self._c.request("POST", self._p(dispute_id, "parties"), {"party": party, "name": name, **fields})

    def parties(self, dispute_id: str) -> JSON:
        return self._c.request("GET", self._p(dispute_id, "parties"))

    def revoke_party(self, dispute_id: str, party_id: str) -> JSON:
        return self._c.request("POST", self._p(dispute_id, "parties/" + _id(party_id) + "/revoke"), {})

    def stats(self, days: int = 30) -> JSON:
        """The desk's figures: queue, hours to a finding, share within the deadline, minutes per case, appeals overturned."""
        return self._c.request("GET", "/v1/disputes/stats" + _q({"days": days}))

    def withdraw(self, dispute_id: str, body: Optional[JSON] = None) -> JSON:
        return self._c.request("POST", self._p(dispute_id, "withdraw"), body or {})

    def update_remedy(self, dispute_id: str, body: JSON) -> JSON:
        return self._c.request("POST", self._p(dispute_id, "remedy"), body)


class _Agents(_Resource):
    def list(self) -> JSON:
        return self._c.request("GET", "/v1/agents")

    def score(self, agent: str) -> JSON:
        return self._c.request("GET", "/v1/agents/" + _id(agent) + "/score")

    def add_key(self, agent: str, body: JSON) -> JSON:
        """Register an agent's public key: ``{"jwk": {...public Ed25519 or P-256 JWK...}, "label": "..."}``."""
        return self._c.request("POST", "/v1/agents/" + _id(agent) + "/keys", body)

    def list_keys(self, agent: str) -> JSON:
        return self._c.request("GET", "/v1/agents/" + _id(agent) + "/keys")

    def revoke_key(self, agent: str, kid: str) -> JSON:
        return self._c.request("POST", "/v1/agents/" + _id(agent) + "/keys/" + _id(kid) + "/revoke", {})


class _Registry(_Resource):
    """TheWavly's public registry of agents: register, prove the website, add keys. Reads need no key."""

    def register(self, body: JSON) -> JSON:
        return self._c.request("POST", "/v1/registry/agents", body)

    def mine(self) -> JSON:
        return self._c.request("GET", "/v1/registry/agents?mine=true")

    def manage(self, agent: str) -> JSON:
        return self._c.request("GET", "/v1/registry/agents/" + _id(agent) + "/manage")

    def verify_domain(self, agent: str) -> JSON:
        return self._c.request("POST", "/v1/registry/agents/" + _id(agent) + "/verify", {})

    def add_key(self, agent: str, body: JSON) -> JSON:
        return self._c.request("POST", "/v1/registry/agents/" + _id(agent) + "/keys", body)

    def revoke_key(self, agent: str, kid: str) -> JSON:
        return self._c.request("POST", "/v1/registry/agents/" + _id(agent) + "/keys/" + _id(kid) + "/revoke", {})

    def retrieve(self, agent: str) -> JSON:
        return self._c.request("GET", "/v1/registry/agents/" + _id(agent))

    def directory(self) -> JSON:
        return self._c.request("GET", "/v1/registry/agents")


def _b64u_enc(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64u_dec(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def key_id(jwk: JSON) -> str:
    """The key id TheWavly uses: the RFC 7638 thumbprint of the public key."""
    pub = {"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"]}
    if jwk["kty"] == "EC":
        pub["y"] = jwk["y"]
    return _b64u_enc(hashlib.sha256(json.dumps(pub, separators=(",", ":")).encode()).digest())


def sign_check(private_jwk: JSON, mandate: str, purchase: JSON, iat: Optional[int] = None, jti: Optional[str] = None) -> str:
    """Signs a check with the agent's private key (an Ed25519 or P-256 JWK whose public half is registered).
    Pass the result as ``agent_signature`` with exactly the same purchase. Needs the ``cryptography`` package."""
    try:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec, ed25519
        from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
    except ImportError:  # pragma: no cover
        raise ImportError('Signing checks needs the cryptography package: pip install "thewavly[verify]"') from None
    if not private_jwk.get("d"):
        raise ValueError("Sign with the agent's private key: this JWK has no 'd'")
    alg = "EdDSA" if private_jwk.get("kty") == "OKP" and private_jwk.get("crv") == "Ed25519" else "ES256" if private_jwk.get("crv") == "P-256" else None
    if not alg:
        raise ValueError("The agent's key must be Ed25519 (OKP) or P-256 (EC)")
    header = {"alg": alg, "kid": key_id(private_jwk), "typ": "wavly-check+jws"}
    payload = {"mandate": mandate, "purchase": _b64u_enc(hashlib.sha256(canonical(purchase).encode()).digest()),
               "iat": int(time.time()) if iat is None else iat, "jti": jti or uuid.uuid4().hex}
    signing_input = (_b64u_enc(json.dumps(header, separators=(",", ":")).encode()) + "." +
                     _b64u_enc(json.dumps(payload, separators=(",", ":")).encode())).encode()
    d = _b64u_dec(private_jwk["d"])
    if alg == "EdDSA":
        sig = ed25519.Ed25519PrivateKey.from_private_bytes(d).sign(signing_input)
    else:
        der = ec.derive_private_key(int.from_bytes(d, "big"), ec.SECP256R1()).sign(signing_input, ec.ECDSA(hashes.SHA256()))
        r, s = decode_dss_signature(der)
        sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return signing_input.decode() + "." + _b64u_enc(sig)


def key_proof(private_jwk: JSON, agent: str, iat: Optional[int] = None) -> str:
    """Proof that you hold the key you register in the public registry: pass it as ``proof`` when adding the key.
    Required for live keys. ``agent`` is the registry agent's id or handle. Needs the ``cryptography`` package."""
    try:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec, ed25519
        from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
    except ImportError:  # pragma: no cover
        raise ImportError('Making a key proof needs the cryptography package: pip install "thewavly[verify]"') from None
    if not private_jwk.get("d"):
        raise ValueError("Sign with the private key: this JWK has no 'd'")
    alg = "EdDSA" if private_jwk.get("kty") == "OKP" and private_jwk.get("crv") == "Ed25519" else "ES256" if private_jwk.get("crv") == "P-256" else None
    if not alg:
        raise ValueError("The key must be Ed25519 (OKP) or P-256 (EC)")
    header = {"alg": alg, "typ": "wavly-key-proof+jws"}
    payload = {"agent": agent, "kid": key_id(private_jwk), "iat": int(time.time()) if iat is None else iat}
    signing_input = (_b64u_enc(json.dumps(header, separators=(",", ":")).encode()) + "." +
                     _b64u_enc(json.dumps(payload, separators=(",", ":")).encode())).encode()
    d = _b64u_dec(private_jwk["d"])
    if alg == "EdDSA":
        sig = ed25519.Ed25519PrivateKey.from_private_bytes(d).sign(signing_input)
    else:
        der = ec.derive_private_key(int.from_bytes(d, "big"), ec.SECP256R1()).sign(signing_input, ec.ECDSA(hashes.SHA256()))
        r, s = decode_dss_signature(der)
        sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return signing_input.decode() + "." + _b64u_enc(sig)


class _Payments(_Resource):
    def record(self, body: JSON, idempotency_key: Optional[str] = None) -> JSON:
        """Report a real debit; TheWavly matches it to the check that allowed it, or flags it."""
        return self._c.request("POST", "/v1/payments", body, idempotency_key)

    def list(self, **params: Any) -> JSON:
        return self._c.request("GET", "/v1/payments" + _q(params))


def canonical(value: Any) -> str:
    """JSON with object keys sorted, as TheWavly hashes a purchase for agent signatures."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


class _Simple(_Resource):
    def __init__(self, client: "Wavly", **routes: Callable[..., JSON]):
        super().__init__(client)
        for name, fn in routes.items():
            setattr(self, name, fn)


class Wavly:
    """A client for one TheWavly organisation, authenticated with a secret key (``sk_test_…`` or ``sk_live_…``)."""

    def __init__(self, api_key: str, base_url: str = DEFAULT_BASE_URL, timeout: Optional[float] = None, max_retries: Optional[int] = None,
                 opener: Optional[Callable[..., Any]] = None, agent: Optional[JSON] = None, mode: str = "enforce",
                 on_watch_error: Optional[Callable[[Exception], Any]] = None):
        """mode: ``"enforce"`` (the default; act on each decision) or ``"watch"`` (record it, never block). In watch mode
        a check waits at most 3 seconds by default and is retried once, so TheWavly cannot slow a checkout down much."""
        if not str(api_key or "").startswith(("sk_test_", "sk_live_")):
            raise ValueError("TheWavly needs a secret key that starts with sk_test_ or sk_live_")
        if mode not in ("enforce", "watch"):
            raise ValueError('mode must be "enforce" or "watch"')
        self.mode = mode
        self.on_watch_error = on_watch_error or (lambda e: _log.warning("TheWavly watch mode: the check was skipped: %s", e))
        if timeout is None:
            timeout = 3.0 if mode == "watch" else 15.0
        if max_retries is None:
            max_retries = 1 if mode == "watch" else 2
        if agent is not None and (not isinstance(agent, dict) or not agent.get("id")):
            raise ValueError('agent must be {"id": handle_or_id, "private_key": jwk}')
        self.agent = agent
        self.api_key, self.base_url, self.timeout, self.max_retries = api_key, _api_base(base_url), timeout, max_retries
        self._open = opener or _opener.open
        r = self.request
        self.mandates = _Mandates(self)
        self.checks = _Checks(self)
        self.disputes = _Disputes(self)
        self.agents = _Agents(self)
        self.registry = _Registry(self)
        self.payments = _Payments(self)
        self.approvals = _Simple(self, retrieve=lambda i: r("GET", "/v1/approvals/" + _id(i)))
        self.webhook_endpoints = _Simple(self, create=lambda b: r("POST", "/v1/webhook_endpoints", b),
                                         list=lambda: r("GET", "/v1/webhook_endpoints"),
                                         delete=lambda i: r("DELETE", "/v1/webhook_endpoints/" + _id(i)))
        self.events = _Simple(self, list=lambda **p: r("GET", "/v1/events" + _q(p)))
        # What TheWavly said about a period's checks: counts, ranked reasons, each agent's share and examples with
        # receipts. check_mode="watch" for the watch-only checks alone; from/to are unix seconds (default: last 7 days).
        self.reports = _Simple(self, checks=lambda **p: r("GET", "/v1/reports/checks" + _q({("from" if k == "from_" else k): v for k, v in p.items()})))
        self.end_users = _Simple(self, erase=lambda b: r("POST", "/v1/end_users/erase", b))

    def health(self) -> JSON:
        return self.request("GET", "/v1/health")

    def _watch_error(self, e: Exception) -> None:
        try:
            self.on_watch_error(e)
        except Exception:
            pass

    @staticmethod
    def allows_payment(check: Optional[JSON]) -> bool:
        """Whether to pay, the same line in either mode: in watch mode always (the check only records), otherwise only
        when the check allows it now (proceed, or an ask the user approved, while its hold lasts)."""
        if (check or {}).get("mode") == "watch":
            return True
        return (check or {}).get("status") == "held"

    def request(self, method: str, path: str, body: Optional[JSON] = None, idempotency_key: Optional[str] = None) -> JSON:
        """Sends one request. Writes carry an Idempotency-Key (generated unless given), so a retried write never applies twice."""
        headers = {"Authorization": "Bearer " + self.api_key, "User-Agent": "wavly-python/" + __version__, "Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if method == "POST":
            headers["Idempotency-Key"] = idempotency_key or str(uuid.uuid4())
        attempt = 0
        while True:
            req = urllib.request.Request(self.base_url + path, data=data, method=method, headers=headers)
            try:
                with self._open(req, timeout=self.timeout) as res:
                    raw = res.read()
                    return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as e:
                if 300 <= e.code < 400:
                    raise WavlyError(e.code, {"error": {"code": "redirect", "message": "TheWavly answered with a redirect that was not followed, so the key was not sent on. Check base_url (%s)." % self.base_url}}) from None
                raw = e.read()
                try:
                    parsed = json.loads(raw) if raw else None
                except ValueError:
                    parsed = None
                code = ((parsed or {}).get("error") or {}).get("code")
                retryable = e.code == 429 or e.code >= 500 or (e.code == 409 and code == "busy")
                if retryable and attempt < self.max_retries:
                    wait = max(float(e.headers.get("Retry-After") or 0), 0.4 * 2 ** attempt)
                    time.sleep(min(wait, 30) + random.random() * 0.1)
                    attempt += 1
                    continue
                raise WavlyError(e.code, parsed) from None
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt < self.max_retries:
                    time.sleep(0.4 * 2 ** attempt)
                    attempt += 1
                    continue
                raise

    # ---- for agents at checkout ----------------------------------------------------------------------------------------
    @staticmethod
    def compare_upi_request(check: JSON, request: Any) -> JSON:
        """A UPI payment request (a upi://pay link, or the text of its QR code) compared with the purchase a check
        allowed, before anyone pays it. Catches a request for more than was checked, or to another payee, which a UPI PIN
        does not. Works offline. Returns {ok, decision: "match" | "mismatch" | "unknown", amount_paise, payee, reasons}.
        The same rule as every other SDK, held to it by a differential test: ASCII case only, nothing trimmed, and an
        input of the wrong type counts as absent."""
        import math
        import re
        plain = lambda v: isinstance(v, dict)
        lower = lambda v: re.sub(r"[A-Z]", lambda m: m.group(0).lower(), v)
        wf = lambda v: re.sub("[\ud800-\udfff]", "\ufffd", v)  # a lone surrogate (pairs are already one character here)
        string = lambda v: wf(v) if isinstance(v, str) else None

        def num(v: Any) -> float:
            if isinstance(v, bool):
                return math.nan
            if isinstance(v, (int, float)):
                return float(v)
            if isinstance(v, str) and re.fullmatch(r"-?[0-9]+(\.[0-9]+)?", v):
                return float(v)
            return math.nan

        def rs(p: int) -> str:
            n = abs(p)
            digits = str(n // 100)
            if len(digits) > 3:  # Indian grouping: 1,23,45,678
                head, tail = digits[:-3], digits[-3:]
                head = ",".join([head[max(0, i - 2):i] for i in range(len(head), 0, -2)][::-1])
                digits = head + "," + tail
            return "₹" + ("-" if p < 0 else "") + digits + ("." + str(n % 100).zfill(2) if n % 100 else "")

        def decode(s: str) -> str:
            # %-escapes decoded, then read as UTF-8; a value that is not valid UTF-8 is one "\ufffd"
            u, b, i = s.replace("+", " ").encode("utf-8"), bytearray(), 0
            while i < len(u):
                if u[i] == 37 and i + 2 < len(u) and all(chr(c) in "0123456789abcdefABCDEF" for c in u[i + 1:i + 3]):
                    b.append(int(u[i + 1:i + 3], 16)); i += 3
                else:
                    b.append(u[i]); i += 1
            try:
                return b.decode("utf-8")
            except UnicodeDecodeError:
                return "\ufffd"

        def query(qs: str) -> list:
            out = []
            for part in qs.split("&"):
                if part:
                    k, eq, v = part.partition("=")
                    out.append((decode(k), decode(v) if eq else ""))
            return out

        text = request if isinstance(request, str) else (request["link"] if plain(request) and isinstance(request.get("link"), str) else "")
        text = wf(text)
        # JavaScript's \s, spelled out: Python's own also stops at \x1c-\x1f and not at \ufeff
        ws = "\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
        links = list(dict.fromkeys(l.replace("&amp;", "&") for l in re.findall("upi://pay\\?[^" + ws + "\"'<>\\\\]+", text, re.I | re.A)))
        q = query(links[0][links[0].index("?") + 1:]) if links else None
        obj = request if q is None and plain(request) else None
        # Names are read in any case, and every value is kept: a request that states its amount twice is not trusted with either
        every = lambda k: [v for n, v in (q or []) if lower(n) == k]
        one = lambda k: (every(k) or [None])[0]
        if q is None and obj is None:
            return {"ok": False, "decision": "unknown", "amount_paise": None, "payee": None, "reasons": ["No UPI payment request was found to compare."]}
        payee = one("pa") if q is not None else string(obj.get("payee"))
        currency = (one("cu") if q is not None else string(obj.get("currency"))) or "INR"
        amount = None
        if q is not None:
            am = one("am")
            if am is not None and re.fullmatch(r"[0-9]{1,9}(\.[0-9]{1,2})?", am):
                amount = round(float(am) * 100)
        else:
            op = num(obj.get("amount_paise"))
            if math.isfinite(op) and op == int(op) and 0 <= op < 1e11:
                amount = int(op)
        c = check if plain(check) else {}
        allowed = c.get("purchase") if plain(c.get("purchase")) else {}
        want = string(allowed.get("payee")) or ""
        lim = num(allowed.get("amount_paise") if allowed.get("amount_paise") is not None else c.get("amount_paise"))
        mx = max(0, math.floor(lim)) if math.isfinite(lim) else None  # below zero means nothing: zero
        reasons = []
        # An approval that ended (its hold ran out, or it was given back or withdrawn) allows nothing, whatever it once answered
        status = c.get("status") if isinstance(c.get("status"), str) else None
        ended = status in ("expired", "released", "declined", "stopped")
        if not ((c.get("decision") == "proceed" and not ended) or status in ("held", "paid")):
            reasons.append("The check did not allow this payment.")
        if amount is None:
            reasons.append("The request states no amount, so nothing limits what it takes.")
        elif mx is None:  # fail closed
            reasons.append("The check states no amount to compare it with.")
        elif amount > mx:
            reasons.append("It asks " + rs(amount) + ", " + rs(amount - mx) + " more than the " + rs(mx) + " checked.")
        if want and not payee:
            reasons.append("It names no payee.")
        elif want and lower(payee) != lower(want):
            reasons.append("It pays " + payee + ", not " + want + ".")
        if lower(currency) != "inr":
            reasons.append("It is in " + currency + ", not INR.")
        for k, what in (("pa", "payee"), ("am", "amount"), ("cu", "currency")):
            if len(set(every(k))) > 1:
                reasons.append("It states more than one " + what + ", so what it would pay is unclear.")
        if len(links) > 1:
            reasons.append("It holds " + str(len(links)) + " different payment requests, so which one is paid is unclear.")
        ok = not reasons
        return {"ok": ok, "decision": "match" if ok else ("unknown" if amount is None and len(reasons) == 1 else "mismatch"),
                "amount_paise": amount, "payee": payee, "reasons": reasons}

    @staticmethod
    def checkout_headers(check: JSON, agent: str) -> Dict[str, str]:
        """The headers a store that takes TheWavly reads: the agent's identity and the single-use payment token."""
        token = (check.get("payment_token") or {}).get("token")
        if not token:
            raise ValueError("This check has no payment token: it may be paid only once its decision is proceed, or after the user approves")
        if not agent:
            raise ValueError("checkout_headers needs the agent's registry handle or id")
        return {"Wavly-Agent": agent, "Wavly-Payment-Token": token}

    @staticmethod
    def merchant_info(store_url: str, opener: Optional[Callable[..., Any]] = None, timeout: float = 5.0) -> Optional[JSON]:
        """Whether a store takes TheWavly payment tokens: its /.well-known/wavly-merchant.json, or None."""
        req = urllib.request.Request(urllib.parse.urljoin(store_url, "/.well-known/wavly-merchant.json"),
                                     headers={"Accept": "application/json", "User-Agent": "wavly-python/" + __version__})
        try:
            with (opener or urllib.request.urlopen)(req, timeout=timeout) as res:
                info = json.loads(res.read())
        except (urllib.error.URLError, ValueError, TimeoutError, ConnectionError):
            return None
        return info if isinstance(info, dict) and "wavly-payment-token" in (info.get("accepts") or []) else None

    @staticmethod
    def verify_order(agent: str, payment_token: Optional[str] = None, base_url: str = DEFAULT_BASE_URL,
                     opener: Optional[Callable[..., Any]] = None) -> JSON:
        """For merchants, no key needed: is this agent verified, and did its user approve this payment?"""
        body: JSON = {"agent": agent}
        if payment_token:
            body["payment_token"] = payment_token
        return Wavly._public("/v1/registry/verify", body, base_url, opener)

    # ---- for payment providers, who need no TheWavly key: the token is the permission ---------------------------------
    @staticmethod
    def _public(path: str, body: JSON, base_url: str, opener: Optional[Callable[..., Any]] = None) -> JSON:
        req = urllib.request.Request(_api_base(base_url) + path, data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "User-Agent": "wavly-python/" + __version__})
        try:
            with (opener or _opener.open)(req, timeout=15) as res:
                return json.loads(res.read())
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                parsed = json.loads(raw) if raw else None
            except ValueError:
                parsed = None
            raise WavlyError(e.code, parsed) from None

    @staticmethod
    def inspect_payment_token(token: str, base_url: str = DEFAULT_BASE_URL, opener: Optional[Callable[..., Any]] = None) -> JSON:
        return Wavly._public("/v1/payment_tokens/inspect", {"token": token}, base_url, opener)

    @staticmethod
    def release_payment_token(token: str, release_key: str, reason: Optional[str] = None, base_url: str = DEFAULT_BASE_URL,
                              opener: Optional[Callable[..., Any]] = None) -> JSON:
        """The charge failed after redemption: give the user's approval back, with the ``release_key`` the redemption
        returned. Needs no TheWavly key; safe to repeat."""
        body: JSON = {"token": token, "release_key": release_key}
        if reason:
            body["reason"] = reason
        return Wavly._public("/v1/payment_tokens/release", body, base_url, opener)

    @staticmethod
    def report_fulfilment(token: str, release_key: str, status: str, base_url: str = DEFAULT_BASE_URL,
                          opener: Optional[Callable[..., Any]] = None, **fields: Any) -> JSON:
        """For the store or provider that redeemed the token: report what happened to the order, proven with the
        ``release_key`` the redemption returned. Needs no TheWavly key."""
        return Wavly._public("/v1/payment_tokens/fulfilment", {"token": token, "release_key": release_key, "status": status, **fields}, base_url, opener)

    @staticmethod
    def redeem_payment_token(token: str, amount_paise: int, payee: Optional[str] = None, merchant: Optional[str] = None,
                             payment_reference: Optional[str] = None, currency: str = "INR", base_url: str = DEFAULT_BASE_URL,
                             opener: Optional[Callable[..., Any]] = None, order: Optional[JSON] = None) -> JSON:
        """Redeem exactly once, just before charging. TheWavly refuses a second use, a higher amount or another payee.

        ``order`` is the final order you are about to place: ``item``, ``quantity`` and, when they were checked, ``item_id``,
        ``terms`` and ``deliver_to``. If anything in it changed after the check, TheWavly refuses with ``order_changed``."""
        body = {"token": token, "amount_paise": amount_paise, "payee": payee, "merchant": merchant, "payment_reference": payment_reference, "currency": currency, "order": order}
        return Wavly._public("/v1/payment_tokens/redeem", {k: v for k, v in body.items() if v is not None}, base_url, opener)

    @staticmethod
    def sign_check(private_jwk: JSON, mandate: str, purchase: JSON, jti: Optional[str] = None, iat: Optional[int] = None) -> str:
        """For agents: sign a check with the agent's private key (Ed25519 or P-256 JWK). Pass the result as ``agent_signature``."""
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

        def b64(data: bytes) -> str:
            return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

        okp = private_jwk.get("kty") == "OKP"
        pub = {"crv": private_jwk["crv"], "kty": "OKP", "x": private_jwk["x"]} if okp else {"crv": private_jwk["crv"], "kty": "EC", "x": private_jwk["x"], "y": private_jwk["y"]}
        header = {"alg": "EdDSA" if okp else "ES256", "kid": b64(hashlib.sha256(json.dumps(pub, separators=(",", ":")).encode()).digest()), "typ": "wavly-check+jws"}
        payload = {"mandate": mandate, "purchase": b64(hashlib.sha256(canonical(purchase).encode()).digest()),
                   "iat": int(iat if iat is not None else time.time()), "jti": jti or uuid.uuid4().hex}
        signing_input = (b64(json.dumps(header, separators=(",", ":")).encode()) + "." + b64(json.dumps(payload, separators=(",", ":")).encode())).encode()
        if okp:
            sig = Ed25519PrivateKey.from_private_bytes(_b64u(private_jwk["d"])).sign(signing_input)
        else:
            key = ec.derive_private_key(int.from_bytes(_b64u(private_jwk["d"]), "big"), ec.SECP256R1())
            r, s_ = decode_dss_signature(key.sign(signing_input, ec.ECDSA(hashes.SHA256())))
            sig = r.to_bytes(32, "big") + s_.to_bytes(32, "big")
        return signing_input.decode() + "." + b64(sig)

    # ---- offline checks ---------------------------------------------------------------------------------------------
    @staticmethod
    def verify_webhook(raw_body: bytes | str, signature_header: str, secret: str, tolerance_seconds: int = 300) -> JSON:
        """Checks a webhook's Wavly-Signature header and returns the event. Raises ValueError if it does not match or is too old."""
        body = raw_body.decode("utf-8") if isinstance(raw_body, bytes) else raw_body
        parts = dict(p.split("=", 1) for p in (signature_header or "").split(",") if "=" in p)
        if not parts.get("t", "").isdigit() or len(parts.get("v1", "")) != 64:
            raise ValueError("Missing or malformed Wavly-Signature header")
        if abs(time.time() - int(parts["t"])) > tolerance_seconds:
            raise ValueError("Webhook timestamp is outside the allowed window")
        want = hmac.new(secret.encode(), (parts["t"] + "." + body).encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want, parts["v1"]):
            raise ValueError("Webhook signature does not match")
        return json.loads(body)

    @staticmethod
    def verify_token(token: str, jwks: JSON | list) -> JSON:
        """Verifies a TheWavly token (mandate, receipt, finding, evidence pack signature) against a JWKS. Returns its payload."""
        try:
            from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
            from cryptography.exceptions import InvalidSignature
        except ImportError as e:  # pragma: no cover
            raise ImportError('Verifying tokens needs the cryptography package: pip install "thewavly[verify]"') from e
        body, _, sig = str(token).partition(".")
        payload = json.loads(_b64u(body))
        keys = jwks.get("keys", []) if isinstance(jwks, dict) else jwks
        jwk = next((k for k in keys if k.get("kid") == payload.get("kid")), None)
        if not jwk:
            raise ValueError("No published key matches this token")
        if jwk.get("status") == "revoked":
            raise ValueError("Signed with a key the organisation revoked, so it may have been forged")
        try:
            Ed25519PublicKey.from_public_bytes(_b64u(jwk["x"])).verify(_b64u(sig), body.encode())
        except InvalidSignature:
            raise ValueError("Signature does not match") from None
        return payload
