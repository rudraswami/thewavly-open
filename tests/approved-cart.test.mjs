// SPDX-License-Identifier: Apache-2.0
// Run with node --test tests/approved-cart.test.mjs. No network, API key or payment service.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createSandbox} from "../sdk/mcp/sandbox.mjs";

const original = {
  item: "Running shoes", item_id: "SHOE-UK9", quantity: 1,
  merchant: "North Store", amount_paise: 180000, currency: "INR"
};
const swap = {...original, item_id: "SHOE-UK10"};
const check = async (allowed, purchase) => {
  // Fresh local state for each comparison. The label and the variant ID serve different purposes.
  const sandbox = createSandbox();
  const mandate = await sandbox.mandates.create({
    instruction: "One pair of UK 9 running shoes from North Store, up to INR 2000",
    approved_by: "fictional_shopper",
    rules: {items: [allowed], merchants: ["North Store"], currency: "INR",
      max_quantity: 1, max_amount_paise: 200000}
  });
  return sandbox.checks.create({mandate: mandate.id, purchase});
};

test("same price, different size — a spending cap and a generic name both allow it", async () => {
  assert.equal(swap.amount_paise, original.amount_paise);
  assert.ok(swap.currency === "INR" && swap.amount_paise <= 200000);
  assert.equal((await check(original.item, swap)).decision, "proceed");
});

test("an exact variant rule accepts UK 9 and stops the UK 10 swap", async () => {
  assert.equal((await check(original.item_id, original)).decision, "proceed");
  assert.equal((await check(original.item_id, swap)).decision, "stop");
});

test("the correct size above the limit requires approval", async () => {
  assert.equal((await check(original.item_id, {...original, amount_paise: 200100})).decision, "ask");
});

test("a cart change after the check must prevent the mock payment", async () => {
  const proposal = await check(original.item_id, original);
  assert.equal(proposal.decision, "proceed");
  const mockCalls = [];
  // This example compares all fields of the flat cart above. Only this test calls the mock.
  // A live checkout must also handle current authorization, concurrency and payment retries.
  const simulate = (finalCart) => {
    if (proposal.decision !== "proceed" || proposal.status !== "held") return;
    if (Object.keys(finalCart).length !== Object.keys(original).length) return;
    if (!Object.keys(original).every(k => Object.hasOwn(finalCart, k) && finalCart[k] === proposal.purchase[k])) return;
    mockCalls.push(structuredClone(finalCart));
  };
  simulate(swap);
  assert.equal(mockCalls.length, 0);
  simulate(original);
  assert.deepEqual(mockCalls, [original]);
});
