// Load and Reconcile, against a stub NSIPA Registry: only approved households leave, once, and every row is counted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { household, people, csv } = require('../scripts/make-households.js');
const { createMockNsr } = require('../scripts/nsr-mock-server.js');
const F = require('./fixtures/nsr-households.js');
const { skip, startServer } = require('./helpers/pg.js');

const KEY = 'a-test-key-that-is-long-enough-to-use-1234';
const KEYS = { api: 'test-standard-key', submit: 'test-nsr-submit-key' };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (fn, what) => { for (let i = 0; i < 400; i++) { if (await fn()) return; await sleep(25); } assert.fail(`timed out: ${what}`); };
const serialsIn = (body) => [...new Set(JSON.stringify(body).match(/SYN-HH-\d{7}/g) || [])];

// A server connected to a stub registry. fn gets the server helpers plus op, ap, admin (tokens) and api().
async function withRegistry(env, fn, opts) {
  const mock = createMockNsr();
  mock.load = { now: 0, max: 0 };
  mock.server.on('request', (req, res) => { mock.load.max = Math.max(mock.load.max, ++mock.load.now); res.on('close', () => { mock.load.now--; }); });
  await new Promise((ok) => mock.server.listen(0, '127.0.0.1', ok));
  let s;
  try {
    s = await startServer({
      DATABRIDGE_PII_KEY: KEY, DATABRIDGE_API_KEY: KEYS.api, DATABRIDGE_NSR_SUBMIT_KEY: KEYS.submit, NSR_WEBHOOK_ENABLED: 'true', NSR_WEBHOOK_BASE_URL: `http://127.0.0.1:${mock.server.address().port}`,
      NSR_WEBHOOK_SIGNATURE: 'test-signature-value', NSR_WEBHOOK_ALLOW_SYNTHETIC: 'true', NSR_WEBHOOK_AUTO_SEND: 'true', NSR_WEBHOOK_RETRY_BASE_MS: '100', NSR_WEBHOOK_RETRY_MAX_MS: '200', NSR_WEBHOOK_MAX_RETRIES: '2', NSR_WEBHOOK_WORKER_INTERVAL_MS: '100', ...env,
    }, opts);
    s.api = async (method, p, body, key) => {
      const res = await fetch(`${s.base}/api/v1${p}`, { method, headers: { 'X-API-Key': key || KEYS.submit, 'X-Operator-Id': 'operator.one', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    s.n = async (from, params) => (await s.db.q(`SELECT count(*)::int AS n FROM ${from}`, params)).rows[0].n;
    [s.op, s.ap, s.admin] = [await s.login('operator'), await s.login('approver'), await s.login('admin')];
    s.ready = async (rows) => { const id = (await s.upload(s.op, `f${Math.random()}.csv`, csv(rows))).body.id; await s.reach(id, 'PENDING_APPROVAL'); return id; };
    s.approve = async (id) => { const r = await s.call('POST', `/batches/${id}/decision`, { decision: 'APPROVE' }, s.ap); assert.equal(r.status, 200, JSON.stringify(r.body)); return id; };
    s.sent = () => mock.received.flatMap((m) => serialsIn(m.body));
    await fn(s, mock);
  } finally {
    if (s) await s.close();
    mock.server.closeAllConnections();
    await new Promise((ok) => mock.server.close(ok));
  }
}

test('an approved batch is packed, sent and reconciled without anybody doing more', { skip }, async () => {
  await withRegistry({ NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS: '20' }, async (s, mock) => {
    const rows = [...people(300)];
    rows[0].gender = 'x';
    const households = new Set(rows.map((r) => r.nsr_household_serial)).size;
    const id = await s.ready(rows);
    await sleep(300);
    assert.equal(mock.received.length, 0, 'nothing leaves before the approval');
    await s.approve(id);
    const b = await s.reach(id, 'RECONCILED');
    assert.equal(mock.received.length, Math.ceil((households - 1) / 20), 'packed up to the household limit');
    assert.deepEqual([s.sent().length, new Set(s.sent()).size], [households - 1, households - 1], 'each household once');
    const held = rows.filter((r) => r.nsr_household_serial === rows[0].nsr_household_serial).length;
    assert.deepEqual([b.report.received, b.report.loaded, b.report.rejected, b.report.balanced, b.report.commit_confirmed], [300, 300 - held, held, true, false]);
    const steps = (await s.db.q("SELECT to_status FROM control.batch_event WHERE batch_id = $1 AND kind = 'STATUS' ORDER BY id", [id])).rows.map((r) => r.to_status);
    assert.deepEqual(steps, ['RECEIVED', 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL', 'APPROVED', 'LOADING', 'ACKNOWLEDGED', 'RECONCILED']);
    const l = (await s.db.q('SELECT * FROM loaded.record LIMIT 1')).rows[0];
    assert.ok(l.batch_id === id && l.delivery_id && l.ingest_id && l.ack_status === 'ACK' && l.loaded_at, JSON.stringify(l));
    assert.doesNotMatch(JSON.stringify((await s.db.q('SELECT * FROM control.nsr_delivery')).rows), /99000\d{6}/, 'no NIN in the messages kept');
    const load = (await s.call('GET', `/batches/${id}`, null, s.op)).body.load;
    assert.deepEqual([load.commit_check, load.households.ACCEPTED, load.problems, load.returned], ['none', households - 1, [], []]);
  });
});

test('an unapproved record cannot be sent by any path', { skip }, async () => {
  await withRegistry({}, async (s, mock) => {
    const id = await s.ready([...people(10)]);
    const serials = (await s.db.q('SELECT serial FROM staging.household WHERE batch_id = $1 ORDER BY serial', [id])).rows.map((r) => r.serial);
    const [rec] = F.household('HH-PUSH-77', 1);
    assert.equal((await s.push(rec, KEYS.api)).status, 201);
    const all = async (list, what) => {
      for (const serial of list) {
        const one = await s.api('POST', '/nsr/submit', { household_serial: serial, confirm: true });
        assert.deepEqual([one.status, one.body.error.code], [409, 'NOT_APPROVED'], what);
      }
      const many = await s.api('POST', '/nsr/submit/batch', { household_serials: list, confirm: true });
      assert.deepEqual([many.status, many.body.error.code], [409, 'NOT_APPROVED'], what);
      const auto = await s.api('POST', '/nsr/submit/auto', { household_serials: list, confirm: true });
      assert.deepEqual([auto.body.queued_households, auto.body.skipped.length, auto.body.skipped[0].codes], [0, list.length, ['NOT_APPROVED']], what);
    };
    await all([...serials, 'HH-PUSH-77'], 'waiting for approval');
    await s.call('POST', `/batches/${id}/transfer`, {}, s.op);
    await s.call('POST', `/batches/${id}/result`, { status: 'TRANSFERRED' }, s.op);
    // Even a Load job that should not exist sends nothing.
    await s.db.q("INSERT INTO control.job (batch_id, kind) VALUES ($1, 'LOAD')", [id]);
    await until(async () => (await s.n("control.job WHERE kind = 'LOAD' AND status = 'DONE'")) === 1, 'the stray job ran');
    assert.equal((await s.api('GET', '/nsr/households')).body.total, 0);
    const r = await s.call('POST', `/batches/${id}/decision`, { decision: 'RETURN', reason: 'wrong file', route: 'WRONG_FILE' }, s.ap);
    assert.equal(r.body.status, 'REJECTED', JSON.stringify(r.body));
    await all(serials, 'rejected');
    await sleep(300);
    assert.deepEqual([mock.received.length, await s.n('control.nsr_delivery'), await s.n('loaded.record')], [0, 0, 0]);
  });
});

test('households changed after the approval are not sent', { skip }, async () => {
  await withRegistry({}, async (s, mock) => {
    const id = await s.ready([...people(10)]);
    await s.db.q("UPDATE control.import_batch SET status = 'APPROVED', decided_by = 'ap@x', batch_hash = 'other' WHERE id = $1", [id]);
    await s.db.q("INSERT INTO control.job (batch_id, kind) VALUES ($1, 'LOAD')", [id]);
    await until(async () => (await s.n("control.job WHERE kind = 'LOAD' AND status IN ('DONE', 'FAILED')")) === 1, 'the job ended');
    assert.deepEqual([mock.received.length, await s.n('control.nsr_delivery')], [0, 0]);
    assert.match(JSON.stringify((await s.call('GET', `/batches/${id}`, null, s.op)).body), /not the ones that were approved/);
  });
});

test('messages go out side by side up to NSR_SEND_CONCURRENCY, and no faster than the rate limit', { skip }, async () => {
  await withRegistry({ NSR_SEND_CONCURRENCY: '3', NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS: '2' }, async (s, mock) => {
    mock.queue.push(...Array.from({ length: 60 }, () => ({ delayMs: 40 })));
    await s.reach(await s.approve(await s.ready([...people(60)])), 'RECONCILED');
    assert.equal(mock.load.max, 3);
  });
  await withRegistry({ NSR_SEND_CONCURRENCY: '4', NSR_SEND_RATE_PER_SEC: '10', NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS: '2' }, async (s, mock) => {
    await s.reach(await s.approve(await s.ready([...people(30)])), 'RECONCILED');
    const at = mock.received.map((m) => Date.parse(m.at));
    const took = at[at.length - 1] - at[0], least = (at.length - 1) * 100;
    assert.ok(at.length >= 5 && took >= least * 0.8, `${at.length} messages in ${took} ms, at least ${least}`);
  });
});

test('a busy registry is tried again; one that stays down leaves the batch open until an operator settles it', { skip }, async () => {
  await withRegistry({}, async (s, mock) => {
    mock.queue.push({ status: 503 }, { status: 429 });
    const id = await s.approve(await s.ready([...people(5)]));
    await s.reach(id, 'RECONCILED');
    assert.equal(mock.received.length, 3);
    assert.equal(new Set(mock.received.map((m) => JSON.stringify(m.body))).size, 1, 'the same message each time');
    // Down for good.
    mock.queue.push({ status: 503 }, { status: 503 }, { status: 503 });
    const b = await s.approve(await s.ready([...people(5, 200)]));
    const problem = async () => (await s.call('GET', `/batches/${b}`, null, s.op)).body.load.problems[0] || {};
    await until(async () => (await problem()).status === 'DELIVERY_FAILED', 'retries used up');
    assert.equal((await s.call('GET', `/batches/${b}`, null, s.op)).body.status, 'LOADING');
    const dlv = (await problem()).id;
    assert.equal((await s.call('POST', `/batches/${id}/deliveries/${dlv}/retry`, {}, s.admin)).status, 404, 'only in its own batch');
    assert.equal((await s.call('POST', `/batches/${b}/deliveries/${dlv}/retry`, {}, s.ap)).status, 403);
    assert.equal((await s.call('POST', `/batches/${b}/deliveries/${dlv}/reconcile`, { outcome: 'GIVE_UP', note: 'short' }, s.admin)).status, 400);
    assert.equal((await s.call('POST', `/batches/${b}/deliveries/${dlv}/retry`, {}, s.admin)).status, 200);
    assert.equal((await s.reach(b, 'RECONCILED')).report.loaded, 5);
  });
});

test('a refused message makes the batch partly loaded, and the counts still add up', { skip }, async () => {
  await withRegistry({ NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS: '1', NSR_SEND_CONCURRENCY: '1' }, async (s, mock) => {
    mock.queue.push({ status: 422 });
    const id = await s.approve(await s.ready([...people(15)]));
    const b = await s.reach(id, 'RECONCILED');
    assert.ok(b.report.refused > 0 && b.report.balanced, JSON.stringify(b.report));
    assert.equal(b.report.loaded + b.report.refused, 15);
    assert.equal(await s.n("control.batch_event WHERE batch_id = $1 AND to_status = 'PARTIALLY_LOADED'", [id]), 1);
    assert.equal(await s.n('loaded.record'), b.report.loaded);
  });
});

test('rows that are not accounted for are flagged, and the batch is not reconciled', { skip }, async () => {
  await withRegistry({}, async (s) => {
    const id = await s.ready([...people(5)]);
    await s.db.q("INSERT INTO landing.raw_row (batch_id, row_no, raw, received_at, file_checksum) SELECT batch_id, 999, raw, received_at, file_checksum FROM landing.raw_row WHERE batch_id = $1 LIMIT 1", [id]);
    await s.approve(id);
    await until(async () => (await s.n("control.audit_log WHERE action = 'RECONCILE_MISMATCH' AND target = $1", [id])) === 1, 'flagged');
    const b = (await s.call('GET', `/batches/${id}`, null, s.op)).body;
    assert.deepEqual([b.status, b.report.balanced, b.report.difference], ['ACKNOWLEDGED', false, 1]);
  });
});

test('an uncertain message is never sent again by itself; a person settles it', { skip }, async () => {
  await withRegistry({}, async (s, mock) => {
    mock.queue.push({ destroy: true });
    const id = await s.approve(await s.ready([...people(5)]));
    const one = async () => (await s.api('GET', `/nsr/deliveries?batch_id=${id}`)).body.items[0];
    await until(async () => { const d = await one(); return d && d.status === 'CONFIRMATION_PENDING'; }, 'uncertain');
    await sleep(500);
    assert.equal(mock.received.length, 1);
    const d = await one();
    assert.equal((await s.api('POST', `/nsr/deliveries/${d.id}/retry`, {})).status, 409);
    const done = await s.api('POST', `/nsr/deliveries/${d.id}/reconcile`, { outcome: 'ACCEPTED', note: 'Found in the registry by serial' });
    assert.equal(done.body.status, 'ACCEPTED', JSON.stringify(done.body));
    assert.equal((await s.reach(id, 'RECONCILED')).report.loaded, 5);
    assert.equal(mock.received.length, 1);
  });
});

test('a crash while sending: the message asks for a check, the unsent ones go out', { skip }, async () => {
  await withRegistry({ NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS: '1' }, async (s, mock) => {
    const id = await s.ready([...people(6)]);
    await s.cfg.pipeline.loader.stop(); // a process that dies: packed, one message taken, no answer stored
    await s.approve(id);
    await until(async () => (await s.n("staging.household WHERE status = 'STAGED'")) === 0 && (await s.n('control.nsr_delivery')) > 1, 'packed');
    const { id: lost } = (await s.db.q("UPDATE control.nsr_delivery SET lease_owner = 'gone', lease_until = now() - interval '1 second', doc = doc || '{\"attempt_count\": 1}' WHERE id = (SELECT min(id) FROM control.nsr_delivery) RETURNING id")).rows[0];
    s.cfg.pipeline.loader.start();
    await until(async () => (await s.n("control.nsr_delivery WHERE status = 'ACCEPTED'")) === (await s.n('control.nsr_delivery')) - 1, 'the others were sent');
    assert.equal((await s.api('GET', `/nsr/deliveries/${lost}`)).body.status, 'CONFIRMATION_PENDING');
    assert.equal(mock.received.length, (await s.n('control.nsr_delivery')) - 1);
    assert.equal((await s.api('POST', `/nsr/deliveries/${lost}/retry`, { confirm_not_received: true })).body.status, 'ACCEPTED');
    assert.equal((await s.reach(id, 'RECONCILED')).report.loaded, 6);
  });
});

test('a person loaded in the meantime sends the household back to the approver', { skip }, async () => {
  await withRegistry({}, async (s) => {
    const rows = [...household(1, 2), ...household(2, 2), ...household(3, 2)];
    const changed = rows.map((r) => ({ ...r, community: 'Second Community' }));
    const [a, b] = [await s.ready(rows.slice(0, 4)), await s.ready(changed)];
    await s.reach(await s.approve(a), 'RECONCILED');
    await s.approve(b);
    await s.reach(b, 'RETURNED_FOR_REVIEW');
    assert.equal(s.sent().filter((x) => x === 'SYN-HH-0000003').length, 1, 'the others carry on');
    const v = (await s.call('GET', `/batches/${b}`, null, s.ap)).body;
    assert.deepEqual(v.load.returned.map((r) => r.household_serial), ['SYN-HH-0000001', 'SYN-HH-0000002']);
    assert.match(v.load.returned[0].reason, new RegExp(`already loaded in batch ${a}`));
    const decide = (decisions, who) => s.call('POST', `/batches/${b}/review`, { decisions, reason: 'checked with the LGA' }, who || s.ap);
    const both = [{ household_serial: 'SYN-HH-0000001', decision: 'SEND' }, { household_serial: 'SYN-HH-0000002', decision: 'REJECT' }];
    assert.equal((await decide(both, s.op)).status, 403);
    assert.equal((await decide(both.slice(0, 1))).status, 422, 'every household needs a decision');
    assert.equal((await decide(both)).status, 200);
    const r = (await s.reach(b, 'RECONCILED')).report;
    assert.deepEqual([r.received, r.loaded, r.review_rejected, r.balanced], [6, 4, 2, true]);
    assert.deepEqual([1, 2, 3].map((h) => s.sent().filter((x) => x === `SYN-HH-000000${h}`).length), [2, 1, 1]);
  });
});

test('manual submission sends approved households only once; the same Idempotency-Key replays', { skip }, async () => {
  await withRegistry({}, async (s, mock) => {
    const id = await s.ready([...household(1, 2), ...household(2, 1)]);
    // Approved without Load, as in the moment before a worker takes the job.
    await s.db.q("UPDATE control.import_batch SET status = 'APPROVED', decided_by = 'ap@x' WHERE id = $1", [id]);
    const body = { household_serial: 'SYN-HH-0000001', confirm: true };
    const keyed = async () => {
      const r = await fetch(`${s.base}/api/v1/nsr/submit`, { method: 'POST', headers: { 'X-API-Key': KEYS.submit, 'X-Operator-Id': 'operator.one', 'Content-Type': 'application/json', 'Idempotency-Key': 'key-0001' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const first = await keyed();
    assert.deepEqual([first.status, first.body.status, first.body.batch_id], [201, 'ACCEPTED', id], JSON.stringify(first.body));
    const again = await keyed();
    assert.deepEqual([again.status, again.body.id], [200, first.body.id]);
    assert.equal((await s.api('POST', '/nsr/submit', body)).status, 409);
    const auto = await s.api('POST', '/nsr/submit/auto', { household_serials: ['SYN-HH-0000001', 'SYN-HH-0000002'], confirm: true });
    assert.deepEqual([auto.status, auto.body.queued_households, auto.body.skipped.length], [202, 1, 1]);
    await s.reach(id, 'RECONCILED');
    assert.equal(mock.received.length, 2);
  });
});

test('NSR_COMMIT_CHECK=poll: loaded only when the registry says it saved the message', { skip }, async () => {
  let asked = 0;
  const both = http.createServer((req, res) => { // a registry with both addresses
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/saved/')) return res.end(JSON.stringify({ status: ++asked < 3 ? 'PENDING' : 'SAVED' }));
    req.resume();
    return req.on('end', () => res.end(JSON.stringify({ message: { ack_status: 'ACK', correlation_id: 'c-1', error: null } })));
  });
  await new Promise((ok) => both.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${both.address().port}`;
  try {
    await withRegistry({ NSR_WEBHOOK_BASE_URL: base, NSR_COMMIT_CHECK: 'poll', NSR_COMMIT_CHECK_URL: `${base}/saved/{correlation_id}`, NSR_COMMIT_CHECK_INTERVAL_MS: '1000' }, async (s) => {
      const b = await s.reach(await s.approve(await s.ready([...people(5)])), 'RECONCILED');
      assert.deepEqual([b.report.commit_confirmed, asked], [true, 3]);
      assert.equal(await s.n("control.batch_event WHERE to_status = 'LOADED'"), 1);
      assert.equal(await s.n("loaded.record WHERE ack_status = 'SAVED'"), 5);
    });
  } finally { both.closeAllConnections(); await new Promise((ok) => both.close(ok)); }
});

test('GET /records gives approved and loaded records only, masked', { skip }, async () => {
  await withRegistry({}, async (s) => {
    const get = (q) => s.api('GET', `/records${q || ''}`, null, KEYS.api);
    const id = await s.ready([...people(7)]);
    assert.equal((await get()).body.total, 0, 'nothing before the approval');
    await s.reach(await s.approve(id), 'RECONCILED');
    const all = (await get('?page_size=5')).body;
    assert.deepEqual([all.total, all.items.length, all.has_more], [7, 5, true]);
    assert.match(all.items[0].record.nin, /^\*+\d{4}$/);
    assert.deepEqual([all.items[0].meta.version, all.items[0].meta.origin], [1, 'databridge-ingestion']);
    assert.equal((await get(`?updated_since=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`)).body.total, 0);
    assert.equal((await get('?page=0')).status, 400);
  });
});

test('automatic sending off: an approved batch leaves when an operator starts the transfer', { skip }, async () => {
  await withRegistry({ NSR_WEBHOOK_AUTO_SEND: 'false' }, async (s, mock) => {
    const id = await s.approve(await s.ready([...people(5)]));
    await s.cfg.pipeline.prepare();
    await sleep(300);
    assert.deepEqual([mock.received.length, (await s.call('GET', `/batches/${id}`, null, s.op)).body.status], [0, 'APPROVED']);
    assert.equal((await s.call('POST', `/batches/${id}/transfer`, {}, s.ap)).status, 403);
    assert.equal((await s.call('POST', `/batches/${id}/transfer`, {}, s.op)).status, 200);
    await s.reach(id, 'RECONCILED');
    assert.equal(mock.received.length, 1);
  });
});

test('webhook off: an approved batch waits, and the next start with it on sends it', { skip }, async () => {
  await withRegistry({}, async (s, mock) => {
    const id = await s.ready([...people(5)]);
    await s.db.q("UPDATE control.import_batch SET status = 'APPROVED', decided_by = 'ap@x' WHERE id = $1", [id]); // what an approval with the webhook off leaves
    await sleep(300);
    assert.equal(mock.received.length, 0);
    await s.cfg.pipeline.prepare();
    await s.reach(id, 'RECONCILED');
  });
  const off = await startServer({});
  try {
    const [op, ap] = [await off.login('operator'), await off.login('approver')];
    const id = (await off.upload(op, 'f.csv', csv([...people(5)]))).body.id;
    await off.reach(id, 'PENDING_APPROVAL');
    await off.call('POST', `/batches/${id}/decision`, { decision: 'APPROVE' }, ap);
    await sleep(300);
    const v = (await off.call('GET', `/batches/${id}`, null, op)).body;
    assert.deepEqual([v.status, v.load.webhook_enabled], ['APPROVED', false]);
  } finally { await off.close(); }
});

test('records from before approval was required: sent ones count as loaded, the rest are never sent', { skip }, async () => {
  const [a] = F.household('HH-OLD-1', 1), [b] = F.household('HH-OLD-2', 1);
  await withRegistry({}, async (s, mock) => {
    assert.deepEqual((await s.db.q('SELECT internal_record_id AS id FROM loaded.record')).rows, [{ id: a.internal_record_id }]);
    assert.equal(await s.n('control.legacy_outbound_record WHERE checked'), 1);
    const open = (await s.db.q("SELECT status, doc FROM control.nsr_delivery WHERE id = 'old-2'")).rows[0];
    assert.deepEqual([open.status, open.doc.messages], ['DELIVERY_FAILED', undefined]);
    assert.equal((await s.api('POST', '/nsr/deliveries/old-2/retry', {})).status, 409);
    await sleep(300);
    assert.equal(mock.received.length, 0);
  }, {
    prepare: async (q) => {
      await q(fs.readFileSync(path.join(__dirname, '../server/db/migrations/001-initial.sql'), 'utf8'));
      for (const r of [a, b]) await q("INSERT INTO outbound_record VALUES ($1, $2, '{}')", [r.internal_record_id, JSON.stringify(r)]);
      const doc = (r, status) => JSON.stringify({ status, format: 'single', message_id: 'm', created_at: '2026-01-01T00:00:00Z', created_by: 'x', households: [{ household_serial: r.nsr_household_serial, record_ids: [r.internal_record_id] }], messages: [{}], attempts: [], attempt_count: 1, retry_budget_from: 0, ack: null, correlation_id: 'c' });
      await q("INSERT INTO nsr_delivery (id, status, doc) VALUES ('old-1', 'ACCEPTED', $1), ('old-2', 'RETRY_SCHEDULED', $2)", [doc(a, 'ACCEPTED'), doc(b, 'RETRY_SCHEDULED')]);
    },
  });
});

test('settings that could send by mistake stop the start', () => {
  const { configFromEnv } = require('../server/api.js');
  const on = { NSR_WEBHOOK_ENABLED: 'true', NSR_WEBHOOK_BASE_URL: 'http://127.0.0.1:9', NSR_WEBHOOK_SIGNATURE: 'x-signature', DATABRIDGE_NSR_SUBMIT_KEY: 'k-submit', DATABRIDGE_API_KEY: 'k-standard', DATABASE_URL: 'postgres://x' };
  assert.ok(configFromEnv(on, []));
  assert.throws(() => configFromEnv({ ...on, DATABASE_URL: '' }, []), /needs DATABASE_URL/);
  assert.throws(() => configFromEnv({ ...on, NSR_COMMIT_CHECK: 'poll' }, []), /NSR_COMMIT_CHECK_URL/);
  assert.throws(() => configFromEnv({ ...on, NSR_COMMIT_CHECK: 'poll', NSR_COMMIT_CHECK_URL: 'http://elsewhere/{correlation_id}' }, []), /same host/);
  assert.throws(() => configFromEnv({ ...on, DATABRIDGE_JOB_LEASE_MS: '5000', NSR_WEBHOOK_TIMEOUT_MS: '20000' }, []), /DATABRIDGE_JOB_LEASE_MS/);
});
