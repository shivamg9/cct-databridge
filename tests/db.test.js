// PostgreSQL tests: the console API and the console itself against a real database.
// Run only with TEST_DATABASE_URL (a database the tests may wipe), for example:
//   TEST_DATABASE_URL=postgres://databridge:<password>@localhost:5432/databridge_test node --test
// The browser test also needs jsdom (see ui-flow.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const URL_ = process.env.TEST_DATABASE_URL;
let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch (_) { /* browser test skipped */ }
const skip = URL_ ? false : 'TEST_DATABASE_URL not set';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freshServer() {
  const { Pool } = require('pg');
  const p = new Pool({ connectionString: URL_ });
  await p.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await p.end();
  const { createServer, configFromEnv, withDatabase } = require('../server/api.js');
  const cfg = await withDatabase({ ...configFromEnv({ DATABASE_URL: URL_ }, []), log: () => {} });
  const server = createServer(cfg);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p2, body, token) => {
    const res = await fetch(base + '/api/v1/console' + p2, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const login = async (who) => (await call('POST', '/login', { email: `${who}@databridge.com`, password: `${who[0].toUpperCase()}${who.slice(1)}@123` })).body.token;
  const close = async () => { await new Promise((ok) => server.close(ok)); await cfg.store.flush(); await cfg.deliveries.flush(); await cfg.db.close(); };
  return { server, base, call, login, db: cfg.db, close };
}

const rows = (n) => Array.from({ length: n }, (_, i) => ({ source_ref: `f.csv#row${i + 2}`, status: i === n - 1 ? 'INVALID' : 'ACCEPTED', raw: { nin: `99${i}` }, mapped: { nin: `99${i}` }, issues: [] }));
const batchBody = (over) => ({ source_id: 'SRC-LGA-UPLOAD', mode: 'IMPORT', mapping_version: 1, validation_ref: 'DRY-0001', file_meta: { name: 'f.csv', checksum: 'abc' }, rows: rows(3), ...over });

test('console API: sign-in, saved configuration, roles and the audit log', { skip }, async () => {
  const t = await freshServer();
  try {
    assert.equal((await t.call('POST', '/login', { email: 'admin@databridge.com', password: 'wrong' })).status, 401);
    assert.equal((await t.call('GET', '/bootstrap')).status, 401, 'a session is required');
    const admin = await t.login('admin');
    const boot = (await t.call('GET', '/bootstrap', null, admin)).body;
    assert.equal(boot.user.role, 'PLATFORM_ADMIN');
    assert.ok(boot.sources.length >= 4 && boot.mappings['SRC-LGA-UPLOAD'].version === 1);
    // A rename is saved and survives a new session.
    const renamed = await t.call('POST', '/config', { op: 'updateSource', args: ['SRC-STATE-JOSH', { name: 'Plateau State Registry' }] }, admin);
    assert.equal(renamed.status, 200);
    const again = (await t.call('GET', '/bootstrap', null, await t.login('admin'))).body;
    assert.equal(again.sources.find((s) => s.id === 'SRC-STATE-JOSH').name, 'Plateau State Registry');
    // The server applies the engine's own rules.
    assert.equal((await t.call('POST', '/config', { op: 'updateSource', args: ['SRC-STATE-JOSH', { name: '' }] }, admin)).status, 422);
    assert.equal((await t.call('POST', '/config', { op: 'updateSource', args: ['SRC-STATE-JOSH', { name: 'x' }] }, await t.login('operator'))).status, 403, 'operators cannot edit sources');
    assert.equal((await t.call('POST', '/config', { op: 'dropTables', args: [] }, admin)).status, 400);
    const audit = (await t.call('GET', '/audit', null, admin)).body.map((a) => a.action);
    for (const a of ['LOGIN', 'LOGIN_FAILED', 'SOURCE_UPDATED', 'AUTHZ_DENIED']) assert.ok(audit.includes(a), `audit has ${a}`);
    await assert.rejects(t.db.q('UPDATE audit_log SET actor = $1', ['x']), /append-only/, 'the audit log cannot be changed');
  } finally { await t.close(); }
});

test('console API: a batch is staged, approved by another person, then transferred once', { skip }, async () => {
  const t = await freshServer();
  try {
    const [op, ap, admin] = [await t.login('operator'), await t.login('approver'), await t.login('admin')];
    assert.equal((await t.call('POST', '/batches', batchBody(), ap)).status, 403, 'the approver does not import');
    assert.equal((await t.call('POST', '/batches', batchBody({ mapping_version: 9 }), op)).status, 409, 'validated against the current mapping');
    const b = (await t.call('POST', '/batches', batchBody(), op)).body;
    assert.match(b.id, /^BAT-\d{8}-\d{4}$/);
    assert.deepEqual([b.status, b.counts.received, b.counts.passed, b.counts.issues], ['AWAITING_APPROVAL', 3, 2, 1], 'counts come from the rows');
    const d = (await t.call('GET', `/batches/${b.id}`, null, ap)).body;
    assert.equal(d.rows.length, 3, 'the approver sees every staged row');
    assert.equal((await t.call('POST', `/batches/${b.id}/transfer`, {}, op)).status, 409, 'not before approval');
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'RETURN' }, ap)).status, 422, 'a return needs a reason');
    const mine = (await t.call('POST', '/batches', batchBody(), admin)).body;
    assert.equal((await t.call('POST', `/batches/${mine.id}/decision`, { decision: 'APPROVE' }, admin)).status, 403, 'maker cannot be checker');
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'APPROVE' }, ap)).body.status, 'APPROVED');
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'RETURN', reason: 'late' }, ap)).status, 409);
    const tr = (await t.call('POST', `/batches/${b.id}/transfer`, {}, op)).body;
    assert.deepEqual([tr.status, tr.transferred_by], ['TRANSFERRED', 'operator@databridge.com']);
    assert.equal((await t.call('POST', `/batches/${b.id}/transfer`, {}, op)).status, 409, 'transferred once');
    const res = (await t.call('POST', `/batches/${b.id}/result`, { transfer_ref: 'RUN-1', result: { status: 'COMPLETED', label: 'Completed', received: 3, written: 2 } }, op)).body;
    assert.deepEqual([res.transfer_ref, res.transfer_result.written], ['RUN-1', 2]);
    // A mapping published after approval blocks the transfer.
    const b2 = (await t.call('POST', '/batches', batchBody(), op)).body;
    await t.call('POST', `/batches/${b2.id}/decision`, { decision: 'APPROVE' }, ap);
    const map = (await t.call('GET', '/bootstrap', null, admin)).body.mappings['SRC-LGA-UPLOAD'];
    assert.equal((await t.call('POST', '/config', { op: 'publishMapping', args: ['SRC-LGA-UPLOAD', map.rows, 'test'] }, admin)).status, 200);
    assert.equal((await t.call('POST', `/batches/${b2.id}/transfer`, {}, op)).body.error.code, 'MAPPING_CHANGED');
    const hist = d.history.map((h) => h.action);
    assert.deepEqual(hist, ['BATCH_SUBMITTED']);
    const full = (await t.call('GET', `/batches/${b.id}`, null, op)).body.history.map((h) => h.action).reverse();
    assert.deepEqual(full, ['BATCH_SUBMITTED', 'BATCH_APPROVED', 'BATCH_TRANSFERRED', 'BATCH_TRANSFER_RESULT']);
  } finally { await t.close(); }
});

test('console in the browser: changes are saved to PostgreSQL and survive a reload', { skip: skip || (JSDOM ? false : 'jsdom not installed') }, async () => {
  const t = await freshServer();
  const ROOT = path.join(__dirname, '../prototype');
  const boot = (storage) => {
    const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/<script src="[^"]+"><\/script>/g, '');
    const dom = new JSDOM(`<!doctype html><html><head></head><body>${src}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/index.html' });
    const w = dom.window;
    const errors = [];
    w.console.error = (...a) => errors.push(a.join(' '));
    w.scrollTo = () => {};
    w.fetch = (u, o) => fetch(t.base + u, o);
    if (storage) for (const [k, v] of Object.entries(storage)) w.sessionStorage.setItem(k, v);
    for (const f of ['schema.js', 'engine.js', 'ui-terms.js', 'app.js']) w.eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
    const $ = (s) => w.document.querySelector(s);
    const $$ = (s) => [...w.document.querySelectorAll(s)];
    const click = (s) => { const el = typeof s === 'string' ? $(s) : s; assert.ok(el, `missing ${s}`); el.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); };
    const until = async (fn, what) => { for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(100); } assert.fail(`timed out: ${what}. Screen: ${text().slice(0, 300)}`); };
    const signIn = async (who) => {
      await until(() => $('#login-email'), 'sign-in form');
      const e = $('#login-email'); e.value = `${who}@databridge.com`; e.dispatchEvent(new w.Event('input', { bubbles: true }));
      $('#login-password').value = `${who[0].toUpperCase()}${who.slice(1)}@123`;
      click('[data-act="login"]');
      await until(() => $('.nav-btn'), `signed in as ${who}`);
    };
    const signOut = async () => { click('[data-act="logout"]'); await until(() => $('#login-email'), 'signed out'); };
    const text = () => ($('main.content') || { textContent: '' }).textContent.replace(/\s+/g, ' ');
    return { w, $, $$, click, until, signIn, signOut, text, errors };
  };
  try {
    // Operator: validate a sample file and send it for approval. The batch and its rows are in PostgreSQL.
    let u = boot();
    await u.signIn('operator');
    u.click('[data-act="nav"][data-arg="ingest"]');
    u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
    u.click('[data-act="wiz-sample"][data-arg="good"]');
    u.click('[data-act="wiz-start"]');
    await u.until(() => /Awaiting approval/.test(u.text()) && u.$('[data-act="batch-report"]'), 'batch page');
    const id = u.$('[data-act="batch-report"]').dataset.arg;
    assert.match(id, /^BAT-\d{8}-\d{4}$/, 'the server numbers the batch');
    assert.equal((await t.db.q('SELECT count(*)::int AS n FROM batch_row WHERE batch_id = $1', [id])).rows[0].n, 20, 'every row is staged');
    await u.signOut();
    // Approver, in a fresh page: the batch and its rows come from the server.
    u = boot();
    await u.signIn('approver');
    u.click('[data-act="approval-all"]');
    u.click(`[data-act="batch"][data-arg="${id}"]`);
    await u.until(() => u.$$('main details.rec-row').length === 8, 'rows from the server');
    u.click('[data-act="batch-approve"]');
    await u.until(() => /Approved/.test(u.text()) && !u.$('[data-act="batch-approve"]'), 'approved');
    assert.equal((await t.db.q('SELECT status, decided_by FROM import_batch WHERE id = $1', [id])).rows[0].decided_by, 'approver@databridge.com');
    await u.signOut();
    // Operator: transfer; the result is saved on the batch.
    u = boot();
    await u.signIn('operator');
    u.click('[data-act="nav"][data-arg="runs"]');
    u.click(`[data-act="batch"][data-arg="${id}"]`);
    await u.until(() => u.$('[data-act="batch-transfer"]') && !u.$('[data-act="batch-transfer"]').disabled, 'transfer button');
    u.click('[data-act="batch-transfer"]');
    await u.until(() => /Transfer (completed|processing)/.test(u.text()), 'transfer ran');
    for (let i = 0; i < 50 && !(await t.db.q('SELECT transfer_result FROM import_batch WHERE id = $1', [id])).rows[0].transfer_result; i++) await sleep(100);
    const saved = (await t.db.q('SELECT status, transfer_result FROM import_batch WHERE id = $1', [id])).rows[0];
    assert.deepEqual([saved.status, saved.transfer_result.written], ['TRANSFERRED', 20]);
    // Admin renames a source; a reload (same tab, saved session) shows the new name.
    await u.signOut();
    u = boot();
    await u.signIn('admin');
    u.click('[data-act="nav"][data-arg="settings"]');
    u.click('main [data-act="nav"][data-arg="sources"]');
    u.click('main [data-act="source"][data-arg="SRC-STATE-JOSH"]');
    u.click('[data-act="source-edit"][data-arg="SRC-STATE-JOSH"]');
    const name = u.$('#sf-name'); name.value = 'Plateau State Registry'; name.dispatchEvent(new u.w.Event('input', { bubbles: true }));
    u.click('[data-act="source-save"]');
    for (let i = 0; i < 50 && (await t.db.q("SELECT name FROM source WHERE id = 'SRC-STATE-JOSH'")).rows[0].name !== 'Plateau State Registry'; i++) await sleep(100);
    assert.equal((await t.db.q("SELECT name FROM source WHERE id = 'SRC-STATE-JOSH'")).rows[0].name, 'Plateau State Registry');
    const storage = { 'databridge.token': u.w.sessionStorage.getItem('databridge.token'), 'databridge.user': 'admin@databridge.com' };
    const r = boot(storage);
    await r.until(() => r.$('.nav-btn'), 'restored session');
    r.click('[data-act="nav"][data-arg="settings"]');
    r.click('main [data-act="nav"][data-arg="sources"]');
    assert.match(r.text(), /Plateau State Registry/, 'the rename is there after a reload');
    // The transferred batch is still listed with its saved result.
    r.click('[data-act="nav"][data-arg="runs"]');
    assert.ok(r.$(`[data-act="batch"][data-arg="${id}"]`), 'a transferred batch from an earlier session is listed');
    assert.deepEqual(u.errors.concat(r.errors), []);
  } finally { await t.close(); }
});
