// Pipeline foundations: settings, the status table, migrations. Run: node --test tests/
// The PostgreSQL tests need TEST_DATABASE_URL (a database the tests may wipe).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { INFRA, BUSINESS, envName, settingsFromEnv, purgeDelayMs } = require('../server/etl/settings.js');
const { STATUSES, isAllowed, transition } = require('../server/etl/statuses.js');
const { configFromEnv } = require('../server/api.js');
const T = require('../prototype/ui-terms.js');
const { skip, openFresh, startServer } = require('./helpers/pg.js');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('settings: the defaults are the agreed ones', () => {
  const { infra, defaults, warnings } = settingsFromEnv({});
  assert.deepEqual([infra.DATABRIDGE_UPLOAD_MAX_BYTES, infra.DATABRIDGE_UPLOAD_MAX_ROWS, infra.DATABRIDGE_JOB_LEASE_MS, infra.DATABRIDGE_TRANSFORM_CHUNK_ROWS, infra.NSR_SEND_CONCURRENCY, infra.NSR_COMMIT_CHECK], [209715200, 1000000, 300000, 2000, 4, 'none']);
  assert.equal(infra.DATABRIDGE_PII_FIELDS.length, 21);
  assert.ok(['nin', 'bvn', 'account_number'].every((f) => infra.DATABRIDGE_PII_FIELDS.includes(f)));
  assert.deepEqual(defaults.no_nin_match_fields, ['given_name', 'family_name', 'birth_date', 'lga_id']);
  assert.deepEqual([defaults.hold_threshold_pct, defaults.landing_retention_days, defaults.rejects_retention_days, defaults.push_api_mode], [20, 30, 90, 'batch']);
  assert.deepEqual(warnings, []);
});

test('settings: a bad value stops the start, and every bad value is named', () => {
  for (const [env, msg] of [
    [{ DATABRIDGE_WORKER_POLL_MS: 'fast' }, /DATABRIDGE_WORKER_POLL_MS must be a whole number/],
    [{ DATABRIDGE_DB_POOL_MAX: '0' }, /DATABRIDGE_DB_POOL_MAX must be a whole number from 2/],
    [{ DATABRIDGE_HOLD_THRESHOLD_PCT: '120' }, /DATABRIDGE_HOLD_THRESHOLD_PCT must be a whole number from 0 to 100/],
    [{ DATABRIDGE_UPLOAD_TYPES: 'csv,exe' }, /unknown entries: exe/],
    [{ DATABRIDGE_PII_FIELDS: 'nin,nope' }, /unknown entries: nope/],
    [{ DATABRIDGE_PURGE_AT: '25:00' }, /HH:MM/],
    [{ DATABRIDGE_PUSH_API_MODE: 'direct' }, /one of: batch, disabled/],
    [{ NSR_COMMIT_CHECK: 'maybe' }, /one of: none, poll/],
    [{ DATABRIDGE_PII_KEY: 'short' }, /at least 32 characters/],
  ]) assert.throws(() => configFromEnv(env, []), msg);
  assert.throws(() => configFromEnv({ DATABRIDGE_WORKER_POLL_MS: 'x', NSR_SEND_CONCURRENCY: '-1' }, []), (e) => /POLL_MS/.test(e.message) && /SEND_CONCURRENCY/.test(e.message));
  assert.throws(() => configFromEnv({ DATABRIDGE_MODE: 'integration', DATABRIDGE_API_KEY: 'k' }, []), /needs DATABRIDGE_PII_KEY/);
  assert.equal(settingsFromEnv({ DATABRIDGE_DB_POOL_MAX: '' }).infra.DATABRIDGE_DB_POOL_MAX, 10, 'an empty value is the default');
  assert.match(settingsFromEnv({ DATABRIDGE_STAGING_RETENTION_DAYS: '30' }).warnings[0], /no longer used/);
});

test('settings: every one is listed in .env.example, docker-compose and k8s, with the same default', () => {
  const files = { env: read('.env.example'), compose: read('docker-compose.yml'), k8s: read('k8s/03-etl-config.yaml') };
  const show = (v) => (v === null ? '' : Array.isArray(v) ? v.join(',') : String(v));
  const all = Object.entries(INFRA).map(([k, [s]]) => [k, s]).concat(Object.entries(BUSINESS).map(([k, [s]]) => [envName(k), s]));
  for (const [name, spec] of all) {
    const def = show(spec.def);
    assert.ok(files.env.split(/\r?\n/).includes(`${name}=${def}`), `.env.example: ${name}`);
    const short = name === 'DATABRIDGE_PII_FIELDS' ? '' : def;
    assert.ok(files.compose.includes(`${name}: \${${name}:-${short}}`), `docker-compose.yml: ${name}`);
    if (spec.type === 'secret') assert.ok(read('k8s/10-backend.yaml').includes(`key: ${name}`), `k8s secret: ${name}`);
    else assert.ok(files.k8s.includes(`  ${name}: "${short}"`), `k8s: ${name}`);
  }
});

test('retention timer: an interval, or a daily time', () => {
  assert.equal(purgeDelayMs({ DATABRIDGE_PURGE_INTERVAL_HOURS: 24, DATABRIDGE_PURGE_AT: null }, new Date()), 86400000);
  const at = { DATABRIDGE_PURGE_INTERVAL_HOURS: 24, DATABRIDGE_PURGE_AT: '02:30' };
  assert.equal(purgeDelayMs(at, new Date(2026, 5, 1, 1, 30)), 3600000);
  assert.equal(purgeDelayMs(at, new Date(2026, 5, 1, 2, 30)), 86400000, 'already due today: tomorrow');
});

test('statuses: the 13 of the architecture, each with a label, and nothing skips approval', () => {
  assert.deepEqual(Object.keys(STATUSES), ['RECEIVED', 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'LOADING', 'RETURNED_FOR_REVIEW', 'ACKNOWLEDGED', 'LOADED', 'PARTIALLY_LOADED', 'RECONCILED', 'STOPPED']);
  assert.deepEqual(Object.keys(T.BATCH_STATUS).sort(), Object.keys(STATUSES).sort());
  for (const s of Object.keys(STATUSES)) assert.ok(T.AUDIT_ACTIONS[`BATCH_${s}`], `audit wording for ${s}`);
  assert.equal(new Set(T.BATCH_STATUSES).size, 13, 'each status has its own label');
  // LOADING is reached from APPROVED only, and APPROVED from PENDING_APPROVAL only.
  const into = (to) => Object.keys(STATUSES).filter((from) => isAllowed(from, to));
  assert.deepEqual([into('LOADING'), into('APPROVED')], [['APPROVED'], ['PENDING_APPROVAL']]);
  assert.deepEqual(into('STOPPED'), ['RECEIVED', 'LANDED']);
  assert.equal(isAllowed('toString', 'APPROVED'), false);
});

const who = (actor) => ({ actor, role: 'X', origin: 'server' });
async function newBatch(db, id, status) {
  await db.q("INSERT INTO control.import_batch (id, source_id, source_name, mode, mapping_version, status, submitted_by) VALUES ($1, 'SRC-LGA-UPLOAD', 'LGA', 'IMPORT', 1, $2, 'op@x')", [id, status || 'RECEIVED']);
}

test('transition(): checked, recorded and audited in one transaction; maker-checker holds', { skip }, async () => {
  const { db, close } = await openFresh();
  try {
    await newBatch(db, 'B1');
    const go = (to, actor, opts) => db.tx((t) => transition(db, t, 'B1', to, who(actor || 'system'), opts));
    await assert.rejects(go('APPROVED', 'ap@x'), { code: 'STATUS_NOT_ALLOWED' });
    await assert.rejects(go('LOADING'), { code: 'STATUS_NOT_ALLOWED' });
    for (const s of ['LANDED', 'TRANSFORMED', 'PENDING_APPROVAL']) await go(s);
    await assert.rejects(go('APPROVED', 'op@x'), { code: 'SAME_PERSON' });
    await assert.rejects(go('APPROVED', 'system'), { code: 'SAME_PERSON' }, 'a worker cannot approve');
    await assert.rejects(db.q("UPDATE control.import_batch SET decided_by = 'op@x' WHERE id = 'B1'"), /check/, 'the table refuses it too');
    // A suspicious update is held, then comes back for a new decision.
    await go('REJECTED', 'ap@x', { set: { reject_route: 'SUSPICIOUS_UPDATES', decision_reason: 'accounts changed' }, detail: 'accounts changed' });
    const back = await go('PENDING_APPROVAL', 'ap@x', { detail: 'source confirmed' });
    assert.deepEqual([back.decided_by, back.reject_route], [null, null]);
    await go('REJECTED', 'ap@x', { set: { reject_route: 'BAD_VALUES' } });
    await assert.rejects(go('PENDING_APPROVAL', 'ap@x'), /uploaded again/, 'other routes start again at Extract');
    const events = (await db.q("SELECT to_status FROM control.batch_event WHERE batch_id = 'B1' ORDER BY id")).rows.map((r) => r.to_status);
    assert.deepEqual(events, ['LANDED', 'TRANSFORMED', 'PENDING_APPROVAL', 'REJECTED', 'PENDING_APPROVAL', 'REJECTED']);
    const audit = (await db.q("SELECT action FROM control.audit_log WHERE target = 'B1' ORDER BY id")).rows.map((r) => r.action);
    assert.deepEqual(audit, events.map((s) => `BATCH_${s}`), 'one audit entry per change, none for a refusal');
    await assert.rejects(db.tx((t) => transition(db, t, 'NOPE', 'LANDED', who('system'))), { code: 'NOT_FOUND' });
    // A failure later in the transaction undoes the status, its event and its audit entry together.
    await newBatch(db, 'B2');
    await assert.rejects(db.tx(async (t) => { await transition(db, t, 'B2', 'LANDED', who('system')); throw new Error('later failure'); }), /later failure/);
    const left = (await db.q("SELECT (SELECT status FROM control.import_batch WHERE id = 'B2') AS s, (SELECT count(*)::int FROM control.audit_log WHERE target = 'B2') AS a")).rows[0];
    assert.deepEqual(left, { s: 'RECEIVED', a: 0 });
  } finally { await close(); }
});

test('landing is write-once', { skip }, async () => {
  const { db, close } = await openFresh();
  try {
    await newBatch(db, 'B1');
    await db.q("INSERT INTO landing.raw_row (batch_id, row_no, raw) VALUES ('B1', 1, '[\"a\"]')");
    await assert.rejects(db.q("UPDATE landing.raw_row SET raw = '[]'"), /write-once/);
  } finally { await close(); }
});

test('migration: an existing database moves to the new schemas and statuses; running it again changes nothing', { skip }, async () => {
  const { db, close } = await openFresh(async (q) => {
    await q(read('server/db/migrations/001-initial.sql'));
    await q("INSERT INTO source (id, name, config) VALUES ('S', 'S', '{}')");
    for (const [id, status, by] of [['A', 'AWAITING_APPROVAL', null], ['B', 'APPROVED', 'ap@x'], ['C', 'RETURNED', 'ap@x'], ['D', 'TRANSFERRED', 'ap@x']]) {
      await q(`INSERT INTO import_batch (id, source_id, source_name, mode, mapping_version, status, rows_uploaded, rows_passed, rows_with_issues, rows_excluded, submitted_by, decided_by)
        VALUES ($1, 'S', 'S', 'IMPORT', 1, $2, 1, 1, 0, 0, 'op@x', $3)`, [id, status, by]);
    }
    await q("INSERT INTO outbound_record VALUES ('R1', '{}', '{}')");
    await q("INSERT INTO audit_log (actor, action) VALUES ('op@x', 'OLD')");
  });
  try {
    const got = Object.fromEntries((await db.q('SELECT id, status, decided_by FROM control.import_batch')).rows.map((r) => [r.id, [r.status, r.decided_by]]));
    assert.deepEqual(got, { A: ['RECEIVED', null], B: ['RECEIVED', null], C: ['REJECTED', 'ap@x'], D: ['LOADED', 'ap@x'] });
    // A and B wait for approval again: the server checks them first (see etl-transform.test.js).
    assert.match((await db.q("SELECT detail FROM control.audit_log WHERE target = 'B' ORDER BY id")).rows[0].detail, /withdrawn on upgrade/);
    assert.equal((await db.q('SELECT count(*)::int AS n FROM control.legacy_outbound_record')).rows[0].n, 1, 'records are kept');
    await assert.rejects(db.q("UPDATE control.audit_log SET actor = 'x'"), /append-only/, 'the trigger moved with its table');
    await Promise.all([db.migrate(), db.migrate()]);
    const files = fs.readdirSync(path.join(ROOT, 'server/db/migrations')).length;
    assert.equal((await db.q('SELECT count(*)::int AS n FROM control.schema_migration')).rows[0].n, files);
  } finally { await close(); }
});

test('settings API: a Platform Admin overrides a default, each change is audited, others are refused', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_HOLD_THRESHOLD_PCT: '25', DATABRIDGE_PII_KEY: 'k'.repeat(40) });
  try {
    const [admin, op] = [await s.login('admin'), await s.login('operator')];
    assert.equal((await s.call('GET', '/settings', null, op)).status, 403);
    assert.equal((await s.call('PUT', '/settings', { changes: { hold_threshold_pct: 5 } }, op)).status, 403);
    const view = (await s.call('GET', '/settings', null, admin)).body;
    const one = (v, key) => v.business.concat(v.server, v.nsr).find((x) => x.key === key);
    assert.deepEqual([one(view, 'hold_threshold_pct').value, one(view, 'hold_threshold_pct').overridden], [25, false], 'the environment gives the default');
    assert.equal(one(view, 'DATABRIDGE_PII_KEY').value, 'Set');
    assert.doesNotMatch(JSON.stringify(view), /kkkk|postgres:\/\//, 'no secrets');
    assert.ok(one(view, 'NSR_WEBHOOK_TIMEOUT_MS').value > 0);

    const put = await s.call('PUT', '/settings', { changes: { hold_threshold_pct: 10, landing_retention_days: 45, repeat_file_check: false } }, admin);
    assert.equal(put.status, 200);
    const now = await s.cfg.settings.current();
    assert.deepEqual([now.hold_threshold_pct, now.landing_retention_days, now.file_retention_days, now.repeat_file_check], [10, 45, 45, false], 'files follow the landing period until set');
    assert.equal((await s.call('PUT', '/settings', { changes: { hold_threshold_pct: 10 } }, admin)).status, 200, 'no change, no audit entry');
    // All or nothing.
    const bad = await s.call('PUT', '/settings', { changes: { approver_sample_size: 5, hold_threshold_pct: 500 } }, admin);
    assert.equal(bad.status, 422);
    assert.match(bad.body.error.message, /from 0 to 100/);
    assert.equal((await s.cfg.settings.current()).approver_sample_size, 20);
    assert.equal((await s.call('PUT', '/settings', { changes: { approval_required: false } }, admin)).status, 422, 'approval is not a setting');
    await s.call('PUT', '/settings', { changes: { hold_threshold_pct: null } }, admin);
    assert.equal((await s.cfg.settings.current()).hold_threshold_pct, 25, 'back to the default');
    const audit = (await s.db.q("SELECT actor, target, detail FROM control.audit_log WHERE action = 'SETTING_CHANGED' ORDER BY id")).rows;
    assert.deepEqual(audit.map((a) => a.target), ['hold_threshold_pct', 'landing_retention_days', 'repeat_file_check', 'hold_threshold_pct']);
    assert.deepEqual([audit[0].actor, audit[0].detail], ['admin@databridge.com', 'default (25) -> 10']);
  } finally { await s.close(); }
});
