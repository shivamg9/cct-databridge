// Every pipeline setting, in one place: type, range, default and what it does.
//   INFRA     from the environment only; read once at startup.
//   BUSINESS  stored in control.app_setting and edited by a Platform Admin; the environment gives the default.
// Not settings, by design: approval before Load, maker-checker, write-once Landing, the append-only audit log.
'use strict';
const SCHEMA = require('../../prototype/schema.js');

const FIELD_NAMES = new Set(SCHEMA.fields.map((f) => f.name));
const HIGH_FIELDS = SCHEMA.fields.filter((f) => /^High/.test(f.sensitivity)).map((f) => f.name);
const MAX_INT = 2147483647;

const int = (def, min, max) => ({ type: 'int', def, min, max: max === undefined ? MAX_INT : max });
const bool = (def) => ({ type: 'bool', def });
const choice = (def, ...values) => ({ type: 'choice', def, values });
const list = (def, allowed) => ({ type: 'list', def, allowed });
const text = (def) => ({ type: 'text', def });

// name: [spec, what it does]
const INFRA = {
  DATABRIDGE_FILE_STORE: [choice('fs', 'fs'), 'Where uploaded files are kept'],
  DATABRIDGE_FILE_STORE_PATH: [text('/data/files'), 'Folder for uploaded files'],
  DATABRIDGE_UPLOAD_MAX_BYTES: [int(209715200, 1024, 10737418240), 'Largest upload, in bytes'],
  DATABRIDGE_UPLOAD_MAX_ROWS: [int(1000000, 1), 'Most rows in one file'],
  DATABRIDGE_UPLOAD_MAX_ROW_BYTES: [int(1048576, 1024), 'Largest single row, in bytes (stops a file with a missing quote)'],
  DATABRIDGE_UPLOAD_TYPES: [list(['csv', 'xlsx'], new Set(['csv', 'xlsx'])), 'File types accepted'],
  DATABRIDGE_XLSX_MAX_UNPACKED_BYTES: [int(2147483648, 1048576, 1099511627776), 'Largest unpacked Excel content, in bytes (stops ZIP bombs)'],
  DATABRIDGE_XLSX_MAX_STRINGS_BYTES: [int(67108864, 65536), 'Largest Excel shared-text table held in memory, in bytes'],
  DATABRIDGE_WORKER_ENABLED: [bool(true), 'Run background jobs in this process'],
  DATABRIDGE_WORKER_POLL_MS: [int(2000, 50, 600000), 'How often workers look for jobs, in ms'],
  DATABRIDGE_WORKER_CONCURRENCY: [int(2, 1, 64), 'Jobs run at the same time, per process'],
  DATABRIDGE_JOB_LEASE_MS: [int(300000, 1000, 86400000), 'Time without a sign of life before another worker takes a job, in ms'],
  DATABRIDGE_JOB_MAX_ATTEMPTS: [int(3, 1, 100), 'Times a failing job is tried'],
  DATABRIDGE_TRANSFORM_CHUNK_ROWS: [int(2000, 1, 100000), 'Rows checked at a time'],
  DATABRIDGE_DB_WRITE_CHUNK_ROWS: [int(1000, 1, 100000), 'Rows written at a time'],
  DATABRIDGE_DB_POOL_MAX: [int(10, 2, 1000), 'Most database connections, per process'],
  DATABRIDGE_PURGE_INTERVAL_HOURS: [int(24, 1, 500), 'Hours between retention runs'],
  DATABRIDGE_PURGE_AT: [{ type: 'time', def: null }, 'Daily retention run at HH:MM server time; overrides the interval'],
  DATABRIDGE_UI_POLL_MS: [int(2000, 250, 600000), 'How often the batch page refreshes, in ms'],
  DATABRIDGE_PII_KEY: [{ type: 'secret', def: null, minLength: 32 }, 'Encrypts personal fields at rest (required in integration mode)'],
  DATABRIDGE_PII_FIELDS: [list(HIGH_FIELDS, FIELD_NAMES), 'Fields encrypted in staging'],
  NSR_SEND_CONCURRENCY: [int(4, 1, 256), 'Messages sent to the NSIPA Registry at the same time, per process'],
  NSR_SEND_RATE_PER_SEC: [int(0, 0, 100000), 'Most messages per second, per process (0 = no limit)'],
  NSR_COMMIT_CHECK: [choice('none', 'none', 'poll'), 'How a save in the NSIPA Registry is confirmed (method still open)'],
  NSR_COMMIT_CHECK_URL: [text(null), 'Address asked for a save, with {correlation_id} (poll only)'],
  NSR_COMMIT_CHECK_INTERVAL_MS: [int(60000, 1000, 86400000), 'Time between save checks, in ms (poll only)'],
};

// key: [spec, label]. Environment name: DATABRIDGE_<KEY>.
const BUSINESS = {
  hold_threshold_pct: [int(20, 0, 100), 'Stop a file when more than this share of its households is held (%)'],
  landing_retention_days: [int(30, 1, 36500), 'Days to keep rows as received'],
  rejects_retention_days: [int(90, 1, 36500), 'Days to keep held households'],
  staging_retention_after_reconcile_days: [int(7, 0, 36500), 'Days to keep staged households after reconciliation'],
  file_retention_days: [{ ...int(null, 1, 36500), optional: true }, 'Days to keep uploaded files (empty: same as rows as received)'],
  repeat_file_check: [bool(true), 'Stop a file that was already uploaded'],
  no_nin_match_fields: [list(['given_name', 'family_name', 'birth_date', 'lga_id'], FIELD_NAMES), 'Fields compared when a person has no NIN'],
  approver_sample_size: [int(20, 0, 1000), 'Masked rows shown to the approver'],
  push_api_mode: [choice('batch', 'batch', 'disabled'), 'Records pushed through the API: into a batch for approval, or refused'],
  api_batch_idle_minutes: [int(5, 1, 10080), 'Close a batch of pushed records after this many quiet minutes'],
  api_batch_max_rows: [int(1000, 1, 1000000), 'Close a batch of pushed records at this many rows'],
};
const envName = (key) => `DATABRIDGE_${key.toUpperCase()}`;

// One value (text from the environment, or JSON from the Settings page) to its type. Throws when it does not fit.
function parse(name, spec, v) {
  const bad = (what) => { throw new Error(`${name} must be ${what}.`); };
  if (v === undefined || v === null || v === '') return spec.def;
  switch (spec.type) {
    case 'int': {
      const n = typeof v === 'number' ? v : /^-?\d+$/.test(String(v).trim()) ? Number(v) : NaN;
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) bad(`a whole number from ${spec.min} to ${spec.max}`);
      return n;
    }
    case 'bool': {
      const s = String(v).trim().toLowerCase();
      if (s !== 'true' && s !== 'false') bad('true or false');
      return s === 'true';
    }
    case 'choice': {
      const s = String(v).trim();
      if (!spec.values.includes(s)) bad(`one of: ${spec.values.join(', ')}`);
      return s;
    }
    case 'list': {
      const items = [...new Set((Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean))];
      if (!items.length) bad('a comma-separated list with at least one entry');
      const unknown = items.filter((x) => !spec.allowed.has(x));
      if (unknown.length) throw new Error(`${name} has unknown entries: ${unknown.slice(0, 5).join(', ')}.`);
      return items;
    }
    case 'time':
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v).trim())) bad('a time as HH:MM (24-hour)');
      return String(v).trim();
    case 'secret':
      if (String(v).length < spec.minLength) bad(`at least ${spec.minLength} characters`);
      return String(v);
    default: return String(v);
  }
}

// Reads and checks every setting. Throws one Error listing every bad value, so they can be fixed together.
function settingsFromEnv(env, base) {
  env = env || {};
  const infra = {}, defaults = {}, errors = [];
  const read = (out, key, name, spec) => { try { out[key] = parse(name, spec, env[name]); } catch (e) { errors.push(e.message); } };
  for (const [name, [spec]] of Object.entries(INFRA)) read(infra, name, name, spec);
  for (const [key, [spec]] of Object.entries(BUSINESS)) read(defaults, key, envName(key), spec);
  if (base && base.mode === 'integration' && infra.DATABRIDGE_PII_KEY === null) errors.push('Integration mode needs DATABRIDGE_PII_KEY, to encrypt personal fields.');
  if (errors.length) throw new Error(errors.join('\n'));
  const warnings = [];
  if (env.DATABRIDGE_STAGING_RETENTION_DAYS) warnings.push('DATABRIDGE_STAGING_RETENTION_DAYS is no longer used. Each store has its own period: DATABRIDGE_LANDING_RETENTION_DAYS, DATABRIDGE_REJECTS_RETENTION_DAYS and DATABRIDGE_STAGING_RETENTION_AFTER_RECONCILE_DAYS.');
  return { infra, defaults, warnings };
}

// Business settings as they apply now. Read from the database each time, so every process sees a change at once.
function createSettings(db, cfg) {
  const { defaults, infra } = cfg;
  const stored = async (t) => new Map((await (t || db.q)('SELECT * FROM control.app_setting')).rows.map((r) => [r.key, r]));
  function effective(saved) {
    const out = {};
    for (const [key, [spec]] of Object.entries(BUSINESS)) {
      out[key] = defaults[key];
      // A saved value that no longer fits (the range changed in an upgrade) falls back to the default.
      if (saved.has(key)) { try { out[key] = parse(key, spec, saved.get(key).value); } catch (e) { /* default */ } }
    }
    if (out.file_retention_days === null) out.file_retention_days = out.landing_retention_days;
    return out;
  }
  const current = async (t) => effective(await stored(t));
  // changes: { key: value }; null or empty goes back to the default. All or nothing, one audit entry per change.
  async function update(changes, who) {
    const parsed = Object.entries(changes || {}).map(([key, v]) => {
      if (!Object.hasOwn(BUSINESS, key)) throw new Error(`Unknown setting: ${key}.`);
      return [key, v === null || v === '' ? null : parse(BUSINESS[key][1], BUSINESS[key][0], v)];
    });
    if (!parsed.length) throw new Error('No settings to change.');
    await db.tx(async (t) => {
      await t('LOCK TABLE control.app_setting IN SHARE ROW EXCLUSIVE MODE');
      const saved = await stored(t);
      for (const [key, v] of parsed) {
        const before = saved.has(key) ? saved.get(key).value : null;
        if (JSON.stringify(before) === JSON.stringify(v)) continue;
        if (v === null) await t('DELETE FROM control.app_setting WHERE key = $1', [key]);
        else await t('INSERT INTO control.app_setting (key, value, updated_by) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()', [key, JSON.stringify(v), who.actor]);
        const show = (x) => (x === null ? `default (${defaults[key] === null ? 'empty' : defaults[key]})` : String(x));
        await db.audit({ ...who, action: 'SETTING_CHANGED', target: key, detail: `${show(before)} -> ${show(v)}` }, t);
      }
    });
  }
  // For the Settings page. Never a secret's value, only whether it is set.
  async function describe(nsr) {
    const saved = await stored(), now = effective(saved);
    const iso = (x) => (x ? new Date(x).toISOString() : null);
    return {
      business: Object.entries(BUSINESS).map(([key, [spec, label]]) => {
        const s = saved.get(key);
        return { key, label, type: spec.type, value: s || !spec.optional ? now[key] : null, default: defaults[key], overridden: !!s, optional: !!spec.optional,
          ...(spec.type === 'int' ? { min: spec.min, max: spec.max } : {}), ...(spec.values ? { values: spec.values } : {}), updated_by: s ? s.updated_by : null, updated_at: iso(s && s.updated_at) };
      }),
      server: Object.entries(INFRA).map(([key, [spec, label]]) => ({ key, label, type: spec.type, value: spec.type === 'secret' ? (infra[key] ? 'Set' : 'Not set') : infra[key] })),
      nsr: nsr || null,
    };
  }
  return { infra, current, update, describe };
}

// Time until the next retention run. now: a Date.
function purgeDelayMs(infra, now) {
  if (!infra.DATABRIDGE_PURGE_AT) return infra.DATABRIDGE_PURGE_INTERVAL_HOURS * 3600000;
  const [h, m] = infra.DATABRIDGE_PURGE_AT.split(':').map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at - now;
}

module.exports = { INFRA, BUSINESS, envName, parse, settingsFromEnv, createSettings, purgeDelayMs };
