// Type declarations for @thewavly/merchant/provider-kit.
import type { PaymentGateway } from "./gateways.mjs";

/** The tests an adapter must pass before it may take real money. Run each one: for (const c of providerCases(…)) test(c.name, c.run) */
export declare function providerCases(options: {
  /** Your adapter, using this fetch and test credentials. */
  connect: (fetch: typeof globalThis.fetch) => PaymentGateway;
  /** A fresh stand-in for the provider. pay and fail mark one order paid, or one attempt failed. */
  provider: () => { fetch: (url: any, init?: any) => Promise<Response>; pay(orderId: string): unknown; fail(orderId: string): unknown };
  /** A failed-payment event as the provider signs it. proof is what verifyWebhook takes after the body. */
  webhook: () => { raw: string; proof: any[]; reference: string };
  currency?: string;
  customer?: any;
  amount?: number;
}): { name: string; run: () => Promise<void> }[];
