import { createTool } from '@mastra/core/tools';
import { Wavly } from '@thewavly/sdk';
import { guardFunction } from '@thewavly/guard';
import { z } from 'zod';

export const checkoutInput = z.object({ cartId: z.enum(['approved', 'extra-fees', 'wrong-seller']) });
type Input = z.infer<typeof checkoutInput>;
export const checkoutOutput = z.object({
  decision: z.enum(['proceed', 'ask', 'stop', 'error']),
  ordered: z.boolean(),
  orderId: z.string().optional(),
  checkId: z.string().optional(),
  approvalUrl: z.string().optional(),
  message: z.string().optional(),
});
export type CheckoutOutput = z.infer<typeof checkoutOutput>;
type Purchase = { item: string; amount_paise: number; merchant: string; payee: string };
type Check = { id: string; decision: 'proceed'|'stop'|'ask'; status: string; results: {field: string; result: string}[]; purchase: Purchase; hold_expires_at: number; approval?: {status: string; url: string}; verify_url: string };

export function createDemoCheckout() {
  const carts: Record<Input['cartId'], Purchase> = {
    approved: {item:'Food order',amount_paise:47500,merchant:'Demo Kitchen',payee:'kitchen@example'},
    'extra-fees': {item:'Food order',amount_paise:56100,merchant:'Demo Kitchen',payee:'kitchen@example'},
    'wrong-seller': {item:'Food order',amount_paise:39900,merchant:'Other Kitchen',payee:'other@example'},
  };
  const orders: {order_id:string;cartId:Input['cartId']}[] = [];
  const checks = new Map<string, Check>();
  const outcomes: unknown[] = [];
  const holdUntil = () => Math.floor(Date.now() / 1000) + 300;
  let unavailable = false;
  const wavly = new Wavly('sk_test_offline_placeholder', {
    baseUrl:'https://example.invalid', maxRetries:0, mode:'enforce',
    fetch: async (url, init) => {
      if(unavailable) throw Error('Simulated check-service outage');
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body ?? '{}'));
      if(path === '/v1/checks' && init?.method === 'POST'){
        if(body.mandate !== 'mdt_demo') throw Error('Wrong fixture mandate');
        const purchase:Purchase = body.purchase;
        const wrongSeller = purchase.payee !== 'kitchen@example';
        const decision = wrongSeller ? 'stop' : purchase.amount_paise > 50000 ? 'ask' : 'proceed';
        const check:Check = {id:'chk_'+(checks.size+1),decision,status:decision==='proceed'?'held':'pending',
          results: wrongSeller ? [{field:'payee',result:'mismatch'}] : decision==='ask' ? [{field:'amount_paise',result:'mismatch'}] : [],
          purchase,hold_expires_at:holdUntil(),verify_url:'https://example.invalid/verify#fictional',
          ...(decision==='ask'?{approval:{status:'pending',url:'https://example.invalid/approval'}}:{})};
        checks.set(check.id,check);
        return Response.json(check);
      }
      const id=path.split('/')[3] ?? '';
      if(init?.method==='GET' && checks.has(id)) return Response.json(checks.get(id));
      if(path.endsWith('/outcome') && checks.has(id)){outcomes.push(body);return Response.json({ok:true});}
      throw Error('Unexpected mock request: '+path);
    }
  });
  // Only the configured call is protected, not other handlers or raw checkout.
  const execute = guardFunction(async ({cartId}:Input) => {
    const order={order_id:'ord_'+(orders.length+1),cartId};
    orders.push(order);
    return order;
  },{wavly,mandate:'mdt_demo',name:'place_order',purchase:({cartId})=>({...carts[cartId]}),reference:r=>r.order_id});

  async function checkout(input:Input):Promise<CheckoutOutput>{
    const result=await execute(input);
    if('decision' in result) return checkoutOutput.parse({decision:result.decision,ordered:false,checkId:result.check_id,approvalUrl:result.approval_url,message:result.message});
    return checkoutOutput.parse({decision:'proceed',ordered:true,orderId:result.order_id,checkId:result.wavly?.check_id});
  }

  const placeOrder=createTool({
    id:'place-order',description:'Check and place a simulated order from a server-side cart. Never approve an ask on behalf of the customer.',
    inputSchema:checkoutInput,outputSchema:checkoutOutput,execute:checkout,
  });
  return {
    placeOrder,checkout,orders,outcomes,
    // Deliberately not exposed as a model-callable tool or HTTP approval endpoint.
    simulateCustomerApproval(id:string){
      const check=checks.get(id);
      if(!check || !check.approval || check.approval.status!=='pending') throw Error('No pending fictional approval');
      check.approval.status='approved';check.status='held';check.hold_expires_at=holdUntil();
    },
    simulateOutage(){unavailable=true;},
  };
}
