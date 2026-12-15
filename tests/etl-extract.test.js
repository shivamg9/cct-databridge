// Extract and Landing: encryption, file store, parsers, uploads, pushed records, and the job queue.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createCrypto } = require('../server/etl/crypto.js');
const { createFileStore, FileTooLarge } = require('../server/etl/file-store.js');
const { createJobs } = require('../server/etl/jobs.js');
const { StopBatch } = require('../server/etl/errors.js');
const { csvRows } = require('../server/etl/parse-csv.js');
const { xlsxRows } = require('../server/etl/parse-xlsx.js');
const { settingsFromEnv } = require('../server/etl/settings.js');
const { household, csv, people, COLUMNS } = require('../scripts/make-households.js');
const { xlsx, zip } = require('./helpers/xlsx.js');
const { skip, openFresh, startServer } = require('./helpers/pg.js');
const F = require('./fixtures/nsr-households.js');

const KEY = 'a-test-key-that-is-long-enough-to-use-1234';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const LIMITS = { maxRowBytes: 1048576, maxUnpackedBytes: 1e8, maxStringsBytes: 1e6 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'databridge-t-'));
const all = async (it) => { const out = []; for await (const x of it) out.push(x); return out; };

test('encryption: values and records round-trip; another key is refused; hashes are keyed', () => {
  const c = createCrypto(KEY, ['nin', 'bvn']);
  const rec = { nin: '99000000001', given_name: 'Amina', bvn: '22000000001' };
  const sealed = c.sealRecord(rec);
  assert.equal(sealed.given_name, 'Amina');
  assert.doesNotMatch(JSON.stringify(sealed), /99000000001|22000000001/);
  assert.deepEqual(c.openRecord(sealed), rec);
  assert.notEqual(c.seal(['x']), c.seal(['x']), 'the same value never looks the same');
  const other = createCrypto(KEY + 'x', ['nin']);
  assert.throws(() => other.open(c.seal(['x'])), /another DATABRIDGE_PII_KEY/);
  assert.notEqual(c.hash('nin', '1'), other.hash('nin', '1'));
  assert.notEqual(c.hash('nin', '1'), c.hash('person', '1'));
  const damaged = c.seal(['x']).replace(/.{4}$/, 'AAAA');
  assert.throws(() => c.open(damaged));
  const plain = createCrypto(null, ['nin']);
  assert.deepEqual([plain.seal(['a']), plain.sealRecord(rec)], [['a'], rec], 'without a key values are stored as they are');
});

test('file store: hashes while streaming, encrypts, reads from any position, and refuses what is too large', async () => {
  const root = tmp();
  const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => `line ${i}\n`).join(''));
  for (const key of [null, createCrypto(KEY).fileKey]) {
    const s = createFileStore({ kind: 'fs', root: path.join(root, key ? 'k' : 'p'), fileKey: key });
    s.check();
    const w = await s.write('a/f.csv', Readable.from([data.subarray(0, 3), data.subarray(3)]), 1e6);
    assert.deepEqual([w.size, w.sha256, Buffer.from(w.head).toString()], [data.length, require('node:crypto').createHash('sha256').update(data).digest('hex'), 'line 0\nl']);
    assert.equal(fs.readFileSync(path.join(root, key ? 'k' : 'p', 'a/f.csv')).includes('line 4'), !key, 'encrypted on disk with a key');
    const f = await s.open('a/f.csv');
    assert.equal(f.size, data.length);
    for (const [a, b] of [[0, 10], [5, 6], [16, 48], [1003, 2100], [data.length - 7, data.length]]) assert.equal(Buffer.concat(await all(f.stream(a, b))).toString(), data.subarray(a, b).toString(), `${a}-${b}`);
    assert.equal(await s.sha256('a/f.csv'), w.sha256);
    await assert.rejects(s.write('b.csv', Readable.from([data]), 100), FileTooLarge);
    assert.equal(fs.existsSync(path.join(root, key ? 'k' : 'p', 'b.csv')), false, 'nothing is left behind');
    await assert.rejects(s.open('../../x'), /outside the store/);
  }
  fs.rmSync(root, { recursive: true });
});

const fileOf = (buf) => ({ size: buf.length, stream: (a, b) => Readable.from([buf.subarray(a || 0, b === undefined ? buf.length : b)]) });

test('CSV: quotes, blank lines, a byte-order mark; a missing quote is an unreadable file', async () => {
  const rows = await all(csvRows(fileOf(Buffer.from('\ufeffa,b\r\n"x, ""y""",2\r\n\r\n,\r\n3')), LIMITS));
  assert.deepEqual(rows, [['a', 'b'], ['x, "y"', '2'], ['3']]);
  await assert.rejects(all(csvRows(fileOf(Buffer.from('a,b\n"x,1\n')), LIMITS)), /cannot be read/);
});

test('Excel: text, numbers, dates and gaps; a formula comes through as text so validation refuses it', async () => {
  const rows = await all(xlsxRows(fileOf(xlsx([['id', 'birth', 'nin', 'note', 'f'], ['A&B "1"', { date: 32874 }, 99000000001, { inline: 'two words' }, { formula: '1+1' }], [], ['x', '', '', 'y']])), LIMITS));
  assert.deepEqual(rows, [['id', 'birth', 'nin', 'note', 'f'], ['A&B "1"', '1990-01-01', '99000000001', 'two words', '=1+1'], ['x', '', '', 'y']]);
  await assert.rejects(all(xlsxRows(fileOf(Buffer.from('PK\x03\x04 not a zip')), LIMITS)), /damaged or protected/);
  await assert.rejects(all(xlsxRows(fileOf(zip({ 'a.txt': 'x' })), LIMITS)), /not a readable Excel workbook/);
  const big = xlsx([['a'.repeat(5000)]]);
  await assert.rejects(all(xlsxRows(fileOf(big), { ...LIMITS, maxUnpackedBytes: 2000 })), /unpacks to more/);
  await assert.rejects(all(xlsxRows(fileOf(big), { ...LIMITS, maxStringsBytes: 1000 })), /too much distinct text|unusually large/);
});

test('upload: the rows are stored as received, encrypted, and the request does not wait for them', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_PII_KEY: KEY, DATABRIDGE_DB_WRITE_CHUNK_ROWS: '7' });
  try {
    const op = await s.login('operator');
    const rows = [...people(50)];
    const up = await s.upload(op, 'C:\\fakepath\\LGA list (1).csv', csv(rows));
    assert.equal(up.status, 200);
    assert.deepEqual([up.body.file_meta.name, up.body.submitted_by, up.body.source_id], ['LGA_list__1_.csv', 'operator@databridge.com', 'SRC-LGA-UPLOAD']);
    const b = await s.reach(up.body.id, 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL');
    assert.deepEqual([b.rows_uploaded, b.stage_counts.landing.rows, b.columns.length], [50, 50, COLUMNS.length]);
    const raw = (await s.db.q('SELECT row_no, raw, file_checksum FROM landing.raw_row WHERE batch_id = $1 ORDER BY row_no', [b.id])).rows;
    assert.deepEqual([raw.length, raw[0].row_no, raw[49].row_no, raw[0].file_checksum], [50, 1, 50, b.file_checksum]);
    assert.match(raw[0].raw, /^enc1:/);
    assert.equal(s.cfg.pipeline.crypt.open(raw[0].raw)[b.columns.indexOf('nin')], rows[0].nin);
    assert.equal((await s.call('POST', '/uploads', {}, null)).status, 401);
    assert.equal((await s.upload(await s.login('approver'), 'a.csv', 'x')).status, 403);
    // Excel goes the same way.
    const x = await s.upload(op, 'list.xlsx', xlsx([COLUMNS, ...[...people(5, 900)].map((r) => COLUMNS.map((c) => String(r[c] || '')))]));
    assert.equal((await s.reach(x.body.id, 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL')).rows_uploaded, 5);
  } finally { await s.close(); }
});

test('upload: a repeated file is stopped, also under another name; a changed file is not', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator'), admin = await s.login('admin');
    const text = csv([...people(10)]);
    const first = (await s.upload(op, 'a.csv', text)).body;
    const again = (await s.upload(admin, 'renamed copy.csv', text)).body;
    assert.equal(again.status, 'STOPPED');
    assert.equal(again.stop_reason, `This file was already uploaded on ${new Date().toISOString().slice(0, 10)} by operator@databridge.com as batch ${first.id}`);
    assert.notEqual((await s.upload(op, 'a.csv', text.replace('Market Road', 'Market Street'))).body.status, 'STOPPED', 'one changed cell is another file');
    // Two at the same moment: one goes on.
    const other = csv([...people(10, 500)]);
    const both = await Promise.all([s.upload(op, 'x.csv', other), s.upload(op, 'y.csv', other)]);
    assert.equal(both.filter((r) => r.body.status === 'STOPPED').length, 1);
    await s.call('PUT', '/settings', { changes: { repeat_file_check: false } }, admin);
    assert.notEqual((await s.upload(op, 'a.csv', text)).body.status, 'STOPPED', 'the check can be switched off');
  } finally { await s.close(); }
});

test('upload: wrong type, wrong columns, damaged and empty files are stopped with the reason', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_UPLOAD_MAX_BYTES: '100000', DATABRIDGE_UPLOAD_MAX_ROWS: '20' });
  try {
    const op = await s.login('operator');
    const stopped = async (name, content) => {
      const id = (await s.upload(op, name, content)).body.id;
      for (let i = 0; i < 100; i++) { const b = (await s.db.q('SELECT status, stop_reason FROM control.import_batch WHERE id = $1', [id])).rows[0]; if (b.status === 'STOPPED') return b.stop_reason; await sleep(50); }
      return assert.fail(`${name} was not stopped`);
    };
    assert.match(await stopped('a.exe', 'MZ'), /refused.*Extension/);
    assert.match(await stopped('a.xlsx', '<html>'), /not an Office Open XML/);
    assert.match(await stopped('a.csv', 'PK\x03\x04zip'), /binary or markup/);
    assert.match(await stopped('b.csv', 'x,y\n1,2\n'), /does not have the columns.*nsr_household_serial/);
    assert.match(await stopped('c.csv', COLUMNS.join(',')), /no data rows/);
    assert.match(await stopped('d.csv', `${COLUMNS.join(',')}\n"abc`), /missing quote/);
    assert.match(await stopped('e.csv', csv([...people(21)])), /more than 20 rows/);
    assert.match(await stopped('f.xlsx', Buffer.from('PK\x03\x04 broken')), /damaged or protected/);
    const big = await s.upload(op, 'big.csv', 'a'.repeat(100001));
    assert.deepEqual([big.status, big.body.error.code], [413, 'FILE_TOO_LARGE']);
    assert.equal((await s.upload(op, 'a.csv', 'x', { source_id: 'NOPE' })).status, 422);
    assert.equal((await s.upload(op, 'huge.csv', Buffer.alloc(5e6, 97))).status, 413, 'the rest of a large upload is read and answered');
    // The sender goes away half way: no batch, no partial file.
    const before = (await s.db.q('SELECT count(*)::int AS n FROM control.import_batch')).rows[0].n;
    await new Promise((ok) => {
      const req = require('node:http').request(`${s.base}/api/v1/console/uploads?source_id=SRC-LGA-UPLOAD`, { method: 'POST', headers: { Authorization: `Bearer ${op}`, 'Content-Type': 'multipart/form-data; boundary=b' } });
      req.on('error', ok); req.on('close', ok);
      req.write('--b\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\nhalf a file');
      setTimeout(() => req.destroy(), 100);
    });
    await sleep(300);
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM control.import_batch')).rows[0].n, before);
    const left = fs.readdirSync(path.join(s.files, 'incoming'));
    assert.deepEqual(left, [], 'no partial files are left');
  } finally { await s.close(); }
});

test('pushed records keep their answers, and collect in one batch that closes when quiet', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_API_BATCH_IDLE_MINUTES: '1' });
  try {
    const [a, b] = F.household('HH-PUSH-01', 2);
    const r1 = await s.push(a);
    assert.deepEqual([r1.status, r1.body.status, r1.body.version, r1.body.internal_record_id], [201, 'CREATED', 1, a.internal_record_id]);
    const same = await s.push(a);
    assert.deepEqual([same.status, same.body.status, same.body.version], [200, 'UNCHANGED', 1]);
    const r2 = await s.push({ ...a, community: 'Another' });
    assert.deepEqual([r2.status, r2.body.status, r2.body.version], [200, 'UPDATED', 2]);
    const r3 = await s.push(b);
    assert.equal(r3.body.batch_id, r1.body.batch_id, 'one open batch');
    assert.equal((await s.push({ ...a, given_name: '' })).status, 422);
    assert.equal((await s.push({ ...a, nope: 1 })).status, 400);
    const row = async () => (await s.db.q('SELECT status, origin, submitted_by, rows_uploaded FROM control.import_batch WHERE id = $1', [r1.body.batch_id])).rows[0];
    assert.deepEqual(await row(), { status: 'RECEIVED', origin: 'PUSH', submitted_by: 'api:standard', rows_uploaded: 3 });
    assert.equal((await s.db.q('SELECT count(*)::int AS n FROM control.outbound_record')).rows[0].n, 0, 'nothing goes straight to the outbox');
    // The quiet minute passes.
    await s.db.q("DELETE FROM landing.raw_row WHERE batch_id = $1 AND row_no > 99", [r1.body.batch_id]);
    await s.db.q("ALTER TABLE landing.raw_row DISABLE TRIGGER raw_row_no_update; UPDATE landing.raw_row SET received_at = received_at - interval '2 minutes'; ALTER TABLE landing.raw_row ENABLE TRIGGER raw_row_no_update; UPDATE control.job SET run_after = now()");
    await s.reach(r1.body.batch_id, 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL', 'STOPPED');
    assert.notEqual((await s.push({ ...b, community: 'Third' })).body.batch_id, r1.body.batch_id, 'the next record opens a new batch');
    await s.call('PUT', '/settings', { changes: { push_api_mode: 'disabled' } }, await s.login('admin'));
    assert.deepEqual([(await s.push(a)).status, (await s.push(a)).body.error.code], [403, 'PUSH_DISABLED']);
  } finally { await s.close(); }
});

test('API source: the simulated rows enter through the server', { skip }, async () => {
  const s = await startServer();
  try {
    const op = await s.login('operator');
    const one = (await s.call('POST', '/pulls', { source_id: 'SRC-STATE-JOSH' }, op)).body;
    assert.deepEqual([one.origin, one.counts.received], ['API_SOURCE', 30]);
    assert.notEqual((await s.call('POST', '/pulls', { source_id: 'SRC-STATE-JOSH', sim: { schemaDrift: true } }, op)).body.status, 'PENDING_APPROVAL');
  } finally { await s.close(); }
});

// ---- job queue -----------------------------------------------------------------------------------------
const infraOf = (env) => settingsFromEnv({ DATABRIDGE_WORKER_POLL_MS: '50', ...env }).infra;
async function queueOf(db, env, handlers) {
  const events = [];
  const q = createJobs({ db, infra: infraOf(env), handlers, log: (m) => events.push(m), onStop: async (t, j, m) => { events.push(`stop ${j.batch_id} ${m}`); }, onFailed: async (t, j, m) => { events.push(`failed ${j.batch_id} ${m}`); } });
  return { ...q, events };
}
const batch = (db, id) => db.q("INSERT INTO control.import_batch (id, source_id, source_name, mode, mapping_version, status, submitted_by) VALUES ($1, 'SRC-LGA-UPLOAD', 'LGA', 'IMPORT', 1, 'RECEIVED', 'op@x')", [id]);
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await sleep(25); } assert.fail(`timed out: ${what}`); };

test('jobs: several workers run each job once, retry a failure, and stop a batch that cannot go on', { skip }, async () => {
  const { db, close } = await openFresh();
  try {
    const ran = [];
    const handlers = { X: async (job) => { ran.push(job.batch_id); await sleep(5); if (job.batch_id === 'J3' && job.attempts === 1) throw new Error('once'); if (job.batch_id === 'J4') throw new Error('always'); if (job.batch_id === 'J5') throw new StopBatch('wrong file'); } };
    const workers = await Promise.all([1, 2, 3].map(() => queueOf(db, { DATABRIDGE_JOB_MAX_ATTEMPTS: '2' }, handlers)));
    for (let i = 1; i <= 12; i++) { await batch(db, `J${i}`); await workers[0].enqueue(db.q, `J${i}`, 'X'); await workers[1].enqueue(db.q, `J${i}`, 'X'); }
    assert.equal((await db.q('SELECT count(*)::int AS n FROM control.job')).rows[0].n, 12, 'one open job per batch');
    workers.forEach((w) => w.start());
    await until(async () => (await db.q("SELECT count(*)::int AS n FROM control.job WHERE status IN ('DONE', 'FAILED')")).rows[0].n === 12, 'all finished');
    const count = (id) => ran.filter((x) => x === id).length;
    assert.deepEqual([count('J1'), count('J3'), count('J4'), count('J5')], [1, 2, 2, 1]);
    const events = workers.flatMap((w) => w.events);
    assert.ok(events.includes('failed J4 always') && events.includes('stop J5 wrong file'));
    await Promise.all(workers.map((w) => w.stop()));
  } finally { await close(); }
});

test('jobs: stopping waits for a job that is just being claimed', { skip }, async () => {
  const { db, close } = await openFresh();
  try {
    for (let i = 1; i <= 15; i++) {
      await batch(db, `S${i}`);
      let open = 0;
      const w = await queueOf(db, {}, { X: async () => { open++; await sleep(20); open--; } });
      await w.enqueue(db.q, `S${i}`, 'X');
      w.start();
      await sleep(i % 5);
      await w.stop();
      assert.equal(open, 0);
      const before = (await db.q("SELECT count(*)::int AS n FROM control.job WHERE status = 'RUNNING'")).rows[0].n;
      assert.equal(before, 0, 'no job is left running after the stop');
    }
  } finally { await close(); }
});

test('jobs: after a crash the lease runs out, another worker takes over, and the old one can write nothing', { skip }, async () => {
  const { db, close } = await openFresh();
  try {
    await batch(db, 'J1');
    let release, late;
    const first = await queueOf(db, { DATABRIDGE_JOB_LEASE_MS: '1000' }, { X: async (job, ctx) => { await new Promise((ok) => { release = ok; }); late = await ctx.tx((t) => t("UPDATE control.import_batch SET file_name = 'old worker'")).then(() => 'wrote', (e) => e.message); throw new Error(late); } });
    await first.enqueue(db.q, 'J1', 'X');
    first.start();
    await until(() => release, 'first worker holds the job');
    await db.q("UPDATE control.job SET lease_until = now() - interval '1 second'"); // the process died: nobody renews
    let took = 0;
    const second = await queueOf(db, {}, { X: async (job, ctx) => { took = job.attempts; await ctx.tx((t) => t("UPDATE control.import_batch SET file_name = 'new worker'")); } });
    second.start();
    await until(() => took === 2, 'second worker took over');
    release();
    await until(() => late, 'first worker tried to write');
    assert.match(late, /taken over/);
    assert.equal((await db.q('SELECT file_name FROM control.import_batch')).rows[0].file_name, 'new worker');
    await Promise.all([first.stop(), second.stop()]);
  } finally { await close(); }
});

test('landing continues after a crash where the last stored chunk ended', { skip }, async () => {
  const s = await startServer({ DATABRIDGE_WORKER_ENABLED: 'false' });
  try {
    const id = (await s.upload(await s.login('operator'), 'a.csv', csv([...people(30)]))).body.id;
    // What a crash after 12 rows leaves behind.
    await s.db.q("INSERT INTO landing.raw_row (batch_id, row_no, raw) SELECT $1, n, to_jsonb(ARRAY['before']) FROM generate_series(1, 12) n", [id]);
    const { extract } = s.cfg.pipeline;
    await extract.landFile({ batch_id: id }, { tx: (fn) => s.db.tx(fn), done: async () => {} });
    const rows = (await s.db.q("SELECT count(*)::int AS n, count(*) FILTER (WHERE raw = '[\"before\"]')::int AS kept FROM landing.raw_row WHERE batch_id = $1", [id])).rows[0];
    assert.deepEqual(rows, { n: 30, kept: 12 }, 'stored rows are not touched or repeated');
    assert.match(JSON.stringify((await s.db.q("SELECT detail FROM control.batch_event WHERE batch_id = $1 AND kind = 'STAGE'", [id])).rows), /Continued after an interruption at row 13/);
    assert.equal((await s.db.q('SELECT status FROM control.import_batch WHERE id = $1', [id])).rows[0].status, 'LANDED');
  } finally { await s.close(); }
});

test('households for tests: complete, one head, unique NINs', () => {
  const rows = [...people(200)];
  assert.equal(rows.length, 200);
  assert.equal(new Set(rows.map((r) => r.nin)).size, 200);
  assert.equal(household(7, 3).filter((r) => r.relationship_to_head === '1').length, 1);
});
