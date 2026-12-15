// Transform: the fixed order of checks, duplicates, whole households, the hold threshold, and crash recovery.
const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('../prototype/engine.js');
const SCHEMA = require('../prototype/schema.js');
const { identity } = require('../server/etl/transform.js');
const { household, people, csv, COLUMNS } = require('../scripts/make-households.js');
const { skip, startServer } = require('./helpers/pg.js');
const F = require('./fixtures/nsr-households.js');

const KEY = 'a-test-key-that-is-long-enough-to-use-1234';
const FIELDS = ['given_name', 'family_name', 'birth_date', 'lga_id'];
const filler = (n) => [...people(n, 5000)]; // other households, so one held household stays under the threshold

// Uploads rows and waits for Transform. Returns the batch, its rejected rows by row number, and its staged people.
async function transform(s, op, rows, name) {
  const up = await s.upload(op, name || `f${Math.random()}.csv`, csv(rows));
  const b = await s.reach(up.body.id, 'PENDING_APPROVAL');
  return { id: b.id, batch: b, c: b.stage_counts.transform, ...(await view(s, b.id)) };
}
async function view(s, id) {
  const rejects = new Map((await s.db.q('SELECT * FROM rejects.row WHERE batch_id = $1', [id])).rows.map((r) => [r.row_no, r]));
  const staged = (await s.db.q('SELECT m.*, h.kind AS household_kind, h.warnings AS household_warnings, h.member_count FROM staging.member m JOIN staging.household h USING (batch_id, serial) WHERE batch_id = $1 ORDER BY row_no', [id])).rows;
  return { rejects, staged };
}
// Puts the staged people of a batch into loaded.record, as a finished load would.
const load = (s, id) => s.db.q(`INSERT INTO loaded.record (internal_record_id, household_serial, nin_hash, match_key, content_hash, record, batch_id)
  SELECT record_id, serial, nin_hash, match_key, content_hash, record, batch_id FROM staging.member WHERE batch_id = $1 ORDER BY row_no`, [id]).then(() => s.db.q("UPDATE staging.household SET status = 'ACCEPTED' WHERE batch_id = $1", [id])).then(() => s.db.q("UPDATE control.import_batch SET status = 'RECONCILED' WHERE id = $1", [id]));

test('cleaning: hidden characters go, a formula stays visible, a downloaded rejects file reads back', () => {
  assert.deepEqual(DB.cleanRow({ a: ' Ade​\u0000 ', b: "'+2348012345678", c: "'=1+1", d: "O'Neil", e: 'é', f: 5 }), { a: 'Ade', b: '+2348012345678', c: '=1+1', d: "O'Neil", e: 'é', f: 5 });
});

test('demo engine: household size counts only the members that go on', () => {
  const e = DB.createEngine(SCHEMA, { now: Date.now() });
  const rows = household(3, 3);
  rows[2].birth_date = '';
  const run = e.runToCompletion(e.startRun('SRC-LGA-UPLOAD', { mode: 'IMPORT', dryRun: true, file: { name: 'a.csv', text: csv(rows), size: 10, mime: 'text/csv', headBytes: [110, 115] } }));
  assert.deepEqual(run.records.map((r) => r.canonical.member_count), [2, 2, undefined]);
});

test('transform: complete households are staged with counts and a hash; values are encrypted', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_PII_KEY: KEY, DATABRIDGE_TRANSFORM_CHUNK_ROWS: '7' });
  try {
    const op = await s.login('operator');
    const rows = [...people(60)];
    const r = await transform(s, op, rows);
    const households = new Set(rows.map((x) => x.nsr_household_serial)).size;
    assert.deepEqual([r.c.rows, r.c.valid_members, r.c.valid_households, r.c.new_households, r.c.held_households, r.c.duplicates_removed], [60, 60, households, households, 0, 0]);
    assert.deepEqual([r.batch.rows_passed, r.batch.rows_with_issues, r.batch.rows_excluded], [60, 0, 0]);
    assert.match(r.batch.batch_hash, /^[0-9a-f]{64}$/);
    assert.match(r.batch.rule_version, /^[0-9a-f]{12}$/);
    const m = r.staged[0];
    assert.equal(m.record.nin, undefined);
    assert.doesNotMatch(JSON.stringify(m), new RegExp(rows[0].nin));
    const rec = s.cfg.pipeline.crypt.openRecord(m.record);
    assert.deepEqual([rec.nin, rec.member_count, rec.internal_record_id, rec.synthetic], [rows[0].nin, m.member_count, m.record_id, true]);
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM staging.work_row')).rows[0].n, 0, 'the working rows are gone');
    // Any change to a staged record changes the hash.
    await s.db.q("UPDATE staging.member SET record = record || '{\"community\": \"x\"}' WHERE batch_id = $1 AND row_no = 5", [r.id]);
    assert.notEqual((await s.db.q('SELECT staging.batch_hash($1) AS h', [r.id])).rows[0].h, r.batch.batch_hash);
    // Each change of status is there, in order.
    const ev = (await s.db.q("SELECT to_status FROM control.batch_event WHERE batch_id = $1 AND kind = 'STATUS' ORDER BY id", [r.id])).rows.map((x) => x.to_status);
    assert.deepEqual(ev, ['RECEIVED', 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL']);
  } finally { await s.close(); }
});

test('transform: one failed member holds the whole household, with the reason on every row', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator');
    const a = household(1, 3), b = household(2, 2), c = household(3, 2), d = household(4, 2), e = household(5, 2);
    a[1].birth_date = '31/31/1990'; a[1].gender = '7';
    b[0].family_name = '=HYPERLINK("x")';
    c[1].consent_to_share_data = '0';
    d[1].relationship_to_head = '1';
    e[0].nsr_household_serial = '';
    const r = await transform(s, op, [...a, ...b, ...c, ...d, ...e, ...filler(80)]);
    assert.deepEqual([1, 2, 3, 4].map((n) => r.rejects.get(n).outcome), ['HELD', 'FAILED', 'HELD', 'FAILED']);
    assert.match(r.rejects.get(1).issues[0].reason, /Another row of this household failed: row 2/);
    assert.deepEqual(r.rejects.get(2).issues.map((i) => i.field).sort(), ['birth_date', 'gender']);
    assert.match(r.rejects.get(4).issues[0].reason, /formula/);
    assert.equal(r.rejects.get(6).issues[0].rule, 'CONSENT_NOT_GIVEN');
    assert.equal(r.rejects.get(8).issues[0].rule, 'MULTIPLE_HEADS');
    assert.deepEqual([r.rejects.get(10).serial, r.rejects.get(10).issues[0].rule], ['(row 10)', 'REQUIRED_FIELD_MISSING']);
    assert.equal(r.rejects.get(11).issues[0].rule, 'NO_HEAD', 'what is left of household 5 has no head');
    assert.deepEqual([r.c.held_households, r.c.failed_rows, r.c.held_rows, r.c.valid_members], [6, 3, 8, 80]);
    assert.ok(r.staged.every((m) => m.row_no > 11));
    const hh = (await s.db.q('SELECT serial, reason, row_count, failed_rows FROM rejects.household WHERE batch_id = $1 ORDER BY serial', [r.id])).rows;
    assert.deepEqual(hh.find((h) => h.serial === a[0].nsr_household_serial), { serial: a[0].nsr_household_serial, reason: 'VALIDATION_FAILED', row_count: 3, failed_rows: 1 });
  } finally { await s.close(); }
});

test('transform: too many held households stop the batch; the limit is a setting', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator'), admin = await s.login('admin');
    const rows = [...household(1, 1), ...household(2, 1), ...household(3, 1), ...household(4, 1)];
    rows[0].gender = 'x';
    const id = (await s.upload(op, 'a.csv', csv(rows))).body.id;
    const b = await s.reach(id, 'STOPPED');
    assert.match(b.stop_reason, /1 of 4 households did not pass the checks \(25%; the limit is 20%\)/);
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM staging.household')).rows[0].n, 0);
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM rejects.row')).rows[0].n, 1, 'the reasons are kept');
    await s.call('PUT', '/settings', { changes: { hold_threshold_pct: 25 } }, admin);
    const again = (await s.upload(op, 'a.csv', csv(rows))).body; // a stopped file may be sent again
    await s.reach(again.id, 'PENDING_APPROVAL');
  } finally { await s.close(); }
});

test('duplicates in one file: the extra row goes; a person in two households holds the later one', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator');
    const a = household(1, 2), b = household(2, 2);
    const twice = { ...a[1], community: 'Other' }; // row 3: same NIN, same household
    b[1].nin = a[0].nin; // row 5: same NIN, another household
    const c = household(3, 2), noNin = { ...c[1], nin: '', has_valid_nin: '0', nin_type: '' }; // row 8: the same person without a NIN
    const r = await transform(s, op, [...a, twice, ...b, ...c, noNin, ...filler(40)]);
    assert.deepEqual([r.rejects.get(3).outcome, r.rejects.get(5).outcome, r.rejects.get(4).outcome, r.rejects.get(8).outcome], ['DUPLICATE', 'FAILED', 'HELD', 'DUPLICATE']);
    assert.match(r.rejects.get(5).issues[0].reason, /Same NIN as row 1, in household/);
    assert.equal(r.staged.find((m) => m.row_no === 1).member_count, 2, 'the duplicate is not counted as a member');
    assert.deepEqual([r.c.duplicates_removed, r.c.held_households], [2, 1]);
  } finally { await s.close(); }
});

test('duplicates against loaded records: unchanged is removed, changed is an update', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_PII_KEY: KEY });
  try {
    const op = await s.login('operator');
    const a = household(1, 2), b = household(2, 2), c = household(3, 3), d = household(4, 2);
    const first = await transform(s, op, [...a, ...b, ...c, ...d]);
    await load(s, first.id);
    const moved = { ...d[1], nsr_household_serial: 'SYN-HH-0000099', relationship_to_head: '1' };
    const r = await transform(s, op, [...a, b[0], { ...b[1], phone_number: '08099999999' }, c[0], c[1], moved, ...filler(10)]);
    const row = (n) => r.staged.find((m) => m.row_no === n);
    assert.deepEqual([r.rejects.get(1).outcome, r.rejects.get(1).issues[0].rule], ['DUPLICATE', 'ALREADY_LOADED']);
    assert.deepEqual([row(3).kind, row(4).kind, row(3).household_kind], ['UNCHANGED', 'UPDATE', 'UPDATE'], 'the household stays complete');
    assert.ok(row(4).matched_loaded_id);
    assert.equal(row(5).household_kind, 'UPDATE', 'somebody left household 3');
    assert.equal(row(7).kind, 'UPDATE');
    assert.match(JSON.stringify(row(7).household_warnings), /Was loaded in household SYN-HH-0000004/);
    assert.deepEqual([r.c.unchanged_households, r.c.held_households, r.c.updated_members, r.c.new_members], [1, 0, 2, 10]);
    // A file with nothing new does not go to the approver.
    const same = await s.upload(op, 'same.csv', csv([...a, ...c]) + '\r\n');
    // Household 3 was loaded with three people, so this is unchanged too.
    assert.match((await s.reach(same.body.id, 'STOPPED')).stop_reason, /already loaded or approved, and nothing changed/);
  } finally { await s.close(); }
});

test('no NIN: the same details in another household wait for a person; pending batches give a warning', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator');
    const bare = (p, over) => ({ ...p, nin: '', has_valid_nin: '0', nin_type: '', ...over });
    const a = household(1, 2);
    const first = await transform(s, op, [...a, bare(household(2, 1)[0])]);
    // While the first batch waits: a warning, nothing more.
    const second = await transform(s, op, [...a, bare(household(2, 1)[0], { nsr_household_serial: 'SYN-HH-0000077' })]);
    assert.equal(second.c.pending_batch_warnings, 3);
    assert.equal(second.c.possible_duplicates, 0);
    assert.match(JSON.stringify(second.staged[0].household_warnings), new RegExp(`Also in batch ${first.id}`));
    await load(s, first.id);
    const p = household(2, 1)[0];
    const r = await transform(s, op, [
      bare(a[1], { nsr_household_serial: 'SYN-HH-0000088', relationship_to_head: '1' }), // loaded with a NIN, in household 1
      bare(p, { community: 'New' }), // the same household: the same person, changed
      bare(household(9, 1)[0]), bare(household(9, 1)[0], { nsr_household_serial: 'SYN-HH-0000099', community: 'X' }), // twice in this file
    ]);
    assert.deepEqual(r.staged.map((m) => [m.kind, !!m.possible_duplicate]), [['NEW', true], ['UPDATE', false], ['NEW', false], ['NEW', true]]);
    assert.equal(r.staged[0].possible_duplicate[0].where, 'LOADED');
    assert.equal(r.staged[3].possible_duplicate[0].where, 'FILE');
    assert.equal(r.c.possible_duplicates, 2);
    // Other match fields: the stored keys are computed again before the next comparison.
    await s.call('PUT', '/settings', { changes: { no_nin_match_fields: 'family_name,birth_date' } }, await s.login('admin'));
    const q = await transform(s, op, [bare(p, { nsr_household_serial: 'SYN-HH-0000055', given_name: 'Somebody' })]);
    assert.equal(q.c.possible_duplicates, 1);
  } finally { await s.close(); }
});

test('an approved batch that is not sent yet counts as well', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator');
    const a = household(1, 2);
    const first = await transform(s, op, [...a, ...household(2, 1)]);
    await s.db.q("UPDATE control.import_batch SET status = 'APPROVED', decided_by = 'x@y' WHERE id = $1", [first.id]);
    const r = await transform(s, op, [...a, ...household(2, 1).map((p) => ({ ...p, ward: 'Ward 9' }))]);
    assert.deepEqual([r.c.unchanged_households, r.c.updated_members], [1, 1]);
    assert.match(JSON.stringify(r.staged[0].household_warnings), new RegExp(`Also in approved batch ${first.id}`));
  } finally { await s.close(); }
});

test('pushed records: the last version of a record counts; an incomplete household is held', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_API_BATCH_MAX_ROWS: '16' });
  try {
    let id;
    const whole = F.household('HH-P-1', 3);
    for (const r of [...whole, { ...whole[1], phone_number: '+2348012345678' }]) id = (await s.push(r)).body.batch_id;
    for (const r of F.household('HH-P-2', 3).slice(0, 2)) await s.push(r);
    for (let i = 3; i < 13; i++) await s.push(F.household(`HH-P-${i}`, 1)[0]);
    await s.reach(id, 'PENDING_APPROVAL');
    const r = await view(s, id);
    assert.deepEqual([r.rejects.get(2).outcome, r.rejects.get(2).issues[0].rule], ['DUPLICATE', 'REPLACED']);
    assert.equal(r.rejects.get(5).issues[0].rule, 'MEMBER_COUNT_MISMATCH');
    assert.equal(s.cfg.pipeline.crypt.openRecord(r.staged.find((m) => m.row_no === 4).record).phone_number, '+2348012345678');
    // Held: the client may send the same record again, and it is taken in.
    const again = await s.push(F.household('HH-P-2', 3)[0]);
    assert.deepEqual([again.body.status, again.body.batch_id !== id], ['UNCHANGED', true]);
  } finally { await s.close(); }
});

test('rows posted by a browser are checked again; its statuses and values are ignored', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator');
    const rows = [...people(6)];
    rows[0].gender = 'nonsense';
    const body = { source_id: 'SRC-LGA-UPLOAD', mode: 'IMPORT', mapping_version: 1, file_meta: { name: 'f.csv', checksum: 'made up' }, rows: rows.map((r) => ({ raw: Object.fromEntries(COLUMNS.map((c) => [c, r[c] || ''])), status: 'ACCEPTED', mapped: { nin: '99999999999' } })) };
    await s.call('PUT', '/settings', { changes: { hold_threshold_pct: 50 } }, await s.login('admin'));
    const b = (await s.call('POST', '/batches', body, op)).body;
    assert.notEqual(b.status, 'PENDING_APPROVAL');
    const done = await s.reach(b.id, 'PENDING_APPROVAL');
    assert.deepEqual([done.rows_with_issues, done.file_checksum.length], [1, 64]);
    assert.ok((await view(s, b.id)).staged.every((m) => m.record.nin !== '99999999999'));
    assert.equal((await s.call('POST', '/batches', { ...body, rows: [{ mapped: {} }] }, op)).status, 400);
  } finally { await s.close(); }
});

test('transform continues after a crash at the last stored chunk, and never counts a row twice', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_WORKER_ENABLED: 'false', DATABRIDGE_TRANSFORM_CHUNK_ROWS: '10' });
  try {
    const { extract, transform: tr } = s.cfg.pipeline;
    const id = (await s.upload(await s.login('operator'), 'a.csv', csv([...people(35)]))).body.id;
    const ctx = (over) => ({ tx: (fn) => s.db.tx(fn), done: async () => {}, stopping: () => false, ...over });
    await extract.landFile({ batch_id: id }, ctx());
    let chunks = 0;
    await assert.rejects(tr.run({ batch_id: id }, ctx({ tx: (fn) => { if (++chunks === 4) throw new Error('power cut'); return s.db.tx(fn); } })), /power cut/);
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM staging.work_row')).rows[0].n, 20);
    // A crash in the last step leaves nothing half done.
    await assert.rejects(tr.run({ batch_id: id }, ctx({ done: async () => { throw new Error('power cut'); } })), /power cut/);
    assert.deepEqual((await s.db.q('SELECT (SELECT count(*)::int FROM staging.member) AS m, (SELECT status FROM control.import_batch) AS s')).rows[0], { m: 0, s: 'LANDED' });
    await tr.run({ batch_id: id }, ctx());
    const b = await s.reach(id, 'PENDING_APPROVAL');
    assert.equal(b.stage_counts.transform.valid_members, 35);
  } finally { await s.close(); }
});

test('upgrade: a batch checked in the browser and still waiting goes through the server', { skip }, async () => {
  const s = await startServer();
  try {
    await s.db.q(`INSERT INTO control.import_batch (id, source_id, source_name, mode, mapping_version, status, submitted_by) VALUES ('BAT-20260101-0001', 'SRC-LGA-UPLOAD', 'x', 'IMPORT', 1, 'RECEIVED', 'op@x')`);
    for (const [i, raw] of [...people(5)].map((r) => Object.fromEntries(COLUMNS.map((c) => [c, r[c] || '']))).entries()) await s.db.q("INSERT INTO control.batch_row (batch_id, row_no, status, raw) VALUES ('BAT-20260101-0001', $1, 'ACCEPTED', $2)", [i + 1, JSON.stringify(raw)]);
    await s.cfg.pipeline.prepare(); // what every start does
    s.cfg.pipeline.jobs.kick();
    const b = await s.reach('BAT-20260101-0001', 'PENDING_APPROVAL');
    assert.equal(b.stage_counts.transform.valid_members, 5);
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM control.batch_row')).rows[0].n, 0);
  } finally { await s.close(); }
});

test('stored hashes: the household size, its name and the source do not count as a change', () => {
  const crypt = require('../server/etl/crypto.js').createCrypto(KEY, ['nin']);
  const r = F.household('HH-X', 1)[0];
  assert.equal(identity(crypt, r, FIELDS).content_hash, identity(crypt, { ...r, member_count: 9, household_name: 'Z', data_source: 'other', internal_record_id: 'q' }, FIELDS).content_hash);
  assert.notEqual(identity(crypt, r, FIELDS).content_hash, identity(crypt, { ...r, community: 'Elsewhere' }, FIELDS).content_hash);
});
