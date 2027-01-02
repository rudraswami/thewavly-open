// Type declarations for @thewavly/merchant/checkout-store.
import type { CheckoutJournal, CheckoutRecord } from "./gateways.mjs";

/** A SQLite database: DatabaseSync from node:sqlite, or better-sqlite3. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { get(...values: any[]): any; all(...values: any[]): any[]; run(...values: any[]): { changes: number | bigint } };
}
export interface SqliteCheckoutStore extends CheckoutJournal {
  get(gateway: string, orderId: string): CheckoutRecord | null;
  insert(record: CheckoutRecord): boolean;
  transition(expectedState: string, record: CheckoutRecord): boolean;
  /** Your order id for the provider's reference, such as one from a webhook. */
  orderIdForReference(gateway: string, reference: string): string | null;
  /** Order ids still waiting for an answer, in order. Pass the last one as after for the next page. */
  pending(gateway: string, options?: { after?: string; limit?: number }): string[];
}
export declare function sqliteCheckoutStore(db: SqliteDatabase): SqliteCheckoutStore;
