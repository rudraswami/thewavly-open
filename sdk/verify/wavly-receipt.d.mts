// TypeScript types for wavly-receipt.mjs, the offline verifier for TheWavly receipts (spec/wavly-receipt-v2.md).

export interface Jwk { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; alg?: "EdDSA"; use?: "sig"; status?: "active" | "retired" | "revoked" }

export type Decision = "proceed" | "ask" | "stop";
export type CheckResult = "match" | "ask" | "stop";
export type NotCheckedReason = "not_in_approval" | "any_allowed" | "not_signed";
export type CertificationStatus = "not_assessed" | "certified" | "suspended" | "revoked";

export interface ReceiptPayload {
  typ: "receipt"; v: 1 | 2; org: string; kid: string;
  id: string; mandate: string; ver: number; decision: Decision; basis: "rules" | "user_approval"; approval?: string;
  purchase: string; amount_paise: number; livemode: boolean; iat: number;
  agent?: string; agent_kid?: string; mode?: "watch";
  // version 2
  currency?: string; approved?: string; prev?: string | null;
  order?: { sd: string[] };
  checked?: { f: string; r: CheckResult }[];
  not_checked?: { f: string; why: NotCheckedReason }[];
  cert?: { status: CertificationStatus; ref?: string };
}

export interface LogProof { leaf: string; index: number; size: number; path: string[]; checkpoint: string }

export interface ReceiptBundle {
  object: "receipt"; check: string; receipt: string; receipt_jws: string | null;
  disclosures: Record<string, string> | null; log: LogProof | null; jwks_url: string;
}

export interface VerifyOptions {
  /** Disclosure strings handed over by the receipt's holder */
  disclosures?: string[];
  /** The order as the verifier knows it; terms may be nested under "terms" */
  order?: Record<string, unknown> | null;
  /** A upi://pay request to compare with the checked amount and payee */
  payment?: string | null;
  /** The signed mandate token, or "erased:" + its hash */
  mandate?: string | null;
  /** The same receipt as a compact JWS */
  jws?: string | null;
  /** Its place in the organisation's receipt log */
  log?: LogProof | null;
}

/** ok: true passed; null: could not be confirmed (not a failure); false: failed */
export interface StepResult { name: string; ok: boolean | null; note: string }

export interface VerifyResult {
  /** Nothing failed */
  ok: boolean;
  /** Nothing failed and everything asked about was confirmed */
  complete: boolean;
  payload: ReceiptPayload | null;
  results: StepResult[];
  disclosed: Record<string, unknown>;
}

export function verifyToken(token: string, keys: Jwk[]): Record<string, unknown>;
export function verifyReceiptJws(jws: string, keys: Jwk[]): { payload: ReceiptPayload; body: string };
export function verifyReceipt(token: string, keys: Jwk[], options?: VerifyOptions): VerifyResult;
export function openDisclosure(disclosure: string): { salt: string; name: string; value: unknown; digest: string };
export function readUpiRequest(text: string): { payee: string | null; amount_paise: number | null; amount_text: string | null; currency: string };
export function rootFromInclusion(leaf: string, index: number, size: number, path: string[]): string;
export function verifyConsistency(from: number, to: number, root1: string, root2: string, path: string[]): boolean;
export function verifyCheckpoint(token: string, keys: Jwk[], org?: string): { typ: "receipt_log_checkpoint"; v: 1; org: string; kid: string; livemode: boolean; size: number; root: string; iat: number };
