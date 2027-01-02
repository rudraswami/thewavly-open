import assert from 'node:assert/strict';
import { demoCheckout, checkoutWorkflow } from './mastra/index.js';
import type { CheckoutOutput } from './mastra/tools/checkout.js';

export async function runCase(cartId:'approved'|'extra-fees'|'wrong-seller'):Promise<CheckoutOutput>{
  const run=await checkoutWorkflow.createRun();
  const result=await run.start({inputData:{cartId}});
  if(result.status!=='success') throw Error('Workflow did not succeed: '+result.status);
  return result.result;
}
const stop=await runCase('wrong-seller');
assert.equal(stop.decision,'stop');assert.equal(demoCheckout.orders.length,0);
console.log(stop.decision, 'orders=',demoCheckout.orders.length);
const ask=await runCase('extra-fees');
assert.equal(ask.decision,'ask');assert.equal(demoCheckout.orders.length,0);
console.log(ask.decision, 'orders=',demoCheckout.orders.length);
assert.equal((await runCase('extra-fees')).decision,'ask');
if(!ask.checkId) throw Error('Missing fictional check ID');
demoCheckout.simulateCustomerApproval(ask.checkId);
const approved=await runCase('extra-fees');
assert.equal(approved.decision,'proceed');assert.equal(demoCheckout.orders.length,1);
console.log('customer approved →',approved.decision,'orders=',demoCheckout.orders.length);
const direct=await runCase('approved');
assert.equal(direct.decision,'proceed');assert.equal(demoCheckout.orders.length,2);
console.log('within budget →',direct.decision,'orders=',demoCheckout.orders.length);
