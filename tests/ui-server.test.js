// The console with a database: the real pages in jsdom, the real server, a stub NSIPA Registry. Needs TEST_DATABASE_URL and jsdom.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { household, people, csv } = require('../scripts/make-households.js');
const { createMockNsr } = require('../scripts/nsr-mock-server.js');
const { skip: noDb, startServer, pageFetch } = require('./helpers/pg.js');

let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch (_) { /* skipped below */ }
const skip = noDb || (JSDOM ? false : 'jsdom not installed');
const ROOT = path.join(__dirname, '../prototype');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// One browser tab, signed out.
function boot(s) {
  const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/<script src="[^"]+"><\/script>/g, '');
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${src}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/index.html' });
  const w = dom.window;
  const errors = [], downloads = [];
  w.console.error = (...a) => errors.push(a.join(' '));
  w.scrollTo = () => {};
  w.fetch = pageFetch(w, s.base);
  w.URL.createObjectURL = (b) => { downloads.push(b); return 'blob:x'; };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = () => {};
  // jsdom's own request object refuses another origin; this one keeps the calls the console makes.
  w.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.headers = {}; }
    open(method, url) { Object.assign(this, { method, url }); }
    setRequestHeader(k, v) { this.headers[k] = v; }
    async send(form) {
      const out = new FormData();
      for (const [k, v] of form) out.append(k, new Blob([await new Promise((ok) => { const r = new w.FileReader(); r.onload = () => ok(Buffer.from(r.result)); r.readAsArrayBuffer(v); })]), v.name);
      this.upload.onprogress({ lengthComputable: true, loaded: 1, total: 2 });
      const res = await fetch(s.base + this.url, { method: this.method, headers: this.headers, body: out });
      Object.assign(this, { status: res.status, responseText: await res.text() });
      this.onload();
    }
  };
  for (const f of ['schema.js', 'engine.js', 'ui-terms.js', 'server-ui.js', 'app.js']) w.eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const $ = (q) => w.document.querySelector(q), $$ = (q) => [...w.document.querySelectorAll(q)];
  const text = () => ($('main.content') || { textContent: '' }).textContent.replace(/\s+/g, ' ');
  const click = (q) => { const el = typeof q === 'string' ? $(q) : q; assert.ok(el, `missing ${q}. Screen: ${text().slice(0, 400)}`); assert.ok(!el.disabled, `disabled ${q}`); el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const until = async (fn, what) => { for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(50); } assert.fail(`timed out: ${what}. Screen: ${text().slice(0, 900)}`); };
  const type = async (q, v) => { const el = $(q); assert.ok(el, `missing ${q}`); el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); await sleep(220); };
  const pick = (q, v) => { const el = $(q); assert.ok(el, `missing ${q}`); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); };
  const button = (label) => $$('main button').find((b) => b.textContent.trim().startsWith(label));
  const signIn = async (who) => {
    await until(() => $('#login-email'), 'sign-in form');
    $('#login-email').value = `${who}@databridge.com`; $('#login-email').dispatchEvent(new w.Event('input', { bubbles: true }));
    $('#login-password').value = `${who[0].toUpperCase()}${who.slice(1)}@123`;
    click('[data-act="login"]');
    await until(() => $('.nav-btn'), `signed in as ${who}`);
  };
  const as = async (who) => { click('[data-act="logout"]'); await signIn(who); };
  const chooseFile = (name, content) => {
    const input = $('#wiz-file');
    Object.defineProperty(input, 'files', { value: [new w.File([content], name, { type: 'text/csv' })], configurable: true });
    input.dispatchEvent(new w.Event('change', { bubbles: true }));
  };
  // Data Imports, from the source to the batch page. Returns the batch.
  const send = async (name, rows) => {
    click('[data-act="nav"][data-arg="ingest"]');
    if (!$('#wiz-file')) click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
    chooseFile(name, csv(rows));
    await until(() => $('[data-act="batch-report"]'), 'batch page');
    return $('[data-act="batch-report"]').dataset.arg;
  };
  const openBatch = async (id) => {
    click('[data-act="nav"][data-arg="runs"]');
    await until(() => $(`[data-act="batch"][data-arg="${id}"]`), `${id} in the list`);
    click(`[data-act="batch"][data-arg="${id}"]`);
    await until(() => $('[data-act="batch-report"]'), 'batch page');
  };
  const steps = () => $$('.journey li .pill').map((p) => p.textContent.trim());
  const ok = () => { assert.doesNotMatch(text(), /failed to render/); assert.deepEqual(errors, []); };
  return { w, $, $$, text, click, until, type, pick, button, signIn, as, send, openBatch, chooseFile, steps, downloads, ok };
}
async function withConsole(env, fn) {
  const mock = createMockNsr();
  await new Promise((ok) => mock.server.listen(0, '127.0.0.1', ok));
  let s;
  try {
    s = await startServer({
      DATABRIDGE_PII_KEY: 'a-test-key-that-is-long-enough-to-use-1234', DATABRIDGE_UI_POLL_MS: '250', DATABRIDGE_API_KEY: 'k-standard', DATABRIDGE_NSR_SUBMIT_KEY: 'k-submit', NSR_WEBHOOK_ENABLED: 'true', NSR_WEBHOOK_SIGNATURE: 'test-signature',
      NSR_WEBHOOK_BASE_URL: `http://127.0.0.1:${mock.server.address().port}`, NSR_WEBHOOK_ALLOW_SYNTHETIC: 'true', NSR_WEBHOOK_AUTO_SEND: 'true', NSR_WEBHOOK_WORKER_INTERVAL_MS: '100', NSR_WEBHOOK_MAX_RETRIES: '0', ...env,
    });
    const u = boot(s);
    await fn(u, s, mock);
    u.ok();
    u.w.close();
  } finally { if (s) await s.close(); mock.server.closeAllConnections(); await new Promise((ok) => mock.server.close(ok)); }
}

test('a file from upload to reconciled: the operator uploads, the approver approves, the server does the rest', { skip }, async () => {
  await withConsole({}, async (u, s, mock) => {
    await u.signIn('operator');
    assert.doesNotMatch(u.$('.appbar').textContent, /Demo only/);
    await u.until(() => /Nothing needs attention/.test(u.text()), 'Home from the server');
    const rows = [...people(40)];
    rows[0].gender = 'x';
    const id = await u.send('october.csv', rows);
    await u.until(() => u.steps()[2] === 'Waiting', 'checked, without a reload');
    assert.deepEqual(u.steps(), ['Done', 'Done with warnings', 'Waiting', 'Pending', 'Pending']);
    assert.match(u.text(), /october\.csv/);
    assert.ok(!u.$('[data-act="batch-approve"]'), 'the operator cannot approve');
    assert.match(u.text(), /Why rows were held.*Gender/i);
    assert.doesNotMatch(u.text(), /99000\d{6}/, 'no full NIN on screen');
    u.click('[data-act="batch-rejects"]');
    await u.until(() => u.downloads.length === 1, 'held households downloaded');
    assert.equal(mock.received.length, 0);

    await u.as('approver');
    await u.until(() => /1 batch is awaiting approval/.test(u.text()), 'the approver is told');
    u.click('[data-act="approval-all"]');
    await u.until(() => u.$(`[data-act="batch"][data-arg="${id}"]`), 'in the list');
    u.click(`[data-act="batch"][data-arg="${id}"]`);
    await u.until(() => u.$('[data-act="batch-approve"]'), 'decision');
    assert.ok(u.$('[data-act="batch-return"]').disabled, 'a return needs a reason');
    assert.ok(u.$$('main details.rec-row').length === 8 && !u.$('[data-act="unmask-on"]'), 'a masked sample');
    u.click('[data-act="batch-approve"]');
    await u.until(() => u.steps().every((x) => /^Done/.test(x)), 'sent and reconciled, without a reload');
    assert.match(u.text(), /Received by the NSIPA Registry\. Save not confirmed\./);
    assert.match(u.text(), /Every row accounted for/);
    assert.ok(mock.received.length > 0);

    await u.as('operator');
    await u.until(() => /Records transferred/.test(u.text()) && new RegExp(`Records received ?40`).test(u.text()), 'Home counts');
    u.click('[data-act="nav"][data-arg="runs"]');
    u.click('[data-act="tview"][data-arg="nsr"]');
    await u.until(() => /Send History/.test(u.text()) && /Received by NSIPA Registry/.test(u.text()), 'Send History without keys');
    assert.ok(u.$('[data-act="cell-toggle"]'), 'long household lists are folded');
    u.click('[data-act="cell-toggle"]');
    assert.ok(u.$('td.many.open'));
  });
});

test('returned for correction: the corrected file is linked and the counts are shown together', { skip }, async () => {
  await withConsole({}, async (u) => {
    await u.signIn('operator');
    const rows = [...people(20)];
    rows[3].gender = 'x';
    const id = await u.send('a.csv', rows);
    await u.until(() => u.steps()[2] === 'Waiting', 'checked');
    await u.as('approver');
    await u.openBatch(id);
    await u.type('#batch-reason', 'Row 4 has no valid gender');
    u.click('[data-act="batch-return"]');
    await u.until(() => /Returned for correction by approver/.test(u.text()), 'returned');
    await u.as('operator');
    await u.until(() => /1 batch needs attention/.test(u.text()), 'attention');
    await u.openBatch(id);
    u.click('[data-act="batch-correct"]');
    assert.match(u.text(), new RegExp(`Correction of batch ${id}`));
    const second = await u.send('a-corrected.csv', [...people(20)]);
    await u.until(() => u.steps()[2] === 'Waiting', 'checked');
    assert.notEqual(second, id);
    assert.ok(u.$(`main [data-act="batch"][data-arg="${id}"]`), 'a link to the first batch');
    u.click('[data-act="nav"][data-arg="home"]');
    await u.until(() => /Nothing needs attention/.test(u.text()), 'the correction settles it');
    // The same file again is stopped, and says why.
    const third = await u.send('renamed.csv', [...people(20)]);
    assert.notEqual(third, second);
    await u.until(() => /This file was already uploaded on/.test(u.text()), 'stop reason');
    assert.equal(u.steps()[0], 'Stopped');
  });
});

test('possible duplicates block the approval until each is decided', { skip }, async () => {
  await withConsole({ NSR_WEBHOOK_AUTO_SEND: 'false' }, async (u, s) => {
    await u.signIn('operator');
    const bare = (p) => ({ ...p, nin: '', has_valid_nin: '0', nin_type: '' });
    const first = household(44, 1).map(bare), again = household(88, 2); // both households in the same LGA
    again[1] = { ...bare(again[1]), given_name: first[0].given_name, family_name: first[0].family_name, birth_date: first[0].birth_date };
    const id = await u.send('dup.csv', [...first, ...again, ...household(5, 3)]);
    await u.until(() => u.steps()[2] === 'Waiting', 'checked');
    await u.as('approver');
    await u.openBatch(id);
    const open = () => u.$$('[data-act="dup"]').filter((b) => b.dataset.arg.endsWith('NEW_PERSON'));
    assert.ok(open().length >= 1 && u.$('[data-act="batch-approve"]').disabled);
    for (let n = open().length; n; n--) { u.click(open()[0]); await u.until(() => open().length === n - 1, 'decided'); }
    u.click('[data-act="batch-approve"]');
    // Automatic sending is off here, so the operator starts it.
    await u.until(() => /The operator can now transfer it/.test(u.text()), 'approved');
    await u.as('operator');
    await u.openBatch(id);
    u.click('[data-act="batch-transfer"]');
    await u.until(() => u.steps()[4] === 'Done', 'reconciled');
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM loaded.record')).rows[0].n, 6);
  });
});

test('a household to review and a message to settle are decided on the batch page', { skip }, async () => {
  await withConsole({}, async (u, s, mock) => {
    await u.signIn('operator');
    const rows = [...household(1, 2), ...household(2, 2)];
    const a = await u.send('a.csv', rows);
    await u.until(() => u.steps()[2] === 'Waiting', 'checked');
    const b = await u.send('b.csv', rows.map((r) => ({ ...r, community: 'Second' })));
    await u.until(() => u.steps()[2] === 'Waiting', 'checked');
    assert.match(u.text(), /Also in other batches that wait for approval/);
    mock.queue.push({ destroy: true }); // no clear answer for the first message
    await u.as('approver');
    await u.openBatch(a);
    u.click('[data-act="batch-approve"]');
    await u.until(() => u.steps()[3] === 'Needs attention', 'uncertain');
    await u.as('operator');
    await u.openBatch(a);
    const found = () => u.$$('[data-act="dlv-settle"]').find((x) => x.dataset.arg.endsWith('|ACCEPTED'));
    assert.ok(found().disabled, 'needs a note');
    await u.type('input[id^="note-"]', 'Seen in the registry, both households');
    u.click(found());
    await u.until(() => u.steps()[4] === 'Done', 'settled');
    await u.as('approver');
    await u.openBatch(b);
    u.click('[data-act="batch-approve"]');
    await u.until(() => /2 households need a decision/.test(u.text()), 'returned for review');
    assert.ok(u.$('[data-act="ret-save"]').disabled);
    u.click('[data-act="ret-all"][data-arg="REJECT"]');
    u.click('[data-act="ret"][data-arg="SYN-HH-0000001|SEND"]');
    u.click('[data-act="ret-save"]');
    await u.until(() => u.steps()[4] === 'Done', 'reconciled');
    assert.match(u.text(), /2 of 4 records transferred/);
  });
});

test('administrator: settings are edited and audited, unmasked rows need a reason, example pages say so', { skip }, async () => {
  await withConsole({}, async (u, s) => {
    await u.signIn('operator');
    const id = await u.send('a.csv', [...people(12)]);
    await u.until(() => u.steps()[2] === 'Waiting', 'checked');
    await u.as('admin');
    const page = (p) => { u.click('[data-act="nav"][data-arg="settings"]'); u.click(`main [data-act="nav"][data-arg="${p}"]`); };
    page('system');
    await u.until(() => u.$('#set-hold_threshold_pct'), 'settings');
    await u.type('#set-hold_threshold_pct', '35');
    u.click('[data-act="set-save"]');
    await u.until(() => /35/.test(u.$('#set-hold_threshold_pct').value) && u.$('[data-act="set-reset"]'), 'saved');
    assert.equal((await s.db.q("SELECT value FROM control.app_setting WHERE key = 'hold_threshold_pct'")).rows[0].value, 35);
    u.click('[data-act="set-reset"][data-arg="hold_threshold_pct"]');
    await u.until(() => !u.$('[data-act="set-reset"]'), 'back to the default');
    assert.match(u.text(), /Server settings/);
    assert.doesNotMatch(u.text(), /a-test-key-that/, 'no secret on screen');
    page('audit');
    await u.until(() => /Setting changed/.test(u.text()), 'audited');
    page('quality');
    assert.match(u.text(), /Example data/);
    await u.openBatch(id);
    u.click('[data-act="all-rows"]');
    await u.until(() => /Showing 1-8 of 12/.test(u.text()), 'all rows, page by page');
    assert.doesNotMatch(u.text(), /99000\d{6}/);
    await u.type('#unmask-reason', 'Ticket 12');
    u.click('[data-act="unmask-on"]');
    await u.until(() => /99000\d{6}/.test(u.text()), 'unmasked');
    assert.match((await s.db.q("SELECT detail FROM control.audit_log WHERE action = 'RAW_PAYLOAD_VIEWED'")).rows[0].detail, /Ticket 12/);
    u.click('[data-act="unmask-off"]');
    await u.until(() => !/99000\d{6}/.test(u.text()), 'masked again');
  });
});
