// Shared by the PostgreSQL tests. TEST_DATABASE_URL names a database they may wipe.
'use strict';
const URL_ = process.env.TEST_DATABASE_URL;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const skip = URL_ ? false : 'TEST_DATABASE_URL not set';

// node --test runs the files side by side, and they share one database. Each process holds this lock until it ends.
let held = null;
function exclusive() {
  if (!held) {
    held = (async () => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: URL_, keepAlive: true });
      await c.connect();
      await c.query("SELECT pg_advisory_lock(hashtext('databridge-tests'))");
      c.connection.stream.unref();
    })();
  }
  return held;
}

async function wipe(prepare) {
  await exclusive();
  const { Client } = require('pg');
  const c = new Client({ connectionString: URL_ });
  await c.connect();
  try {
    await c.query('DROP SCHEMA IF EXISTS public, control, landing, staging, rejects, loaded CASCADE; CREATE SCHEMA public;');
    if (prepare) await prepare((t, p) => c.query(t, p));
  } finally { await c.end(); }
}

// A migrated, seeded database without a server. prepare(q) runs before the migration.
async function openFresh(prepare) {
  await wipe(prepare);
  const db = await require('../../server/db.js').openDb(URL_, { poolMax: 10, log: process.env.TEST_LOG ? console.error : () => {} });
  await db.migrate();
  await db.seed({ mode: 'demo' });
  return { db, close: () => db.close() };
}

// A running server on a fresh database. env adds to the configuration; opts go to createServer.
async function startServer(env, opts) {
  await wipe(opts && opts.prepare);
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'databridge-files-'));
  const { createServer, configFromEnv, withDatabase } = require('../../server/api.js');
  const cfg = await withDatabase({ ...configFromEnv({ DATABASE_URL: URL_, DATABRIDGE_FILE_STORE_PATH: files, DATABRIDGE_WORKER_POLL_MS: '50', ...env }, []), log: process.env.TEST_LOG ? console.error : () => {} });
  const server = createServer({ ...cfg, ...opts });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const res = await fetch(`${base}/api/v1/console${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const login = async (name) => (await call('POST', '/login', { email: `${name}@databridge.com`, password: `${name[0].toUpperCase()}${name.slice(1)}@123` })).body.token;
  // Uploads text (or a Buffer) as a file. Returns the new batch.
  const upload = async (token, name, content, query) => {
    const form = new FormData();
    form.append('file', new Blob([content]), name);
    const res = await fetch(`${base}/api/v1/console/uploads?${new URLSearchParams({ source_id: 'SRC-LGA-UPLOAD', ...query })}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: await res.json() };
  };
  // Waits until the batch has one of the statuses, and fails with the reason if it ends somewhere else.
  const reach = async (id, ...statuses) => {
    for (let i = 0; i < 600; i++) {
      const b = (await cfg.db.q('SELECT * FROM control.import_batch WHERE id = $1', [id])).rows[0];
      if (statuses.includes(b.status)) return b;
      if (b.status === 'STOPPED') throw new Error(`${id} stopped: ${b.stop_reason} ${(await cfg.db.q('SELECT last_error FROM control.job WHERE batch_id = $1 AND last_error IS NOT NULL', [id])).rows.map((j) => j.last_error)}`);
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error(`${id} did not reach ${statuses}: ${JSON.stringify((await cfg.db.q('SELECT status, (SELECT json_agg(j) FROM control.job j WHERE batch_id = b.id) AS jobs FROM control.import_batch b WHERE id = $1', [id])).rows[0])}`);
  };
  const push = async (record, key) => {
    const res = await fetch(`${base}/api/v1/records`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) }, body: JSON.stringify(record) });
    return { status: res.status, body: await res.json() };
  };
  const close = async () => { await new Promise((ok) => server.close(ok)); await cfg.db.close(); fs.rmSync(files, { recursive: true, force: true, maxRetries: 5 }); };
  return { server, base, call, login, upload, reach, push, files, cfg, db: cfg.db, close };
}

// fetch for a jsdom page. After w.close() an answer that is still on its way never reaches the page.
function pageFetch(w, base) {
  let open = true;
  const close = w.close.bind(w);
  w.close = () => { open = false; close(); };
  return (u, o) => new Promise((ok, no) => {
    fetch(base + u, o).then(async (r) => { const body = Buffer.from(await r.arrayBuffer()); return { ok: r.ok, status: r.status, headers: r.headers, text: async () => body.toString(), json: async () => JSON.parse(body.toString()), blob: async () => new Blob([body]) }; })
      .then((r) => { if (open) ok(r); }, (e) => { if (open) no(e); });
  });
}

module.exports = { skip, exclusive, openFresh, startServer, pageFetch };
