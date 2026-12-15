// Shared by the PostgreSQL tests. TEST_DATABASE_URL names a database they may wipe.
'use strict';
const URL_ = process.env.TEST_DATABASE_URL;
const skip = URL_ ? false : 'TEST_DATABASE_URL not set';

async function wipe(prepare) {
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
  const db = await require('../../server/db.js').openDb(URL_, { poolMax: 10, log: () => {} });
  await db.migrate();
  await db.seed({ mode: 'demo' });
  return { db, close: () => db.close() };
}

// A running server on a fresh database. env adds to the configuration; opts go to createServer.
async function startServer(env, opts) {
  await wipe();
  const { createServer, configFromEnv, withDatabase } = require('../../server/api.js');
  const cfg = await withDatabase({ ...configFromEnv({ DATABASE_URL: URL_, ...env }, []), log: () => {} });
  const server = createServer({ ...cfg, ...opts });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const res = await fetch(`${base}/api/v1/console${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const login = async (name) => (await call('POST', '/login', { email: `${name}@databridge.com`, password: `${name[0].toUpperCase()}${name.slice(1)}@123` })).body.token;
  const close = async () => { await new Promise((ok) => server.close(ok)); await cfg.store.flush(); await cfg.deliveries.flush(); await cfg.db.close(); };
  return { server, base, call, login, cfg, db: cfg.db, close };
}

module.exports = { skip, openFresh, startServer };
