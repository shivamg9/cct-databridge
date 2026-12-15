// PostgreSQL persistence for DataBridge: schema, first-run seed, and write-through stores.
//
// The record store and the NSIPA delivery store keep the in-memory interface the rest of the server
// already uses ({ items, save() }); save() writes the changed items to PostgreSQL in the background,
// in order. Configuration, batches, users and the audit log are read and written with plain SQL.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const SCHEMA = require('../prototype/schema.js');
const DB = require('../prototype/engine.js');

// Demo accounts, created on first start in demo mode only. Passwords are stored as scrypt hashes.
const DEMO_USERS = [
  { email: 'operator@databridge.com', name: 'Operator', role: 'INGESTION_OPERATOR', password: 'Operator@123' },
  { email: 'approver@databridge.com', name: 'Approver', role: 'APPROVER', password: 'Approver@123' },
  { email: 'admin@databridge.com', name: 'Admin', role: 'PLATFORM_ADMIN', password: 'Admin@123' },
];

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${crypto.scryptSync(pw, salt, 32).toString('base64')}`;
}
function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length);
  return crypto.timingSafeEqual(got, want);
}

// Source fields that are runtime state, not configuration.
const RUNTIME = ['health', 'lastSuccessAt', 'lastFailureAt'];
const ms = (t) => (t ? new Date(t).getTime() : null);

async function openDb(url, opts) {
  opts = opts || {};
  const pool = new Pool({ connectionString: url, max: opts.poolMax, options: '-c search_path=control,public', idleTimeoutMillis: 30000, connectionTimeoutMillis: 8000 });
  const log = opts.log || ((m) => console.log(m));
  const q = (text, params) => pool.query(text, params);

  async function tx(fn) {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const out = await fn((t, p) => c.query(t, p)); await c.query('COMMIT'); return out; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }

  // Runs the files in db/migrations that this database has not had yet, in name order, each in its own
  // transaction. The advisory lock makes replicas that start together take turns.
  async function migrate() {
    const dir = path.join(__dirname, 'db', 'migrations');
    const c = await pool.connect();
    try {
      await c.query("SELECT pg_advisory_lock(hashtext('databridge-migrate'))");
      await c.query('CREATE SCHEMA IF NOT EXISTS control');
      await c.query('CREATE TABLE IF NOT EXISTS control.schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      const done = new Set((await c.query('SELECT name FROM control.schema_migration')).rows.map((r) => r.name));
      for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
        if (done.has(name)) continue;
        await c.query('BEGIN');
        try {
          // Migrations name their schemas; 001 is older than the schemas and creates everything in public.
          await c.query('SET LOCAL search_path = public');
          await c.query(fs.readFileSync(path.join(dir, name), 'utf8'));
          await c.query('INSERT INTO control.schema_migration (name) VALUES ($1)', [name]);
          await c.query('COMMIT');
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); e.message = `migration ${name}: ${e.message}`; throw e; }
        log(`Database: applied migration ${name}`);
      }
    } finally {
      await c.query("SELECT pg_advisory_unlock(hashtext('databridge-migrate'))").catch(() => {});
      c.release();
    }
  }

  // First start: demo accounts (demo mode only) and the configured sources, mappings and destination.
  async function seed({ mode }) {
    if (mode === 'demo') {
      for (const u of DEMO_USERS) {
        await q('INSERT INTO app_user (email, name, role, password_hash) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING', [u.email, u.name, u.role, hashPassword(u.password)]);
      }
    }
    const { rows } = await q('SELECT count(*)::int AS n FROM source');
    if (rows[0].n) return false;
    const e = DB.createEngine(SCHEMA, { replica: false });
    await tx(async (t) => {
      for (const [i, s] of e.state.sources.entries()) await upsertSource(t, { ...s, order: i }, 'seed');
      for (const m of Object.values(e.state.mappings)) await t('INSERT INTO mapping_version (source_id, version, rows, transform_version, note, published_by) VALUES ($1, $2, $3, $4, $5, $6)', [m.sourceId, m.version, JSON.stringify(m.rows), m.transformVersion, 'Initial mapping', 'seed']);
      for (const d of e.state.destinations) await upsertDestination(t, d, 'seed');
    });
    log('Seeded sources, mappings and destination into PostgreSQL.');
    return true;
  }

  // ---- configuration ------------------------------------------------------------------------
  async function upsertSource(t, s, by) {
    const config = { ...s };
    for (const k of ['id', 'name', 'enabled', 'removed', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy', ...RUNTIME]) delete config[k];
    await t(`INSERT INTO source (id, name, enabled, removed, config, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6)
             ON CONFLICT (id) DO UPDATE SET name = $2, enabled = $3, removed = $4, config = $5, updated_at = now(), updated_by = $6`,
    [s.id, s.name, !!s.enabled, !!s.removed, JSON.stringify(config), by]);
  }
  async function upsertDestination(t, d, by) {
    const config = { ...d };
    for (const k of ['id', 'name', 'enabled', 'health', 'lastDeliveryAt']) delete config[k];
    await t(`INSERT INTO destination (id, name, enabled, config, updated_by) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET name = $2, enabled = $3, config = $4, updated_at = now(), updated_by = $5`,
    [d.id, d.name, !!d.enabled, JSON.stringify(config), by]);
  }
  async function loadConfig() {
    const [src, maps, dst] = await Promise.all([
      q("SELECT * FROM source ORDER BY created_at, (config->>'order')::int NULLS LAST, id"),
      q('SELECT * FROM mapping_version ORDER BY source_id, version'),
      q('SELECT * FROM destination ORDER BY id'),
    ]);
    const sources = src.rows.map((r) => ({
      ...r.config, id: r.id, name: r.name, enabled: r.enabled, removed: r.removed,
      createdAt: ms(r.created_at), createdBy: r.created_by, updatedAt: ms(r.updated_at), updatedBy: r.updated_by,
      health: r.removed ? 'REMOVED' : r.enabled ? 'HEALTHY' : 'DISABLED', lastSuccessAt: null, lastFailureAt: null,
    }));
    const mappings = {};
    for (const r of maps.rows) {
      const m = mappings[r.source_id] || (mappings[r.source_id] = { sourceId: r.source_id, history: [], versions: {} });
      Object.assign(m, { version: r.version, rows: r.rows, transformVersion: r.transform_version || 'tx-lib-1.0', publishedAt: ms(r.published_at), publishedBy: r.published_by });
      m.history.push({ version: r.version, at: ms(r.published_at), by: r.published_by, note: r.note || '' });
      m.versions[r.version] = r.rows;
    }
    const destinations = dst.rows.map((r) => ({ ...r.config, id: r.id, name: r.name, enabled: r.enabled, health: r.enabled ? 'HEALTHY' : 'DISABLED', lastDeliveryAt: null }));
    return { sources, mappings, destinations };
  }

  // ---- users ----------------------------------------------------------------------------------
  async function findUser(email) {
    const { rows } = await q('SELECT email, name, role, password_hash, active FROM app_user WHERE email = $1', [String(email || '').trim().toLowerCase()]);
    return rows[0] || null;
  }

  // ---- audit ------------------------------------------------------------------------------------
  async function audit(entry, t) {
    const e = entry;
    await (t || q)('INSERT INTO audit_log (actor, role, action, target, outcome, detail, origin, trace_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [e.actor || 'system', e.role || null, e.action, e.target || null, e.outcome || 'SUCCESS', e.detail ? String(e.detail).slice(0, 1000) : null, e.origin || 'console', e.traceId || null]);
  }
  async function listAudit({ target, limit }) {
    const { rows } = target
      ? await q('SELECT * FROM audit_log WHERE target = $1 ORDER BY id DESC LIMIT $2', [target, limit || 200])
      : await q('SELECT * FROM audit_log ORDER BY id DESC LIMIT $1', [limit || 500]);
    return rows.map((r) => ({ id: `DB-${r.id}`, at: ms(r.at), actor: r.actor, role: r.role, action: r.action, target: r.target || '', outcome: r.outcome, detail: r.detail || '', origin: r.origin }));
  }

  // ---- retention ----------------------------------------------------------------------------------
  // Staged row values are removed after the retention period; batch counts, records, deliveries and the
  // audit log stay.
  async function purge(days) {
    const { rowCount } = await q(`DELETE FROM batch_row r USING import_batch b WHERE r.batch_id = b.id AND b.submitted_at < now() - make_interval(days => $1)
      AND b.status IN ('REJECTED', 'ACKNOWLEDGED', 'LOADED', 'PARTIALLY_LOADED', 'RECONCILED', 'STOPPED')`, [days]);
    return { rows: rowCount };
  }

  return { pool, q, tx, migrate, seed, loadConfig, upsertSource, upsertDestination, findUser, audit, listAudit, purge, close: () => pool.end() };
}

// A store whose items live in memory and are written to one table. save() finds what changed since the
// last save and writes it in the background; writes run one after another, so the table follows the order.
async function writeThroughStore(db, { table, key, load, row, log }) {
  const items = Object.create(null);
  const { rows } = await db.q(`SELECT * FROM ${table}`);
  for (const r of rows) items[r[key]] = load(r);
  const seen = new Map(Object.entries(items).map(([k, v]) => [k, JSON.stringify(v)]));
  let chain = Promise.resolve();
  function save() {
    const changed = [], gone = [];
    for (const [k, v] of Object.entries(items)) { const j = JSON.stringify(v); if (seen.get(k) !== j) { changed.push([k, v]); seen.set(k, j); } }
    for (const k of [...seen.keys()]) if (!(k in items)) { gone.push(k); seen.delete(k); }
    if (!changed.length && !gone.length) return chain;
    chain = chain.then(async () => {
      for (const [k, v] of changed) { const r = row(k, v); await db.q(r.sql, r.params); }
      for (const k of gone) await db.q(`DELETE FROM ${table} WHERE ${key} = $1`, [k]);
    }).catch((e) => (log || console.error)(`${table}: write failed: ${e.message}`));
    return chain;
  }
  return { items, save, flush: () => chain };
}

const recordStore = (db, log) => writeThroughStore(db, {
  table: 'outbound_record', key: 'internal_record_id', log,
  load: (r) => ({ record: r.record, meta: r.meta }),
  row: (k, v) => ({ sql: `INSERT INTO outbound_record (internal_record_id, record, meta) VALUES ($1, $2, $3)
    ON CONFLICT (internal_record_id) DO UPDATE SET record = $2, meta = $3, updated_at = now()`, params: [k, JSON.stringify(v.record), JSON.stringify(v.meta)] }),
});

async function deliveryStore(db, log) {
  const s = await writeThroughStore(db, {
    table: 'nsr_delivery', key: 'id', log,
    load: (r) => r.doc,
    row: (k, v) => ({ sql: `INSERT INTO nsr_delivery (id, status, doc, created_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET status = $2, doc = $3, updated_at = now()`, params: [k, v.status, JSON.stringify(v), v.created_at || new Date().toISOString()] }),
  });
  // NSIPA delivery events go to the same audit log as everything else (identifiers only).
  const audit = (entry) => {
    const { action, operator, delivery_id, ...rest } = entry;
    db.audit({ actor: operator || 'system', action, target: delivery_id || null, detail: JSON.stringify(rest).slice(0, 1000), origin: 'nsr' }).catch((e) => (log || console.error)(`audit write failed: ${e.message}`));
  };
  const readAudit = async () => (await db.q("SELECT * FROM audit_log WHERE origin = 'nsr' ORDER BY id")).rows;
  return { ...s, audit, readAudit };
}

module.exports = { openDb, recordStore, deliveryStore, hashPassword, checkPassword, DEMO_USERS };
