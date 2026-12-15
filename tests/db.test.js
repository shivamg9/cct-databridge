// PostgreSQL tests: the console API and the console itself against a real database.
// Run only with TEST_DATABASE_URL (a database the tests may wipe), for example:
//   TEST_DATABASE_URL=postgres://databridge:<password>@localhost:5432/databridge_test node --test
// The browser test also needs jsdom (see ui-flow.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skip, startServer, pageFetch } = require('./helpers/pg.js');
const { people, csv } = require('../scripts/make-households.js');
let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch (_) { /* browser test skipped */ }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freshServer = () => startServer();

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

test('console API: a batch is checked by the server, then approved by another person', { skip }, async () => {
  const t = await freshServer();
  try {
    const [op, ap, admin] = [await t.login('operator'), await t.login('approver'), await t.login('admin')];
    assert.equal((await t.upload(ap, 'f.csv', csv([...people(3)]))).status, 403, 'the approver does not import');
    const b = (await t.upload(op, 'f.csv', csv([...people(30)]))).body;
    assert.match(b.id, /^BAT-\d{8}-\d{4}$/);
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'APPROVE' }, ap)).status, 409, 'not before it was checked');
    await t.reach(b.id, 'PENDING_APPROVAL');
    const d = (await t.call('GET', `/batches/${b.id}`, null, ap)).body;
    assert.deepEqual([d.status, d.counts.received, d.counts.passed], ['PENDING_APPROVAL', 30, 30]);
    assert.ok(d.rows.length > 0 && d.rows.length <= 20, 'a sample, not every row');
    assert.match(d.rows[0].mapped.nin, /^\*+\d{4}$/, 'masked');
    assert.equal((await t.call('POST', `/batches/${b.id}/transfer`, {}, op)).body.status, 'PENDING_APPROVAL', 'the old transfer call starts nothing');
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'RETURN' }, ap)).status, 422, 'a return needs a reason');
    const mine = (await t.upload(admin, 'g.csv', csv([...people(3, 500)]))).body;
    await t.reach(mine.id, 'PENDING_APPROVAL');
    assert.equal((await t.call('POST', `/batches/${mine.id}/decision`, { decision: 'APPROVE' }, admin)).status, 403, 'maker cannot be checker');
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'APPROVE' }, ap)).body.status, 'APPROVED');
    assert.equal((await t.call('POST', `/batches/${b.id}/decision`, { decision: 'RETURN', reason: 'late' }, ap)).status, 409);
    assert.deepEqual(d.history.map((h) => h.action), ['BATCH_PENDING_APPROVAL', 'BATCH_TRANSFORMED', 'BATCH_LANDED', 'BATCH_RECEIVED']);
  } finally { await t.close(); }
});

test('console in the browser: changes are saved to PostgreSQL and survive a reload', { skip: skip || (JSDOM ? false : 'jsdom not installed') }, async () => {
  const t = await freshServer();
  const ROOT = path.join(__dirname, '../prototype');
  const windows = []; // closed at the end: the pages poll the server
  const boot = (storage) => {
    const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/<script src="[^"]+"><\/script>/g, '');
    const dom = new JSDOM(`<!doctype html><html><head></head><body>${src}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/index.html' });
    const w = dom.window;
    windows.push(w);
    const errors = [];
    w.console.error = (...a) => errors.push(a.join(' '));
    w.scrollTo = () => {};
    w.fetch = pageFetch(w, t.base);
    if (storage) for (const [k, v] of Object.entries(storage)) w.sessionStorage.setItem(k, v);
    for (const f of ['schema.js', 'engine.js', 'ui-terms.js', 'server-ui.js', 'app.js']) w.eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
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
    const u = boot();
    // Admin renames a source; a reload (same tab, saved session) shows the new name.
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
    assert.deepEqual(u.errors.concat(r.errors), []);
  } finally { for (const w of windows) w.close(); await t.close(); }
});
