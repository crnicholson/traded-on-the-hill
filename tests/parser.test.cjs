const assert = require('node:assert/strict');
const test = require('node:test');
const { parseReport } = require('../senate');
const { congressStart, OVERSIGHT } = require('../insights');

test('Senate rows keep owner, amount range, note and chamber', () => {
  const html = `<tbody><tr><td>1</td><td> 12/04/2026 </td><td>Spouse</td><td> <a>NVDA</a> </td>
    <td>NVIDIA Corp<div class="text-muted"><em>Description:</em>&nbsp;Calls &amp; puts</div></td>
    <td>Stock Option</td><td>Sale (Partial)</td><td>$15,001 - $50,000</td><td>--</td></tr></tbody>`;
  const [trade] = parseReport(html, { docId: 'abc', path: '/x', filingDate: '2026-12-30', amended: false }, { name: 'A' });
  assert.equal(trade.chamber, 'senate');
  assert.equal(trade.owner, 'SP');
  assert.deepEqual([trade.asset.name, trade.asset.ticker, trade.asset.type], ['NVIDIA Corp', 'NVDA', 'OP']);
  assert.deepEqual([trade.transaction.tradeDate, trade.transaction.category, trade.transaction.amountMin, trade.transaction.amountMax], ['2026-12-04', 'sell', 15001, 50000]);
  assert.equal(trade.transaction.note, 'Calls & puts');
});

test('committee overlaps start with the sitting Congress and stay narrow', () => {
  assert.equal(congressStart(new Date('2026-12-31')), '2025-01-03');
  assert.equal(congressStart(new Date('2027-01-02')), '2025-01-03');
  assert.equal(congressStart(new Date('2027-01-03')), '2027-01-03');
  assert.ok(!OVERSIGHT.HSAS.industry.test('Banks - Regional'));
});
