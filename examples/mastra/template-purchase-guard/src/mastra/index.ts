import { Mastra } from '@mastra/core/mastra';
import { Agent } from '@mastra/core/agent';
import { createDemoCheckout } from './tools/checkout.js';
import { createCheckoutWorkflow } from './workflows/checkout.js';

export const demoCheckout=createDemoCheckout();
export const checkoutWorkflow=createCheckoutWorkflow(demoCheckout);
// Optional model-driven demo. The workflow and CLI do not call any model.
const checkoutAgent=new Agent({
  id:'checkout-agent',name:'Checkout Agent',model:'openai/gpt-5-mini',
  instructions:'Use the simulated placeOrder tool only for a requested cart. Explain its result accurately. On ask, tell the customer that independent approval is required. Never submit approval links, never retry stop, do not claim a real purchase happened.',
  tools:{placeOrder:demoCheckout.placeOrder},
});
export const mastra=new Mastra({agents:{checkoutAgent},workflows:{checkoutWorkflow},server:{host:'127.0.0.1',port:Number(process.env.PORT || 4111)}});
