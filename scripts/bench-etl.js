// Times the whole pipeline, stage by stage, against a real PostgreSQL and a stub NSIPA Registry.
//
//   BENCH_DATABASE_URL=postgres://.../databridge_bench node scripts/bench-etl.js 4000,4000,100000,4000 [--latency 200]
//
// THE DATABASE IS WIPED. Its name must contain "bench" or "test". Batches run one after the other without wiping in
// between, so a small batch after a large one shows whether the cost per row grows with what is stored.
// --latency: how long the stub registry takes to answer a message, in ms.
// Pipeline settings (DATABRIDGE_*, NSR_SEND_*, NSR_WEBHOOK_MAX_*) are read from the environment, defaults otherwise.
// The server runs in its own process, so its CPU and memory are not mixed with the stub and the client.
// Exit code 1 when a target is missed.
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');

// Rows -> seconds from the start of the upload to the last message queued, without the approver's own time.
const TARGETS = { 4000: 10, 100000: 180 };
const PASSED_ON = /^(DATABRIDGE_(UPLOAD|XLSX|WORKER|JOB|TRANSFORM|DB|PII_FIELDS)|NSR_SEND_|NSR_WEBHOOK_MAX_)/;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- the server's own process ------------------------------------------------------------------------------
async function serve() {
  const { createServer, configFromEnv, withDatabase } = require('../server/api.js');
  const server = createServer(await withDatabase(configFromEnv(process.env, [])));
  let peak = 0;
  const sample = () => { peak = Math.max(peak, process.memoryUsage().rss); };
  setInterval(sample, 100).unref();
  process.on('message', (m) => {
    if (m === 'usage') { sample(); const c = process.cpuUsage(); process.send({ cpu: (c.user + c.system) / 1e6, rss: peak / 1048576 }); peak = 0; }
    if (m === 'stop') process.exit(0);
  });
  process.on('disconnect', () => process.exit(0));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  process.send({ port: server.address().port });
}

// ---- the stub registry: acknowledges every message after the latency ----------------------------------------
function stub(latency) {
  const { ack } = require('./nsr-mock-server.js');
  const seen = { messages: 0, now: 0, most: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.messages++; seen.most = Math.max(seen.most, ++seen.now);
      setTimeout(() => { seen.now--; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(ack())); }, latency);
    });
  });
  return { server, seen };
}

async function wipe(url) {
  const name = new URL(url).pathname.slice(1);
  if (!/bench|test/i.test(name)) throw new Error(`The benchmark wipes its database, and "${name}" does not have "bench" or "test" in its name.`);
  const { Client } = require('pg');
  const c = new Client({ connectionString: url });
  await c.connect();
  try { await c.query('DROP SCHEMA IF EXISTS public, control, landing, staging, rejects, loaded CASCADE; CREATE SCHEMA public;'); } finally { await c.end(); }
}

// sizes: rows per batch. Returns one result per batch; say(text) is called after each.
async function bench({ url, sizes, latency, say }) {
  const { Pool } = require('pg');
  const { writeCsv } = require('./make-households.js');
  await wipe(url);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'databridge-bench-'));
  const registry = stub(latency);
  await new Promise((ok) => registry.server.listen(0, '127.0.0.1', ok));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => PASSED_ON.test(k) || !/^(DATABRIDGE|NSR|DATABASE)_/.test(k)));
  const child = fork(__filename, ['--serve'], { env: { ...env,
    DATABASE_URL: url, DATABRIDGE_FILE_STORE_PATH: path.join(dir, 'files'), DATABRIDGE_PII_KEY: crypto.randomBytes(32).toString('hex'), DATABRIDGE_API_KEY: 'bench-api-key-value', DATABRIDGE_NSR_SUBMIT_KEY: 'bench-submit-key-value',
    NSR_WEBHOOK_ENABLED: 'true', NSR_WEBHOOK_BASE_URL: `http://127.0.0.1:${registry.server.address().port}`, NSR_WEBHOOK_SIGNATURE: 'bench-signature-value', NSR_WEBHOOK_ALLOW_SYNTHETIC: 'true', NSR_WEBHOOK_AUTO_SEND: 'true' }, silent: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  child.stdout.resume();
  const reply = () => new Promise((ok, no) => {
    const gone = () => no(new Error(`The server stopped. ${stderr}`));
    child.once('message', (m) => { child.off('exit', gone); ok(m); });
    child.once('exit', gone);
  });
  const usage = () => { const r = reply(); child.send('usage'); return r; };
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const { port } = await reply();
    const call = async (p, body, token, form) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/console${p}`, { method: 'POST', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(form ? {} : { 'Content-Type': 'application/json' }) }, body: form || JSON.stringify(body) });
      const out = await res.json();
      if (!res.ok) throw new Error(`${p}: ${res.status} ${JSON.stringify(out)}`);
      return out;
    };
    const login = async (n) => (await call('/login', { email: `${n}@databridge.com`, password: `${n[0].toUpperCase()}${n.slice(1)}@123` })).token;
    const operator = await login('operator'), approver = await login('approver');
    const reach = async (id, status) => {
      for (;;) {
        const b = (await pool.query('SELECT * FROM control.import_batch WHERE id = $1', [id])).rows[0];
        if (b.status === status) return b;
        if (['STOPPED', 'PARTIALLY_LOADED', 'RETURNED_FOR_REVIEW'].includes(b.status)) throw new Error(`${id} is ${b.status}: ${b.stop_reason || ''}`);
        if (child.exitCode !== null) throw new Error(`The server stopped. ${stderr}`);
        await sleep(50);
      }
    };
    const results = [];
    let first = 1;
    for (const rows of sizes) {
      const file = path.join(dir, `${first}.csv`);
      await writeCsv(file, rows, first);
      first += rows; // more households than rows never exist, so no person comes twice
      const stored = Number((await pool.query('SELECT count(*) AS n FROM loaded.record')).rows[0].n);
      const before = await usage();
      const form = new FormData();
      form.append('file', await fs.openAsBlob(file, { type: 'text/csv' }), `bench-${first}.csv`);
      const t0 = Date.now();
      const { id } = await call('/uploads?source_id=SRC-LGA-UPLOAD', null, operator, form);
      const uploaded = Date.now();
      const ready = await reach(id, 'PENDING_APPROVAL');
      const approvedAt = Date.now();
      await call(`/batches/${id}/decision`, { decision: 'APPROVE' }, approver);
      const done = await reach(id, 'RECONCILED');
      const after = await usage();
      const d = (await pool.query("SELECT count(*)::int AS n, max(created_at) AS queued FROM control.nsr_delivery WHERE batch_id = $1", [id])).rows[0];
      if (done.report.loaded !== rows || !done.report.balanced) throw new Error(`${id}: ${JSON.stringify(done.report)}`);
      const s = (ms) => Math.max(0, ms) / 1000;
      const r = { rows, stored, messages: d.n, upload: s(uploaded - t0), landing: s(ready.landed_at - uploaded), checks: s(approvedAt - Math.max(uploaded, ready.landed_at)), queue: s(d.queued - approvedAt), send: s(done.reconciled_at - d.queued), cpu: after.cpu - before.cpu, rss: after.rss };
      r.toQueued = s(approvedAt - t0) + r.queue;
      r.total = s(done.reconciled_at - t0);
      r.perRow = (r.toQueued * 1000) / rows;
      r.target = TARGETS[rows] || null;
      results.push(r);
      fs.rmSync(file);
      if (say) say(r, registry.seen);
    }
    return results;
  } finally {
    await pool.end();
    const exited = new Promise((ok) => child.once('exit', ok));
    if (child.exitCode === null) { child.send('stop'); await exited; }
    registry.server.closeAllConnections();
    await new Promise((ok) => registry.server.close(ok));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--latency');
  const latency = at < 0 ? 200 : Number(args.splice(at, 2)[1]);
  const sizes = (args[0] || '4000').split(',').map(Number);
  const url = process.env.BENCH_DATABASE_URL || process.env.TEST_DATABASE_URL;
  if (!url || !sizes.every((n) => Number.isInteger(n) && n > 0) || !(latency >= 0)) { console.error('Usage: BENCH_DATABASE_URL=postgres://.../databridge_bench node scripts/bench-etl.js <rows>[,<rows>...] [--latency ms]'); process.exit(1); }
  const cols = [['rows', 8], ['stored', 8], ['upload', 8], ['landing', 8], ['checks', 8], ['queue', 8], ['= queued', 9], ['send', 8], ['total', 8], ['ms/row', 8], ['cpu s', 8], ['peak MB', 8], ['messages', 9], ['target', 14]];
  console.log(`Node ${process.version}, ${os.cpus()[0].model.trim()}, ${os.cpus().length} threads. Stub registry answers after ${latency} ms. Times in seconds.`);
  console.log(cols.map(([c, w]) => c.padStart(w)).join(''));
  const f = (n) => n.toFixed(2);
  const results = await bench({ url, sizes, latency, say: (r) => console.log([r.rows, r.stored, f(r.upload), f(r.landing), f(r.checks), f(r.queue), f(r.toQueued), f(r.send), f(r.total), f(r.perRow), f(r.cpu), Math.round(r.rss), r.messages, r.target ? `${r.toQueued < r.target ? 'met' : 'MISSED'} (${r.target} s)` : '-'].map((v, i) => String(v).padStart(cols[i][1])).join('')) });
  if (results.some((r) => r.target && r.toQueued >= r.target)) process.exitCode = 1;
}

if (process.argv.includes('--serve')) serve().catch((e) => { console.error(e.message); process.exit(1); });
else if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { bench, TARGETS };
