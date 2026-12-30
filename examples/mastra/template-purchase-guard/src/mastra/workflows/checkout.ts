import { createStep, createWorkflow } from '@mastra/core/workflows';
import { checkoutInput, checkoutOutput, createDemoCheckout } from '../tools/checkout.js';

export function createCheckoutWorkflow(checkout:ReturnType<typeof createDemoCheckout>){
  const placeOrder=createStep({
    id:'check-and-place-order',inputSchema:checkoutInput,outputSchema:checkoutOutput,
    execute:async ({inputData})=>checkout.checkout(inputData),
  });
  return createWorkflow({id:'purchase-checkout',inputSchema:checkoutInput,outputSchema:checkoutOutput}).then(placeOrder).commit();
}
