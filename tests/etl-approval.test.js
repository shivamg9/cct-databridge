// Approval: what the approver sees, what blocks an approval, the reject routes, rejects download and corrections.
const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('../prototype/engine.js');
const { household, people, csv, COLUMNS } = require('../scripts/make-households.js');
const { skip, startServer } = require('./helpers/pg.js');

const KEY = 'a-test-key-that-is-long-enough-to-use-1234';
const bare = (p, over) => ({ ...p, nin: '', has_valid_nin: '0', nin_type: '', ...over });
async function ready(s, token, rows, query) {
  const id = (await s.upload(token, `f${Math.random()}.csv`, csv(rows), query)).body.id;
  await s.reach(id, 'PENDING_APPROVAL');
  return id;
}
const fakeLoad = async (s, id) => {
  await s.db.q("INSERT INTO loaded.record (internal_record_id, household_serial, nin_hash, match_key, content_hash, record, batch_id) SELECT record_id, serial, nin_hash, match_key, content_hash, record, batch_id FROM staging.member WHERE batch_id = $1 ORDER BY row_no", [id]);
  await s.db.q("UPDATE staging.household SET status = 'ACCEPTED' WHERE batch_id = $1", [id]);
  await s.db.q("UPDATE control.import_batch SET status = 'RECONCILED', decided_by = 'x@y' WHERE id = $1", [id]);
};

test('the approver sees counts, reasons by rule, other batches, file details and a masked sample', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_PII_KEY: KEY });
  try {
    const [op, ap, admin] = [await s.login('operator'), await s.login('approver'), await s.login('admin')];
    const rows = [...people(100)];
    rows[0].gender = 'x'; rows[7].gender = 'y'; rows[20].birth_date = '';
    const id = await ready(s, op, rows);
    const other = await ready(s, admin, rows.slice(30, 60).concat([...people(40, 900)]));
    const d = (await s.call('GET', `/batches/${other}`, null, ap)).body;
    assert.deepEqual(d.pending_batches.map((p) => p.batch_id), [id]);
    const v = (await s.call('GET', `/batches/${id}`, null, ap)).body;
    assert.deepEqual([v.stage_counts.transform.failed_rows, v.stage_counts.transform.held_households, v.unresolved_duplicates], [3, 3, 0]);
    assert.deepEqual(v.reject_rules.map((r) => [r.rule, r.field, r.rows]), [['TRANSFORMATION_FAILED', 'gender', 2], ['REQUIRED_FIELD_MISSING', 'birth_date', 1]]);
    assert.deepEqual([v.file.uploaded_by, v.file.sha256.length, Number(v.file.size) > 1000], ['operator@databridge.com', 64, true]);
    const good = v.rows.filter((r) => r.status === 'ACCEPTED');
    assert.equal(good.length, 20, 'approver_sample_size');
    assert.ok(good[19].row_no > 80, 'spread over the file');
    assert.doesNotMatch(JSON.stringify(v), /99000000\d{3}/, 'no NIN anywhere');
    assert.deepEqual(v.events.filter((e) => e.kind === 'STATUS').map((e) => e.to_status), ['RECEIVED', 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL']);
    // Rows page by page; unmasked only for payload.view, with a reason, and audited.
    const page = (await s.call('GET', `/batches/${id}/rows?page=2&page_size=30`, null, ap)).body;
    assert.deepEqual([page.view, page.items.length], ['masked', 30]);
    assert.match(page.items[0].record.nin, /^\*+\d{4}$/);
    assert.equal((await s.call('GET', `/batches/${id}/rows?view=full&reason=x`, null, ap)).status, 403);
    assert.equal((await s.call('GET', `/batches/${id}/rows?view=full`, null, admin)).status, 422);
    const full = (await s.call('GET', `/batches/${id}/rows?view=full&reason=Ticket+12`, null, admin)).body;
    assert.match(full.items[0].record.nin, /^99\d{9}$/);
    assert.match((await s.db.q("SELECT detail FROM control.audit_log WHERE action = 'RAW_PAYLOAD_VIEWED'")).rows[0].detail, /Ticket 12/);
  } finally { await s.close(); }
});

test('an update shows which details changed, also when it is one of many', { skip }, async () => {
  const s = await startServer();
  try {
    const [op, ap] = [await s.login('operator'), await s.login('approver')];
    const a = household(1, 2);
    await fakeLoad(s, await ready(s, op, a));
    const id = await ready(s, op, [...people(200, 300), a[0], { ...a[1], phone_number: '08011112222' }]);
    const v = (await s.call('GET', `/batches/${id}`, null, ap)).body;
    const u = v.rows.find((r) => r.kind === 'UPDATE');
    assert.deepEqual([u.row_no, u.changed], [202, ['phone_number']]);
  } finally { await s.close(); }
});

test('approval is blocked for the submitter, for open duplicates and for a changed batch', { skip }, async () => {
  const s = await startServer();
  try {
    const [op, ap, admin] = [await s.login('operator'), await s.login('approver'), await s.login('admin')];
    const decide = (id, token, body) => s.call('POST', `/batches/${id}/decision`, body || { decision: 'APPROVE' }, token);
    const resolve = (id, token, row_no, resolution) => s.call('POST', `/batches/${id}/duplicates`, { row_no, resolution }, token);
    const p = household(9, 1)[0];
    const q = household(19, 2);
    const id = await ready(s, admin, [...people(20, 100), bare(p), bare(p, { nsr_household_serial: 'SYN-HH-0000990' }), ...q, bare(q[1], { nsr_household_serial: 'SYN-HH-0000991', relationship_to_head: '1' }), { ...household(19, 3)[2], nsr_household_serial: 'SYN-HH-0000991' }]);
    assert.equal((await decide(id, admin)).body.error.code, 'SAME_PERSON');
    const no = await decide(id, ap);
    assert.deepEqual([no.status, no.body.error.code], [409, 'UNRESOLVED_DUPLICATES']);
    const v = (await s.call('GET', `/batches/${id}`, null, ap)).body;
    assert.deepEqual(v.possible_duplicates.map((d) => [d.row_no, d.matches[0].where]), [[22, 'FILE'], [25, 'FILE']]);
    assert.ok(Array.isArray(v.possible_duplicates[0].matches[0].differs));
    assert.equal((await resolve(id, op, 22, 'NEW_PERSON')).status, 403);
    assert.equal((await resolve(id, admin, 22, 'NEW_PERSON')).body.error.code, 'SAME_PERSON');
    assert.equal((await resolve(id, ap, 22, 'MAYBE')).status, 400);
    assert.equal((await resolve(id, ap, 22, 'NEW_PERSON')).body.unresolved_duplicates, 1);
    assert.equal((await resolve(id, ap, 22, 'DUPLICATE')).body.error.code, 'ALREADY_RESOLVED');
    // The same person: the whole household goes to rejects, and the counts follow.
    const after = (await resolve(id, ap, 25, 'DUPLICATE')).body;
    const c = after.stage_counts.transform;
    assert.deepEqual([after.unresolved_duplicates, c.valid_members, c.held_rows, c.duplicates_removed, c.held_households], [0, 24, 1, 1, 1]);
    assert.equal(c.rows, c.valid_members + c.failed_rows + c.held_rows + c.duplicates_removed);
    assert.notEqual(after.batch_hash, v.batch_hash);
    assert.equal((await s.db.q("SELECT count(*)::int AS n FROM control.audit_log WHERE action = 'DUPLICATE_RESOLVED'")).rows[0].n, 2);
    // Somebody changes a staged value behind the pipeline's back.
    await s.db.q("UPDATE staging.member SET record = record || '{\"community\": \"Changed\"}' WHERE batch_id = $1 AND row_no = 1", [id]);
    assert.equal((await decide(id, ap)).body.error.code, 'BATCH_CHANGED');
    assert.equal((await s.db.q('SELECT status FROM control.import_batch WHERE id = $1', [id])).rows[0].status, 'PENDING_APPROVAL');
    const fine = await ready(s, op, [...people(5, 700)]);
    assert.equal((await decide(fine, ap)).body.status, 'APPROVED');
  } finally { await s.close(); }
});

test('reject routes: a wrong file is final; suspicious updates come back when the source confirms', { skip }, async () => {
  const s = await startServer();
  try {
    const [op, ap] = [await s.login('operator'), await s.login('approver')];
    const reject = (id, route, reason) => s.call('POST', `/batches/${id}/decision`, { decision: 'REJECT', route, reason }, ap);
    const confirm = (id, note, token) => s.call('POST', `/batches/${id}/confirm`, { note }, token || op);
    for (const [i, route] of ['WRONG_FILE', 'BAD_VALUES'].entries()) {
      const id = await ready(s, op, [...people(5, 100 * (i + 1))]);
      assert.equal((await reject(id, 'OTHER', 'x')).status, 400);
      assert.equal((await reject(id, route, '')).status, 422);
      const b = (await reject(id, route, 'Not ours')).body;
      assert.deepEqual([b.status, b.reject_route, b.decision_reason], ['REJECTED', route, 'Not ours']);
      assert.equal((await confirm(id, 'ok')).status, 409, 'corrected at the source and uploaded again');
    }
    const id = await ready(s, op, [...people(5, 900)]);
    await reject(id, 'SUSPICIOUS_UPDATES', 'Many phone numbers changed');
    assert.equal((await confirm(id, '')).status, 422);
    assert.equal((await confirm(id, 'x', ap)).status, 403, 'the operator brings the confirmation, the approver decides again');
    assert.equal((await confirm(id, 'State office, by phone')).body.status, 'PENDING_APPROVAL');
    const b = (await s.call('POST', `/batches/${id}/decision`, { decision: 'APPROVE' }, ap)).body;
    assert.deepEqual([b.status, b.reject_route], ['APPROVED', null]);
    const notes = (await s.call('GET', `/batches/${id}`, null, ap)).body.events.map((e) => e.detail).join('|');
    assert.match(notes, /Many phone numbers changed.*State office, by phone/);
  } finally { await s.close(); }
});

test('rejects download: whole households in the file layout; the corrected file is linked and counted', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_PII_KEY: KEY });
  try {
    const [op, ap] = [await s.login('operator'), await s.login('approver')];
    const a = household(4, 3), b = household(6, 2), rows = [...a, ...b, ...people(40, 100)];
    a[1].phone_number = '12'; b[0].nsr_household_serial = b[1].nsr_household_serial = ''; b[1].additional_name = '=2+5';
    await s.call('PUT', '/settings', { changes: { hold_threshold_pct: 50 } }, await s.login('admin'));
    const id = await ready(s, op, rows);
    const get = (token) => fetch(`${s.base}/api/v1/console/batches/${id}/rejects`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await get(ap)).status, 403, 'it holds unmasked rows');
    const res = await get(op);
    assert.match(res.headers.get('content-disposition'), new RegExp(`${id}-rejects.csv`));
    const text = await res.text();
    const sheet = DB.parseCsv(text);
    assert.deepEqual(sheet[0], [...COLUMNS, 'databridge_row', 'databridge_result', 'databridge_reason']);
    assert.deepEqual(sheet.slice(1).map((r) => [r[COLUMNS.length], r[COLUMNS.length + 1]]).sort(), [['1', 'Held with its household'], ['2', 'Correct this row'], ['3', 'Held with its household'], ['4', 'Correct this row'], ['5', 'Correct this row']]);
    assert.match(sheet.find((r) => r[COLUMNS.length] === '2')[COLUMNS.length + 2], /phone_number/);
    assert.match(text, /'=2\+5/, 'a formula is not live in the download');
    assert.equal((await s.db.q("SELECT count(*)::int AS n FROM control.audit_log WHERE action = 'REJECTS_DOWNLOADED'")).rows[0].n, 1);

    // The operator corrects household 4 in that file and uploads it as a correction.
    const fix = sheet.map((r) => [...r]);
    const col = (c) => COLUMNS.indexOf(c);
    const keep = fix.filter((r, i) => i === 0 || r[col('nsr_household_serial')]);
    keep.find((r) => r[COLUMNS.length] === '2')[col('phone_number')] = '08012345678';
    await fakeLoad(s, id);
    const child = (await s.upload(op, 'corrected.csv', DB.toCsv(keep), { parent_batch_id: id })).body;
    assert.equal(child.parent_batch_id, id);
    assert.equal((await s.reach(child.id, 'PENDING_APPROVAL')).stage_counts.transform.valid_members, 3);
    const before = (await s.call('GET', `/batches/${id}`, null, op)).body.accounting;
    assert.deepEqual([before.loaded_first, before.still_open, before.children[0].id], [new Set(rows.slice(5).map((r) => r.nsr_household_serial)).size, 3, child.id]);
    await fakeLoad(s, child.id);
    const after = (await s.call('GET', `/batches/${id}`, null, op)).body.accounting;
    assert.deepEqual([after.children[0].households, after.still_open], [1, 2]);
    assert.equal((await s.call('GET', `/batches/${child.id}`, null, op)).body.accounting.parent, id);
    assert.equal((await s.upload(op, 'x.csv', csv(household(800, 1)), { parent_batch_id: 'BAT-20200101-9999' })).body.error.code, 'PARENT_NOT_FOUND');
  } finally { await s.close(); }
});
