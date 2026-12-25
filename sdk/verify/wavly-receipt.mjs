#!/usr/bin/env node
// Verifies one TheWavly purchase receipt offline, with no dependencies and no call to TheWavly beyond fetching the
// organisation's published keys (or reading a copy you saved).
//
//   node wavly-receipt.mjs <receipt token, or a file holding it> --jwks <https URL or jwks.json>
//        [--disclose <file>]   disclosures the receipt's holder gave you: a JSON object {field: disclosure} or array
//        [--order <file>]      the order as you know it (a merchant invoice, a bank record), to compare field by field
//        [--payment <text>]    the UPI payment request (upi://pay?...) that was paid or is about to be paid
//        [--mandate <token or file>]  the signed approval, to confirm it is the one the receipt was checked against
//        [--previous <token or file>]  the receipt before it under the same approval, to check the chain between them
//        [--bundle <file>]     the JSON from GET /v1/checks/{id}/receipt: receipt, JWS, disclosures and log proof together
//        [--json]              print the result as JSON
//
// Exit codes: 0 everything verifies and every comparison you asked for matches; 1 something does not verify or does
// not match; 2 usage; 4 nothing failed, but a comparison you asked for could not be confirmed (a field not disclosed).
// The format is described in spec/wavly-receipt-v2.md.
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { createHash, createPublicKey, verify } from "node:crypto";
import { pathToFileURL } from "node:url";

const sha = text => createHash("sha256").update(text).digest("base64url");
// Strict base64url: the alphabet only, no padding, and the one canonical encoding (unused trailing bits zero). Anything
// looser would let one signed receipt be written as many strings with different hashes.
function b64uBytes(s, what = "value") {
  s = String(s);
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error(what + " is not canonical base64url");
  const b = Buffer.from(s, "base64url");
  if (b.toString("base64url") !== s) throw new Error(what + " is not canonical base64url");
  return b;
}
const fromB64u = (s, what) => b64uBytes(s, what).toString("utf8");
const isObject = x => x !== null && typeof x === "object" && !Array.isArray(x);
function edKey(keys, kid) {
  const jwk = keys.find(k => k.kid === kid);
  if (!jwk) throw new Error("signed by a key the organisation has not published (" + kid + ")");
  if (jwk.status === "revoked") throw new Error("signed with key " + kid + ", which the organisation revoked: it may have been forged");
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") throw new Error("the key is not an Ed25519 key");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
}
const NAMES = { proceed: "allowed", ask: "asked the user about", stop: "stopped" };

// A TheWavly token: base64url(JSON payload) "." base64url(Ed25519 signature over the first part)
export function verifyToken(token, keys) {
  const [body, sig, extra] = String(token).trim().split(".");
  if (!body || !sig || extra !== undefined) throw new Error("not a TheWavly token");
  let payload; try { payload = JSON.parse(fromB64u(body, "the payload")); } catch { throw new Error("not a TheWavly token"); }
  if (!isObject(payload)) throw new Error("not a TheWavly token");
  const signature = b64uBytes(sig, "the signature");
  if (signature.length !== 64 || !verify(null, Buffer.from(body), edKey(keys, payload.kid), signature)) throw new Error("the signature does not match: something was changed after it was signed");
  return payload;
}

// The same receipt as a compact JWS (header.payload.signature, alg EdDSA, typ wavly-receipt+jwt). Its payload is byte for
// byte the TheWavly token's payload, so a JWS and a token with the same payload are the same receipt.
export function verifyReceiptJws(jws, keys) {
  const [h, body, sig, extra] = String(jws).trim().split(".");
  if (!h || !body || !sig || extra !== undefined) throw new Error("not a compact JWS");
  let header, payload; try { header = JSON.parse(fromB64u(h, "the JWS header")); payload = JSON.parse(fromB64u(body, "the JWS payload")); } catch { throw new Error("not a compact JWS"); }
  if (!isObject(header) || !isObject(payload)) throw new Error("not a compact JWS");
  if (header.alg !== "EdDSA" || header.typ !== "wavly-receipt+jwt" || Object.hasOwn(header, "crit")) throw new Error("not a TheWavly receipt JWS (alg must be EdDSA, typ wavly-receipt+jwt, no crit)");
  const signature = b64uBytes(sig, "the JWS signature");
  if (signature.length !== 64 || !verify(null, Buffer.from(h + "." + body), edKey(keys, header.kid), signature)) throw new Error("the JWS signature does not match");
  if (payload.kid !== header.kid) throw new Error("the JWS header and payload name different keys");
  return { payload, body };
}

// ---- the receipt log (RFC 9162 Merkle tree: leaf SHA-256(0x00 || leaf), node SHA-256(0x01 || left || right)) ----------
const H = (...parts) => { const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
const leafHash = leaf => H(Buffer.from([0]), Buffer.from(leaf, "base64url"));
const node = (l, r) => H(Buffer.from([1]), l, r);
const isPow2 = n => { while (n > 1 && n % 2 === 0) n /= 2; return n === 1; };   // no 32-bit bitwise operators: sizes may pass 2^31
// RFC 9162 section 2.1.3.2
const hash32 = (x, what) => { const b = b64uBytes(x, what); if (b.length !== 32) throw new Error(what + " is not a SHA-256 hash"); return b; };
export function rootFromInclusion(leaf, index, size, path) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(size) || index < 0 || index >= size || !Array.isArray(path)) throw new Error("the receipt's place is outside the log");
  hash32(leaf, "the leaf");
  let fn = index, sn = size - 1, r = leafHash(leaf);
  for (const p of path.map(x => hash32(x, "a proof hash"))) {
    if (sn === 0) throw new Error("the inclusion proof is too long");
    if (fn % 2 === 1 || fn === sn) { r = node(p, r); if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); } }
    else r = node(r, p);
    fn = Math.floor(fn / 2); sn = Math.floor(sn / 2);
  }
  if (sn !== 0) throw new Error("the inclusion proof is too short");
  return r.toString("base64url");
}
// RFC 9162 section 2.1.4.2: true when the tree of size `to` with root2 extends the tree of size `from` with root1
export function verifyConsistency(from, to, root1, root2, path) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !Array.isArray(path)) return false;
  let proof; try { proof = path.map(x => hash32(x, "a proof hash")); hash32(root1, "a root"); hash32(root2, "a root"); } catch { return false; }
  if (from === to) return proof.length === 0 && root1 === root2;
  if (from < 1 || from > to) return false;
  if (isPow2(from)) proof.unshift(Buffer.from(root1, "base64url"));
  if (!proof.length) return false;
  let fn = from - 1, sn = to - 1;
  while (fn % 2 === 1) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); }
  let fr = proof[0], sr = proof[0];
  for (const c of proof.slice(1)) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) { fr = node(c, fr); sr = node(c, sr); if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); } }
    else sr = node(sr, c);
    fn = Math.floor(fn / 2); sn = Math.floor(sn / 2);
  }
  return sn === 0 && fr.toString("base64url") === root1 && sr.toString("base64url") === root2;
}
export function verifyCheckpoint(token, keys, org) {
  const cp = verifyToken(token, keys);
  if (cp.typ !== "receipt_log_checkpoint") throw new Error("not a receipt log checkpoint");
  if (org && cp.org !== org) throw new Error("the checkpoint is another organisation's");
  return cp;
}

// A disclosure is base64url(JSON [salt, field, value]); the receipt carries the SHA-256 of the disclosure string
export function openDisclosure(d) {
  let x; try { x = JSON.parse(fromB64u(String(d), "the disclosure")); } catch { throw new Error("not a disclosure"); }
  if (!Array.isArray(x) || x.length !== 3 || typeof x[0] !== "string" || x[0].length < 16 || typeof x[1] !== "string") throw new Error("not a disclosure");
  return { salt: x[0], name: x[1], value: x[2], digest: sha(String(d)) };
}

// UPI addresses are compared as the payment network reads them: ASCII only, ignoring case and surrounding spaces
// Only ASCII spaces and tabs are trimmed; any other character outside printable ASCII makes the address invalid.
const vpa = v => { const s = String(v ?? "").replace(/^[ \t]+|[ \t]+$/g, ""); return /^[\x21-\x7e]+$/.test(s) ? s.replace(/[A-Z]/g, c => c.toLowerCase()) : null; };
// "561" or "561.5" or "561.50" rupees to paise, without floating point
function rupeesToPaise(am) {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,2}))?$/.exec(String(am ?? "").replace(/^[ \t]+|[ \t]+$/g, ""));
  return m ? Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0")) : null;
}
export function readUpiRequest(text) {
  let u; try { u = new URL(String(text).trim()); } catch { throw new Error("not a upi://pay request"); }
  if (u.protocol !== "upi:" || !/^\/*pay$/i.test(u.hostname + u.pathname)) throw new Error("not a upi://pay request");
  const q = u.searchParams, pick = k => q.getAll(k);
  for (const k of ["pa", "am", "cu"]) if (pick(k).length > 1) throw new Error("the request gives " + k + " more than once");
  return { payee: q.get("pa"), amount_paise: q.has("am") ? rupeesToPaise(q.get("am")) : null, amount_text: q.get("am"), currency: q.get("cu") || "INR" };
}

// JSON values compared with their types kept apart (true is not 1, "2" is not 2). Numbers compare by value (2 equals
// 2.0); a number that is not exact in IEEE double precision (beyond 2^53) is refused, since parsers disagree about it.
function checkNumbers(x) {
  if (typeof x === "number" && (!Number.isFinite(x) || (Number.isInteger(x) && !Number.isSafeInteger(x)))) throw new Error("a number outside the exactly comparable range");
  if (x && typeof x === "object") for (const v of Object.values(x)) checkNumbers(v);
}
const same = (a, b) => { checkNumbers(a); checkNumbers(b); return JSON.stringify(a) === JSON.stringify(b); };
const sameField = (name, a, b) => {
  if (name === "payee" && vpa(a) && vpa(b)) return vpa(a) === vpa(b);
  return same(a, b);
};
// An order you hold, flattened the way the receipt names its fields (terms.size, and so on)
function flatten(order) {
  const out = {};
  for (const [k, v] of Object.entries(order || {})) {
    if (k === "terms" && v && typeof v === "object" && !Array.isArray(v)) for (const [t, x] of Object.entries(v)) out["terms." + t] = x;
    else out[k] = v;
  }
  return out;
}

export function verifyReceipt(token, keys, { disclosures = [], order = null, payment = null, mandate = null, jws = null, log = null, previous = null } = {}) {
  const results = [], disclosed = {};
  const step = (name, fn) => { try { const r = fn(); const note = typeof r === "object" && r ? r.note : r; results.push({ name, ok: r?.unproven ? null : true, note: note || "" }); } catch (e) { results.push({ name, ok: false, note: e.message }); } };
  let p = null;
  step("signature", () => {
    p = verifyToken(token, keys);
    if (p.typ !== "receipt") throw new Error("a TheWavly token, but not a receipt (" + p.typ + ")");
    return "signed by " + p.org + " with key " + p.kid + (keys.find(k => k.kid === p.kid)?.status === "retired" ? " (retired since, still valid for old records)" : "");
  });
  if (!p || p.typ !== "receipt") return { ok: false, payload: p, results, disclosed };
  const watch = p.mode === "watch";
  step("answer", () => (watch ? "watch-only: TheWavly would have " + (NAMES[p.decision] || p.decision) + " this purchase, and nothing acted on it. Not permission to pay"
    : "TheWavly " + (NAMES[p.decision] || p.decision) + " this purchase") + (p.basis === "user_approval" ? ", after the user approved it (approval " + p.approval + ")" : ", by the rules the user approved") +
    " · " + (p.livemode ? "live" : "test mode, no real money") + " · checked " + new Date(p.iat * 1000).toISOString() + (p.agent_kid ? " · the agent " + p.agent + " signed the request" : ""));
  if (p.v >= 2) {
    step("what was checked", () => (p.checked || []).map(c => c.f + " " + c.r).join(", ") || "nothing listed");
    step("what was not checked", () => (p.not_checked || []).length ? p.not_checked.map(c => c.f + " (" + c.why.replace(/_/g, " ") + ")").join(", ") : "nothing left out");
    step("checkout certification at the time", () => (p.cert?.status || "not stated").replace(/_/g, " "));
  } else results.push({ name: "version", ok: true, note: "a version 1 receipt: it records the answer and a hash of the whole purchase, not what was checked field by field" });

  // Disclosures: each must be committed in the receipt, and each field disclosed at most once
  const sd = new Set(p.order?.sd || []);
  for (const d of disclosures) step("disclosure", () => {
    if (p.v < 2) throw new Error("a version 1 receipt has no field commitments");
    const x = openDisclosure(d);
    if (!sd.has(x.digest)) throw new Error("the field " + x.name + " is not one this receipt committed to");
    if (Object.hasOwn(disclosed, x.name) && !same(disclosed[x.name], x.value)) throw new Error("the field " + x.name + " was disclosed twice with different values");
    disclosed[x.name] = x.value;
    return x.name + " = " + JSON.stringify(x.value);
  });
  // A disclosure for the amount or currency must agree with what the receipt states in the clear
  if (Object.hasOwn(disclosed, "amount_paise")) step("amount", () => { if (disclosed.amount_paise !== p.amount_paise) throw new Error("the disclosed amount differs from the signed amount"); return "matches the signed amount"; });

  // The order you hold, compared field by field with what was checked
  if (order) for (const [name, value] of Object.entries(flatten(order))) step("order " + name, () => {
    const known = Object.hasOwn(disclosed, name) ? disclosed[name] : name === "amount_paise" ? p.amount_paise : name === "currency" && p.currency ? p.currency : undefined;
    if (known === undefined) return { unproven: true, note: "not disclosed, so it cannot be confirmed" };
    if (!sameField(name, known, value)) throw new Error("differs: TheWavly checked " + JSON.stringify(known) + ", the order says " + JSON.stringify(value));
    return "matches what TheWavly checked";
  });

  // The payment request, compared with the checked amount and (if disclosed) payee
  if (payment) {
    let req = null;
    step("payment request", () => { req = readUpiRequest(payment); return "to " + req.payee + " for " + req.amount_text + " " + req.currency; });
    if (req) {
      step("payment amount", () => {
        if (req.amount_paise === null) throw new Error("the request gives no exact amount, so any amount could be paid");
        if (req.amount_paise !== p.amount_paise) throw new Error("the request is for " + req.amount_paise + " paise, TheWavly checked " + p.amount_paise);
        if (p.currency && req.currency !== p.currency) throw new Error("the request is in " + req.currency + ", TheWavly checked " + p.currency);
        return "matches the checked amount";
      });
      step("payment payee", () => {
        if (!Object.hasOwn(disclosed, "payee")) return { unproven: true, note: "the payee was not disclosed, so who gets the money cannot be confirmed" };
        if (disclosed.payee === null) return { unproven: true, note: "the check named no payee, so who gets the money was not checked" };
        if ((p.not_checked || []).some(x => x.f === "payee")) {
          if (!vpa(req.payee) || vpa(req.payee) !== vpa(disclosed.payee)) throw new Error("the request pays " + req.payee + ", the agent named " + disclosed.payee);
          return { unproven: true, note: "the request pays the payee the agent named, but the approval named no payee, so TheWavly did not check it" };
        }
        if (!vpa(req.payee) || vpa(req.payee) !== vpa(disclosed.payee)) throw new Error("the request pays " + req.payee + ", TheWavly checked " + disclosed.payee);
        return "matches the checked payee";
      });
      step("payment allowed", () => {
        if (watch) throw new Error("this receipt is from a watch-only check, which is never permission to pay");
        if (p.decision !== "proceed") throw new Error("TheWavly's answer was " + p.decision + ", not proceed");
        return "TheWavly's answer was proceed";
      });
    }
  }

  // The standard JWS form, if you were given it: it must carry exactly the same claims
  if (jws) step("JWS form", () => {
    const { body } = verifyReceiptJws(jws, keys);
    if (body !== String(token).trim().split(".")[0]) throw new Error("the JWS carries different claims from the receipt");
    return "the same receipt, as a standard JWS (EdDSA) any JOSE library can check";
  });
  if (p.v >= 2 && !previous) step("chain", () => p.prev ? "follows receipt " + p.prev.slice(0, 12) + "… under the same approval (pass it as previous to check)" : "the first receipt under this approval");
  // The receipt before it under the same approval: given it, the link is checked, not just shown
  if (previous) step("chain", () => {
    if (p.v < 2) throw new Error("a version 1 receipt has no chain");
    const q = verifyToken(previous, keys);
    if (q.typ !== "receipt" || q.mandate !== p.mandate || q.org !== p.org) throw new Error("the previous receipt is for another approval");
    if (p.prev !== sha(String(previous).trim())) throw new Error("this receipt does not follow that one: a receipt is missing or out of order between them");
    if (q.iat > p.iat) throw new Error("the previous receipt was signed after this one");
    return "directly follows receipt " + q.id + " under the same approval";
  });

  // Its place in the organisation's receipt log, proven against a signed checkpoint
  if (log) step("receipt log", () => {
    const cp = verifyCheckpoint(log.checkpoint, keys, p.org);
    if (cp.livemode !== p.livemode) throw new Error("the checkpoint is for the other mode");
    if (log.leaf !== sha(String(token).trim())) throw new Error("the proof is for another receipt");
    if (log.size !== cp.size) throw new Error("the proof is for a log of another size than the checkpoint");
    if (rootFromInclusion(log.leaf, log.index, log.size, log.path) !== cp.root) throw new Error("the receipt is not in the log the checkpoint signs");
    return "receipt " + (log.index + 1) + " of " + cp.size + " in the log signed at " + new Date(cp.iat * 1000).toISOString();
  });

  // The approval the receipt was checked against
  if (mandate) step("approval", () => {
    if (p.v < 2) throw new Error("a version 1 receipt does not name the approval's hash");
    const m = String(mandate).trim();
    if (m.startsWith("erased:")) { if (m.slice(7) !== p.approved) throw new Error("this is not the approval the receipt was checked against"); return { unproven: true, note: "the approval's details were erased at the user's request; only its hash remains, and it matches" }; }
    const mp = verifyToken(m, keys);
    if (mp.typ !== "mandate" || mp.id !== p.mandate || mp.ver !== p.ver) throw new Error("the token is for another mandate or version");
    if (sha(m) !== p.approved) throw new Error("this is not the approval the receipt was checked against");
    return "the receipt was checked against this signed approval (" + mp.id + " v" + mp.ver + ")";
  });

  return { ok: results.every(r => r.ok !== false), complete: results.every(r => r.ok === true), payload: p, results, disclosed };
}

function readMaybeFile(v) { return v && !/^[\w-]+\.[\w-]+$/.test(v) && !/^upi:/i.test(v) && existsSync(v) ? readFileSync(v, "utf8").trim() : v; }
function readDisclosures(v) {
  const x = JSON.parse(readFileSync(v, "utf8"));
  return Array.isArray(x) ? x : x.receipt_disclosures ? Object.values(x.receipt_disclosures) : x.check?.receipt_disclosures ? Object.values(x.check.receipt_disclosures) : Object.values(x);
}

// npm starts a command through a link in node_modules/.bin, so the real path is compared. Without this the command would
// check nothing and exit 0, which means "everything verifies".
const startedAsCommand = () => { try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (startedAsCommand()) {
  const args = process.argv.slice(2), opt = {}, rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") opt.json = true;
    else if (["--jwks", "--disclose", "--order", "--payment", "--mandate", "--bundle", "--previous"].includes(a) && args[i + 1] !== undefined) opt[a.slice(2)] = args[++i];
    else if (a.startsWith("--")) { rest.length = 99; break; }
    else rest.push(a);
  }
  // --bundle: the JSON from GET /v1/checks/{id}/receipt (receipt, JWS, disclosures, log proof) in one file
  const bundle = opt.bundle ? JSON.parse(readFileSync(opt.bundle, "utf8")) : null;
  if (bundle && !rest.length) rest.push(bundle.receipt);
  if (rest.length !== 1 || !opt.jwks) {
    console.error("Usage: node wavly-receipt.mjs <receipt> | --bundle receipt.json  --jwks <https URL or jwks.json> [--disclose file] [--order file] [--payment upi://pay?...] [--mandate token or file] [--json]");
    process.exit(2);
  }
  const jwks = /^https:\/\//.test(opt.jwks) ? await (await fetch(opt.jwks)).json() : JSON.parse(readFileSync(opt.jwks, "utf8"));
  const token = readMaybeFile(rest[0]);
  const out = verifyReceipt(token, jwks.keys || jwks, {
    disclosures: opt.disclose ? readDisclosures(opt.disclose) : bundle?.disclosures ? Object.values(bundle.disclosures) : [], order: opt.order ? JSON.parse(readFileSync(opt.order, "utf8")) : null,
    jws: bundle?.receipt_jws || null, log: bundle?.log || null, previous: opt.previous ? readMaybeFile(opt.previous) : null,
    payment: opt.payment ? readMaybeFile(opt.payment) : null, mandate: opt.mandate ? readMaybeFile(opt.mandate) : null });
  if (opt.json) console.log(JSON.stringify(out, null, 2));
  else {
    for (const r of out.results) console.log((r.ok === true ? "✓ " : r.ok === null ? "? " : "✗ ") + r.name + (r.note ? "  " + r.note : ""));
    console.log(!out.ok ? "\nSomething does not verify or does not match." : !out.complete ? "\nNothing failed, but some of what you asked about could not be confirmed (marked ?)." : "\nEverything verifies against the keys you supplied.");
  }
  process.exit(!out.ok ? 1 : !out.complete ? 4 : 0);
}
