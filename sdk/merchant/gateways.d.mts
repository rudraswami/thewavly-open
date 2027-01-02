// Type declarations for @thewavly/merchant/gateways.
import type { Currency, FinalOrder, HeadersLike, WavlyMerchant } from "./merchant.mjs";

/** The payment provider answered with an error, or with something that cannot be read as an answer. */
export declare class GatewayError extends Error {
  constructor(gateway: string, status: number | string, body: unknown);
  gateway: string;
  status: number | string;
  body: any;
}

/** One checkout as the journal keeps it. It holds the release key and the payment token: keep it private. */
export interface CheckoutRecord {
  gateway: string;
  order_id: string;
  amount_paise: number;
  currency?: string;
  fingerprint: string;
  state: "redeeming" | "submitted" | "created" | "awaiting_finality" | "payment_seen" | "paid" | "release_pending" | "released" | "redemption_rejected";
  gateway_reference?: string;
  reason?: string;
  wavly: { payment_token: string; release_key: string; agent?: string; check?: string; receipt?: string | null; verify_url?: string | null; [field: string]: any };
}

/** Where checkouts are kept, so a lost answer or a restart finds the same order. Each method may be async. */
export interface CheckoutJournal {
  get(gateway: string, orderId: string): CheckoutRecord | null | Promise<CheckoutRecord | null>;
  /** True when it was saved, false when that order is already recorded. */
  insert(record: CheckoutRecord): boolean | Promise<boolean>;
  /** Save record only if the stored one is still in expectedState. True when it was. */
  transition(expectedState: string, record: CheckoutRecord): boolean | Promise<boolean>;
}

export interface ChargeRequest {
  amount_paise: number;
  currency?: string;
  order_id: string;
  notes?: Record<string, string>;
  customer?: any;
}

/** What agentCheckout needs from a payment provider. Test your own adapter with providerCases. */
export interface PaymentGateway {
  name: string;
  currencies?: string[];
  validate?(request: { customer?: any; amount_paise: number; currency: string; order_id: string }): void;
  createOrder(request: ChargeRequest): Promise<any>;
  matchesOrder(order: any, attempt: CheckoutRecord): boolean;
  /** The provider's order for this checkout, or null only when there certainly is none. */
  findOrder(attempt: CheckoutRecord): Promise<any | null>;
  disposition(order: any): "paid" | "payment_seen" | "created" | "pending" | "closure_review" | Promise<"paid" | "payment_seen" | "created" | "pending" | "closure_review">;
  isPaid(order: any): boolean;
  reference(order: any): string;
  verifyWebhook(rawBody: string | Uint8Array, ...proof: any[]): boolean;
  failedOrderId(event: any): string | null;
}

/** A file to send with a dispute. type is its content type, application/pdf when left out. */
export interface DisputeDocument<K extends string = string> {
  kind: K;
  name: string;
  bytes: Uint8Array;
  type?: string;
}
export interface DisputeAnswer<K extends string = string> {
  disputeId: string;
  /** From wavly.evidence(order, { format: "pdf" }). */
  evidencePdf: Uint8Array;
  summary?: string;
  /** "draft" (default) saves it for a person to read first; "submit" sends it, and it cannot be changed after. */
  action?: "draft" | "submit";
  documents?: DisputeDocument<K>[];
}

export interface RazorpayGateway extends PaymentGateway {
  verifyWebhook(rawBody: string | Uint8Array, signature: string | null | undefined): boolean;
  contestDispute(answer: DisputeAnswer & { amount_paise?: number }): Promise<any>;
}
export declare function razorpayGateway(options: { keyId: string; keySecret: string; webhookSecret?: string; currencies?: Currency[]; baseUrl?: string; fetch?: typeof fetch }): RazorpayGateway;

export interface CashfreeGateway extends PaymentGateway {
  /** signature is x-webhook-signature, timestamp is x-webhook-timestamp. */
  verifyWebhook(rawBody: string | Uint8Array, signature: string | null | undefined, timestamp: string | null | undefined): boolean;
}
export declare function cashfreeGateway(options: { clientId: string; clientSecret: string; environment?: "production" | "sandbox"; currencies?: Currency[]; apiVersion?: string; baseUrl?: string; fetch?: typeof fetch }): CashfreeGateway;

export type StripeDocumentKind = "shipping_documentation" | "service_documentation" | "customer_communication" | "customer_signature" | "receipt" | "refund_policy" | "cancellation_policy" | "duplicate_charge_documentation";
export interface StripeGateway extends PaymentGateway {
  /** signature is the whole Stripe-Signature header. */
  verifyWebhook(rawBody: string | Uint8Array, signature: string | null | undefined): boolean;
  /** End an unpaid PaymentIntent for good, then call recoverCheckout. */
  cancelOrder(reference: string): Promise<any>;
  contestDispute(answer: DisputeAnswer<StripeDocumentKind>): Promise<any>;
}
export declare function stripeGateway(options: { secretKey: string; webhookSecret?: string; currencies?: Currency[]; apiVersion?: string | null; agentApiVersion?: string; toleranceSeconds?: number; now?: () => number; baseUrl?: string; filesUrl?: string; fetch?: typeof fetch }): StripeGateway;

/** A verified payment_intent.succeeded event as the body for POST /v1/payments, or null for any other event. */
export declare function paymentFromStripe(event: any): { payment_reference: string; amount_paise: number; currency: Currency; source: "stripe"; paid_at?: number; check?: string } | null;

/** Nobody knows yet whether the provider took the order. Keep it on hold and call recoverCheckout. */
export declare class CheckoutPendingError extends Error {
  constructor(attempt: CheckoutRecord, cause?: unknown);
  code: "checkout_pending";
  order_id: string;
  /** Private: it holds the release key. Never send it to a buyer. */
  readonly recovery: CheckoutRecord;
}

export interface CheckoutAccepted {
  refused: false;
  state?: "created" | "paid";
  order_id: string;
  gateway_reference?: string;
  /** The provider's order, for your payment page. Null once it is paid. */
  gateway_order: any;
  /** The approval that was used, or null for an order from a person. Store it with the order. */
  wavly: CheckoutRecord["wavly"] | null;
  agent_order: boolean;
  accepted: boolean;
  reasons: string[];
}
export interface CheckoutRefused {
  refused: true;
  state?: undefined;
  reasons: string[];
  agent: any;
}

export interface CheckoutOptions {
  wavly: WavlyMerchant;
  gateway: PaymentGateway;
  /** Needed to survive a restart between the approval and the charge. */
  journal?: CheckoutJournal;
  recovery?: CheckoutRecord;
  headers: HeadersLike;
  amount_paise: number;
  currency?: Currency;
  order_id: string;
  notes?: Record<string, string>;
  customer?: any;
  final_order?: FinalOrder;
}
/** Check the agent's order, use its approval once, and create the provider's order. Throws CheckoutPendingError when the outcome is not known. */
export declare function agentCheckout(options: CheckoutOptions): Promise<CheckoutAccepted | CheckoutRefused>;

export type RecoveredCheckout =
  | (CheckoutAccepted & { state: "created" | "paid" })
  | { state: "released" | "redemption_rejected" | "retry_original_request" | "pending" | "closure_review"; order_id: string };
/** Ask the provider what became of a checkout. Safe to repeat. */
export declare function recoverCheckout(options: { wavly: WavlyMerchant; gateway: PaymentGateway; journal?: CheckoutJournal; order_id?: string; recovery?: CheckoutRecord }): Promise<RecoveredCheckout>;
/** Back office only: the provider confirmed this order can never be paid, so give the approval back. */
export declare function confirmUnpaidCheckout(options: { wavly: WavlyMerchant; gateway: PaymentGateway; journal: CheckoutJournal; order_id: string; evidence_reference: string }): Promise<{ state: "released"; order_id: string }>;
/** Low level: give an approval back. A failed payment attempt is not proof that the order is closed. */
export declare function releaseFailed(options: { wavly: WavlyMerchant; record: { payment_token?: string; release_key?: string } | null | undefined; reason?: string }): Promise<{ released: boolean; reason?: string; [field: string]: any }>;
