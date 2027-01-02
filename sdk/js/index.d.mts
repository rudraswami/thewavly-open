// Type declarations for @thewavly/sdk. Request and response bodies follow TheWavly's API reference
// (https://thewavly.com/docs/api); fields not listed here are passed through as JSON.

export type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };
/** A JSON object sent to or returned by TheWavly. */
export type JSONObject = { [key: string]: any };

export declare const DEFAULT_BASE_URL: string;
export declare const VERSION: string;
export declare function apiBase(baseUrl?: string): string;
/** Canonical JSON: keys sorted, undefined values dropped. */
export declare function canonical(value: unknown): string;

export declare class WavlyError extends Error {
  constructor(status: number, body: unknown);
  status: number;
  code?: string;
  field?: string;
  requestId?: string;
}

/** One line of a cart. */
export interface CartLine {
  item: string;
  item_id?: string;
  quantity?: number;
}

export interface Purchase {
  /** What is being bought. Send this for one item, or items for a cart, not both. */
  item?: string;
  /** Every line of a cart. amount_paise is then the total for the whole cart. */
  items?: CartLine[];
  /** The amount in the currency's smallest unit: paise for INR, cents for USD and EUR. */
  amount_paise: number;
  currency?: string;
  item_id?: string;
  quantity?: number;
  merchant?: string;
  payee?: string;
  deliver_to?: string;
  reference?: string;
  terms?: Record<string, JSONValue>;
  [field: string]: unknown;
}

/** The order as it was checked: the same fields, without the amount, currency, shop and payee, which are passed beside it. */
export interface FinalOrder {
  item?: string;
  items?: CartLine[];
  item_id?: string;
  quantity?: number;
  terms?: Record<string, JSONValue>;
  deliver_to?: string;
  [field: string]: unknown;
}

export interface Check extends JSONObject {
  object?: "check";
  id: string | null;
  decision: "proceed" | "ask" | "stop" | null;
  status: string;
  mode?: "enforce" | "watch";
  hold_expires_at?: number;
  verify_url?: string;
  approval?: { status?: string; url?: string; delivery?: string; [k: string]: unknown } | null;
  payment_token?: { token?: string; [k: string]: unknown } | null;
  results?: Array<{ field?: string; label?: string; result?: string; [k: string]: unknown }>;
}

export interface UpiComparison {
  ok: boolean;
  decision: "match" | "mismatch" | "unknown";
  amount_paise: number | null;
  payee: string | null;
  reasons: string[];
}
export declare function compareUpiRequest(check: Check | JSONObject, request: string): UpiComparison;

export interface RequestOptions { idempotencyKey?: string }
export interface AgentIdentity { id: string; privateKey?: JsonWebKey }
export interface WavlyOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** "enforce" (default) acts on each decision; "watch" only records, and never blocks or throws. */
  mode?: "enforce" | "watch";
  maxRetries?: number;
  timeoutMs?: number;
  agent?: AgentIdentity | null;
  onWatchError?: ((error: unknown) => void) | null;
}

type Id = string;
type Params = Record<string, string | number | boolean | null | undefined>;
type Res<T = JSONObject> = Promise<T>;

export declare class Wavly {
  /** apiKey must start with sk_test_ or sk_live_. */
  constructor(apiKey: string, options?: WavlyOptions);
  readonly mode: "enforce" | "watch";
  agent: AgentIdentity | null;
  apiKey: string;
  baseUrl: string;
  maxRetries: number;
  timeoutMs: number;
  onWatchError: (error: unknown) => void;

  mandates: {
    create(body: JSONObject, options?: RequestOptions): Res;
    retrieve(id: Id): Res;
    list(params?: Params): Res;
    revoke(id: Id, body?: JSONObject): Res;
    import(body: JSONObject, options?: RequestOptions): Res;
  };
  checks: {
    create(body: { mandate: string; purchase: Purchase | JSONObject; [k: string]: unknown }, options?: RequestOptions): Res<Check>;
    retrieve(id: Id): Res<Check>;
    list(params?: Params): Res;
    reportOutcome(id: Id | null, body: JSONObject, options?: RequestOptions): Res<JSONObject | null>;
    /** request: a upi://pay link or its QR text, or for a card or any other payment, what its payment page shows */
    comparePaymentRequest(id: Id, request: string | { amount_paise: number; currency: string; payee?: string; merchant?: string; reference?: string }): Res;
    evidence(id: Id): Res;
    paymentToken(id: Id): Res;
    reportFulfilment(id: Id, body: JSONObject, options?: RequestOptions): Res;
    fulfilment(id: Id): Res;
    waitForApproval(id: Id, options?: { intervalMs?: number; timeoutMs?: number }): Res<Check>;
  };
  approvals: { retrieve(id: Id): Res };
  reports: { checks(params?: Params): Res };
  webhookEndpoints: { create(body: JSONObject): Res; list(): Res; del(id: Id): Res };
  events: { list(params?: Params): Res };
  registry: {
    register(body: JSONObject): Res;
    mine(): Res;
    manage(agent: string): Res;
    verifyDomain(agent: string): Res;
    addKey(agent: string, body: JSONObject): Res;
    revokeKey(agent: string, kid: string): Res;
    retrieve(agent: string): Res;
    directory(): Res;
  };
  disputes: {
    create(body: JSONObject, options?: RequestOptions): Res;
    retrieve(id: Id): Res;
    list(params?: Params): Res;
    addEvidence(id: Id, body: JSONObject, options?: RequestOptions): Res;
    resolve(id: Id, body: JSONObject, options?: RequestOptions): Res;
    appeal(id: Id, body: JSONObject, options?: RequestOptions): Res;
    withdraw(id: Id, body?: JSONObject, options?: RequestOptions): Res;
    assign(id: Id, assignee: string | null, options?: RequestOptions): Res;
    stats(params?: Params): Res;
    inviteParty(id: Id, body: JSONObject): Res;
    parties(id: Id): Res;
    revokeParty(id: Id, partyId: Id): Res;
    updateRemedy(id: Id, body: JSONObject, options?: RequestOptions): Res;
  };
  agents: {
    list(): Res;
    score(agent: string): Res;
    addKey(agent: string, body: JSONObject): Res;
    listKeys(agent: string): Res;
    revokeKey(agent: string, kid: string): Res;
  };
  payments: { record(body: JSONObject, options?: RequestOptions): Res; list(params?: Params): Res };
  endUsers: { erase(body: JSONObject): Res };
  health(): Res;
  request(method: string, path: string, body?: unknown, options?: RequestOptions): Res<any>;

  /** Whether to pay now: always in watch mode, otherwise only while the check is held. */
  static allowsPayment(check: Check | JSONObject | null | undefined): boolean;
  static compareUpiRequest(check: Check | JSONObject, request: string): UpiComparison;
  static checkoutHeaders(check: Check | JSONObject, agent: string): { "Wavly-Agent": string; "Wavly-Payment-Token": string };
  static merchantInfo(storeUrl: string | URL, options?: { fetch?: typeof fetch; timeoutMs?: number }): Promise<JSONObject | null>;
  static verifyOrder(order: { agent: string; payment_token: string }, options?: { baseUrl?: string; fetch?: typeof fetch }): Res;
  static inspectPaymentToken(token: string, options?: { baseUrl?: string; fetch?: typeof fetch }): Res;
  static redeemPaymentToken(token: string, details: { amount_paise: number; payee?: string; merchant?: string; payment_reference?: string; currency?: string; /** The final order you are about to place. If it changed after the check, TheWavly refuses with order_changed. */ order?: FinalOrder }, options?: { baseUrl?: string; fetch?: typeof fetch }): Res;
  static releasePaymentToken(token: string, details?: { release_key?: string; reason?: string }, options?: { baseUrl?: string; fetch?: typeof fetch }): Res;
  static reportFulfilment(token: string, details?: JSONObject, options?: { baseUrl?: string; fetch?: typeof fetch }): Res;
  static signCheck(args: { privateKey: JsonWebKey; mandate: string; purchase: Purchase | JSONObject; jti?: string; iat?: number }): Promise<string>;
  static keyProof(args: { privateKey: JsonWebKey; agent: string; iat?: number }): Promise<string>;
  static verifyWebhook(rawBody: string, signatureHeader: string, secret: string, options?: { toleranceSeconds?: number }): Promise<JSONObject>;
  static verifyToken(token: string, jwks: JSONObject): Promise<JSONObject>;
}

export default Wavly;
