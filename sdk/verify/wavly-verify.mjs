#!/usr/bin/env node
// Verifies a TheWavly evidence pack completely offline, with no dependencies and no call to TheWavly.
//
//   node wavly-verify.mjs pack.json --jwks https://thewavly.com/v1/orgs/org_…/jwks   (exit 0: verifies against those keys)
//   node wavly-verify.mjs pack.json --jwks jwks.json            (the same, with keys you saved yourself)
//   node wavly-verify.mjs pack.json                             (exit 3: intact, but checked only against the keys the
//                                                                pack carries, which proves nothing about who signed it)
//
// It checks every mandate version's signature and hash chain, the receipt's signature and the purchase it commits to,
// each dispute finding (signature, evidence digests, appeal chain), each fulfilment report (signature, content, chain),
// and the pack signature over the whole document.
// The format is described in spec/wavly-formats-v1.md.
import { readFileSync, realpathSync } from "node:fs";
import { createHash, createPublicKey, verify } from "node:crypto";
import { pathToFileURL } from "node:url";

const sha = text => createHash("sha256").update(text).digest("base64url");
const part = s => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

// A TheWavly token: base64url(JSON payload) "." base64url(Ed25519 signature over the first part)
export function verifyToken(token, keys) {
  const [body, sig, extra] = String(token).split(".");
  if (!body || !sig || extra !== undefined) throw new Error("not a TheWavly token");
  const payload = part(body), jwk = keys.find(k => k.kid === payload.kid);
  if (!jwk) throw new Error("signed by an unknown key " + payload.kid);
  if (jwk.status === "revoked") throw new Error("signed with key " + payload.kid + ", which the organisation revoked: it may have been forged");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  if (!verify(null, Buffer.from(body), key, Buffer.from(sig, "base64url"))) throw new Error("signature does not match");
  return payload;
}

export function verifyPack(pack, keys = pack.keys) {
  const results = [];
  const step = (name, fn) => { try { const note = fn(); results.push({ name, ok: true, note: note || "" }); } catch (e) { results.push({ name, ok: false, note: e.message }); } };
  // 1. The mandate chain
  let prev = null;
  for (const v of pack.mandate?.chain || []) {
    step("mandate v" + v.version + " " + (v.token.startsWith("erased:") ? "(erased)" : "signature"), () => {
      if (v.version > 1 && v.prev_hash !== prev) throw new Error("prev_hash does not match the previous version");
      if (v.token.startsWith("erased:")) { prev = v.token.slice(7); return "personal data erased; kept as its hash"; }
      const p = verifyToken(v.token, keys);
      if (p.id !== pack.mandate.id || p.ver !== v.version) throw new Error("the token is for another mandate or version");
      prev = sha(v.token);
      return p.instruction && pack.instruction && v.version === pack.mandate.version ? (p.instruction === sha(pack.instruction) ? "instruction matches its hash" : "instruction does not match its hash (erased?)") : "";
    });
  }
  // 2. The receipt
  step("receipt", () => {
    const r = verifyToken(pack.check.receipt, keys);
    if (r.id !== pack.check.id || r.mandate !== pack.mandate.id) throw new Error("the receipt is for another check or mandate");
    const ok = r.purchase === sha(JSON.stringify(pack.check.purchase));
    return r.decision + " · " + (r.basis === "user_approval" ? "approved by the user" : "by the rules") + (ok ? " · purchase matches" : " · purchase differs from the receipt's hash (erased?)") + (r.agent_kid ? " · signed by agent " + r.agent : "");
  });
  // 3. Disputes
  for (const d of pack.disputes || []) {
    const digests = new Set((d.evidence || []).map(e => e.digest));
    let before = null, freshReview = null;
    for (const x of d.decisions || []) step("dispute " + d.id + " " + x.stage + " finding", () => {
      const f = verifyToken(x.token, keys);
      if (f.typ !== "finding" || f.dispute !== d.id || f.finding !== x.finding || f.stage !== x.stage || f.reviewer !== x.reviewer?.id) throw new Error("the finding token does not match the record");
      for (const e of f.evidence) if (!digests.has(e)) throw new Error("the finding relied on evidence not in the pack");
      if (x.stage === "appeal" && f.prev !== before) throw new Error("the appeal does not commit to the first finding");
      if (x.confirmed_review) {
        const review = x.confirmed_review, proof = verifyToken(review.token, keys);
        if (proof.typ !== "finding_confirmation" || proof.dispute !== d.id || proof.first !== sha(x.token) ||
            proof.reviewer !== review.reviewer.id || proof.note !== sha(review.note)) throw new Error("the fresh review does not match its record");
        freshReview = review;
      }
      if (f.first_review && (!freshReview || f.first_review !== sha(freshReview.token) || freshReview.reviewer.id === f.reviewer || f.independent_review !== true))
        throw new Error("the appeal does not establish an independent review");
      before = sha(x.token);
      return x.finding + " · " + f.evidence.length + " pieces of evidence";
    });
  }
  // 4. Fulfilment: each report signed, committing to its content and to the report before it for the same check
  let lastFul = null;
  for (const f of pack.fulfilment || []) step("fulfilment " + f.id + " (" + f.status + ")", () => {
    const p = verifyToken(f.token, keys);
    if (p.typ !== "fulfilment" || p.id !== f.id || p.check !== pack.check.id || p.status !== f.status || p.party !== f.party) throw new Error("the token does not match the record");
    if (p.prev !== lastFul) throw new Error("prev does not match the report before it");
    if ((p.items ?? null) !== (f.items ? sha(JSON.stringify(f.items)) : null)) throw new Error("the items differ from what was signed");
    if ((p.amount_paise ?? null) !== (f.amount_paise ?? null)) throw new Error("the amount differs from what was signed");
    if (f.note != null && p.note !== sha(f.note)) throw new Error("the note differs from what was signed");
    lastFul = sha(f.token);
    return "by the " + f.party.replace(/_/g, " ") + (f.erased ? " · note and tracking erased" : "");
  });
  // 5. The whole document
  step("pack signature", () => {
    const { pack_signature, ...rest } = pack;
    const s = verifyToken(pack_signature, keys);
    if (s.digest !== sha(JSON.stringify(rest))) throw new Error("the document was changed after it was signed");
    return "generated " + new Date(s.iat * 1000).toISOString();
  });
  return { ok: results.every(r => r.ok), results };
}

// Exit codes: 0 verifies against keys you supplied; 1 does not verify; 2 usage; 3 intact, but the keys came from the pack
// npm starts a command through a link in node_modules/.bin, so the real path is compared. Without this the command would
// check nothing and exit 0, which means "everything verifies".
const startedAsCommand = () => { try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (startedAsCommand()) {
  const [file, flag, jwksFrom] = process.argv.slice(2);
  if (!file || (flag !== undefined && (flag !== "--jwks" || !jwksFrom))) { console.error("Usage: node wavly-verify.mjs <evidence-pack.json> [--jwks <jwks.json or https URL>]"); process.exit(2); }
  const fail = message => { console.error(message); process.exit(2); };
  const readJson = (path, what) => {
    let raw; try { raw = readFileSync(path, "utf8"); } catch (e) { fail("Cannot read the " + what + " " + path + " (" + (e.code || e.message) + ")"); }
    try { return JSON.parse(raw); } catch { fail("The " + what + " " + path + " is not JSON"); }
  };
  const pack = readJson(file, "evidence pack");
  // Keys inside the pack prove only that the pack was not changed after someone signed it. Anyone can make a pack with
  // their own keys and any organisation's name, so who signed it needs keys from the organisation itself.
  const pinned = flag === "--jwks";
  if (pinned && /^http:\/\//i.test(jwksFrom)) fail("Fetch the keys over https, not http: keys fetched over plain http could have been swapped on the way");
  let jwks = null;
  if (pinned && /^https:\/\//i.test(jwksFrom)) {
    try {
      const res = await fetch(jwksFrom, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) fail("Fetching the keys from " + jwksFrom + " failed with HTTP " + res.status);
      jwks = await res.json();
    } catch (e) { fail("Could not fetch the keys from " + jwksFrom + ": " + (e.name === "TimeoutError" ? "timed out after 15 seconds" : e.message)); }
  } else if (pinned) jwks = readJson(jwksFrom, "keys file");
  const keys = pinned ? (Array.isArray(jwks?.keys) ? jwks.keys : jwks) : pack.keys;
  if (!Array.isArray(keys)) fail(pinned ? "The keys must be a JWKS: an object with a keys list, or a list of keys" : "The evidence pack carries no keys list; pass the organisation's keys with --jwks");
  const out = verifyPack(pack, keys);
  for (const r of out.results) console.log((r.ok ? "✓ " : "✗ ") + r.name + (r.note ? "  " + r.note : ""));
  if (!out.ok) { console.log("\nSomething does not verify."); process.exit(1); }
  if (pinned) { console.log("\nEverything verifies against the keys you supplied."); process.exit(0); }
  console.log("\nThe pack is intact: every signature matches the keys inside it. That does not show who signed it." +
    "\nTo confirm it comes from " + (pack.organisation?.name || "the organisation") + ", run again with --jwks " + (pack.organisation?.jwks_url || "<the organisation's published keys>") + ".");
  process.exit(3);
}
