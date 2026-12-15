// Minimal REST API for OpenG2P integration. Node built-ins only, no install.
//
//   POST /api/v1/records   push one record (create or update by internal_record_id)
//   GET  /api/v1/records   pull records, paged, masked unless full access is granted
//   GET  /api/v1/health    liveness check
//   /api/v1/nsr/...        outbound OpenG2P NSR webhook: households, preview, submit, deliveries
//                          (see server/integrations/nsr/ and docs/api/nsr-webhook-integration.md)
//   /api/v1/console/...    console sign-in, configuration, import batches and audit log (needs DATABASE_URL;
//                          see server/console.js and server/db/migrations/)
//
// Run:  node server/api.js [--seed-demo]
// Env:  DATABRIDGE_MODE              demo (default: synthetic records only) | integration
//       PORT (8080), HOST (127.0.0.1)
//       DATABRIDGE_API_KEY           standard key: push, and masked pull (required in integration mode)
//       DATABRIDGE_FULL_ACCESS_KEY   optional second key: unmasked pull, with an X-Access-Purpose header
//       DATABRIDGE_UNMASKED_PULL     true | false (default). Demo mode only: the standard key pulls
//                                    stored (synthetic) values unmasked. Refused in integration mode.
//       DATABRIDGE_DATA_FILE         default server/data/<mode>-records.json
//       DATABRIDGE_ACCESS_LOG        default <data file>.access-log.jsonl (one line per unmasked pull)
//       DATABRIDGE_NSR_SUBMIT_KEY    key for NSR submit, retry and reconcile (operators only)
//       NSR_WEBHOOK_*                NSR webhook settings; off unless NSR_WEBHOOK_ENABLED=true (see nsr/config.js)
//       DATABASE_URL                 PostgreSQL. When set, records, deliveries, configuration, batches, users and
//                                    the audit log are stored there (the JSON files are not used)
//       Pipeline settings (DATABRIDGE_UPLOAD_*, DATABRIDGE_WORKER_*, NSR_SEND_*, retention, ...): .env.example lists
//                                    every one with its default; they are defined in server/etl/settings.js
'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { pushRecord, pullRecords, pullQuery, createStore, seedFromIngestion } = require('./records.js');
const { nsrConfigFromEnv } = require('./integrations/nsr/config.js');
const { createDeliveryStore } = require('./integrations/nsr/delivery-store.js');
const { createNsrService, NsrError } = require('./integrations/nsr/delivery-service.js');
const { createConsole } = require('./console.js');
const { settingsFromEnv, createSettings, purgeDelayMs } = require('./etl/settings.js');
const { commitCheckError } = require('./integrations/nsr/commit-check.js');
const { createPipeline } = require('./etl/pipeline.js');
const { EtlError } = require('./etl/errors.js');

const MAX_BODY = 64 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const MODES = ['demo', 'integration'];
const OPERATOR_ID = /^[A-Za-z0-9._@ -]{3,64}$/;
const UNMASKED_DEMO_ONLY ='DATABRIDGE_UNMASKED_PULL is for demo mode only; in integration mode unmasked pull needs DATABRIDGE_FULL_ACCESS_KEY and X-Access-Purpose.';

// Reads settings from the environment and refuses unsafe combinations.
function configFromEnv(env, argv) {
  env = env || {}; argv = argv || [];
  const mode = env.DATABRIDGE_MODE || 'demo';
  if (!MODES.includes(mode)) throw new Error(`DATABRIDGE_MODE must be one of ${MODES.join(', ')}`);
  const host = env.HOST || '127.0.0.1';
  const apiKey = env.DATABRIDGE_API_KEY || null;
  const fullAccessKey = env.DATABRIDGE_FULL_ACCESS_KEY || null;
  const seedDemo = argv.includes('--seed-demo');
  if (mode === 'integration' && !apiKey) throw new Error('Integration mode needs DATABRIDGE_API_KEY.');
  if (!apiKey && !LOOPBACK.has(host)) throw new Error('Refusing to listen on a non-local address without DATABRIDGE_API_KEY.');
  if (fullAccessKey && !apiKey) throw new Error('DATABRIDGE_FULL_ACCESS_KEY needs DATABRIDGE_API_KEY as well.');
  if (fullAccessKey && fullAccessKey === apiKey) throw new Error('DATABRIDGE_FULL_ACCESS_KEY must differ from DATABRIDGE_API_KEY.');
  if (mode === 'integration' && seedDemo) throw new Error('--seed-demo is for demo mode only; it would mix synthetic records into the integration store.');
  const unmaskedRaw = String(env.DATABRIDGE_UNMASKED_PULL || 'false').trim().toLowerCase();
  if (!['true', 'false'].includes(unmaskedRaw)) throw new Error('DATABRIDGE_UNMASKED_PULL must be true or false.');
  const unmaskedPull = unmaskedRaw === 'true';
  if (unmaskedPull && mode !== 'demo') throw new Error(UNMASKED_DEMO_ONLY);
  const dataFile = env.DATABRIDGE_DATA_FILE || path.join(__dirname, 'data', `${mode}-records.json`);
  const nsr = nsrConfigFromEnv(env, { mode, apiKey, fullAccessKey });
  // Delivery state sits next to the record store, so it lives on the same volume.
  const nsrDeliveryFile = env.NSR_WEBHOOK_DELIVERY_FILE || path.join(path.dirname(dataFile), `${mode}-nsr-deliveries.json`);
  const etl = settingsFromEnv(env, { mode });
  if (nsr.enabled && !env.DATABASE_URL) throw new Error('NSR_WEBHOOK_ENABLED=true needs DATABASE_URL: only households of an approved batch may be sent, and batches live in the database.');
  const bad = commitCheckError(etl.infra, nsr);
  if (bad) throw new Error(bad);
  if (etl.infra.DATABRIDGE_JOB_LEASE_MS <= nsr.timeoutMs) throw new Error('DATABRIDGE_JOB_LEASE_MS must be longer than NSR_WEBHOOK_TIMEOUT_MS, or a slow answer would look like a crash.');
  return { mode, host, port: Number(env.PORT || 8080), apiKey, fullAccessKey, unmaskedPull, seedDemo, dataFile, accessLog: env.DATABRIDGE_ACCESS_LOG || `${dataFile}.access-log.jsonl`, nsr, nsrDeliveryFile, databaseUrl: env.DATABASE_URL || null, etl };
}

function createServer(opts) {
  opts = opts || {};
  const mode = opts.mode || 'demo';
  const store = opts.pipeline ? createStore(null) : opts.store || createStore(opts.dataFile);
  if (mode === 'demo' && Object.values(store.items).some((it) => it.record.synthetic === false)) {
    throw new Error('This store holds real records (synthetic = false). Start in integration mode, or point DATABRIDGE_DATA_FILE at a demo store.');
  }
  const apiKey = opts.apiKey || null;
  const fullAccessKey = opts.fullAccessKey || null;
  // Demo stores hold synthetic records only (checked above), so this never reveals real data.
  const unmaskedPull = opts.unmaskedPull === true;
  if (unmaskedPull && mode !== 'demo') throw new Error(UNMASKED_DEMO_ONLY);
  // NSR webhook: disabled unless configured. Nothing is sent at startup; the timer only resends due
  // retries of deliveries an operator already submitted.
  const nsrCfg = opts.nsr || nsrConfigFromEnv({}, { mode, apiKey, fullAccessKey });
  const nsrSubmitKey = nsrCfg.submitKey || null;
  // With a database every send starts from an approved batch (server/etl/load.js) and nothing is kept in memory.
  const pipeline = opts.pipeline || null;
  const deliveries = pipeline ? null : createDeliveryStore(opts.nsrDeliveryFile, opts.nsrDeliveryFile ? `${opts.nsrDeliveryFile}.audit.jsonl` : null);
  const nsr = pipeline ? pipeline.loader : createNsrService({ cfg: nsrCfg, records: store, deliveries, log: opts.log, now: opts.now, send: opts.nsrSend, approved: opts.approved });
  // Console API: only with a database. Without one the console works in the browser alone (nothing is saved).
  const consoleApi = opts.db ? createConsole({ db: opts.db, log: opts.log, settings: opts.settings, nsrCfg, pipeline: opts.pipeline }) : null;

  function send(res, status, body, headers) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Trace-Id': res.traceId, ...(headers || {}) });
    res.end(JSON.stringify(body));
  }
  const fail = (res, status, code, message, details) => send(res, status, { error: { code, message, details: details || [], traceId: res.traceId } });

  const same = (got, want) => {
    const a = Buffer.from(String(got || '')), b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  // 'full' | 'operator' | 'standard' | null. With no key configured (local demo) every caller is 'standard'.
  // 'operator' (DATABRIDGE_NSR_SUBMIT_KEY) may also submit to NSR; elsewhere it counts as 'standard'.
  function access(req) {
    if (!apiKey) return 'standard';
    const got = req.headers['x-api-key'];
    if (fullAccessKey && same(got, fullAccessKey)) return 'full';
    if (nsrSubmitKey && same(got, nsrSubmitKey)) return 'operator';
    return same(got, apiKey) ? 'standard' : null;
  }

  // Masked unless demo unmasked pull is on, or the full-access key states a purpose (which is logged).
  // Returns { view, purpose }, or null after sending the error.
  function viewFor(req, res, level) {
    if (level !== 'full') return { view: unmaskedPull ? 'full' : 'masked', purpose: null };
    const purpose = String(req.headers['x-access-purpose'] || '').trim().slice(0, 200);
    if (purpose.length < 10) { fail(res, 400, 'PURPOSE_REQUIRED', 'Unmasked pull needs an X-Access-Purpose header (at least 10 characters)'); return null; }
    return { view: 'full', purpose };
  }
  function logAccess(res, purpose, query, ids) {
    if (!purpose || !opts.accessLog) return;
    // Who saw unmasked data, when and why. Record IDs only, never values.
    const line = { at: new Date().toISOString(), traceId: res.traceId, purpose, query, count: ids.length, ids };
    fs.mkdirSync(path.dirname(opts.accessLog), { recursive: true });
    fs.appendFileSync(opts.accessLog, JSON.stringify(line) + '\n');
  }

  // limit: the console sends a whole batch at once; everything else keeps the 64 KB limit.
  function readJson(req, res, done, limit) {
    const max = limit || MAX_BODY;
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
    let size = 0, tooBig = false;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return fail(res, 413, 'PAYLOAD_TOO_LARGE', limit ? `Body is larger than ${Math.round(max / 1048576)} MB` : `Body is larger than ${MAX_BODY / 1024} KB; send one record per request`);
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return fail(res, 400, 'INVALID_JSON', 'Body is not valid JSON'); }
      done(body);
    });
  }

  // Push and pull are kept as separate handlers.
  function handlePush(req, res, level) {
    const answer = (out) => {
      if (!out.ok) {
        const shape = out.errors.some((e) => e.code === 'INVALID_BODY' || e.code === 'UNKNOWN_FIELD');
        return fail(res, shape ? 400 : 422, shape ? 'INVALID_REQUEST' : 'VALIDATION_FAILED', 'Record rejected; nothing was stored', out.errors);
      }
      const { ok, ...result } = out;
      return send(res, out.status === 'CREATED' ? 201 : 200, result);
    };
    readJson(req, res, (body) => {
      // With a database, a pushed record joins a batch that needs approval like any other.
      if (!opts.pipeline) return answer(pushRecord(store, body, { mode }));
      return opts.pipeline.extract.push(body, level).then(answer).catch((e) => {
        if (e instanceof EtlError) return fail(res, e.status, e.code, e.message);
        console.error(res.traceId, e);
        return fail(res, 500, 'INTERNAL_ERROR', 'Unexpected error; quote the trace ID when reporting it');
      });
    });
  }

  function handlePull(req, res, url, level) {
    // The full-access key keeps its purpose check and access log even when demo unmasked pull is on.
    const v = viewFor(req, res, level);
    if (!v) return;
    const query = Object.fromEntries(url.searchParams);
    const answer = (out) => {
      if (!out.ok) return fail(res, 400, 'INVALID_QUERY', 'Invalid query parameters', out.errors);
      logAccess(res, v.purpose, url.search, out.items.map((i) => i.record.internal_record_id));
      const { ok, ...result } = out;
      return send(res, 200, result);
    };
    if (!opts.pipeline) return answer(pullRecords(store, query, { view: v.view }));
    // With a database: approved and loaded records only.
    const q = pullQuery(query);
    if (q.errors.length) return answer({ ok: false, errors: q.errors });
    return opts.pipeline.loader.records(q, v.view).then(answer).catch((e) => { console.error(res.traceId, e); return fail(res, 500, 'INTERNAL_ERROR', 'Unexpected error; quote the trace ID when reporting it'); });
  }

  // ---- NSR webhook routes. Reads need the API key; submit, retry and reconcile need the NSR submit key. ----
  const submitWith = (single) => (ctx) => ctx.body((b) => nsr.submit(b, { single, operator: ctx.operator, idempotencyKey: ctx.idempotencyKey }).then((r) => ctx.ok(r.status, r.delivery)));
  const NSR_ROUTES = [
    ['GET', /^\/api\/v1\/nsr\/config$/, 'read', async (ctx) => ctx.ok(200, nsr.config())],
    ['GET', /^\/api\/v1\/nsr\/households$/, 'read', async (ctx) => ctx.ok(200, await nsr.listHouseholds(ctx.query))],
    ['POST', /^\/api\/v1\/nsr\/preview$/, 'read', (ctx) => ctx.body(async (b) => {
      const v = viewFor(ctx.req, ctx.res, ctx.level);
      if (!v) return;
      const out = await nsr.preview(b, v.view);
      logAccess(ctx.res, v.purpose, 'nsr-preview', out.households.flatMap((h) => h.record_ids));
      ctx.ok(200, out);
    })],
    ['POST', /^\/api\/v1\/nsr\/submit$/, 'submit', submitWith(true)],
    ['POST', /^\/api\/v1\/nsr\/submit\/batch$/, 'submit', submitWith(false)],
    ['POST', /^\/api\/v1\/nsr\/submit\/auto$/, 'submit', (ctx) => ctx.body(async (b) => { const r = await nsr.queue(b, { operator: ctx.operator }); ctx.ok(r.status, r.body); })],
    ['GET', /^\/api\/v1\/nsr\/deliveries$/, 'read', async (ctx) => ctx.ok(200, await nsr.list(ctx.query))],
    ['GET', /^\/api\/v1\/nsr\/deliveries\/([A-Za-z0-9-]{1,80})$/, 'read', async (ctx) => ctx.ok(200, await nsr.detail(ctx.params[0]))],
    ['POST', /^\/api\/v1\/nsr\/deliveries\/([A-Za-z0-9-]{1,80})\/retry$/, 'submit', (ctx) => ctx.body((b) => nsr.retry(ctx.params[0], b, ctx.operator).then((d) => ctx.ok(200, d)), true)],
    ['POST', /^\/api\/v1\/nsr\/deliveries\/([A-Za-z0-9-]{1,80})\/reconcile$/, 'submit', (ctx) => ctx.body(async (b) => ctx.ok(200, await nsr.reconcile(ctx.params[0], b, ctx.operator)))],
  ];
  function handleNsr(req, res, url, level) {
    const matches = NSR_ROUTES.map(([m, re, need, fn]) => ({ m, need, fn, p: url.pathname.match(re) })).filter((r) => r.p);
    if (!matches.length) return fail(res, 404, 'NOT_FOUND', 'No such endpoint');
    const route = matches.find((r) => r.m === req.method);
    if (!route) { res.setHeader('Allow', [...new Set(matches.map((r) => r.m))].join(', ')); return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed'); }
    const onError = (e) => {
      if (e instanceof NsrError) return fail(res, e.status, e.code, e.message, e.details);
      console.error(res.traceId, e);
      return fail(res, 500, 'INTERNAL_ERROR', 'Unexpected error; quote the trace ID when reporting it');
    };
    const run = (fn, b) => { try { Promise.resolve(fn(b)).catch(onError); } catch (e) { onError(e); } };
    const ctx = {
      req, res, level, params: route.p.slice(1), query: Object.fromEntries(url.searchParams),
      ok: (status, body) => send(res, status, body),
      // emptyOk: the request may come without a body (retry).
      body: (fn, emptyOk) => {
        if (emptyOk && !req.headers['content-type'] && !Number(req.headers['content-length'] || 0)) return run(fn, {});
        readJson(req, res, (b) => run(fn, b));
      },
    };
    if (route.need === 'submit') {
      if (!nsrCfg.enabled) return fail(res, 503, 'NSR_WEBHOOK_DISABLED', 'The NSR webhook is disabled (NSR_WEBHOOK_ENABLED=false). Nothing was sent.');
      if (level !== 'operator') return fail(res, 403, 'NSR_SUBMIT_FORBIDDEN', 'Submitting to NSIPA Registry needs the NSIPA Registry submit key (DATABRIDGE_NSR_SUBMIT_KEY)');
      ctx.operator = String(req.headers['x-operator-id'] || '').trim();
      if (!OPERATOR_ID.test(ctx.operator)) return fail(res, 400, 'OPERATOR_REQUIRED', 'Send X-Operator-Id (3-64 characters: letters, digits, space, . _ @ -) to say who is acting');
      const key = req.headers['idempotency-key'];
      if (key !== undefined && !/^[A-Za-z0-9._:-]{8,100}$/.test(key)) return fail(res, 400, 'INVALID_REQUEST', 'Idempotency-Key must be 8-100 characters: letters, digits, . _ : -');
      ctx.idempotencyKey = key || null;
    }
    return run(route.fn, ctx);
  }

  const server = http.createServer((req, res) => {
    res.traceId = 'tr-' + crypto.randomBytes(8).toString('hex');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/v1/health') {
        if (req.method === 'GET') return send(res, 200, { status: 'ok', mode, database: opts.db ? 'postgresql' : 'none' });
        res.setHeader('Allow', 'GET');
        return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET');
      }
      if (url.pathname.startsWith('/api/v1/console/')) {
        if (!consoleApi) return fail(res, 503, 'DATABASE_NOT_CONFIGURED', 'The console API needs DATABASE_URL; the console runs in the browser only.');
        return consoleApi.handle(req, res, url, { send, fail, readJson });
      }
      const isNsr = url.pathname.startsWith('/api/v1/nsr/');
      if (url.pathname !== '/api/v1/records' && !isNsr) return fail(res, 404, 'NOT_FOUND', 'No such endpoint');
      const level = access(req);
      if (!level) return fail(res, 401, 'UNAUTHORISED', 'Missing or invalid X-API-Key');
      if (isNsr) return handleNsr(req, res, url, level);
      if (req.method === 'POST') return handlePush(req, res, level);
      if (req.method === 'GET') return handlePull(req, res, url, level);
      res.setHeader('Allow', 'GET, POST');
      return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST to push or GET to pull');
    } catch (e) {
      console.error(res.traceId, e);
      return fail(res, 500, 'INTERNAL_ERROR', 'Unexpected error; quote the trace ID when reporting it');
    }
  });
  server.store = store;
  server.nsr = nsr;
  server.deliveries = deliveries;
  server.console = consoleApi;
  if (pipeline) pipeline.start();
  else { nsr.start(); server.on('close', () => nsr.stop()); }
  return server;
}

// With DATABASE_URL: create the tables, seed the first start, and back the record and delivery stores with
// PostgreSQL. The retention job removes staged rows older than the retention period.
async function withDatabase(cfg) {
  if (!cfg.databaseUrl) return cfg;
  const { openDb } = require('./db.js');
  const db = await openDb(cfg.databaseUrl, { poolMax: cfg.etl.infra.DATABRIDGE_DB_POOL_MAX, log: cfg.log });
  const settings = createSettings(db, cfg.etl);
  await db.migrate();
  await db.seed({ mode: cfg.mode });
  async function purge() {
    try {
      const { landing_retention_days: days } = await settings.current();
      const n = await db.purge(days);
      if (n.rows) console.log(`Retention: removed ${n.rows} staged rows older than ${days} days.`);
    } catch (e) { console.error(`Retention purge failed: ${e.message}`); }
  }
  let timer = null;
  const schedule = () => { timer = setTimeout(() => purge().then(schedule), purgeDelayMs(cfg.etl.infra, new Date())); timer.unref(); };
  if (!cfg.etl.infra.DATABRIDGE_PURGE_AT) await purge();
  schedule();
  const pipeline = createPipeline({ db, settings, mode: cfg.mode, nsr: cfg.nsr, log: cfg.log });
  await pipeline.prepare({ records: cfg.dataFile, deliveries: cfg.nsrDeliveryFile });
  const closeDb = db.close;
  db.close = async () => { clearTimeout(timer); await pipeline.stop(); return closeDb(); };
  return { ...cfg, db, settings, pipeline };
}

if (require.main === module) {
  (async () => {
    let cfg;
    try { cfg = configFromEnv(process.env, process.argv); } catch (e) { console.error(e.message); process.exit(1); }
    for (const w of cfg.etl.warnings) console.warn(`Warning: ${w}`);
    if (cfg.databaseUrl && !cfg.etl.infra.DATABRIDGE_PII_KEY) console.warn('Warning: DATABRIDGE_PII_KEY is not set; personal fields are stored unencrypted (demo mode, synthetic records only).');
    try { cfg = await withDatabase(cfg); } catch (e) { console.error(`Database: ${e.message}`); process.exit(1); }
    let server;
    try { server = createServer(cfg); } catch (e) { console.error(e.message); process.exit(1); }
    if (cfg.seedDemo && cfg.db) console.log('--seed-demo adds nothing with a database: records enter through batches that are approved.');
    else if (cfg.seedDemo) console.log(`Seeded ${seedFromIngestion(server.store)} synthetic records from the ingestion pipeline.`);
    server.listen(cfg.port, cfg.host, () => {
    console.log(cfg.db ? 'Database: PostgreSQL.' : 'Database: none (JSON files; the console saves nothing).');
    console.log(`CCT DataBridge API (${cfg.mode} mode) on http://${cfg.host}:${cfg.port}/api/v1/records · store ${cfg.db ? 'PostgreSQL' : cfg.dataFile}`);
    if (!cfg.apiKey) console.log('DATABRIDGE_API_KEY not set: no authentication (local use only).');
    if (cfg.mode === 'demo') console.log('Demo mode: records with synthetic=false are rejected.');
    if (cfg.unmaskedPull) console.log('Demo unmasked pull is on (DATABRIDGE_UNMASKED_PULL=true): pull returns stored synthetic values.');
    if (cfg.fullAccessKey) console.log(`Unmasked pull enabled for the full-access key; logged to ${cfg.accessLog}`);
    else if (!cfg.unmaskedPull) console.log('Pull returns masked records only (no full-access key configured).');
    console.log(cfg.nsr.enabled
      ? `NSR webhook ON: ${cfg.nsr.endpoint} (submit needs the NSR submit key; synthetic records ${cfg.nsr.allowSynthetic ? 'allowed' : 'blocked'}). Deliveries: ${cfg.db ? 'PostgreSQL' : cfg.nsrDeliveryFile}`
      : 'NSR webhook off (NSR_WEBHOOK_ENABLED=false): preview only, nothing is sent.');
    });
  })();
}

module.exports = { createServer, configFromEnv, withDatabase };
