// Type declarations for @thewavly/merchant. They need nothing else installed: no @types/node, Express or @thewavly/sdk.

export type Currency = "INR" | "USD" | "EUR" | "GBP" | "AUD" | "CAD" | "SGD" | "AED";
export declare const CURRENCIES: Currency[];
export declare const HEADERS: { agent: "wavly-agent"; token: "wavly-payment-token" };

/** Request headers: a Headers object, or the plain object Node, Express and most frameworks give you. */
export type HeadersLike = { get(name: string): string | null } | { [name: string]: string | string[] | undefined };

/** What an agent sends with its order. Null for an order from a person. */
export interface AgentOrder {
  agent?: string | null;
  payment_token?: string | null;
}

/** TheWavly refused, or answered with an error. code says why, such as "order_changed" or "already_redeemed". */
export declare class WavlyMerchantError extends Error {
  constructor(status: number, body: unknown);
  status: number;
  code: string | null;
  body: any;
}

export interface CartLine {
  item: string;
  item_id?: string;
  quantity?: number;
}

/** The order you are about to place, read from your own cart. Send item for one item, or items for a cart. */
export interface FinalOrder {
  item?: string;
  items?: CartLine[];
  item_id?: string;
  quantity?: number;
  terms?: Record<string, unknown>;
  deliver_to?: string;
}

export interface MerchantOptions {
  baseUrl?: string;
  /** Where your store is paid: UPI addresses, bank accounts, or the payee ids your provider uses. */
  payees?: string[];
  merchant?: string | null;
  /** The currency your store charges in. Left out, it is INR. */
  currency?: Currency;
  /** "require" (default) refuses an agent order that is not accepted; "label" only records it. */
  mode?: "require" | "label";
  /** Accept test tokens. Leave it off on a live store. */
  allowTest?: boolean;
  /** Optional: a secret key from your own TheWavly account. */
  apiKey?: string | null;
  onKeyRefused?: ((error: WavlyMerchantError) => void) | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface OrderAnswer {
  accept: boolean;
  /** False for an order from a person, which is always accepted. */
  agent_order: boolean;
  /** Why it was not accepted, in plain sentences. */
  reasons: string[];
  agent: { handle?: string; [field: string]: any } | null;
  payment: { valid?: boolean; max_amount_paise?: number; currency?: string; payee?: string | null; livemode?: boolean; [field: string]: any } | null;
  mode: "require" | "label";
}

export interface RedeemOptions {
  /** The amount about to be charged, in the currency's smallest unit: cents for USD and EUR, paise for INR. */
  amount_paise: number;
  currency?: Currency;
  /** Your order id. Repeating a redemption with the same one is safe. */
  payment_reference: string;
  payee?: string;
  /** The release key you stored with the order, when you retry from another process. */
  releaseKey?: string;
  /** TheWavly refuses with order_changed when it is not what the user approved. */
  final_order?: FinalOrder;
}

export interface Redemption {
  status: string;
  check: string;
  /** Store it with the order: release, fulfil, confirm and evidence need it. */
  release_key: string;
  release_key_bound: true;
  receipt?: string;
  verify_url?: string;
  [field: string]: any;
}

export type FulfilmentStatus = "delivered" | "partially_delivered" | "not_delivered" | "returned" | "refunded" | "cancelled";

export interface WavlyMerchant {
  readonly mode: "require" | "label";
  readonly currency: Currency;
  read(headers: HeadersLike | null | undefined): AgentOrder | null;
  /** Never throws for a bad order: if TheWavly cannot be reached, the answer does not accept. */
  check(order: AgentOrder | null, charge?: { amount_paise?: number; currency?: Currency }): Promise<OrderAnswer>;
  refuse(answer: Pick<OrderAnswer, "agent_order" | "accept">): boolean;
  /** Use the token once, just before charging. Throws WavlyMerchantError when TheWavly refuses: do not charge then. */
  redeem(order: AgentOrder, options: RedeemOptions): Promise<Redemption>;
  /** After charging, confirm the debit from your own TheWavly account. Needs apiKey. */
  confirm(order: AgentOrder, options: { amount_paise: number; payment_reference: string; releaseKey?: string }): Promise<any>;
  canConfirm(order: AgentOrder | null | undefined): boolean;
  /** The charge failed for good: give the user's approval back. */
  release(order: AgentOrder, options?: { releaseKey?: string; reason?: string }): Promise<any>;
  fulfil(order: AgentOrder, status: FulfilmentStatus, options?: { releaseKey?: string; items?: { description: string; quantity?: number }[]; amountPaise?: number; carrier?: string; trackingReference?: string; note?: string; occurredAt?: number }): Promise<any>;
  /** The signed payment evidence for a chargeback. */
  evidence(order: AgentOrder, options: { releaseKey?: string; format: "pdf" }): Promise<Uint8Array>;
  evidence(order: AgentOrder, options?: { releaseKey?: string; format?: "json" }): Promise<any>;
  /** Express or Connect middleware. It sets req.wavly to the answer, the order and redeem(options). */
  middleware(options?: { amount?: (req: any) => number | undefined | Promise<number | undefined>; currency?: (req: any) => Currency | Promise<Currency> }): (req: any, res: any, next: (error?: unknown) => void) => Promise<void>;
  /** Serve this at /.well-known/wavly-merchant.json. */
  discovery(): { accepts: string[]; headers: { agent: string; payment_token: string }; payees: string[]; currency: Currency; requires_verified_agent: boolean; verifier: string };
}

export declare function wavlyMerchant(options?: MerchantOptions): WavlyMerchant;
