// Type declarations for @thewavly/guard.
// Self-contained: the Guard does not need @thewavly/sdk installed to type-check.
type JSONObject = { [key: string]: any };
/** A TheWavly check, as the API returns it. */
export interface Check extends JSONObject {
  id: string | null;
  decision: "proceed" | "ask" | "stop" | null;
  status: string;
  hold_expires_at?: number;
  verify_url?: string;
  approval?: { status?: string; url?: string; delivery?: string; [k: string]: unknown } | null;
}
export interface UpiComparison {
  ok: boolean;
  decision: "match" | "mismatch" | "unknown";
  amount_paise: number | null;
  payee: string | null;
  reasons: string[];
}

/** The client the Guard calls: a Wavly instance from @thewavly/sdk, or anything with the same checks methods. */
export interface WavlyLike {
  mode?: "enforce" | "watch";
  checks: {
    create(body: any, options?: any): Promise<any>;
    retrieve(id: string): Promise<any>;
    reportOutcome(id: string | null, body: any, options?: any): Promise<any>;
    [method: string]: any;
  };
  [key: string]: any;
}

/** The purchase TheWavly checks. Give the amount as amount_paise or amount_rupees. */
export interface GuardPurchase {
  /** One item, or items for a cart, not both. */
  item?: string;
  items?: { item: string; item_id?: string; quantity?: number }[];
  amount_paise?: number;
  amount_rupees?: number;
  item_id?: string;
  quantity?: number;
  merchant?: string;
  payee?: string;
  deliver_to?: string;
  reference?: string;
  terms?: Record<string, unknown>;
  [field: string]: unknown;
}

/** What a guarded function returns instead of running, on ask, stop or an unreadable order. */
export interface GuardRefusal {
  ordered: false;
  decision: "ask" | "stop" | "error";
  message: string;
  check_id?: string;
  approval_url?: string;
}

/** Added to a plain-object result when the check has a receipt link. */
export interface GuardReceipt {
  wavly?: { decision: "proceed"; check_id: string; verify_url: string };
}

export interface GuardFunctionOptions<A extends unknown[], R> {
  wavly: WavlyLike;
  /** The user's approval (mdt_…), from your side, never from the agent. */
  mandate: string;
  /** Reads the purchase from your systems. Must be read-only and safe to repeat. */
  purchase: (...args: A) => GuardPurchase | Promise<GuardPurchase>;
  /** The payment or order reference recorded with the outcome. */
  reference?: (result: Awaited<R>, ...args: A) => unknown;
  /** Where to find a UPI payment request (upi://pay link or QR text) in the result. */
  paymentRequest?: (result: Awaited<R>, ...args: A) => string | null | undefined | Promise<string | null | undefined>;
  agent?: string;
  name?: string;
  mode?: "enforce" | "watch";
}

/**
 * Wraps the function your payment or order tool runs. In enforce mode it runs only when TheWavly answers proceed,
 * or after the user approves the same purchase; otherwise it returns a GuardRefusal and nothing is ordered.
 */
export declare function guardFunction<A extends unknown[], R>(
  fn: (...args: A) => R,
  options: GuardFunctionOptions<A, R>,
): (...args: A) => Promise<(Awaited<R> extends object ? Awaited<R> & GuardReceipt : Awaited<R>) | GuardRefusal>;

export interface ToolSpec {
  resolve?: { tool: string; arguments?: Record<string, string> };
  purchase: Record<string, string | { const: unknown } | Record<string, string | { const: unknown }>>;
  reference?: string;
  payment_request?: string;
}

export interface GuardOptions {
  wavly: WavlyLike;
  mandate: string;
  tools: Record<string, ToolSpec>;
  agent?: string;
  mode?: "enforce" | "watch";
}

export type JsonRpcHandler = (message: any) => any | Promise<any>;

/** Wraps an in-process MCP JSON-RPC handler so the configured order and payment tools are guarded. */
export declare function guardHandler(handle: JsonRpcHandler, options: GuardOptions): (message: any) => Promise<any>;

export declare function createGuard(options: GuardOptions & { callTool: (name: string, args: JSONObject) => Promise<any> }): {
  guards(name: string): boolean;
  before(name: string, args?: JSONObject): Promise<{ allow: true; check: Check | null } | { allow: false; result: any }>;
  after(name: string, args: JSONObject, check: Check | null, result: any): Promise<any>;
};

/** Inside a guarded function: the Wavly-Agent and Wavly-Payment-Token headers, or null. */
export declare function checkoutHeaders(): Record<string, string> | null;
/** Inside a guarded function: the check that allowed this call, or null. */
export declare function currentCheck(): Check | null;
export declare function resultData(result: any): any;
export declare function compareUpiRequest(check: Check | JSONObject, request: string): UpiComparison;
export declare function buildPurchase(spec: ToolSpec["purchase"], src: JSONObject): GuardPurchase;
