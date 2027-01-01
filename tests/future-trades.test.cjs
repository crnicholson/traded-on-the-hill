const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

test('future dates are excluded before API pagination, recent queries and status counts', () => {
  const record = (id, date) => ({ id, transaction: { tradeDate: date, filingDate: date } });
  const records = [record('filing-error', '2026-12-26'), record('tomorrow', '2026-10-25'), record('today', '2026-10-24'), record('past', '2026-10-23')];
  const root = path.resolve(__dirname, '..');
  const cachePath = path.join(root, 'cache', 'trades.json');
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : ['2026-10-25T03:00:00Z'])); }
  }
  const sandbox = {
    __dirname: root,
    module: { exports: {} },
    process: { env: {} },
    console,
    Date: FixedDate,
    require(name) {
      if (name === 'dotenv') return { config() {} };
      if (name === 'fs') return { existsSync: (file) => file === cachePath, statSync: () => ({ mtimeMs: 1 }), readFileSync: () => JSON.stringify({ trades: records }) };
      if (name === 'path') return path;
      if (name === './parser' || name === './senate') return {};
      if (name === './insights') return { createInsights: () => ({ fillSectors: async () => {} }) };
      if (['axios', 'adm-zip', 'xml2js', 'pdf-parse'].includes(name)) return {};
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  vm.runInNewContext(readFileSync(path.join(root, 'dataService.js'), 'utf8'), sandbox);
  const api = sandbox.module.exports;
  const first = api.getTrades({ limit: '1' });
  assert.equal(first.total, 2);
  assert.equal(first.returned, 1);
  assert.equal(first.trades[0].id, 'today');
  assert.equal(api.getTrades({ limit: '1', offset: '1' }).trades[0].id, 'past');
  assert.equal(api.getTrades({ from: '2026-12-01', to: '2026-12-31' }).total, 0);
  const recent = api.getTrades({ recent: '100' });
  assert.equal(recent.total, 2);
  assert.deepEqual(Array.from(recent.trades, (trade) => trade.id), ['today', 'past']);
  assert.equal(api.getStatus().totalTrades, 2);
  assert.equal(records.length, 4);
});
