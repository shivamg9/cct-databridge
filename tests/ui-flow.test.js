// Run: node --test tests/
// UI regression tests for the simplified console. They drive the real prototype in jsdom.
// jsdom is not bundled with this project: install it (npm i jsdom) or point NODE_PATH at a copy.
// Without it these tests are reported as skipped, never as passed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch (_) { /* skipped below */ }
const skip = JSDOM ? false : 'jsdom not installed';
const ROOT = path.join(__dirname, '../prototype');
const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACCOUNTS = { INGESTION_OPERATOR: ['operator@databridge.com', 'Operator@123'], APPROVER: ['approver@databridge.com', 'Approver@123'], PLATFORM_ADMIN: ['admin@databridge.com', 'Admin@123'] };

// Boots the console and signs in as the Operator (opts.signedOut leaves it on the sign-in screen).
function boot(opts) {
  const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/<script src="[^"]+"><\/script>/g, '');
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${src}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/index.html' });
  const w = dom.window;
  const errors = [];
  w.console.error = (...a) => errors.push(a.join(' '));
  w.scrollTo = () => {};
  for (const f of ['schema.js', 'engine.js', 'ui-terms.js', 'server-ui.js', 'app.js']) w.eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const d = w.document;
  const $ = (sel) => d.querySelector(sel);
  const $$ = (sel) => [...d.querySelectorAll(sel)];
  const click = (sel) => { const el = typeof sel === 'string' ? $(sel) : sel; assert.ok(el, `missing ${sel}`); el.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); };
  const signIn = (email, password) => {
    const e = $('#login-email'); e.value = email; e.dispatchEvent(new w.Event('input', { bubbles: true }));
    $('#login-password').value = password;
    click('[data-act="login"]');
  };
  const signOut = () => click('[data-act="logout"]');
  // The role now comes from the account: sign out, then sign in as that role's mock user.
  const role = (v) => { assert.ok(ACCOUNTS[v], `no mock account for ${v}`); signOut(); signIn(...ACCOUNTS[v]); };
  const text = () => $('main.content').textContent.replace(/\s+/g, ' ');
  const nav = () => $$('.nav-btn').map((b) => b.firstChild.textContent.trim());
  const button = (label) => $$('main button').find((b) => b.textContent.trim().startsWith(label));
  const failed = () => /failed to render/.test(text());
  async function until(fn, ms) { const end = Date.now() + (ms || 15000); while (Date.now() < end) { if (fn()) return; await sleep(100); } assert.fail('timed out'); }
  // Sends the reviewed batch for approval, approves it as the Approver, then opens it again as the Operator.
  function approveAndOpen() {
    click('[data-act="wiz-start"]');
    const id = $('[data-act="batch-report"]').dataset.arg;
    role('APPROVER');
    click('[data-act="approval-all"]');
    click(`[data-act="batch"][data-arg="${id}"]`);
    click('[data-act="batch-approve"]');
    role('INGESTION_OPERATOR');
    click('[data-act="nav"][data-arg="runs"]');
    click(`[data-act="batch"][data-arg="${id}"]`);
    return id;
  }
  // The whole maker-checker path, ending with the transfer running on Data Imports.
  const transfer = () => { approveAndOpen(); click('[data-act="batch-transfer"]'); };
  if (!(opts && opts.signedOut)) signIn(...ACCOUNTS.INGESTION_OPERATOR);
  return { w, d, $, $$, click, role, signIn, signOut, text, nav, button, failed, until, errors, approveAndOpen, transfer };
}

test('operators see four plain sections at most, and no Settings', { skip }, () => {
  const u = boot();
  assert.deepEqual(u.nav(), ['Home', 'Data Imports', 'Transfers'], 'opens as Operator');
  assert.equal(u.$('h1').textContent, 'Home');
  assert.deepEqual(u.$$('.kpis-3 .kpi .k').map((k) => k.textContent), ['Records received', 'Records transferred', 'Needs Attention']);
  assert.match(u.text(), /need(s)? attention\./, 'Home shows a plain attention alert');
  assert.ok(u.button('Data Imports'), 'one clear primary action');
  assert.doesNotMatch(u.text(), CODE, 'no raw codes on Home');
  // Asking for an admin page directly still lands on Home.
  u.d.body.insertAdjacentHTML('beforeend', '<button id="sneak" data-act="nav" data-arg="sources"></button>');
  u.click('#sneak');
  assert.equal(u.$('h1').textContent, 'Home');
  u.role('PLATFORM_ADMIN');
  assert.deepEqual(u.nav(), ['Home', 'Data Imports', 'Transfers', 'Settings']);
  u.role('APPROVER');
  assert.deepEqual(u.nav(), ['Home', 'Transfers'], 'the Approver reviews batches and imports nothing');
  assert.ok(!u.button('Data Imports'));
  u.role('INGESTION_OPERATOR');
  assert.ok(!u.nav().includes('Settings'), 'signing back in as the Operator hides Settings again');
  assert.ok(!u.button('Data Imports').disabled, 'the Operator can start transfers');
  assert.deepEqual(u.errors, []);
});

test('a file transfer takes three steps: source, upload, review and submit', { skip }, async () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="ingest"]');
  assert.equal(u.$$('.step-chip').length, 3);
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  assert.match(u.$('.step-chip[aria-current="step"]').textContent, /Upload or Receive/, 'single-method source skips the method choice');
  u.click('[data-act="wiz-sample"][data-arg="good"]');
  assert.match(u.$('.step-chip[aria-current="step"]').textContent, /Review and Submit/, 'checks run automatically');
  assert.match(u.text(), /20 records checked\. 20 valid\./);
  assert.ok(u.button('Send 20 Records for Approval'));
  u.transfer();
  await u.until(() => /Transfer (completed|processing)/.test(u.text()));
  assert.match(u.text(), /20 records transferred\./);
  assert.ok(u.button('Done'));
  u.click(u.button('Done'));
  assert.equal(u.$('h1').textContent, 'Home');
  assert.doesNotMatch(u.text(), CODE);
  assert.deepEqual(u.errors, []);
});

test('records needing correction are summarised, and submitting the rest needs a tick', { skip }, async () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  u.click('[data-act="wiz-sample"][data-arg="duplicates"]');
  const m = /(\d+) records checked\. (\d+) valid\. (\d+) need correction\./.exec(u.text());
  assert.ok(m, u.text().slice(0, 300));
  assert.equal(Number(m[1]), Number(m[2]) + Number(m[3]));
  const submit = u.$('[data-act="wiz-start"]');
  assert.ok(submit.disabled, 'excluded records must be acknowledged first');
  u.click(u.button('View Issues'));
  assert.match(u.text(), /Duplicate in file/);
  const ack = u.$('#wiz-ack'); ack.checked = true; ack.dispatchEvent(new u.w.Event('change', { bubbles: true }));
  assert.ok(!u.$('[data-act="wiz-start"]').disabled);
  u.approveAndOpen();
  assert.match(u.text(), /Excluded/, 'the excluded rows stay visible on the batch');
  u.click('[data-act="batch-transfer"]');
  await u.until(() => /Transfer (completed|needs attention|processing)/.test(u.text()));
  assert.ok(u.button('View Issues') || u.button('View Details'));
});

test('unsafe or mismatched files stop with a short reason', { skip }, () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  u.click('[data-act="wiz-sample"][data-arg="malicious"]');
  assert.match(u.text(), /File not accepted/);
  assert.match(u.$('.step-chip[aria-current="step"]').textContent, /Upload or Receive/, 'a quarantined file is never checked or sent');
  u.click('[data-act="wiz-sample"][data-arg="drift"]');
  assert.match(u.text(), /Schema mismatch/);
  assert.ok(!u.$('[data-act="wiz-start"]'), 'nothing to submit');
  assert.ok(u.button('Try Again'));
});

test('an API source offers Upload or Receive, then reviews before submit', { skip }, () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-NSR-NASSCO"]');
  assert.ok(u.$('[data-act="wiz-mode"][data-arg="API"]') && u.$('[data-act="wiz-mode"][data-arg="IMPORT"]'));
  u.click('[data-act="wiz-mode"][data-arg="API"]');
  u.click(u.button('Receive Records'));
  assert.match(u.text(), /records checked/);
  assert.ok(u.$('[data-act="wiz-start"]'));
});

test('Transfers combines history and attention with four plain statuses', { skip }, () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="runs"]');
  assert.equal(u.$('h1').textContent, 'Transfer history');
  assert.deepEqual(u.$$('main .chips button').map((b) => b.firstChild.textContent.trim()), ['All batches', 'Awaiting approval', 'Needs attention', 'Sent to NSIPA Registry']);
  assert.ok(u.$$('main .batch').length > 0, 'one card per batch');
  const statuses = new Set(u.$$('main .batch .pill').map((p) => p.textContent.trim()));
  for (const s of statuses) assert.ok(['Completed', 'Processing', 'Needs Attention', 'Failed'].includes(s), s);
  u.click('[data-act="tview"][data-arg="attention"]');
  assert.ok(u.$$('main [data-act="grp-toggle"]').length > 0, 'issues are listed');
  u.click(u.$$('main [data-act="grp-toggle"]')[0]);
  assert.ok(u.$('tr.expand'));
  assert.doesNotMatch(u.text(), CODE, 'no raw codes for operators');
  assert.ok(!u.$('details.tech'), 'technical details hidden from operators');
  assert.deepEqual(u.errors, []);
});

test('transfer details: a short summary for operators, Advanced Details for authorised roles', { skip }, () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="runs"]');
  u.click(u.$('[data-act="run"]'));
  assert.ok(u.$('.callout.result'));
  assert.ok(!/Advanced Details/.test(u.text()));
  u.role('PLATFORM_ADMIN');
  u.click('[data-act="nav"][data-arg="runs"]');
  u.click(u.$('[data-act="run"]'));
  const adv = u.$$('details.tech').find((x) => /Advanced Details/.test(x.querySelector('summary').textContent));
  assert.ok(adv, 'admins can open Advanced Details');
  adv.open = true; adv.dispatchEvent(new u.w.Event('toggle'));
  u.click(u.$('[data-act="tab"][data-arg="events"]'));
  const again = u.$$('details.tech').find((x) => /Advanced Details/.test(x.querySelector('summary').textContent));
  assert.ok(again.open, 'stays open after switching tabs');
  assert.ok(!u.failed());
  assert.deepEqual(u.errors, []);
});

test('every Settings page still renders for administrators', { skip }, () => {
  const u = boot();
  u.role('PLATFORM_ADMIN');
  u.click('[data-act="nav"][data-arg="settings"]');
  const items = u.$$('main .choice [data-act="nav"]').map((b) => b.dataset.arg);
  assert.deepEqual(items, ['sources', 'mapping', 'destinations', 'system', 'audit', 'security', 'recon', 'errors', 'quality', 'lineage', 'architecture']);
  for (const k of items) {
    u.click('[data-act="nav"][data-arg="settings"]');
    u.click(`main .choice [data-act="nav"][data-arg="${k}"]`);
    assert.ok(!u.failed(), `${k} failed to render`);
    assert.equal(u.$('.nav-btn[aria-current="page"]').firstChild.textContent.trim(), 'Settings');
  }
  u.role('INGESTION_OPERATOR');
  assert.equal(u.$('h1').textContent, 'Home', 'leaving an admin role leaves admin pages');
  assert.deepEqual(u.errors, []);
});

test('without a database the console is marked as a demo, and no record leaves the browser', { skip }, async () => {
  const u = boot();
  const calls = [];
  u.w.fetch = async (url) => { calls.push(String(url)); return { ok: false, status: 500, json: async () => ({}) }; };
  assert.match(u.$('.appbar').textContent, /Demo only/);
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  u.click(u.$('[data-act="wiz-sample"]'));
  await u.until(() => u.$('[data-act="wiz-start"]'));
  const ack = u.$('#wiz-ack');
  if (ack) { ack.checked = true; ack.dispatchEvent(new u.w.Event('change', { bubbles: true })); }
  u.transfer();
  await u.until(() => /Transfer (completed|processing)/.test(u.text()), 30000);
  u.click('[data-act="nav"][data-arg="runs"]');
  u.click('[data-act="tview"][data-arg="nsr"]');
  assert.match(u.text(), /Demo only: nothing is sent/);
  assert.deepEqual(calls, []);
  const code = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'server-ui.js'), 'utf8');
  assert.doesNotMatch(code, /\/api\/v1\/(records|nsr)/, 'the console has no path that saves or sends records');
  assert.deepEqual(u.errors, []);
});

// Every list on every page: at most 8 rows, a pager with "Showing a-b of n" when there are more,
// fixed column widths. The demo seed holds 450 records in 17 transfers.
function tablesOk(u, where) {
  for (const t of u.$$('main table.t')) {
    const rows = [...t.tBodies[0].rows].filter((r) => !r.classList.contains('expand'));
    assert.ok(rows.length <= 8, `${where}: a table shows ${rows.length} rows`);
    assert.ok(t.closest('.tbl-wrap'), `${where}: a table is not in .tbl-wrap`);
    assert.ok(t.querySelector('colgroup'), `${where}: a table has no fixed column widths`);
  }
  for (const p of u.$$('main .pager')) assert.match(p.querySelector('.pager-info').textContent, /^Showing \d+-\d+ of \d+$/, where);
}

test('every page keeps every list to 8 rows a page, with a pager', { skip }, () => {
  const u = boot();
  u.role('PLATFORM_ADMIN');
  const open = () => u.$$('main details').forEach((d) => { d.open = true; d.dispatchEvent(new u.w.Event('toggle')); });
  const visit = (page) => { u.click(`[data-act="nav"][data-arg="${page}"]`); };
  for (const page of ['home', 'ingest']) { visit(page); open(); tablesOk(u, page); }
  visit('runs');
  assert.match(u.$('main .pager-info').textContent, /^Showing 1-8 of 17$/);
  for (const v of ['list', 'attention', 'nsr']) { u.click(`[data-act="tview"][data-arg="${v}"]`); open(); tablesOk(u, `runs/${v}`); }
  u.click('[data-act="tview"][data-arg="list"]');
  u.click(u.$('[data-act="run"]'));
  open();
  for (const tab of ['records', 'errors', 'recon', 'attempts', 'events', 'mapping', 'audit']) { u.click(`[data-act="tab"][data-arg="${tab}"]`); open(); tablesOk(u, `run/${tab}`); }
  for (const page of ['sources', 'destinations', 'recon', 'quality', 'lineage', 'audit', 'security', 'architecture']) {
    u.click('[data-act="nav"][data-arg="settings"]');
    u.click(`main [data-act="nav"][data-arg="${page}"]`);
    open(); tablesOk(u, page);
    assert.ok(!u.failed(), `${page} failed to render`);
  }
  u.click('[data-act="nav"][data-arg="settings"]');
  u.click('main [data-act="nav"][data-arg="errors"]');
  for (const tab of ['action', 'info', 'dead', 'done', 'types']) { u.click(`[data-act="errtab"][data-arg="${tab}"]`); open(); tablesOk(u, `errors/${tab}`); }
  u.click('[data-act="nav"][data-arg="settings"]');
  u.click('main [data-act="nav"][data-arg="mapping"]');
  for (const tab of ['mapping', 'history', 'schema']) { u.click(`[data-act="maptab"][data-arg="${tab}"]`); open(); tablesOk(u, `mapping/${tab}`); }
  assert.match(u.$('main .pager-info').textContent, /^Showing 1-8 of 145$/, 'the schema pages its fields');
  assert.ok(!u.failed());
  assert.deepEqual(u.errors, []);
});

test('the pager moves between pages, keeps its place, and returns to page 1 when the filter changes', { skip }, () => {
  const u = boot();
  u.click('[data-act="nav"][data-arg="runs"]');
  const info = () => (u.$('main .pager-info') || { textContent: '' }).textContent;
  const pageBtn = (label) => u.$$('main .pager button').find((b) => b.textContent.trim() === label);
  const firstDate = () => u.$('main .batch').textContent;
  assert.equal(info(), 'Showing 1-8 of 17');
  assert.equal(u.$('main .pager [aria-current="page"]').textContent.trim(), '1');
  assert.ok(pageBtn('Prev').disabled);
  const top = firstDate();
  u.click(pageBtn('Next'));
  assert.equal(info(), 'Showing 9-16 of 17');
  u.click(pageBtn('3'));
  assert.equal(info(), 'Showing 17-17 of 17');
  assert.ok(pageBtn('Next').disabled);
  assert.equal(u.$$('main .batch').length, 1);
  u.click('[data-act="nav"][data-arg="home"]');
  u.click('[data-act="nav"][data-arg="runs"]');
  assert.equal(info(), 'Showing 17-17 of 17', 'the list keeps its page');
  const status = (v) => { const sel = u.$('select[data-key="tstatus"]'); sel.value = v; sel.dispatchEvent(new u.w.Event('change', { bubbles: true })); };
  status('Completed');
  assert.ok(!u.$('main .pager') || /^Showing 1-/.test(info()), 'a filter change returns to page 1');
  status('');
  assert.equal(info(), 'Showing 1-8 of 17');
  assert.equal(firstDate(), top, 'newest first');
  assert.deepEqual(u.errors, []);
});

test('wording: NSIPA Registry, Sample Files, NASSCO National Social Registry first, no screen IDs or demo footers', { skip }, () => {
  const u = boot();
  for (const role of ['INGESTION_OPERATOR', 'PLATFORM_ADMIN']) {
    u.role(role);
    for (const page of ['home', 'ingest', 'runs']) {
      u.click(`[data-act="nav"][data-arg="${page}"]`);
      assert.doesNotMatch(u.$('#app').textContent, /NG2P-CDB|Prototype v0\.5|Synthetic data|Demo · synthetic data/, page);
      assert.doesNotMatch(u.$('#app').textContent, /(?<![\w-])NSR(?![\w-])|by hand|Demo Files/, page);
    }
  }
  assert.ok(u.$('[data-act="tview"][data-arg="nsr"]').textContent.includes('Sent to NSIPA Registry'));
  // Branding: "DataBridge" only; the clock shows the time without demo controls.
  for (const page of ['home', 'ingest', 'runs', 'settings', 'sources']) {
    if (page === 'sources') { u.click('main [data-act="nav"][data-arg="sources"]'); u.click('main [data-act="source"][data-arg="SRC-LEGACY-PILOT"]'); } else u.click(`[data-act="nav"][data-arg="${page}"]`);
    const shown = u.$('#app').textContent + u.$$('#app [title]').map((e) => e.title).join(' ');
    assert.doesNotMatch(shown, /NigeriaG2P|(?<![\w-])CCT(?![\w-])|Staff services|Demo clock/, page);
  }
  assert.match(u.text(), /Legacy Pilot List/, 'configured names are shown without CCT');
  assert.equal(u.$('.brand').textContent.trim(), 'DataBridge');
  assert.ok(!u.$('.module-name'), 'no product name beside the time');
  assert.equal(u.$('.strip').textContent.trim(), '', 'the top strip is a plain line');
  assert.match(u.$('.clock').textContent.trim(), /^\d{1,2} [A-Z][a-z]{2} \d\d:\d\d$/);
  assert.ok(!u.$('[data-act="clock"]') && !u.$('[data-act="auto"]'), 'no +30 s, +3 min or Play');
  assert.equal(u.d.title || 'DataBridge', 'DataBridge');
  u.click('[data-act="nav"][data-arg="ingest"]');
  const picks = u.$$('[data-act="wiz-source"]');
  assert.equal(picks[0].dataset.arg, 'SRC-LGA-UPLOAD');
  assert.match(picks[0].textContent, /NASSCO National Social Registry/);
  assert.deepEqual(picks.slice(1).map((b) => b.dataset.arg), ['SRC-NSR-NASSCO', 'SRC-STATE-JOSH', 'SRC-LEGACY-PILOT'], 'the rest keep their configured order');
  u.click(picks[0]);
  assert.ok(u.$$('details.more summary').some((s) => s.textContent === 'Sample Files'));
  u.click('[data-act="nav"][data-arg="settings"]');
  u.click('main [data-act="nav"][data-arg="mapping"]');
  u.click('[data-act="maptab"][data-arg="schema"]');
  assert.doesNotMatch(u.$('#app').textContent, /(?<![\w-])NSR(?![\w-])/, 'schema labels are reworded at display time');
  assert.deepEqual(u.errors, []);
});

test('sign in: welcome on the left, email and password on the right; three mock accounts decide what is shown', { skip }, () => {
  const u = boot({ signedOut: true });
  assert.ok(u.$('.login'), 'opens on the sign-in screen');
  assert.match(u.$('.login-welcome').textContent, /Welcome to DataBridge/);
  assert.ok(u.$('.login-panel #login-email') && u.$('.login-panel #login-password'));
  assert.ok(!u.$('.nav-btn') && !u.$('main.content'), 'nothing of the console before sign-in');
  u.click('[data-act="login"]');
  assert.match(u.$('.login').textContent, /Enter your email and password\./);
  u.signIn('operator@databridge.com', 'wrong');
  assert.match(u.$('.login').textContent, /Incorrect email or password\./);
  assert.equal(u.$('#login-email').value, 'operator@databridge.com', 'the email stays filled in');
  assert.equal(u.$('#login-password').value, '', 'the password does not');
  assert.ok(!u.$('.nav-btn'));
  u.$('#login-password').value = 'secret';
  u.click('[data-act="pw-toggle"]');
  assert.equal(u.$('#login-password').type, 'text');
  assert.equal(u.$('#login-password').value, 'secret', 'Show keeps what was typed');
  u.click('[data-act="pw-toggle"]');
  assert.equal(u.$('#login-password').type, 'password');
  u.signIn('Operator@DataBridge.com ', 'Operator@123');
  assert.deepEqual(u.nav(), ['Home', 'Data Imports', 'Transfers'], 'Operator: no Settings');
  assert.equal(u.$('.who-name').textContent, 'Operator');
  assert.equal(u.$('.who').textContent.match(/Operator/g).length, 1, 'the name is shown once');
  assert.equal(u.$$('.who .avatar svg').length, 1, 'one profile icon');
  assert.equal(u.w.sessionStorage.getItem('databridge.user'), 'operator@databridge.com', 'the session holds the email only');
  assert.doesNotMatch(JSON.stringify({ ...u.w.sessionStorage }) + JSON.stringify({ ...u.w.localStorage }), /Operator@123|Approver@123|Admin@123/, 'no password is stored');
  u.signOut();
  assert.ok(u.$('.login'), 'Log out returns to the sign-in screen');
  assert.equal(u.w.sessionStorage.getItem('databridge.user'), null);
  u.signIn('admin@databridge.com', 'Admin@123');
  assert.deepEqual(u.nav(), ['Home', 'Data Imports', 'Transfers', 'Settings'], 'Admin: Settings');
  assert.equal(u.$('.who-name').textContent.trim(), 'Admin');
  assert.equal(u.$('.appbar .brand-logo').getAttribute('src'), 'nsipa-logo.png', 'the NSIPA logo is in the header');
  assert.deepEqual(u.$$('.foot-links button').map((b) => b.textContent.trim()), ['Home', 'Data Imports', 'Transfers', 'Settings'], 'the footer links the same sections');
  assert.equal(u.$('.who').textContent.match(/Admin/g).length, 1, 'Admin is shown once');
  u.click('[data-act="nav"][data-arg="settings"]');
  assert.equal(u.$('h1').textContent, 'Settings');
  u.signOut();
  u.signIn('operator@databridge.com', 'Operator@123');
  assert.equal(u.$('h1').textContent, 'Home', 'the next user starts on Home');
  assert.deepEqual(u.errors, []);
});

test('one registry (NSIPA Registry), three roles, API-only connection checks and a short Add source form', { skip }, () => {
  const u = boot();
  u.role('PLATFORM_ADMIN');
  const settings = ['sources', 'mapping', 'destinations', 'audit', 'security', 'recon', 'errors', 'quality', 'lineage', 'architecture'];
  const check = (where) => {
    // Open every collapsed section so hidden text is checked too.
    u.$$('#app details').forEach((d) => { d.open = true; });
    assert.doesNotMatch(u.$('#app').textContent, /Master Registry|Registry [12]\b|Replicat|Read-only|\bSR[12]\b/, where);
  };
  for (const p of ['home', 'ingest', 'runs']) { u.click(`[data-act="nav"][data-arg="${p}"]`); check(p); }
  for (const p of settings) { u.click('[data-act="nav"][data-arg="settings"]'); u.click(`main .choice [data-act="nav"][data-arg="${p}"]`); check(p); }
  const open = (p) => { u.click('[data-act="nav"][data-arg="settings"]'); u.click(`main .choice [data-act="nav"][data-arg="${p}"]`); };
  // Destinations: a single NSIPA Registry card.
  open('destinations');
  assert.deepEqual(u.$$('main .panel h3').map((h) => h.textContent.trim()).filter((x) => /Registry/.test(x)), ['NSIPA Registry']);
  // Access control: Platform Admin, Operator and Approver.
  open('security');
  assert.deepEqual([...u.$$('main table')[0].querySelectorAll('thead th')].map((th) => th.textContent.trim()).slice(1), ['Platform Admin', 'Operator', 'Approver']);
  // Sources: Check connection only for API sources; no New transfer on the list.
  open('sources');
  assert.doesNotMatch(u.$('main').textContent, /New transfer/i, 'no New transfer on Sources');
  const rows = u.$$('main tbody tr');
  assert.ok(rows.length > 1);
  for (const tr of rows) {
    assert.equal(!!tr.querySelector('[data-act="source-test"]'), /API/.test(tr.children[1].textContent), `${tr.children[0].textContent.trim()}: Check connection only for API`);
  }
  u.click('main [data-act="source"][data-arg="SRC-LGA-UPLOAD"]');
  assert.ok(!u.$('main .grid [data-act="source-test"]') && !/Connection/.test(u.$('main .grid').textContent), 'a file-upload source has no connection panel');
  u.click('main [data-act="source"][data-arg="SRC-NSR-NASSCO"]');
  assert.ok(u.$('main .grid [data-act="source-test"]'), 'an API source keeps its connection panel');
  // Add source: no Advanced section; the ID comes from the name.
  u.click('[data-act="source-new"]');
  assert.doesNotMatch(u.$('.modal').textContent, /Advanced/, 'no Advanced section');
  assert.ok(!u.$('#sf-id') && !u.$('#sf-layout') && !u.$('#sf-schemaVersion'));
  const set = (id, v) => { const el = u.$(id); el.value = v; el.dispatchEvent(new u.w.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
  set('#sf-name', 'Kaduna State Registry');
  set('#sf-connection', 'IMPORT');
  assert.ok(!u.$('#sf-baseUrl'), 'file upload asks for no address');
  u.click('[data-act="source-save"]');
  assert.ok(!u.$('.modal'), 'saved');
  assert.ok(u.$('main [data-act="source"][data-arg="SRC-KADUNA-STATE-REGISTRY"]'), 'ID made from the name');
  assert.deepEqual(u.errors, []);
});

test('approval: the operator sends a batch, the approver approves or returns it, and only an approved batch is transferred', { skip }, async () => {
  const u = boot();
  const runsBefore = () => Number(/of (\d+)$/.exec(u.$('main .pager-info').textContent)[1]);
  u.click('[data-act="nav"][data-arg="runs"]');
  const before = runsBefore();
  // Operator: validate and send for approval. Nothing is written.
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  u.click('[data-act="wiz-sample"][data-arg="duplicates"]');
  const ack = u.$('#wiz-ack'); ack.checked = true; ack.dispatchEvent(new u.w.Event('change', { bubbles: true }));
  u.click('[data-act="wiz-start"]');
  assert.match(u.text(), /Awaiting approval/);
  assert.match(u.text(), /Nothing is transferred until an approver approves this batch\./);
  assert.ok(!u.$('[data-act="batch-approve"]') && !u.$('[data-act="batch-transfer"]'), 'the operator cannot approve or transfer yet');
  assert.match(u.text(), /Rows uploaded/);
  assert.match(u.text(), /Passed import checks/);
  assert.match(u.text(), /Reconcile records/);
  const id = u.$('[data-act="batch-report"]').dataset.arg;
  u.click('[data-act="nav"][data-arg="runs"]');
  assert.equal(runsBefore(), before + 1, 'the batch is listed in Transfer history');
  u.click('[data-act="tview"][data-arg="approval"]');
  assert.ok(u.$(`[data-act="batch"][data-arg="${id}"]`), 'and under Awaiting approval');
  // Approver: returning needs a reason.
  u.role('APPROVER');
  assert.match(u.text(), /1 batch is awaiting approval\./);
  u.click('[data-act="approval-all"]');
  u.click(`[data-act="batch"][data-arg="${id}"]`);
  assert.equal(u.$('h1').textContent, 'Data Imports');
  // The approver sees every row the operator sent: source values beside the mapped registry fields.
  const rows = () => u.$$('main details.rec-row');
  assert.equal(rows().length, 8, 'one row per record, paged');
  const first = rows()[0];
  first.open = true; first.dispatchEvent(new u.w.Event('toggle'));
  assert.deepEqual([...first.querySelectorAll('thead th')].map((t) => t.textContent), ['Source column', 'Source value', 'NSIPA Registry field', 'Mapped value']);
  assert.ok(first.querySelectorAll('tbody tr').length > 3, 'the row shows its values');
  const only = u.$('#batch-issues-only'); only.checked = true; only.dispatchEvent(new u.w.Event('change', { bubbles: true }));
  assert.ok(rows().length > 0 && rows().every((d) => !/Passed/.test(d.querySelector('summary').textContent)), 'issues and exclusions only');
  assert.ok(u.$('[data-act="batch-return"]').disabled, 'a reason is needed to return a batch');
  const reason = u.$('#batch-reason'); reason.value = 'Row 3 repeats a reference.'; reason.dispatchEvent(new u.w.Event('input', { bubbles: true }));
  await u.until(() => !u.$('[data-act="batch-return"]').disabled);
  u.click('[data-act="batch-return"]');
  assert.match(u.text(), /Returned for correction/);
  assert.match(u.text(), /Row 3 repeats a reference\./);
  assert.match(u.text(), /Batch returned/, 'the history shows the decision');
  // Operator: a returned batch cannot be transferred, and shows under Needs attention.
  u.role('INGESTION_OPERATOR');
  u.click('[data-act="nav"][data-arg="runs"]');
  u.click('[data-act="tview"][data-arg="attention"]');
  u.click(`[data-act="batch"][data-arg="${id}"]`);
  assert.ok(!u.$('[data-act="batch-transfer"]'));
  // A new batch, approved this time, then transferred by the operator.
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  u.click('[data-act="wiz-sample"][data-arg="good"]');
  u.transfer();
  await u.until(() => /Transfer (completed|processing)/.test(u.text()));
  assert.match(u.text(), /20 records transferred\./);
  u.click(u.button('Done'));
  u.click('[data-act="nav"][data-arg="runs"]');
  const card = u.$$('main .batch').find((b) => /· batch BAT-/.test(b.textContent));
  assert.ok(card, 'the transfer names its batch');
  u.click(card);
  assert.ok(u.$('.crumbs [data-act="batch"]'), 'the transfer links back to its batch');
  assert.deepEqual(u.errors, []);
});

test('approval: the person who sent a batch cannot approve it', { skip }, () => {
  const u = boot();
  u.role('PLATFORM_ADMIN');
  u.click('[data-act="nav"][data-arg="ingest"]');
  u.click('[data-act="wiz-source"][data-arg="SRC-LGA-UPLOAD"]');
  u.click('[data-act="wiz-sample"][data-arg="good"]');
  u.click('[data-act="wiz-start"]');
  assert.match(u.text(), /You sent this batch\.\s*Another person must approve it\./);
  assert.ok(!u.$('[data-act="batch-approve"]'));
  assert.deepEqual(u.errors, []);
});
