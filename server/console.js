// Console API (/api/v1/console/...): sign-in, configuration, import batches and the audit log, stored in
// PostgreSQL. Every route needs a session from /login, and every change is checked against the same role
// permissions the console shows (engine ROLES). Configuration changes run through the engine's own
// validation on the server before they are saved, so the browser cannot skip a rule.
'use strict';
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline: streamPipeline } = require('node:stream/promises');
const SCHEMA = require('../prototype/schema.js');
const DB = require('../prototype/engine.js');
const { checkPassword } = require('./db.js');
const { transition, TransitionError } = require('./etl/statuses.js');
const { EtlError } = require('./etl/errors.js');
const { NsrError } = require('./integrations/nsr/delivery-service.js');
const { describeConfig } = require('./integrations/nsr/config.js');

const SESSION_IDLE_MS = 8 * 3600 * 1000;
const MAX_ROWS = 50000;
const REJECT_ROUTES = ['WRONG_FILE', 'BAD_VALUES', 'SUSPICIOUS_UPDATES'];
// Engine operations the console may ask the server to apply, and the permission each needs.
const CONFIG_OPS = { addSource: 'source.edit', updateSource: 'source.edit', setSourceEnabled: 'source.toggle', removeSource: 'source.edit', publishMapping: 'mapping.edit', updateDestination: 'destination.edit' };
const ACTION = /^[A-Z][A-Z0-9_]{2,40}$/;

class ConsoleError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const can = (role, perm) => !!(DB.ROLES[role] && DB.ROLES[role].perms.includes(perm));
const iso = (t) => (t ? new Date(t).toISOString() : null);

function createConsole({ db, log, settings, nsrCfg, pipeline }) {
  const sessions = new Map();     // token -> { email, name, role, seen }
  const failures = new Map();     // email -> { n, until }: 5 wrong passwords lock the account for 5 minutes

  function session(req) {
    const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
    const s = m && sessions.get(m[1]);
    if (!s || Date.now() - s.seen > SESSION_IDLE_MS) { if (m) sessions.delete(m[1]); throw new ConsoleError(401, 'SESSION_REQUIRED', 'Sign in again.'); }
    s.seen = Date.now();
    return s;
  }
  function need(s, perm) {
    if (can(s.role, perm)) return;
    db.audit({ actor: s.email, role: s.role, action: 'AUTHZ_DENIED', target: perm, outcome: 'DENIED', detail: `Missing permission ${perm}` }).catch(() => {});
    throw new ConsoleError(403, 'FORBIDDEN', `Your role cannot do this (${perm}).`);
  }

  // ---- sign-in -----------------------------------------------------------------------------
  async function login(b) {
    const email = String((b && b.email) || '').trim().toLowerCase();
    const f = failures.get(email);
    if (f && f.until > Date.now()) throw new ConsoleError(429, 'LOCKED', 'Too many attempts. Try again in a few minutes.');
    const u = await db.findUser(email);
    if (!u || !u.active || !checkPassword(String((b && b.password) || ''), u.password_hash)) {
      const n = (f && !f.until ? f.n : 0) + 1; // an expired lock starts the count again
      failures.set(email, { n, until: n >= 5 ? Date.now() + 300000 : 0 });
      await db.audit({ actor: email || 'unknown', action: 'LOGIN_FAILED', outcome: 'DENIED', origin: 'server' });
      throw new ConsoleError(401, 'INVALID_LOGIN', 'Incorrect email or password.');
    }
    failures.delete(email);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { email: u.email, name: u.name, role: u.role, seen: Date.now() });
    await db.audit({ actor: u.email, role: u.role, action: 'LOGIN', origin: 'server' });
    return { token, user: { email: u.email, name: u.name, role: u.role } };
  }

  // ---- configuration ------------------------------------------------------------------------
  // Loads the saved configuration into a server-side engine, applies one operation with the user's role
  // (the engine validates and checks permission), then saves what changed and the engine's audit entries.
  async function configOp(s, b) {
    const op = b && b.op;
    if (!Object.hasOwn(CONFIG_OPS, op) || !Array.isArray(b.args) || b.args.length > 3) throw new ConsoleError(400, 'INVALID_REQUEST', 'Unknown configuration change.');
    need(s, CONFIG_OPS[op]);
    const cfg = await db.loadConfig();
    const e = DB.createEngine(SCHEMA, { replica: false, now: Date.now() });
    Object.assign(e.state, { sources: cfg.sources, destinations: cfg.destinations, user: s.email, role: s.role, audit: [] });
    for (const m of Object.values(cfg.mappings)) e.state.mappings[m.sourceId] = m;
    const args = b.args;
    if (op === 'updateDestination') args[1] = Object.fromEntries(Object.entries(args[1] || {}).filter(([k]) => ['enabled', 'retry'].includes(k)));
    try { e[op](...args); } catch (err) {
      for (const a of e.state.audit) await db.audit({ ...a, actor: s.email, role: s.role });
      throw new ConsoleError(/permission/.test(err.message) ? 403 : 422, 'INVALID_CHANGE', err.message);
    }
    await db.tx(async (t) => {
      if (op === 'updateDestination') await db.upsertDestination(t, e.state.destinations.find((d) => d.id === args[0]), s.email);
      else if (op === 'publishMapping') {
        const m = e.state.mappings[args[0]];
        await t('INSERT INTO mapping_version (source_id, version, rows, transform_version, note, published_by) VALUES ($1, $2, $3, $4, $5, $6)', [m.sourceId, m.version, JSON.stringify(m.rows), m.transformVersion, String(args[2] || 'Updated mapping').slice(0, 300), s.email]);
      } else {
        const id = op === 'addSource' ? args[0].id : args[0];
        await db.upsertSource(t, e.getSource(id), s.email);
        if (op === 'addSource') { const m = e.state.mappings[id]; await t('INSERT INTO mapping_version (source_id, version, rows, transform_version, note, published_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING', [id, m.version, JSON.stringify(m.rows), m.transformVersion, 'Initial mapping', s.email]); }
      }
      for (const a of e.state.audit) await db.audit({ ...a, actor: s.email, role: s.role }, t);
    });
    return db.loadConfig();
  }

  // ---- batches --------------------------------------------------------------------------------
  const meta = (r) => ({
    id: r.id, source_id: r.source_id, source_name: r.source_name, mode: r.mode, file_meta: r.file_meta, mapping_version: r.mapping_version,
    validation_ref: r.validation_ref, sim: r.sim || {}, status: r.status,
    counts: { received: r.rows_uploaded, passed: r.rows_passed, issues: r.rows_with_issues, excluded: r.rows_excluded },
    submitted_by: r.submitted_by, submitted_at: iso(r.submitted_at), decided_by: r.decided_by, decided_at: iso(r.decided_at), decision_reason: r.decision_reason || '',
    rule_version: r.rule_version, batch_hash: r.batch_hash, reject_route: r.reject_route, stop_reason: r.stop_reason, report: r.report, parent_batch_id: r.parent_batch_id, origin: r.origin, stage_counts: r.stage_counts, purged: r.purged,
    transfer_ref: r.transfer_ref, transferred_by: r.transferred_by, transferred_at: iso(r.transferred_at), transfer_result: r.transfer_result,
  });
  const actor = (s) => ({ actor: s.email, role: s.role, origin: 'console' });
  async function batchRow(t, id, lock) {
    const { rows } = await t(`SELECT * FROM import_batch WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
    if (!rows[0]) throw new ConsoleError(404, 'NOT_FOUND', 'Batch not found.');
    return rows[0];
  }
  async function currentMapping(t, sourceId) {
    const { rows } = await t('SELECT max(version) AS v FROM mapping_version WHERE source_id = $1', [sourceId]);
    return rows[0].v;
  }

  // Rows the caller has already read from a file. Only the values as received count: the server checks them itself,
  // and a status or a mapped value in the request is ignored.
  async function submit(s, b) {
    need(s, 'run.start');
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length || rows.length > MAX_ROWS) throw new ConsoleError(400, 'INVALID_REQUEST', `A batch has 1 to ${MAX_ROWS} rows. Upload larger files.`);
    if (!['IMPORT', 'API'].includes(b.mode)) throw new ConsoleError(400, 'INVALID_REQUEST', 'Unknown method.');
    return meta(await batchRow(db.q, await pipeline.extract.submitRows(b, actor(s))));
  }

  // A file as multipart/form-data, or a pull from an API source. Both return the new batch at once.
  async function upload(s, req, q) {
    need(s, 'run.start');
    return meta(await batchRow(db.q, await pipeline.extract.receiveUpload(req, q, actor(s))));
  }
  async function pull(s, b) {
    need(s, 'run.start');
    return meta(await batchRow(db.q, await pipeline.extract.pullSource(String(b.source_id || ''), b.sim, actor(s))));
  }

  async function detail(s, id) {
    seeBatches(s);
    const row = await batchRow(db.q, id), b = meta(row);
    const [view, load, map, hist] = await Promise.all([
      pipeline.review.view(row),
      pipeline.loader.view(row),
      db.q('SELECT rows FROM mapping_version WHERE source_id = $1 AND version = $2', [b.source_id, b.mapping_version]),
      db.listAudit({ target: id }),
    ]);
    return { ...b, ...view, load, mapping_rows: map.rows[0] ? map.rows[0].rows : [], history: hist };
  }

  // Approve or reject (RETURN is the earlier name for a rejection with bad values). Maker-checker and the state
  // are checked inside one transaction.
  async function decide(s, id, b) {
    need(s, 'batch.approve');
    const decision = b && b.decision;
    const reason = String((b && b.reason) || '').trim().slice(0, 500);
    if (!['APPROVE', 'REJECT', 'RETURN'].includes(decision)) throw new ConsoleError(400, 'INVALID_REQUEST', 'Decision is APPROVE or REJECT.');
    const route = decision === 'APPROVE' ? null : (b.route || (decision === 'RETURN' ? 'BAD_VALUES' : null));
    if (decision !== 'APPROVE' && !REJECT_ROUTES.includes(route)) throw new ConsoleError(400, 'INVALID_REQUEST', `Route is one of ${REJECT_ROUTES.join(', ')}.`);
    if (decision !== 'APPROVE' && !reason) throw new ConsoleError(422, 'REASON_REQUIRED', 'Enter the reason for returning this batch.');
    return db.tx(async (t) => {
      const r = await batchRow(t, id, true);
      if (r.status !== 'PENDING_APPROVAL') throw new ConsoleError(409, 'ALREADY_DECIDED', 'This batch has already been decided.');
      if (r.submitted_by === s.email) {
        await db.audit({ actor: s.email, role: s.role, action: 'BATCH_APPROVAL_DENIED', target: id, outcome: 'DENIED', detail: 'The person who sent a batch cannot approve it' });
        throw new ConsoleError(403, 'SAME_PERSON', 'You sent this batch. Another person must approve it.');
      }
      const why = route ? null : await pipeline.review.blocker(t, r);
      if (why) {
        await db.audit({ ...actor(s), action: 'BATCH_APPROVAL_DENIED', target: id, outcome: 'DENIED', detail: why.message });
        throw why;
      }
      const done = await transition(db, t, id, route ? 'REJECTED' : 'APPROVED', actor(s), { set: { decision_reason: reason || null, reject_route: route }, detail: reason });
      if (!route) await pipeline.loader.approved(t, id); // Load starts by itself
      return meta(done);
    }).then((m) => { pipeline.jobs.kick(); return m; });
  }

  // Held as suspicious: the source has confirmed the updates, so the batch goes back to the approver.
  async function confirmUpdates(s, id, b) {
    need(s, 'run.start');
    const note = String((b && b.note) || '').trim().slice(0, 500);
    if (!note) throw new ConsoleError(422, 'REASON_REQUIRED', 'Enter who confirmed the updates at the source, and when.');
    return db.tx(async (t) => meta(await transition(db, t, id, 'PENDING_APPROVAL', actor(s), { detail: `The source confirmed the updates: ${note}` })));
  }
  async function resolveDuplicate(s, id, b) {
    need(s, 'batch.approve');
    await pipeline.review.resolve(id, b && b.row_no, b && b.resolution, actor(s));
    return detail(s, id);
  }
  // Staged rows page by page. Masked, unless a role with payload.view gives a reason; that is audited first.
  async function stagedRows(s, id, q) {
    if (!['run.start', 'batch.approve'].some((p) => can(s.role, p))) need(s, 'batch.approve');
    await batchRow(db.q, id);
    const full = q.view === 'full';
    if (full) {
      need(s, 'payload.view');
      const reason = String(q.reason || '').trim().slice(0, 300);
      if (!reason) throw new ConsoleError(422, 'REASON_REQUIRED', 'Enter the reason for opening unmasked rows.');
      await db.audit({ ...actor(s), action: 'RAW_PAYLOAD_VIEWED', target: id, detail: `Staged rows, page ${Number(q.page) || 1}: ${reason}` });
    }
    return pipeline.review.rows(id, q, full);
  }
  // Held households as received, for the operator who corrects them at the source. Audited.
  async function rejects(s, id) {
    need(s, 'run.start');
    const b = await batchRow(db.q, id);
    if (b.purged.rejects) throw new ConsoleError(410, 'REMOVED', `The held households were removed on ${b.purged.rejects.slice(0, 10)}, after the retention period.`);
    await db.audit({ ...actor(s), action: 'REJECTS_DOWNLOADED', target: id, detail: 'Held households, as received' });
    return { download: pipeline.review.rejectsCsv(b), name: `${id}-rejects.csv` };
  }

  // Households the re-check before Load took out: the approver sends or rejects each one.
  async function review(s, id, b) {
    need(s, 'batch.approve');
    await pipeline.loader.review(id, b && b.decisions, b && b.reason, actor(s));
    return detail(s, id);
  }
  // A message that failed or is uncertain, for the signed-in operator. The same rules as /api/v1/nsr/deliveries.
  async function delivery(s, id, deliveryId, b, action) {
    need(s, 'nsr.submit');
    const d = await pipeline.loader.detail(deliveryId);
    if (d.batch_id !== id) throw new ConsoleError(404, 'NOT_FOUND', 'No such delivery in this batch.');
    await pipeline.loader[action](deliveryId, b, s.email);
    return detail(s, id);
  }
  // Load starts by itself after an approval. With NSR_WEBHOOK_AUTO_SEND=false an operator starts it here.
  async function transfer(s, id) {
    need(s, 'run.start');
    await batchRow(db.q, id);
    await pipeline.loader.transferNow(id, actor(s));
    return meta(await batchRow(db.q, id));
  }
  // Earlier consoles reported the result of their own transfer. Load knows it, so this changes nothing.
  const unchanged = async (s, id) => { need(s, 'run.start'); return meta(await batchRow(db.q, id)); };

  // ---- settings ---------------------------------------------------------------------------------
  async function readSettings(s) { need(s, 'settings.edit'); return settings.describe(describeConfig(nsrCfg)); }
  async function saveSettings(s, b) {
    need(s, 'settings.edit');
    const changes = b && b.changes;
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new ConsoleError(400, 'INVALID_REQUEST', 'Send { "changes": { setting: value } }.');
    try { await settings.update(changes, actor(s)); } catch (e) { if (e.code) throw e; throw new ConsoleError(422, 'INVALID_SETTING', e.message); } // e.code: a database error
    return readSettings(s);
  }

  // ---- lists for the console --------------------------------------------------------------------------
  const CAN_SEE = ['run.start', 'batch.approve', 'report.download'];
  const seeBatches = (s) => { if (!CAN_SEE.some((p) => can(s.role, p))) need(s, 'batch.approve'); };
  // Batches that wait for a person: returned for correction and not corrected yet, households to decide, messages
  // to settle, or counts that do not add up.
  const ATTENTION = `(b.status = 'RETURNED_FOR_REVIEW' OR b.report->>'balanced' = 'false'
    OR (b.status = 'REJECTED' AND NOT EXISTS (SELECT 1 FROM control.import_batch c WHERE c.parent_batch_id = b.id))
    OR (b.status = 'LOADING' AND EXISTS (SELECT 1 FROM control.nsr_delivery d WHERE d.batch_id = b.id AND d.status IN ('DELIVERY_FAILED', 'CONFIRMATION_PENDING'))))`;
  async function listBatches(s, q) {
    seeBatches(s);
    const size = Math.min(200, Math.max(1, Math.floor(Number(q.page_size)) || 50)), page = Math.max(1, Math.floor(Number(q.page)) || 1);
    const where = `($1::text IS NULL OR b.status = $1)${q.view === 'attention' ? ` AND ${ATTENTION}` : ''}`;
    const [total, rows] = await Promise.all([
      db.q(`SELECT count(*)::int AS n FROM control.import_batch b WHERE ${where}`, [q.status || null]),
      db.q(`SELECT * FROM control.import_batch b WHERE ${where} ORDER BY submitted_at DESC, id DESC LIMIT $2 OFFSET $3`, [q.status || null, size, (page - 1) * size]),
    ]);
    return { items: rows.rows.map(meta), total: total.rows[0].n, page, page_size: size };
  }
  async function summary(s) {
    seeBatches(s);
    const [b, l, d] = await Promise.all([
      db.q(`SELECT count(*)::int AS batches, COALESCE(sum(rows_uploaded), 0)::int AS received, (count(*) FILTER (WHERE b.status = 'PENDING_APPROVAL'))::int AS awaiting_approval, (count(*) FILTER (WHERE ${ATTENTION}))::int AS attention FROM control.import_batch b`),
      db.q('SELECT count(*)::int AS n FROM loaded.record'),
      db.q('SELECT count(*)::int AS n FROM control.nsr_delivery'),
    ]);
    return { ...b.rows[0], transferred: l.rows[0].n, deliveries: d.rows[0].n };
  }
  // Send history, for the signed-in person.
  async function deliveries(s, q) { need(s, 'nsr.preview'); return pipeline.loader.list(q); }

  async function bootstrap(s) {
    const [config, batches, audit] = await Promise.all([
      db.loadConfig(),
      db.q('SELECT * FROM import_batch ORDER BY submitted_at DESC LIMIT 500'),
      can(s.role, 'audit.view') ? db.listAudit({ limit: 500 }) : [],
    ]);
    return { user: { email: s.email, name: s.name, role: s.role }, ...config, batches: batches.rows.map(meta), audit,
      ui: { poll_ms: settings.infra.DATABRIDGE_UI_POLL_MS, upload_max_bytes: settings.infra.DATABRIDGE_UPLOAD_MAX_BYTES, upload_types: settings.infra.DATABRIDGE_UPLOAD_TYPES } };
  }

  // Audit entries the console makes itself (validation runs, reports, transfers). The actor is the session's.
  async function addAudit(s, b) {
    const list = Array.isArray(b && b.entries) ? b.entries.slice(0, 100) : [];
    for (const e of list) {
      if (!ACTION.test(e.action || '')) continue;
      await db.audit({ actor: s.email, role: s.role, action: e.action, target: String(e.target || '').slice(0, 200), outcome: ['SUCCESS', 'DENIED', 'FAILED', 'FAILURE', 'BLOCKED'].includes(e.outcome) ? e.outcome : 'SUCCESS', detail: String(e.detail || '').slice(0, 1000), traceId: e.traceId });
    }
    return { recorded: list.length };
  }

  // [method, path, needs a session?, handler(session, body, params, query)]
  const ROUTES = [
    ['POST', /^\/login$/, false, (s, b) => login(b)],
    ['POST', /^\/logout$/, true, (s, b, p, q, req) => { sessions.delete((req.headers.authorization || '').slice(7)); return db.audit({ actor: s.email, role: s.role, action: 'LOGOUT', origin: 'server' }).then(() => ({ ok: true })); }],
    ['GET', /^\/bootstrap$/, true, (s) => bootstrap(s)],
    ['POST', /^\/config$/, true, (s, b) => configOp(s, b)],
    ['GET', /^\/settings$/, true, (s) => readSettings(s)],
    ['PUT', /^\/settings$/, true, (s, b) => saveSettings(s, b)],
    ['POST', /^\/audit$/, true, (s, b) => addAudit(s, b)],
    ['GET', /^\/audit$/, true, (s, b, p, q) => { need(s, 'audit.view'); return db.listAudit({ limit: Math.min(2000, Number(q.limit) || 500) }); }],
    ['POST', /^\/uploads$/, true, (s, b, p, q, req) => upload(s, req, q), 'raw'],
    ['POST', /^\/pulls$/, true, (s, b) => pull(s, b)],
    ['POST', /^\/batches$/, true, (s, b) => submit(s, b)],
    ['GET', /^\/batches$/, true, (s, b, p, q) => listBatches(s, q)],
    ['GET', /^\/summary$/, true, (s) => summary(s)],
    ['GET', /^\/deliveries$/, true, (s, b, p, q) => deliveries(s, q)],
    ['GET', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})$/, true, (s, b, p) => detail(s, p[0])],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/decision$/, true, (s, b, p) => decide(s, p[0], b)],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/confirm$/, true, (s, b, p) => confirmUpdates(s, p[0], b)],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/duplicates$/, true, (s, b, p) => resolveDuplicate(s, p[0], b)],
    ['GET', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/rows$/, true, (s, b, p, q) => stagedRows(s, p[0], q)],
    ['GET', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/rejects$/, true, (s, b, p) => rejects(s, p[0])],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/transfer$/, true, (s, b, p) => transfer(s, p[0])],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/result$/, true, (s, b, p) => unchanged(s, p[0])],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/review$/, true, (s, b, p) => review(s, p[0], b)],
    ['POST', /^\/batches\/(BAT-[0-9]{8}-[0-9]{4,10})\/deliveries\/([A-Za-z0-9-]{1,80})\/(retry|reconcile)$/, true, (s, b, p) => delivery(s, p[0], p[1], b, p[2])],
  ];

  async function sendFile(res, { download, name }) {
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    await streamPipeline(Readable.from(download), res);
  }

  // send(res, status, body) and fail(res, status, code, message) come from api.js; readJson(req, res, done, limit).
  function handle(req, res, url, { send, fail, readJson }) {
    const sub = url.pathname.slice('/api/v1/console'.length);
    const route = ROUTES.find(([m, re]) => m === req.method && re.test(sub));
    if (!route) return fail(res, ROUTES.some(([, re]) => re.test(sub)) ? 405 : 404, 'NOT_FOUND', 'No such endpoint');
    const [, re, auth, fn, body] = route;
    const go = (body) => {
      Promise.resolve().then(() => {
        const s = auth ? session(req) : null;
        return fn(s, body, sub.match(re).slice(1), Object.fromEntries(url.searchParams), req);
      }).then((out) => (out && out.download ? sendFile(res, out) : send(res, 200, out))).catch((e) => {
        if (res.headersSent) { (log || console.error)(`${res.traceId} download stopped: ${e.message}`); return res.destroy(); } // a broken file, never a short one that looks complete
        if (e instanceof ConsoleError || e instanceof TransitionError || e instanceof EtlError || e instanceof NsrError) { req.resume(); return fail(res, e.status, e.code, e.message); }
        (log || console.error)(`${res.traceId} console error: ${e.stack || e.message}`);
        return fail(res, 500, 'INTERNAL_ERROR', 'Unexpected error; quote the trace ID when reporting it');
      });
    };
    if (req.method === 'GET' || body === 'raw') return go({}); // raw: the handler reads the request itself
    return readJson(req, res, go, 16 * 1024 * 1024);
  }

  return { handle, sessions };
}

module.exports = { createConsole, ConsoleError, CONFIG_OPS };
