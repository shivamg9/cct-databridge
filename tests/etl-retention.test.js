// Retention per store, and personal values at rest and in API answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { people, csv } = require('../scripts/make-households.js');
const { createMockNsr } = require('../scripts/nsr-mock-server.js');
const { skip, startServer } = require('./helpers/pg.js');

const DAY = 86400000;
const filesIn = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());

async function withStub(fn) {
  const mock = createMockNsr();
  await new Promise((ok) => mock.server.listen(0, '127.0.0.1', ok));
  let s;
  try {
    s = await startServer({
      DATABRIDGE_PII_KEY: 'a-test-key-that-is-long-enough-to-use-1234', DATABRIDGE_API_KEY: 'test-standard-key', DATABRIDGE_NSR_SUBMIT_KEY: 'test-nsr-submit-key', NSR_WEBHOOK_ENABLED: 'true', NSR_WEBHOOK_BASE_URL: `http://127.0.0.1:${mock.server.address().port}`,
      NSR_WEBHOOK_SIGNATURE: 'test-signature-value', NSR_WEBHOOK_ALLOW_SYNTHETIC: 'true', NSR_WEBHOOK_AUTO_SEND: 'true', NSR_WEBHOOK_WORKER_INTERVAL_MS: '100',
    });
    [s.op, s.ap, s.admin] = [await s.login('operator'), await s.login('approver'), await s.login('admin')];
    s.n = async (from, params) => (await s.db.q(`SELECT count(*)::int AS n FROM ${from}`, params)).rows[0].n;
    s.ready = async (rows) => { const id = (await s.upload(s.op, `f${Math.random()}.csv`, csv(rows))).body.id; await s.reach(id, 'PENDING_APPROVAL'); return id; };
    s.decide = async (id, body) => { const r = await s.call('POST', `/batches/${id}/decision`, body, s.ap); assert.equal(r.status, 200, JSON.stringify(r.body)); return id; };
    // Moves every date of a batch into the past. Landing rows are write-once; the batch carries the date that counts.
    s.age = (id, days) => s.db.q(`UPDATE control.import_batch SET ${['submitted_at', 'landed_at', 'transformed_at', 'decided_at', 'reconciled_at', 'stopped_at'].map((c) => `${c} = ${c} - make_interval(days => $2)`).join(', ')} WHERE id = $1`, [id, days]);
    s.stores = async (id) => [await s.n('landing.raw_row WHERE batch_id = $1', [id]), await s.n('control.file_object WHERE batch_id = $1 AND deleted_at IS NULL', [id]), await s.n('rejects.row WHERE batch_id = $1', [id]), await s.n('staging.member WHERE batch_id = $1', [id])];
    s.purge = () => s.cfg.pipeline.retention.run();
    await fn(s, mock);
  } finally {
    if (s) await s.close();
    mock.server.closeAllConnections();
    await new Promise((ok) => mock.server.close(ok));
  }
}
// Twenty people; one of them has a value that holds its household.
const withHeld = (first) => { const rows = [...people(40, first)]; rows[0].gender = 'x'; return rows; };

test('retention removes each store after its own period, and only from finished batches', { skip }, async () => {
  await withStub(async (s) => {
    const done = await s.decide(await s.ready(withHeld(1)), { decision: 'APPROVE' });
    await s.reach(done, 'RECONCILED');
    const waiting = await s.ready(withHeld(100));
    const wrong = await s.decide(await s.ready(withHeld(200)), { decision: 'REJECT', route: 'BAD_VALUES', reason: 'Wrong codes' });
    const suspicious = await s.decide(await s.ready(withHeld(300)), { decision: 'REJECT', route: 'SUSPICIOUS_UPDATES', reason: 'Too many updates' });
    const full = {};
    for (const id of [done, waiting, wrong, suspicious]) { full[id] = await s.stores(id); assert.ok(full[id].every((n) => n > 0), `${id} ${full[id]}`); }
    const kept = async () => [await s.n('loaded.record'), await s.n('control.import_batch'), await s.n('control.nsr_delivery'), await s.n("control.audit_log WHERE action <> 'RETENTION_RUN'"), await s.n("control.batch_event WHERE kind = 'STATUS'")];
    const before = await kept();

    await s.purge();
    for (const id of Object.keys(full)) assert.deepEqual(await s.stores(id), full[id], 'nothing is due yet');

    for (const id of Object.keys(full)) await s.age(id, 8); // over 7 days: staging after RECONCILED
    await s.purge();
    assert.deepEqual(await s.stores(done), [...full[done].slice(0, 3), 0]);
    assert.deepEqual(await s.stores(wrong), full[wrong]);

    for (const id of Object.keys(full)) await s.age(id, 23); // 31 days: rows as received and the file
    await s.purge();
    assert.deepEqual(await s.stores(done), [0, 0, full[done][2], 0]);
    assert.deepEqual(await s.stores(wrong), [0, 0, full[wrong][2], full[wrong][3]], 'staging goes only after RECONCILED');

    for (const id of Object.keys(full)) await s.age(id, 60); // 91 days: held households
    await s.purge();
    assert.deepEqual(await s.stores(done), [0, 0, 0, 0]);
    assert.equal(await s.n('rejects.household WHERE batch_id = $1', [done]), 0);
    for (const id of [waiting, suspicious]) assert.deepEqual(await s.stores(id), full[id], 'an unfinished batch keeps everything');
    assert.equal(filesIn(s.files).length, 2, 'the files of the two unfinished batches');
    assert.deepEqual(await kept(), before, 'loaded and control are permanent');

    // The batch can still be read, and what is gone is said plainly.
    const d = (await s.call('GET', `/batches/${done}`, null, s.op)).body;
    assert.deepEqual([Object.keys(d.purged).sort(), d.report.balanced, d.accounting.still_open, d.file.sha256.length], [['files', 'landing', 'rejects', 'staging'], true, 1, 64]);
    const gone = await s.call('GET', `/batches/${done}/rejects`, null, s.op);
    assert.deepEqual([gone.status, gone.body.error.code], [410, 'REMOVED']);
    assert.match((await s.db.q("SELECT detail FROM control.audit_log WHERE action = 'RETENTION_RUN' ORDER BY id LIMIT 1")).rows[0].detail, /staging \d+ \(batches: 1\)/);

    // The batch that waited is still whole: it can be approved and sent.
    await s.decide(waiting, { decision: 'APPROVE' });
    assert.equal((await s.reach(waiting, 'RECONCILED')).report.balanced, true);
  });
});

test('retention follows the settings, and clears uploads that broke off', { skip }, async () => {
  await withStub(async (s) => {
    const id = await s.decide(await s.ready(withHeld(1)), { decision: 'APPROVE' });
    await s.reach(id, 'RECONCILED');
    assert.equal((await s.call('PUT', '/settings', { changes: { landing_retention_days: 5, file_retention_days: 400 } }, s.admin)).status, 200);
    await s.age(id, 6);
    const broken = path.join(s.files, 'incoming', 'broken-off'), fresh = path.join(s.files, 'incoming', 'arriving');
    for (const f of [broken, fresh]) fs.writeFileSync(f, 'x');
    const old = new Date(Date.now() - 401 * DAY);
    fs.utimesSync(broken, old, old);
    const out = await s.purge();
    assert.deepEqual([out.landing.batches, out.files.batches, out.incoming.rows], [1, 0, 1]);
    assert.deepEqual([fs.existsSync(broken), fs.existsSync(fresh)], [false, true]);
    assert.deepEqual((await s.stores(id)).slice(0, 2), [0, 1]);
    // The same file is still recognised after its rows are gone.
    assert.equal((await s.purge()).landing.batches, 0);
  });
});

test('no NIN is readable in any table, file or masked API answer', { skip }, async () => {
  await withStub(async (s) => {
    const rows = withHeld(1), nins = rows.map((r) => r.nin);
    const id = await s.ready(rows);
    const readable = (text) => nins.filter((n) => text.includes(n));
    const inTables = async () => {
      const bad = [];
      for (const { t } of (await s.db.q("SELECT format('%I.%I', table_schema, table_name) AS t FROM information_schema.tables WHERE table_schema IN ('control', 'landing', 'staging', 'rejects', 'loaded') AND table_type = 'BASE TABLE'")).rows) {
        if (readable(JSON.stringify((await s.db.q(`SELECT * FROM ${t}`)).rows)).length) bad.push(t);
      }
      return bad;
    };
    const inAnswers = async () => {
      for (const p of [`/batches/${id}`, `/batches/${id}/rows?page_size=200`, '/batches', '/deliveries', '/bootstrap', '/summary']) {
        const r = await s.call('GET', p, null, s.ap);
        assert.equal(r.status, 200, `${p} ${JSON.stringify(r.body)}`);
        assert.deepEqual(readable(JSON.stringify(r.body)), [], p);
      }
    };
    assert.deepEqual(await inTables(), []);
    await inAnswers();
    await s.decide(id, { decision: 'APPROVE' });
    await s.reach(id, 'RECONCILED');
    assert.deepEqual(await inTables(), []);
    await inAnswers();
    for (const f of filesIn(s.files)) assert.deepEqual(readable(fs.readFileSync(path.join(s.files, f), 'latin1')), [], f);
    // Unmasked: only with payload.view and a reason, and audited.
    assert.equal((await s.call('GET', `/batches/${id}/rows?view=full&reason=check`, null, s.op)).status, 403);
    assert.equal(await s.n("control.audit_log WHERE action = 'RAW_PAYLOAD_VIEWED'"), 0);
  });
});
