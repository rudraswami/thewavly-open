// Type declarations for @thewavly/merchant/p3p (Pine Labs P3P, in rupees).
import type { FinalOrder, HeadersLike, WavlyMerchant } from "./merchant.mjs";

export declare const P3P_CREDENTIAL_HEADER: "p3p-credential";
export declare const P3P_PENDING: string[];

/** Save it with the order before the debit. It holds the release key: keep it private. */
export interface P3PRecord {
  payment_token: string;
  release_key: string;
  check: string;
  amount_paise: number;
  payment_reference: string;
  idempotency_key: string;
  verify_url: string | null;
  state?: "redeemed" | "paid" | "released" | "reconcile";
  debit_reference?: string;
  confirmed?: boolean;
  debit_status?: string | null;
}
/** What your decidePayment() call answered, plus TheWavly's part. */
export interface P3PDecision {
  action: string;
  status?: number;
  headers?: Record<string, string>;
  problemDetails?: any;
  /** Null when the request carried no TheWavly token, or no P3P credential yet. */
  wavly?: P3PRecord | { accepted: false; reasons: string[] } | null;
  [field: string]: any;
}
export declare function p3pCheckout(options: {
  wavly: WavlyMerchant;
  headers: HeadersLike;
  chargeOptions: { amount: { value: number; currency: string }; merchantOrderReference?: string; [field: string]: any };
  decide: () => Promise<any>;
  withoutTheWavly?: "allow" | "refuse";
  onRedeemed?: (record: P3PRecord) => void | Promise<void>;
  final_order?: FinalOrder;
}): Promise<P3PDecision>;
export declare function p3pReconcile(options: { wavly: WavlyMerchant; record: P3PRecord; debit: any }): Promise<P3PRecord>;
export declare function mandateFromP3P(options: {
  preAuthorization: any;
  rap?: any;
  grantScopes?: string[];
  items: string[];
  instruction: string;
  approved_by: string;
  merchants?: string[];
  payees?: string[];
  agent?: string;
  metadata?: Record<string, string>;
}): { instruction: string; approved_by: string; rules: { items: string[]; max_amount_paise: number; currency: "INR"; [rule: string]: any }; starts_at?: number; expires_at?: number; agent?: string; metadata: Record<string, string> };
export declare function paymentFromP3PDebit(debit: any, options?: { payee?: string; merchant?: string; check?: string }): { payment_reference: string; amount_paise: number; currency: "INR"; source: "pine_labs"; payee?: string; merchant?: string; paid_at?: number; check?: string };
