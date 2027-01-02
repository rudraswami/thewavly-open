import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDemoCheckout, checkoutOutput} from './mastra/tools/checkout.js';
import {createCheckoutWorkflow} from './mastra/workflows/checkout.js';

test('Mastra tool checks stop, ask pending, independently approved retry, direct proceed, and fail closed',async()=>{
  const demo=createDemoCheckout();
  async function call(cartId:'approved'|'extra-fees'|'wrong-seller'){
    if(!demo.placeOrder.execute) throw Error('No execute');
    return checkoutOutput.parse(await demo.placeOrder.execute({cartId}));
  }
  const stop=await call('wrong-seller');assert.equal(stop.decision,'stop');assert.equal(demo.orders.length,0);
  const ask=await call('extra-fees');assert.equal(ask.decision,'ask');assert.equal(demo.orders.length,0);
  assert.equal((await call('extra-fees')).decision,'ask');assert.equal(demo.orders.length,0);
  if(!ask.checkId) throw Error('Missing fictional check');
  demo.simulateCustomerApproval(ask.checkId);
  assert.equal((await call('extra-fees')).decision,'proceed');assert.equal(demo.orders.length,1);
  assert.equal((await call('approved')).decision,'proceed');assert.equal(demo.orders.length,2);
  demo.simulateOutage();assert.equal((await call('approved')).decision,'error');assert.equal(demo.orders.length,2);
  assert.equal(demo.outcomes.length,2);
});

test('Mastra workflow uses same configured guarded checkout', async()=>{
  const demo=createDemoCheckout();const workflow=createCheckoutWorkflow(demo);
  const run=await workflow.createRun();const result=await run.start({inputData:{cartId:'wrong-seller'}});
  assert.equal(result.status,'success');
  if(result.status==='success') assert.equal(result.result.decision,'stop');
  assert.equal(demo.orders.length,0);
});
