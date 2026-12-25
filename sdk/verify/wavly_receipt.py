#!/usr/bin/env python3
"""Verify a TheWavly purchase receipt offline, in plain Python 3.8+, with no dependencies.

    python3 wavly_receipt.py <receipt token, or a file holding it> --jwks <https URL or jwks.json>
        [--disclose FILE]  disclosures the receipt's holder gave you: a JSON object {field: disclosure} or a list
        [--order FILE]     the order as you know it (a merchant invoice, a bank record), compared field by field
        [--payment TEXT]   the UPI payment request (upi://pay?...) that was paid or is about to be paid
        [--mandate TOKEN]  the signed approval (or a file holding it), to confirm the receipt was checked against it
        [--previous TOKEN] the receipt before it under the same approval (or a file), to check the chain between them
        [--bundle FILE]    the JSON from GET /v1/checks/{id}/receipt: receipt, JWS, disclosures and log proof together
        [--json]           print the result as JSON
    python3 wavly_receipt.py --vectors receipt-vectors.json   (runs the shared test vectors)

Exit codes: 0 everything verifies and every comparison you asked for matches; 1 something does not verify or does not
match; 2 usage; 4 nothing failed, but a comparison you asked for could not be confirmed (a field not disclosed).

It gives the same answers as wavly-receipt.mjs; both run receipt-vectors.json. The format is in spec/wavly-receipt-v2.md.
Ed25519 is implemented here from RFC 8032 so that nothing needs installing: a bank's reviewer can read every line.
"""
import base64
import hashlib
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone

# ---- Ed25519 signature verification (RFC 8032 section 5.1.7, after the reference code in section 6) -------------------
_P = 2 ** 255 - 19
_L = 2 ** 252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)


def _recover_x(y, sign):
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P)
    if x2 % _P == 0:
        return None if sign else 0
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P != 0:
        x = x * _SQRT_M1 % _P
    if (x * x - x2) % _P != 0:
        return None
    if (x & 1) != sign:
        x = _P - x
    return x


def _add(a, b):
    x1, y1, z1, t1 = a
    x2, y2, z2, t2 = b
    aa, bb = (y1 - x1) * (y2 - x2) % _P, (y1 + x1) * (y2 + x2) % _P
    cc, dd = 2 * t1 * t2 * _D % _P, 2 * z1 * z2 % _P
    e, f, g, h = bb - aa, dd - cc, dd + cc, bb + aa
    return (e * f % _P, g * h % _P, f * g % _P, e * h % _P)


def _mul(s, pt):
    q = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            q = _add(q, pt)
        pt = _add(pt, pt)
        s >>= 1
    return q


def _equal(a, b):
    return (a[0] * b[2] - b[0] * a[2]) % _P == 0 and (a[1] * b[2] - b[1] * a[2]) % _P == 0


_GY = 4 * pow(5, _P - 2, _P) % _P
_GX = _recover_x(_GY, 0)
_G = (_GX, _GY, 1, _GX * _GY % _P)


def _decompress(s):
    if len(s) != 32:
        return None
    y = int.from_bytes(s, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % _P)


def ed25519_verify(public, message, signature):
    if len(public) != 32 or len(signature) != 64:
        return False
    a = _decompress(public)
    r = _decompress(signature[:32])
    if a is None or r is None:
        return False
    s = int.from_bytes(signature[32:], "little")
    if s >= _L:
        return False
    h = int.from_bytes(hashlib.sha512(signature[:32] + public + message).digest(), "little") % _L
    return _equal(_mul(s, _G), _add(r, _mul(h, a)))


# ---- helpers -----------------------------------------------------------------------------------------------------------
def _b64d(s, what="value"):
    """Strict base64url: the alphabet only, no padding, and the one canonical encoding (unused trailing bits zero).
    Anything looser would let one signed receipt be written as many strings with different hashes."""
    s = str(s)
    if not re.fullmatch(r"[A-Za-z0-9_-]*", s) or len(s) % 4 == 1:
        raise VerifyError(what + " is not canonical base64url")
    b = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    if _b64e(b) != s:
        raise VerifyError(what + " is not canonical base64url")
    return b


def _b64e(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def sha(text):
    return _b64e(hashlib.sha256(text.encode("utf-8") if isinstance(text, str) else text).digest())


_SAFE = 2 ** 53 - 1


def _norm(x):
    # Numbers compare by value (2 equals 2.0); a number that is not exact in IEEE double precision is refused, since
    # parsers disagree about it. Booleans stay booleans.
    if isinstance(x, bool) or x is None or isinstance(x, str):
        return x
    if isinstance(x, int):
        if abs(x) > _SAFE:
            raise VerifyError("a number outside the exactly comparable range")
        return x
    if isinstance(x, float):
        if x != x or x in (float("inf"), float("-inf")) or (x.is_integer() and abs(x) > _SAFE):
            raise VerifyError("a number outside the exactly comparable range")
        return int(x) if x.is_integer() else x
    if isinstance(x, list):
        return [_norm(v) for v in x]
    if isinstance(x, dict):
        return {k: _norm(v) for k, v in x.items()}
    return x


def _same(a, b):
    # JSON equality that keeps types apart (true is not 1, "2" is not 2)
    return json.dumps(_norm(a), ensure_ascii=False) == json.dumps(_norm(b), ensure_ascii=False)


def _iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


class VerifyError(Exception):
    pass


class Unproven(Exception):
    pass


def _key(keys, kid):
    jwk = next((k for k in keys if k.get("kid") == kid), None)
    if jwk is None:
        raise VerifyError("signed by a key the organisation has not published (%s)" % kid)
    if jwk.get("status") == "revoked":
        raise VerifyError("signed with key %s, which the organisation revoked: it may have been forged" % kid)
    if jwk.get("kty") != "OKP" or jwk.get("crv") != "Ed25519":
        raise VerifyError("the key is not an Ed25519 key")
    return _b64d(jwk["x"])


def verify_token(token, keys):
    """A TheWavly token: base64url(JSON payload) "." base64url(Ed25519 signature over the first part)."""
    parts = str(token).strip().split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        raise VerifyError("not a TheWavly token")
    try:
        payload = json.loads(_b64d(parts[0], "the payload").decode("utf-8"))
    except Exception:
        raise VerifyError("not a TheWavly token")
    if not isinstance(payload, dict):
        raise VerifyError("not a TheWavly token")
    if not ed25519_verify(_key(keys, payload.get("kid")), parts[0].encode("ascii"), _b64d(parts[1], "the signature")):
        raise VerifyError("the signature does not match: something was changed after it was signed")
    return payload


def verify_receipt_jws(jws, keys):
    """The receipt as a compact JWS (alg EdDSA, typ wavly-receipt+jwt), with the same payload bytes as the token."""
    parts = str(jws).strip().split(".")
    if len(parts) != 3 or not all(parts):
        raise VerifyError("not a compact JWS")
    try:
        header = json.loads(_b64d(parts[0], "the JWS header").decode("utf-8"))
        payload = json.loads(_b64d(parts[1], "the JWS payload").decode("utf-8"))
    except Exception:
        raise VerifyError("not a compact JWS")
    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise VerifyError("not a compact JWS")
    if header.get("alg") != "EdDSA" or header.get("typ") != "wavly-receipt+jwt" or "crit" in header:
        raise VerifyError("not a TheWavly receipt JWS (alg must be EdDSA, typ wavly-receipt+jwt, no crit)")
    if not ed25519_verify(_key(keys, header.get("kid")), (parts[0] + "." + parts[1]).encode("ascii"), _b64d(parts[2], "the JWS signature")):
        raise VerifyError("the JWS signature does not match")
    if payload.get("kid") != header.get("kid"):
        raise VerifyError("the JWS header and payload name different keys")
    return payload, parts[1]


def open_disclosure(d):
    """A disclosure is base64url(JSON [salt, field, value]); the receipt carries SHA-256 of the disclosure string."""
    try:
        x = json.loads(_b64d(d, "the disclosure").decode("utf-8"))
    except Exception:
        raise VerifyError("not a disclosure")
    if not isinstance(x, list) or len(x) != 3 or not isinstance(x[0], str) or len(x[0]) < 16 or not isinstance(x[1], str):
        raise VerifyError("not a disclosure")
    return {"salt": x[0], "name": x[1], "value": x[2], "digest": sha(str(d))}


# ---- the receipt log: RFC 9162 Merkle tree ------------------------------------------------------------------------------
def _hash32(x, what):
    b = _b64d(x, what)
    if len(b) != 32:
        raise VerifyError(what + " is not a SHA-256 hash")
    return b


def _leaf_hash(leaf):
    return hashlib.sha256(b"\x00" + _hash32(leaf, "the leaf")).digest()


def _node(l, r):
    return hashlib.sha256(b"\x01" + l + r).digest()


def root_from_inclusion(leaf, index, size, path):
    """RFC 9162 section 2.1.3.2."""
    if type(index) is not int or type(size) is not int or not (0 <= index < size) or size > _SAFE or not isinstance(path, list):
        raise VerifyError("the receipt's place is outside the log")
    fn, sn, r = index, size - 1, _leaf_hash(leaf)
    for p in (_hash32(x, "a proof hash") for x in path):
        if sn == 0:
            raise VerifyError("the inclusion proof is too long")
        if fn % 2 == 1 or fn == sn:
            r = _node(p, r)
            if fn % 2 == 0:
                while fn % 2 == 0 and fn != 0:
                    fn >>= 1
                    sn >>= 1
        else:
            r = _node(r, p)
        fn >>= 1
        sn >>= 1
    if sn != 0:
        raise VerifyError("the inclusion proof is too short")
    return _b64e(r)


def verify_consistency(first, second, root1, root2, path):
    """RFC 9162 section 2.1.4.2: True when the tree of size `second` extends the tree of size `first`."""
    if type(first) is not int or type(second) is not int or not isinstance(path, list):
        return False
    try:
        proof = [_hash32(x, "a proof hash") for x in path]
        _hash32(root1, "a root")
        _hash32(root2, "a root")
    except VerifyError:
        return False
    if first == second:
        return not proof and root1 == root2
    if first < 1 or first > second:
        return False
    if first & (first - 1) == 0:
        proof.insert(0, _b64d(root1))
    if not proof:
        return False
    fn, sn = first - 1, second - 1
    while fn % 2 == 1:
        fn >>= 1
        sn >>= 1
    fr = sr = proof[0]
    for c in proof[1:]:
        if sn == 0:
            return False
        if fn % 2 == 1 or fn == sn:
            fr, sr = _node(c, fr), _node(c, sr)
            if fn % 2 == 0:
                while fn % 2 == 0 and fn != 0:
                    fn >>= 1
                    sn >>= 1
        else:
            sr = _node(sr, c)
        fn >>= 1
        sn >>= 1
    return sn == 0 and _b64e(fr) == root1 and _b64e(sr) == root2


def verify_checkpoint(token, keys, org=None):
    cp = verify_token(token, keys)
    if cp.get("typ") != "receipt_log_checkpoint":
        raise VerifyError("not a receipt log checkpoint")
    if org and cp.get("org") != org:
        raise VerifyError("the checkpoint is another organisation's")
    return cp


# ---- UPI payment requests -----------------------------------------------------------------------------------------------
def _vpa(v):
    # Only ASCII spaces and tabs are trimmed; any other character outside printable ASCII makes the address invalid.
    s = str(v if v is not None else "").strip(" \t")
    return s.lower() if re.fullmatch(r"[\x21-\x7e]+", s) else None


def _rupees_to_paise(am):
    m = re.fullmatch(r"([0-9]{1,12})(?:\.([0-9]{1,2}))?", str(am if am is not None else "").strip(" \t"))
    return int(m.group(1)) * 100 + int((m.group(2) or "").ljust(2, "0")) if m else None


def read_upi_request(text):
    u = urllib.parse.urlsplit(str(text).strip())
    if u.scheme.lower() != "upi" or (u.netloc + u.path).lstrip("/").lower() != "pay":
        raise VerifyError("not a upi://pay request")
    q = urllib.parse.parse_qs(u.query, keep_blank_values=True)
    for k in ("pa", "am", "cu"):
        if len(q.get(k, [])) > 1:
            raise VerifyError("the request gives %s more than once" % k)
    am = q.get("am", [None])[0]
    return {"payee": q.get("pa", [None])[0], "amount_paise": _rupees_to_paise(am) if am is not None else None, "amount_text": am, "currency": q.get("cu", ["INR"])[0] or "INR"}


def _flatten(order):
    out = {}
    for k, v in (order or {}).items():
        if k == "terms" and isinstance(v, dict):
            for t, x in v.items():
                out["terms." + t] = x
        else:
            out[k] = v
    return out


_NAMES = {"proceed": "allowed", "ask": "asked the user about", "stop": "stopped"}


def verify_receipt(token, keys, disclosures=(), order=None, payment=None, mandate=None, jws=None, log=None, previous=None):
    results, disclosed, state = [], {}, {}

    def step(name, fn):
        try:
            results.append({"name": name, "ok": True, "note": fn() or ""})
        except Unproven as e:
            results.append({"name": name, "ok": None, "note": str(e)})
        except (VerifyError, ValueError, KeyError, TypeError, AttributeError, IndexError) as e:
            results.append({"name": name, "ok": False, "note": str(e)})

    def signature():
        p = verify_token(token, keys)
        if p.get("typ") != "receipt":
            raise VerifyError("a TheWavly token, but not a receipt (%s)" % p.get("typ"))
        state["p"] = p
        retired = next((k for k in keys if k.get("kid") == p["kid"]), {}).get("status") == "retired"
        return "signed by %s with key %s%s" % (p["org"], p["kid"], " (retired since, still valid for old records)" if retired else "")

    step("signature", signature)
    p = state.get("p")
    if not p:
        return {"ok": False, "complete": False, "payload": None, "results": results, "disclosed": disclosed}
    watch = p.get("mode") == "watch"
    v = p.get("v", 1)

    def answer():
        word = _NAMES.get(p["decision"], p["decision"])
        s = ("watch-only: TheWavly would have %s this purchase, and nothing acted on it. Not permission to pay" % word) if watch else "TheWavly %s this purchase" % word
        s += (", after the user approved it (approval %s)" % p.get("approval")) if p.get("basis") == "user_approval" else ", by the rules the user approved"
        s += " · " + ("live" if p.get("livemode") else "test mode, no real money") + " · checked " + _iso(p["iat"])
        return s + (" · the agent %s signed the request" % p["agent"] if p.get("agent_kid") else "")

    step("answer", answer)
    if v >= 2:
        step("what was checked", lambda: ", ".join(c["f"] + " " + c["r"] for c in p.get("checked", [])) or "nothing listed")
        step("what was not checked", lambda: ", ".join("%s (%s)" % (c["f"], c["why"].replace("_", " ")) for c in p.get("not_checked", [])) or "nothing left out")
        step("checkout certification at the time", lambda: (p.get("cert") or {}).get("status", "not stated").replace("_", " "))
    else:
        results.append({"name": "version", "ok": True, "note": "a version 1 receipt: it records the answer and a hash of the whole purchase, not what was checked field by field"})

    sd = set((p.get("order") or {}).get("sd", []))
    for d in disclosures:
        def disclose(d=d):
            if v < 2:
                raise VerifyError("a version 1 receipt has no field commitments")
            x = open_disclosure(d)
            if x["digest"] not in sd:
                raise VerifyError("the field %s is not one this receipt committed to" % x["name"])
            if x["name"] in disclosed and not _same(disclosed[x["name"]], x["value"]):
                raise VerifyError("the field %s was disclosed twice with different values" % x["name"])
            disclosed[x["name"]] = x["value"]
            return "%s = %s" % (x["name"], json.dumps(x["value"], ensure_ascii=False))
        step("disclosure", disclose)
    if "amount_paise" in disclosed:
        def amount():
            if not _same(disclosed["amount_paise"], p["amount_paise"]):
                raise VerifyError("the disclosed amount differs from the signed amount")
            return "matches the signed amount"
        step("amount", amount)

    for name, value in _flatten(order).items():
        def compare(name=name, value=value):
            if name in disclosed:
                known = disclosed[name]
            elif name == "amount_paise":
                known = p["amount_paise"]
            elif name == "currency" and p.get("currency"):
                known = p["currency"]
            else:
                raise Unproven("not disclosed, so it cannot be confirmed")
            same = (_vpa(known) == _vpa(value)) if (name == "payee" and _vpa(known) and _vpa(value)) else _same(known, value)
            if not same:
                raise VerifyError("differs: TheWavly checked %s, the order says %s" % (json.dumps(known, ensure_ascii=False), json.dumps(value, ensure_ascii=False)))
            return "matches what TheWavly checked"
        step("order " + name, compare)

    if payment:
        req = {}

        def read():
            req.update(read_upi_request(payment))
            return "to %s for %s %s" % (req["payee"], req["amount_text"], req["currency"])
        step("payment request", read)
        if req:
            def amt():
                if req["amount_paise"] is None:
                    raise VerifyError("the request gives no exact amount, so any amount could be paid")
                if req["amount_paise"] != p["amount_paise"]:
                    raise VerifyError("the request is for %s paise, TheWavly checked %s" % (req["amount_paise"], p["amount_paise"]))
                if p.get("currency") and req["currency"] != p["currency"]:
                    raise VerifyError("the request is in %s, TheWavly checked %s" % (req["currency"], p["currency"]))
                return "matches the checked amount"

            def payee():
                if "payee" not in disclosed:
                    raise Unproven("the payee was not disclosed, so who gets the money cannot be confirmed")
                if disclosed["payee"] is None:
                    raise Unproven("the check named no payee, so who gets the money was not checked")
                if any(x.get("f") == "payee" for x in p.get("not_checked", [])):
                    if not _vpa(req["payee"]) or _vpa(req["payee"]) != _vpa(disclosed["payee"]):
                        raise VerifyError("the request pays %s, the agent named %s" % (req["payee"], disclosed["payee"]))
                    raise Unproven("the request pays the payee the agent named, but the approval named no payee, so TheWavly did not check it")
                if not _vpa(req["payee"]) or _vpa(req["payee"]) != _vpa(disclosed["payee"]):
                    raise VerifyError("the request pays %s, TheWavly checked %s" % (req["payee"], disclosed["payee"]))
                return "matches the checked payee"

            def allowed():
                if watch:
                    raise VerifyError("this receipt is from a watch-only check, which is never permission to pay")
                if p["decision"] != "proceed":
                    raise VerifyError("TheWavly's answer was %s, not proceed" % p["decision"])
                return "TheWavly's answer was proceed"
            step("payment amount", amt)
            step("payment payee", payee)
            step("payment allowed", allowed)

    if jws:
        def jws_form():
            _, body = verify_receipt_jws(jws, keys)
            if body != str(token).strip().split(".")[0]:
                raise VerifyError("the JWS carries different claims from the receipt")
            return "the same receipt, as a standard JWS (EdDSA) any JOSE library can check"
        step("JWS form", jws_form)
    if v >= 2 and not previous:
        step("chain", lambda: ("follows receipt %s… under the same approval (pass it as previous to check)" % p["prev"][:12]) if p.get("prev") else "the first receipt under this approval")
    if previous:
        def chain():
            if v < 2:
                raise VerifyError("a version 1 receipt has no chain")
            q = verify_token(previous, keys)
            if q.get("typ") != "receipt" or q.get("mandate") != p.get("mandate") or q.get("org") != p.get("org"):
                raise VerifyError("the previous receipt is for another approval")
            if p.get("prev") != sha(str(previous).strip()):
                raise VerifyError("this receipt does not follow that one: a receipt is missing or out of order between them")
            if q.get("iat", 0) > p.get("iat", 0):
                raise VerifyError("the previous receipt was signed after this one")
            return "directly follows receipt %s under the same approval" % q.get("id")
        step("chain", chain)

    if log:
        def in_log():
            cp = verify_checkpoint(log["checkpoint"], keys, p["org"])
            if cp.get("livemode") != p.get("livemode"):
                raise VerifyError("the checkpoint is for the other mode")
            if log["leaf"] != sha(str(token).strip()):
                raise VerifyError("the proof is for another receipt")
            if log["size"] != cp["size"]:
                raise VerifyError("the proof is for a log of another size than the checkpoint")
            if root_from_inclusion(log["leaf"], log["index"], log["size"], log["path"]) != cp["root"]:
                raise VerifyError("the receipt is not in the log the checkpoint signs")
            return "receipt %d of %d in the log signed at %s" % (log["index"] + 1, cp["size"], _iso(cp["iat"]))
        step("receipt log", in_log)

    if mandate:
        def approval():
            if v < 2:
                raise VerifyError("a version 1 receipt does not name the approval's hash")
            m = str(mandate).strip()
            if m.startswith("erased:"):
                if m[7:] != p.get("approved"):
                    raise VerifyError("this is not the approval the receipt was checked against")
                raise Unproven("the approval's details were erased at the user's request; only its hash remains, and it matches")
            mp = verify_token(m, keys)
            if mp.get("typ") != "mandate" or mp.get("id") != p.get("mandate") or mp.get("ver") != p.get("ver"):
                raise VerifyError("the token is for another mandate or version")
            if sha(m) != p.get("approved"):
                raise VerifyError("this is not the approval the receipt was checked against")
            return "the receipt was checked against this signed approval (%s v%s)" % (mp["id"], mp["ver"])
        step("approval", approval)

    return {"ok": all(r["ok"] is not False for r in results), "complete": all(r["ok"] is True for r in results), "payload": p, "results": results, "disclosed": disclosed}


# ---- command line -------------------------------------------------------------------------------------------------------
def _maybe_file(v):
    if v and not re.fullmatch(r"[\w-]+\.[\w-]+", v) and not v.lower().startswith("upi:") and os.path.isfile(v):
        with open(v, encoding="utf-8") as f:
            return f.read().strip()
    return v


def _load_json(v):
    if v.startswith("https://"):
        with urllib.request.urlopen(v, timeout=20) as r:
            return json.loads(r.read().decode("utf-8"))
    with open(v, encoding="utf-8") as f:
        return json.load(f)


def run_vectors(path):
    with open(path, encoding="utf-8") as f:
        vec = json.load(f)
    passed, total = 0, len(vec["cases"])
    for c in vec["cases"]:
        r = vec["receipts"].get(c.get("receipt")) if c.get("receipt") else None
        keys = [dict(k, status="revoked") for k in vec["jwks"]["keys"]] if c.get("revoked") else vec["jwks"]["keys"]
        out = verify_receipt(c.get("receipt_token") or r["token"], keys,
                             disclosures=c.get("raw_disclosures") or [r["disclosures"][n] for n in c.get("disclose", [])],
                             order=c.get("order"), payment=c.get("payment"), mandate=vec["mandate"] if c.get("mandate") else None,
                             jws=r["jws"] if c.get("jws") else (vec["receipts"][c["jws_of"]]["jws"] if c.get("jws_of") else None),
                             log=dict(vec["log"]["inclusion"][c["log"]], **c.get("log_override", {})) if c.get("log") else None,
                             previous=vec["receipts"][c["previous"]]["token"] if c.get("previous") else None)
        got = "fail" if not out["ok"] else "complete" if out["complete"] else "incomplete"
        good = got == c["expect"] and ("disclosed" not in c or _same(out["disclosed"], c["disclosed"]))
        passed += good
        print(("✓ " if good else "✗ ") + c["name"] + ("" if good else "  expected %s, got %s: %s" % (c["expect"], got, json.dumps(out["results"], ensure_ascii=False))))
    cp3 = verify_checkpoint(vec["log"]["checkpoints"]["3"], vec["jwks"]["keys"])
    cp5 = verify_checkpoint(vec["log"]["checkpoints"]["5"], vec["jwks"]["keys"])
    consistent = verify_consistency(3, 5, cp3["root"], cp5["root"], vec["log"]["consistency_3_to_5"])
    print(("✓ " if consistent else "✗ ") + "the log of 5 extends the log of 3")
    # RFC 8032 section 7.1, test 1: the Ed25519 code here against the standard's own vector
    rfc = ed25519_verify(bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"), b"",
                         bytes.fromhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"))
    print(("✓ " if rfc else "✗ ") + "Ed25519 matches RFC 8032 test 1")
    consistent = consistent and rfc
    print("\n%d of %d vectors give the expected answer" % (passed, total))
    return 0 if passed == total and consistent else 1


def main(argv):
    if len(argv) == 2 and argv[0] == "--vectors":
        return run_vectors(argv[1])
    opt, rest, i = {}, [], 0
    while i < len(argv):
        a = argv[i]
        if a == "--json":
            opt["json"] = True
        elif a in ("--jwks", "--disclose", "--order", "--payment", "--mandate", "--bundle", "--previous") and i + 1 < len(argv):
            opt[a[2:]] = argv[i + 1]
            i += 1
        elif a.startswith("--"):
            rest = [None, None]
            break
        else:
            rest.append(a)
        i += 1
    bundle = _load_json(opt["bundle"]) if opt.get("bundle") else None
    if bundle and not rest:
        rest.append(bundle["receipt"])
    if len(rest) != 1 or not opt.get("jwks"):
        sys.stderr.write("Usage: python3 wavly_receipt.py <receipt> | --bundle receipt.json  --jwks <https URL or jwks.json> [--disclose file] [--order file] [--payment upi://pay?...] [--mandate token or file] [--json]\n")
        return 2
    jwks = _load_json(opt["jwks"])
    disclosures = []
    if opt.get("disclose"):
        x = _load_json(opt["disclose"])
        disclosures = x if isinstance(x, list) else list((x.get("receipt_disclosures") or (x.get("check") or {}).get("receipt_disclosures") or x).values())
    elif bundle and bundle.get("disclosures"):
        disclosures = list(bundle["disclosures"].values())
    out = verify_receipt(_maybe_file(rest[0]), jwks.get("keys", jwks) if isinstance(jwks, dict) else jwks, disclosures=disclosures,
                         order=_load_json(opt["order"]) if opt.get("order") else None, payment=_maybe_file(opt.get("payment")),
                         mandate=_maybe_file(opt.get("mandate")), jws=(bundle or {}).get("receipt_jws"), log=(bundle or {}).get("log"),
                         previous=_maybe_file(opt.get("previous")))
    if opt.get("json"):
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        for r in out["results"]:
            print(("✓ " if r["ok"] is True else "? " if r["ok"] is None else "✗ ") + r["name"] + ("  " + r["note"] if r["note"] else ""))
        print("\nSomething does not verify or does not match." if not out["ok"] else "\nNothing failed, but some of what you asked about could not be confirmed (marked ?)." if not out["complete"] else "\nEverything verifies against the keys you supplied.")
    return 1 if not out["ok"] else 4 if not out["complete"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
