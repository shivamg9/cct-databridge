// Smoke test of the benchmark: 4,000 rows, every stage, under the target. The server runs in its own process.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bench, TARGETS } = require('../scripts/bench-etl.js');
const { skip, exclusive } = require('./helpers/pg.js');

test('4,000 rows are uploaded, checked and queued within the target', { skip }, async (t) => {
  await exclusive();
  const [r] = await bench({ url: process.env.TEST_DATABASE_URL, sizes: [4000], latency: 50 });
  t.diagnostic(JSON.stringify(r));
  assert.ok(r.toQueued < TARGETS[4000], `${r.toQueued} s; upload ${r.upload}, landing ${r.landing}, checks ${r.checks}, queue ${r.queue}`);
});

test('the benchmark refuses a database that is not meant to be wiped', async () => {
  await assert.rejects(bench({ url: 'postgres://u:p@127.0.0.1:1/databridge', sizes: [1], latency: 0 }), /wipes its database/);
});
