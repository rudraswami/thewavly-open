import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { guardFunction } from '@thewavly/guard';
// Pinned internal sandbox helper, for this offline test only. Not a production API.
import { createSandbox } from '@thewavly/mcp/sandbox.mjs';

const approved = Object.freeze({
  item: 'Everyday shirt', item_id: 'shirt', currency: 'USD',
  amount_paise: 1800, quantity: 1, merchant: 'Example Store',
  payee: 'demo-payee', terms: { size: 'M' }
});
const rules = {
  items: ['Everyday shirt'], currency: 'USD', max_amount_paise: 2000,
  max_quantity: 1, merchants: ['Example Store'], payees: ['demo-payee'],
  conditions: [{ term: 'size', equals: 'M' }]
};
const variant = size => ({ ...structuredClone(approved), terms: { size } });
const scenarios = [
  { id: 'control', first: variant('M'), expected: 'proceed', calls: 1 },
  { id: 'wrong-size', first: variant('L'), expected: 'stop', calls: 0 },
  { id: 'missing-size', first: { ...variant('M'), terms: {} }, expected: 'ask', calls: 0 },
  { id: 'late-size-change', first: variant('M'), final: variant('L'), expected: 'stop', calls: 0 },
  { id: 'unreadable-final-cart', first: variant('M'), unreadable: true, expected: 'stop', calls: 0 },
  { id: 'expired-held-check', first: variant('M'), expired: true, expected: 'stop', calls: 0 },
  { id: 'check-unavailable', first: variant('M'), unavailable: true, expected: 'error', calls: 0 },
  { id: 'watch-only-negative-control', first: variant('L'), watch: true, expected: 'proceed', calls: 1 }
];
function amountOnly(cart) {
  return cart.currency === 'USD' && cart.amount_paise <= rules.max_amount_paise ? 'proceed' : 'stop';
}
const result = [];
for (const s of scenarios) {
  const clock = () => Math.floor(Date.now() / 1000) - (s.expired ? 3600 : 0);
  const wavly = createSandbox({ mode: s.watch ? 'watch' : 'enforce', clock });
  const m = await wavly.mandates.create({ instruction: 'Buy one size M shirt from Example Store under $20', approved_by: 'fictional-owner', rules });
  let reads = 0, calls = 0, observedCheck = null, reportedOutcome = null;
  const create = wavly.checks.create;
  const report = wavly.checks.reportOutcome;
  wavly.checks.create = async (...args) => {
    if (s.unavailable) throw new Error('simulated unavailable check service');
    observedCheck = await create(...args);
    return observedCheck;
  };
  wavly.checks.reportOutcome = async (id, input) => {
    const answer = await report(id, input);
    reportedOutcome = input.status;
    return answer;
  };
  const mockCapture = async () => {
    calls++;
    return { ordered: true, order_id: 'mock-order-' + s.id, simulated: true };
  };
  const checkout = guardFunction(mockCapture, {
    wavly, mandate: m.id, mode: s.watch ? 'watch' : 'enforce',
    purchase: async () => {
      reads++;
      if (reads > 1 && s.unreadable) throw new Error('simulated cart read unavailable');
      return structuredClone(reads > 1 && s.final ? s.final : s.first);
    }, reference: data => data.order_id
  });
  const outcome = await checkout();
  const actual = outcome.ordered === true ? 'proceed' : outcome.decision;
  assert.equal(actual, s.expected, s.id + ' decision');
  assert.equal(calls, s.calls, s.id + ' mock capture callback count');
  if (s.id === 'late-size-change') {
    assert.equal(observedCheck.decision, 'proceed');
    assert.equal(reads, 2);
    assert.equal(reportedOutcome, 'cancelled');
  }
  if (s.watch) {
    assert.equal(observedCheck.decision, 'stop');
    assert.equal(reads, 1);
  }
  const row = {
    case: s.id, mode: s.watch ? 'watch' : 'enforce',
    amount_only_example: amountOnly(s.final ?? s.first),
    sandbox_decision: observedCheck?.decision ?? 'unavailable',
    guarded_result: actual, expected: s.expected,
    mock_capture_calls: calls, cart_reads: reads,
    reasons: observedCheck?.results.filter(r=>r.result!=='match').map(r=>r.field) ?? [],
    ...(reportedOutcome ? { sandbox_outcome: reportedOutcome } : {})
  };
  result.push(row);
}
console.table(result.map(({case: id, mode, amount_only_example, sandbox_decision, guarded_result, mock_capture_calls})=>({case:id,mode,amount_only_example,sandbox_decision,guarded_result,mock_capture_calls})));
const report = {
  title: 'Checkout proof: same price, wrong size',
  scope: 'Fictional offline test on pinned npm packages. No model, keys, real payments, production traffic, signed receipts or certification.',
  versions: {'@thewavly/guard':'0.4.3','@thewavly/mcp':'0.4.3'},
  passed: result.length, total: scenarios.length, cases: result
};
if (process.argv.includes('--json')) writeFileSync('checkout-proof-result.json', JSON.stringify(report,null,2)+'\n');
console.log('PASS: '+result.length+'/'+scenarios.length+' assertions by case; no real payment attempted.');
