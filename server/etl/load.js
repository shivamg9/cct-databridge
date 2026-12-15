// Load and Reconcile. Everything DataBridge sends to the NSIPA Registry when a database is configured goes
// through this file, and every path starts from staging.household of a batch a second person approved:
//
//   job LOAD       packs the staged households of an APPROVED batch into messages (control.nsr_delivery)
//   the sender     sends messages, NSR_SEND_CONCURRENCY at a time, and stores the answer per household
//   job COMMIT     asks whether the registry saved them (NSR_COMMIT_CHECK=poll only)
//   job RECONCILE  checks that received = loaded + rejected, and stores the report
//
// Delivery statuses are described in integrations/nsr/delivery-service.js.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const R = require('../records.js');
const { buildHousehold, maskMessage } = require('../integrations/nsr/household-mapper.js');
const { buildEnvelope, newMessageId } = require('../integrations/nsr/payload-builder.js');
const { publicConfig } = require('../integrations/nsr/config.js');
const { NsrError, SERIAL, MAX_QUEUE_SERIALS, serialsFrom, formatFrom, pack, outcomeOf } = require('../integrations/nsr/delivery-service.js');
const client = require('../integrations/nsr/client.js');
const { createCommitCheck } = require('../integrations/nsr/commit-check.js');
const { transition, stageEvent } = require('./statuses.js');
const { EtlError, StopBatch } = require('./errors.js');
const { identity, insertRows } = require('./transform.js');

const SYSTEM = { actor: 'system', origin: 'server' };
const SENDABLE = ['APPROVED', 'LOADING'];
const HOUSEHOLD_STATUS = { ACCEPTED: 'ACCEPTED', REJECTED: 'REFUSED', CONFIRMATION_PENDING: 'UNCERTAIN', DELIVERY_FAILED: 'FAILED', RETRY_SCHEDULED: 'QUEUED' };
const LIST_SHOWN = 100;
const iso = (t) => (t ? new Date(t).toISOString() : null);

function createLoader({ db, settings, crypt, jobs, nsr, log }) {
  const { infra } = settings;
  const cfg = nsr;
  const me = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
  const commitCheck = createCommitCheck(infra, cfg);
  const agent = client.keepAliveAgent(cfg, infra.NSR_SEND_CONCURRENCY);
  const buildOpts = () => ({ maxMembers: cfg.maxMembers, allowSynthetic: cfg.allowSynthetic });
  const audit = (t, action, id, operator, detail) => db.audit({ actor: operator || 'system', action, target: id, detail: JSON.stringify(detail).slice(0, 1000), origin: 'nsr' }, t);

  // ---- packing --------------------------------------------------------------------------------------------
  // Staged households, whole, locked until the transaction ends. serials: only these; otherwise the next ones.
  async function takeHouseholds(t, batchId, serials, limit) {
    const { rows } = await t(`SELECT serial FROM staging.household WHERE batch_id = $1 AND status = 'STAGED' ${serials ? 'AND serial = ANY($2)' : ''} ORDER BY serial ${serials ? '' : 'LIMIT $2'} FOR UPDATE`, [batchId, serials || limit]);
    const list = rows.map((r) => r.serial);
    const groups = new Map(list.map((s) => [s, []]));
    if (list.length) for (const m of (await t('SELECT serial, record FROM staging.member WHERE batch_id = $1 AND serial = ANY($2) ORDER BY row_no', [batchId, list])).rows) groups.get(m.serial).push(crypt.openRecord(m.record));
    return groups;
  }
  // The last check before sending. Somebody in the household was loaded after this batch was checked, or is being
  // sent in another batch right now: the household goes back to the approver. Returns the serials it took out.
  async function recheck(t, batchId, serials) {
    // Each person is looked up by key first and the household's state after that (MATERIALIZED keeps this order): the
    // states change while messages leave, so the planner's idea of how many are queued is always out of date.
    const { rows } = await t(`WITH m AS MATERIALIZED (SELECT row_no, serial, record_id, nin_hash, match_key, COALESCE(matched_loaded_id, 0) AS seen FROM staging.member WHERE batch_id = $1 AND serial = ANY($2)),
      other AS MATERIALIZED (SELECT m.serial, m.row_no, o.batch_id, o.serial AS other_serial FROM m JOIN staging.member o ON o.nin_hash = m.nin_hash WHERE o.batch_id <> $1)
      SELECT DISTINCT ON (serial) serial, row_no, batch_id, place FROM (
        SELECT m.serial, m.row_no, l.batch_id, 'LOADED' AS place FROM m JOIN loaded.record l ON l.nin_hash = m.nin_hash AND l.id > m.seen
        UNION ALL SELECT m.serial, m.row_no, l.batch_id, 'LOADED' FROM m JOIN loaded.record l ON l.internal_record_id = m.record_id AND l.id > m.seen
        UNION ALL SELECT m.serial, m.row_no, l.batch_id, 'LOADED' FROM m JOIN loaded.record l ON l.match_key = m.match_key AND l.household_serial = m.serial AND (l.nin_hash IS NULL OR m.nin_hash IS NULL) AND l.id > m.seen
        UNION ALL SELECT x.serial, x.row_no, x.batch_id, 'SENDING' FROM other x JOIN staging.household h ON h.batch_id = x.batch_id AND h.serial = x.other_serial WHERE h.status IN ('QUEUED', 'UNCERTAIN', 'FAILED')
      ) x ORDER BY serial, row_no, place`, [batchId, serials]);
    if (rows.length) {
      await t("UPDATE staging.household h SET status = 'RETURNED', review_reason = x.reason FROM jsonb_to_recordset($2::jsonb) AS x(serial text, reason text) WHERE h.batch_id = $1 AND h.serial = x.serial",
        [batchId, JSON.stringify(rows.map((r) => ({ serial: r.serial, reason: r.place === 'LOADED' ? `Member already loaded${r.batch_id ? ` in batch ${r.batch_id}` : ''} (row ${r.row_no})` : `Member is being sent in batch ${r.batch_id} (row ${r.row_no})` })))]);
    }
    return new Set(rows.map((r) => r.serial));
  }
  // Builds the messages of these households and stores them as deliveries, in bulk. The caller holds the batch.
  async function queueHouseholds(t, batch, groups, { operator, origin, format, idempotencyKey, source }) {
    const returned = groups.size ? await recheck(t, batch.id, [...groups.keys()]) : new Set();
    const ready = [], refused = [];
    for (const [serial, records] of groups) {
      if (returned.has(serial)) continue;
      const h = buildHousehold(serial, records, buildOpts());
      // Checked by Transform, so only a changed setting (for example test records no longer allowed) ends here.
      if (h.status !== 'READY') refused.push({ serial, status: 'REFUSED', result: { outcome: 'NOT_SENT', reason: h.errors.map((e) => e.message).join('; ') } });
      else ready.push(h);
    }
    const at = new Date();
    const rows = (idempotencyKey || format ? (ready.length ? [ready] : []) : pack(cfg, ready)).map((group) => ({
      id: 'dlv-' + crypto.randomUUID(), batch_id: batch.id, status: 'PENDING', idempotency_key: idempotencyKey || null, payload: crypt.seal(group.map((h) => h.message)),
      doc: {
        format: format || (group.length === 1 ? 'single' : 'records'), message_id: newMessageId(), message_timestamp: at.getTime(), created_at: at.toISOString(), updated_at: at.toISOString(), created_by: operator, origin, source: source || batch.id,
        households: group.map((h) => ({ household_serial: h.household_serial, record_ids: h.record_ids, synthetic: h.synthetic })),
        attempts: [], attempt_count: 0, retry_budget_from: 0, ack: null, correlation_id: null, registry_commit: 'NOT_CONFIRMED', last_reason: null, reconciliation: null,
      },
    }));
    await insertRows(t, 'control.nsr_delivery', ['id text', 'batch_id text', 'status text', 'idempotency_key text', 'doc jsonb', 'payload jsonb'], rows, infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS);
    const changes = refused.concat(rows.flatMap((d) => d.doc.households.map((h) => ({ serial: h.household_serial, status: 'QUEUED', delivery_id: d.id }))));
    if (changes.length) await t('UPDATE staging.household h SET status = x.status, delivery_id = x.delivery_id, result = x.result FROM jsonb_to_recordset($2::jsonb) AS x(serial text, status text, delivery_id text, result jsonb) WHERE h.batch_id = $1 AND h.serial = x.serial', [batch.id, JSON.stringify(changes)]);
    for (const d of rows) await audit(t, 'NSR_QUEUED', d.id, operator, { batch: batch.id, format: d.doc.format, households: d.doc.households.length, records: recordCount(d.doc), message_id: d.doc.message_id });
    return { deliveries: rows.map((r) => r.id), returned: [...returned], refused };
  }
  const lockBatch = async (t, id) => (await t('SELECT * FROM control.import_batch WHERE id = $1 FOR UPDATE', [id])).rows[0];
  // Packing and the re-check run one batch at a time, so two batches never queue the same person side by side.
  const packLock = (t) => t("SELECT pg_advisory_xact_lock(hashtext('databridge-load'))");
  // Lock order everywhere: the batch, then its message, then households. Loaded records refer to the batch, which locks
  // it too, so any other order lets two answers wait for each other.

  // The first household of a batch that leaves. The approval must still fit what is stored.
  async function beginLoading(t, b) {
    if (b.status === 'LOADING') return b;
    const h = (await t('SELECT staging.batch_hash($1) AS h', [b.id])).rows[0].h;
    if (h !== b.batch_hash) throw new StopBatch('The stored households are not the ones that were approved. Nothing was sent.');
    return transition(db, t, b.id, 'LOADING', SYSTEM, { set: { transferred_at: new Date(), transferred_by: 'system' } });
  }

  // ---- job LOAD ---------------------------------------------------------------------------------------------
  async function load(job, ctx) {
    if (!cfg.enabled) return undefined; // the batch stays APPROVED; a start with the webhook on picks it up
    for (;;) {
      if (ctx.stopping()) return { againMs: 0 };
      const more = await ctx.tx(async (t) => {
        await packLock(t);
        let b = await lockBatch(t, job.batch_id);
        if (!SENDABLE.includes(b.status)) return false;
        b = await beginLoading(t, b);
        const groups = await takeHouseholds(t, b.id, null, infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS);
        if (!groups.size) { await settle(t, b.id); await ctx.done(t); return false; }
        const out = await queueHouseholds(t, b, groups, { operator: b.decided_by || 'system', origin: 'batch' });
        if (out.returned.length) await stageEvent(t, b.id, 'system', { note: `${out.returned.length} household${out.returned.length === 1 ? '' : 's'} returned for review before sending` });
        return true;
      });
      kick();
      if (!more) { jobs.kick(); return undefined; }
    }
  }
  // Called in the transaction of an approval. NSR_WEBHOOK_AUTO_SEND=false promises that nothing leaves on its own:
  // the batch then waits for transferNow.
  const automatic = cfg.enabled && cfg.autoSend;
  const approved = (t, id) => (automatic ? jobs.enqueue(t, id, 'LOAD') : undefined);
  // An operator starts the transfer of an approved batch. Anything else changes nothing.
  async function transferNow(id, who) {
    if (!cfg.enabled) return;
    await db.tx(async (t) => {
      const b = await lockBatch(t, id);
      if (!b || b.status !== 'APPROVED') return;
      await jobs.enqueue(t, id, 'LOAD');
      await db.audit({ ...who, action: 'TRANSFER_STARTED', target: id }, t);
    });
    jobs.kick();
  }

  // ---- the sender ---------------------------------------------------------------------------------------------
  const running = new Set();
  let timer = null, stopped = true, pumping = null, nextSlot = 0;

  // Takes one message that is due, or the one named. Committed before it is sent, so a crash mid-send is seen.
  async function claim(id) {
    const { rows } = await db.q(`UPDATE control.nsr_delivery SET status = 'PENDING', lease_owner = $1, lease_until = now() + make_interval(secs => $2), updated_at = now(), next_attempt_at = NULL,
        doc = doc || jsonb_build_object('attempt_count', (doc->>'attempt_count')::int + 1)
      WHERE id = (SELECT d.id FROM control.nsr_delivery d JOIN control.import_batch b ON b.id = d.batch_id AND b.status = ANY($3)
        WHERE d.lease_until IS NULL AND (d.status = 'PENDING' OR (d.status = 'RETRY_SCHEDULED' AND d.next_attempt_at <= now())) ${id ? 'AND d.id = $4' : ''}
        ORDER BY d.next_attempt_at NULLS FIRST, d.created_at, d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED) RETURNING *`, [me, infra.DATABRIDGE_JOB_LEASE_MS / 1000, SENDABLE, ...(id ? [id] : [])]);
    return rows[0] || null;
  }
  async function deliver(row, operator) {
    const d = row.doc;
    const body = JSON.stringify(buildEnvelope({ messages: crypt.open(row.payload), format: d.format, messageId: d.message_id, timestamp: d.message_timestamp, partnerId: cfg.partnerId, signature: cfg.signature }));
    const r = await client.send(cfg, body, agent);
    await answered(row, r, operator);
  }
  // Stores the answer for the message and each of its households, the loaded records, and the batch status when
  // this was the last one. One transaction.
  async function answered(row, r, operator) {
    const id = row.id;
    const next = outcomeOf(cfg, row.doc, r, Date.now());
    const store = () => db.tx(async (t) => {
      await lockBatch(t, row.batch_id);
      const still = (await t("SELECT doc, status FROM control.nsr_delivery WHERE id = $1 AND status IN ('PENDING', 'CONFIRMATION_PENDING') AND (doc->>'attempt_count')::int = $2 FOR UPDATE", [id, row.doc.attempt_count])).rows[0];
      if (!still) return; // an operator settled it while the answer was on its way
      const at = new Date().toISOString(), d = still.doc;
      d.attempts.push({ n: d.attempt_count, at, outcome: r.outcome, http_status: r.httpStatus, duration_ms: r.durationMs, error_code: r.errorCode, reason: r.reason });
      Object.assign(d, { updated_at: at, last_reason: next.last_reason });
      if (r.ack) d.ack = r.ack;
      if (r.ack && r.ack.correlation_id) d.correlation_id = r.ack.correlation_id;
      const final = ['ACCEPTED', 'REJECTED'].includes(next.status);
      await t(`UPDATE control.nsr_delivery SET status = $2, doc = $3, next_attempt_at = $4, lease_owner = NULL, lease_until = NULL, updated_at = now()${final ? ', payload = NULL' : ''} WHERE id = $1`, [id, next.status, JSON.stringify(d), next.next_attempt_at]);
      await households(t, row.batch_id, id, next.status, { outcome: r.outcome, reason: next.last_reason, http_status: r.httpStatus, ack_status: r.ack ? r.ack.ack_status : null, correlation_id: d.correlation_id, at });
      await audit(t, 'NSR_ATTEMPT', id, operator || 'retry-timer', { attempt: d.attempt_count, outcome: r.outcome, status: next.status, http_status: r.httpStatus, correlation_id: d.correlation_id, next_attempt_at: next.next_attempt_at });
      await settle(t, row.batch_id);
    });
    // An answer that is lost here would need a person to look it up, so a passing database error gets more tries.
    for (let n = 1; ; n++) {
      try { await store(); break; } catch (e) {
        if (n >= infra.DATABRIDGE_JOB_MAX_ATTEMPTS) throw e;
        log(`nsr delivery ${id}: storing the answer failed (${e.message}), trying again`);
        await new Promise((ok) => setTimeout(ok, infra.DATABRIDGE_WORKER_POLL_MS * n));
      }
    }
    // Operational log: identifiers and outcomes only. Never the payload or any field value.
    log(`nsr delivery ${id} attempt ${row.doc.attempt_count} ${r.outcome} -> ${next.status} http=${r.httpStatus === null ? '-' : r.httpStatus} ms=${r.durationMs}${r.ack && r.ack.correlation_id ? ' correlation=' + r.ack.correlation_id : ''}${r.errorCode ? ' error=' + r.errorCode : ''}`);
    jobs.kick();
  }
  async function households(t, batchId, deliveryId, status, result) {
    const serials = (await t('UPDATE staging.household SET status = $3, result = $4 WHERE batch_id = $1 AND delivery_id = $2 RETURNING serial', [batchId, deliveryId, HOUSEHOLD_STATUS[status], JSON.stringify(result)])).rows.map((r) => r.serial);
    if (status !== 'ACCEPTED') return;
    // By serial, without a join: on a new batch the planner may join row by row over the whole batch.
    await t(`INSERT INTO loaded.record (internal_record_id, household_serial, nin_hash, match_key, content_hash, record, batch_id, delivery_id, ack_status, ingest_id)
      SELECT record_id, serial, nin_hash, match_key, content_hash, record, batch_id, $2, $3, $4 FROM staging.member WHERE batch_id = $1 AND serial = ANY($5) ORDER BY row_no`, [batchId, deliveryId, result.ack_status || result.outcome, result.correlation_id, serials]);
  }

  function pump() { if (!stopped && cfg.enabled && !pumping) pumping = fill().finally(() => { pumping = null; }); }
  async function fill() {
    try {
      while (!stopped && running.size < infra.NSR_SEND_CONCURRENCY) {
        if (infra.NSR_SEND_RATE_PER_SEC) {
          const wait = nextSlot - Date.now();
          if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
          if (stopped) return;
        }
        const row = await claim();
        if (!row) return;
        if (infra.NSR_SEND_RATE_PER_SEC) nextSlot = Math.max(Date.now(), nextSlot) + 1000 / infra.NSR_SEND_RATE_PER_SEC;
        track(deliver(row));
      }
    } catch (e) { if (!stopped) log(`nsr sender: ${e.message}`); }
  }
  // An answer that could not be stored leaves the lease to run out; the message then asks for a check.
  function track(p) {
    const q = p.catch((e) => log(`nsr sender: ${e.message}`)).finally(() => { running.delete(q); pump(); });
    running.add(q);
    return q;
  }
  const kick = () => { setImmediate(pump); };
  // A message whose sender stopped half way may or may not have arrived: never sent again by itself.
  async function recover() {
    const { rows } = await db.q("SELECT id, batch_id FROM control.nsr_delivery WHERE status = 'PENDING' AND lease_until < now()");
    for (const r of rows) {
      await db.tx(async (t) => {
        await lockBatch(t, r.batch_id);
        const reason = 'DataBridge stopped while sending; the message may have been received';
        const { rowCount } = await t("UPDATE control.nsr_delivery SET status = 'CONFIRMATION_PENDING', lease_owner = NULL, lease_until = NULL, updated_at = now(), doc = doc || jsonb_build_object('last_reason', $2::text) WHERE id = $1 AND status = 'PENDING' AND lease_until < now()", [r.id, reason]);
        if (!rowCount) return;
        await households(t, r.batch_id, r.id, 'CONFIRMATION_PENDING', { outcome: 'UNCERTAIN', reason });
        await audit(t, 'NSR_RECOVERED', r.id, 'system', { status: 'CONFIRMATION_PENDING' });
      });
    }
    return rows.length;
  }
  const tick = () => recover().then(pump).catch((e) => { if (!stopped) log(`nsr sender: ${e.message}`); });
  function start() {
    if (!stopped || !cfg.enabled || !infra.DATABRIDGE_WORKER_ENABLED) return;
    stopped = false;
    timer = setInterval(tick, cfg.workerIntervalMs);
    timer.unref();
    tick();
  }
  async function stop() { stopped = true; clearInterval(timer); await pumping; await Promise.allSettled([...running]); agent.destroy(); }

  // ---- the batch status -----------------------------------------------------------------------------------------
  const countHouseholds = async (t, id) => Object.fromEntries((await t('SELECT status, count(*)::int AS n FROM staging.household WHERE batch_id = $1 GROUP BY 1', [id])).rows.map((r) => [r.status, r.n]));
  // Moves the batch on once no household waits for anything. Messages that failed or are uncertain keep it in
  // LOADING until an operator retries or settles them. The row lock makes parallel answers take turns.
  async function settle(t, id) {
    const b = await lockBatch(t, id);
    if (!b || b.status !== 'LOADING') return;
    const n = await countHouseholds(t, id);
    if (n.STAGED || n.QUEUED || n.UNCERTAIN || n.FAILED) return;
    const accepted = n.ACCEPTED || 0, refused = (n.REFUSED || 0) + (n.REVIEW_REJECTED || 0);
    const set = { stage_counts: { ...b.stage_counts, load: { accepted, refused: n.REFUSED || 0, review_rejected: n.REVIEW_REJECTED || 0, returned: n.RETURNED || 0 } } };
    if (n.RETURNED) { await transition(db, t, id, 'RETURNED_FOR_REVIEW', SYSTEM, { set, detail: `${n.RETURNED} household${n.RETURNED === 1 ? '' : 's'} need a decision; ${accepted} received by the NSIPA Registry` }); return; }
    const poll = infra.NSR_COMMIT_CHECK === 'poll';
    const detail = `${accepted} households received by the NSIPA Registry${refused ? `, ${refused} not` : ''}`;
    if (accepted) await transition(db, t, id, 'ACKNOWLEDGED', SYSTEM, { set, detail });
    if (accepted && poll) { await jobs.enqueue(t, id, 'COMMIT'); return; }
    if (refused) await transition(db, t, id, 'PARTIALLY_LOADED', SYSTEM, { set, detail });
    await jobs.enqueue(t, id, 'RECONCILE');
  }

  // ---- job COMMIT (NSR_COMMIT_CHECK=poll) --------------------------------------------------------------------------
  async function commit(job, ctx) {
    const id = job.batch_id;
    const { rows } = await db.q("SELECT id, doc FROM control.nsr_delivery WHERE batch_id = $1 AND status = 'ACCEPTED' AND doc->>'registry_commit' = 'NOT_CONFIRMED' ORDER BY id", [id]);
    let waiting = 0;
    for (const r of rows) {
      if (ctx.stopping()) return { againMs: 0 };
      const state = await commitCheck(r.doc.correlation_id);
      if (state === 'PENDING') { waiting++; continue; }
      await ctx.tx(async (t) => {
        await t("UPDATE control.nsr_delivery SET doc = doc || jsonb_build_object('registry_commit', $2::text) WHERE id = $1", [r.id, state]);
        await t('UPDATE loaded.record SET ack_status = $2 WHERE delivery_id = $1', [r.id, state]);
        await audit(t, 'NSR_COMMIT_CHECKED', r.id, 'system', { result: state });
      });
    }
    if (waiting) return { againMs: infra.NSR_COMMIT_CHECK_INTERVAL_MS };
    await ctx.tx(async (t) => {
      const b = await lockBatch(t, id);
      if (b.status === 'ACKNOWLEDGED') {
        const bad = (await t("SELECT count(*)::int AS n FROM control.nsr_delivery WHERE batch_id = $1 AND doc->>'registry_commit' = 'NOT_SAVED'", [id])).rows[0].n;
        const { refused = 0, review_rejected: no = 0 } = b.stage_counts.load || {};
        await transition(db, t, id, bad || refused || no ? 'PARTIALLY_LOADED' : 'LOADED', SYSTEM, { detail: bad ? `${bad} message${bad === 1 ? '' : 's'} not saved by the NSIPA Registry` : 'The NSIPA Registry confirmed the save' });
        await jobs.enqueue(t, id, 'RECONCILE');
      }
      await ctx.done(t);
    });
    jobs.kick();
    return undefined;
  }

  // ---- job RECONCILE -------------------------------------------------------------------------------------------------
  async function reconcileBatch(job, ctx) {
    const id = job.batch_id;
    await ctx.tx(async (t) => {
      const b = await lockBatch(t, id);
      if (!['ACKNOWLEDGED', 'LOADED', 'PARTIALLY_LOADED'].includes(b.status)) { await ctx.done(t); return; }
      const x = (await t(`SELECT (SELECT count(*)::int FROM landing.raw_row WHERE batch_id = $1) AS received,
          (SELECT count(*)::int FROM loaded.record WHERE batch_id = $1 AND ack_status IS DISTINCT FROM 'NOT_SAVED') AS loaded, (SELECT count(*)::int FROM loaded.record WHERE batch_id = $1 AND ack_status = 'NOT_SAVED') AS not_saved,
          (SELECT count(*)::int FROM rejects.row WHERE batch_id = $1 AND outcome <> 'DUPLICATE') AS rejected, (SELECT count(*)::int FROM rejects.row WHERE batch_id = $1 AND outcome = 'DUPLICATE') AS duplicates,
          (SELECT COALESCE(sum(member_count), 0)::int FROM staging.household WHERE batch_id = $1 AND status = 'REFUSED') AS refused,
          (SELECT COALESCE(sum(member_count), 0)::int FROM staging.household WHERE batch_id = $1 AND status = 'REVIEW_REJECTED') AS review_rejected,
          (SELECT count(*)::int FROM staging.household WHERE batch_id = $1 AND status = 'ACCEPTED') AS households_loaded`, [id])).rows[0];
      const accounted = x.loaded + x.not_saved + x.rejected + x.duplicates + x.refused + x.review_rejected;
      const report = { ...x, balanced: x.received === accounted, difference: x.received - accounted, commit_confirmed: infra.NSR_COMMIT_CHECK === 'poll' && !x.not_saved, commit_check: infra.NSR_COMMIT_CHECK, at: new Date().toISOString() };
      const line = `${x.received} rows received = ${x.loaded} loaded + ${accounted - x.loaded} not loaded`;
      if (report.balanced) await transition(db, t, id, 'RECONCILED', SYSTEM, { set: { report }, detail: line });
      else { // stays where it is, flagged
        await t('UPDATE control.import_batch SET report = $2 WHERE id = $1', [id, JSON.stringify(report)]);
        await stageEvent(t, id, 'system', { note: `Reconciliation mismatch: ${x.received} rows received, ${accounted} accounted for` });
        await db.audit({ ...SYSTEM, action: 'RECONCILE_MISMATCH', target: id, outcome: 'FAILED', detail: `${x.received} received, ${accounted} accounted for` }, t);
      }
      await ctx.done(t);
    });
  }

  // ---- households returned for review ----------------------------------------------------------------------------------
  // decisions: [{ household_serial, decision: 'SEND' | 'REJECT' }], one for every returned household. The batch is
  // then approved again by this person, and Load sends what is left.
  async function review(id, decisions, reason, who) {
    const map = new Map((Array.isArray(decisions) ? decisions : []).map((d) => [d && d.household_serial, d && d.decision]));
    if (!map.size || [...map.values()].some((d) => !['SEND', 'REJECT'].includes(d))) throw new EtlError(400, 'INVALID_REQUEST', 'Send { "decisions": [{ "household_serial": "...", "decision": "SEND" or "REJECT" }] }.');
    await db.tx(async (t) => {
      await packLock(t);
      const b = await lockBatch(t, id);
      if (!b) throw new EtlError(404, 'NOT_FOUND', 'Batch not found.');
      if (b.status !== 'RETURNED_FOR_REVIEW') throw new EtlError(409, 'NOTHING_TO_REVIEW', 'No household of this batch waits for a decision.');
      if (b.submitted_by === who.actor) throw new EtlError(403, 'SAME_PERSON', 'You sent this batch. Another person must decide.');
      const open = (await t("SELECT serial FROM staging.household WHERE batch_id = $1 AND status = 'RETURNED' ORDER BY serial", [id])).rows.map((r) => r.serial);
      const missing = open.filter((s) => !map.has(s));
      if (missing.length || map.size !== open.length) throw new EtlError(422, 'DECIDE_ALL', `Decide every returned household. ${missing.length ? `Missing: ${missing.slice(0, 5).join(', ')}` : 'The request names households that are not returned.'}`);
      const send = open.filter((s) => map.get(s) === 'SEND'), reject = open.filter((s) => map.get(s) === 'REJECT');
      // The approver has seen that version, so the next re-check looks for newer ones only.
      await t(`UPDATE staging.member m SET kind = CASE WHEN x.id IS NULL THEN m.kind ELSE 'UPDATE' END, matched_loaded_id = COALESCE(x.id, m.matched_loaded_id) FROM (
          SELECT o.row_no, (SELECT max(l.id) FROM loaded.record l WHERE l.nin_hash = o.nin_hash OR l.internal_record_id = o.record_id OR (l.match_key = o.match_key AND l.household_serial = o.serial AND (l.nin_hash IS NULL OR o.nin_hash IS NULL))) AS id
          FROM staging.member o WHERE o.batch_id = $1 AND o.serial = ANY($2)) x WHERE m.batch_id = $1 AND m.row_no = x.row_no`, [id, send]);
      await t("UPDATE staging.household SET status = CASE WHEN serial = ANY($2) THEN 'STAGED' ELSE 'REVIEW_REJECTED' END, decided_by = $3, decided_at = now() WHERE batch_id = $1 AND status = 'RETURNED'", [id, send, who.actor]);
      const hash = (await t('SELECT staging.batch_hash($1) AS h', [id])).rows[0].h;
      const detail = `${send.length} returned household${send.length === 1 ? '' : 's'} to send, ${reject.length} rejected${reason ? `: ${String(reason).slice(0, 300)}` : ''}`;
      await transition(db, t, id, 'PENDING_APPROVAL', who, { set: { batch_hash: hash }, detail });
      await transition(db, t, id, 'APPROVED', who, { detail });
      await approved(t, id);
    });
    jobs.kick();
  }

  // ---- the NSIPA API (/api/v1/nsr/...): same requests and answers as before, approved households only --------------------
  const recordCount = (d) => d.households.reduce((n, h) => n + h.record_ids.length, 0);
  const summary = (r) => ({
    id: r.id, batch_id: r.batch_id, status: r.status, format: r.doc.format, message_id: r.doc.message_id, created_at: r.doc.created_at, updated_at: iso(r.updated_at), created_by: r.doc.created_by,
    origin: r.doc.origin || 'manual', source: r.doc.source || null, record_count: recordCount(r.doc),
    households: r.doc.households.map((h) => ({ household_serial: h.household_serial, record_ids: h.record_ids })),
    first_attempt_at: r.doc.attempts.length ? r.doc.attempts[0].at : null, last_attempt_at: r.doc.attempts.length ? r.doc.attempts[r.doc.attempts.length - 1].at : null,
    attempt_count: r.doc.attempt_count, next_attempt_at: iso(r.next_attempt_at), last_reason: r.doc.last_reason, ack: r.doc.ack, correlation_id: r.doc.correlation_id, registry_commit: r.doc.registry_commit, reconciliation: r.doc.reconciliation,
  });
  // With t: locks the batch, then the delivery.
  async function get(id, t) {
    if (t) { const b = (await t('SELECT batch_id FROM control.nsr_delivery WHERE id = $1', [id])).rows[0]; if (b && b.batch_id) await lockBatch(t, b.batch_id); }
    const r = (await (t || db.q)(`SELECT * FROM control.nsr_delivery WHERE id = $1${t ? ' FOR UPDATE' : ''}`, [id])).rows[0];
    if (!r) throw new NsrError(404, 'NOT_FOUND', 'No such delivery');
    return r;
  }
  const needEnabled = () => { if (!cfg.enabled) throw new NsrError(503, 'NSR_WEBHOOK_DISABLED', 'The NSIPA Registry webhook is disabled (NSR_WEBHOOK_ENABLED=false). Nothing was sent.'); };
  // serial -> batch, for households of approved batches. The newest batch counts.
  const approvedBatch = async (t, serials, status) => new Map((await t(`SELECT DISTINCT ON (h.serial) h.serial, h.batch_id FROM staging.household h JOIN control.import_batch b ON b.id = h.batch_id
    WHERE h.serial = ANY($1) AND b.status = ANY($2) ${status ? `AND h.status = '${status}'` : ''} ORDER BY h.serial, b.submitted_at DESC`, [serials, SENDABLE])).rows.map((r) => [r.serial, r.batch_id]));

  async function listHouseholds(query) {
    const size = Math.min(1000, Math.max(1, Number(query.page_size) || 500)), page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const { rows } = await db.q(`SELECT h.serial, h.batch_id, h.status, h.member_count, h.warnings, h.delivery_id, d.status AS delivery_status, d.created_at, m.record, count(*) OVER ()::int AS total
      FROM staging.household h JOIN control.import_batch b ON b.id = h.batch_id LEFT JOIN control.nsr_delivery d ON d.id = h.delivery_id
      LEFT JOIN LATERAL (SELECT record FROM staging.member x WHERE x.batch_id = h.batch_id AND x.serial = h.serial ORDER BY row_no LIMIT 1) m ON true
      WHERE b.status = ANY($1) ORDER BY h.serial, h.batch_id LIMIT $2 OFFSET $3`, [SENDABLE, size, (page - 1) * size]);
    const items = rows.map((r) => ({ household_serial: r.serial, batch_id: r.batch_id, status: 'READY', load_status: r.status, members: r.member_count, state_name: r.record.state_name || null, lga_name: r.record.lga_name || null, errors: [], warnings: r.warnings.length,
      latest_delivery: r.delivery_id ? { id: r.delivery_id, status: r.delivery_status, created_at: iso(r.created_at) } : null }));
    const shown = query.status ? items.filter((r) => r.status === query.status) : items;
    return { items: shown, total: rows.length && (!query.status || query.status === 'READY') ? rows[0].total : shown.length, page, page_size: size };
  }
  async function preview(body, view) {
    const serials = serialsFrom(cfg, body, false), format = formatFrom(body, serials.length);
    const where = await approvedBatch(db.q, serials);
    const built = [];
    for (const serial of serials) {
      const records = where.has(serial) ? (await db.q('SELECT record FROM staging.member WHERE batch_id = $1 AND serial = $2 ORDER BY row_no', [where.get(serial), serial])).rows.map((r) => crypt.openRecord(r.record)) : [];
      const h = buildHousehold(serial, records, buildOpts());
      if (!records.length) h.errors = [{ code: 'NOT_APPROVED', field: 'nsr_household_serial', message: 'This household is not in an approved batch' }];
      built.push(h);
    }
    const messages = built.filter((h) => h.message).map((h) => (view === 'full' ? h.message : maskMessage(h.message)));
    const envelope = messages.length ? buildEnvelope({ messages: format === 'single' ? messages.slice(0, 1) : messages, format, messageId: '(assigned at submission)', timestamp: Date.now(), partnerId: cfg.partnerId, signature: '(NSR_WEBHOOK_SIGNATURE, not shown)' }) : null;
    return {
      status: built.every((h) => h.status === 'READY') ? 'READY' : 'VALIDATION_FAILED', webhook_enabled: cfg.enabled, view,
      households: built.map((h) => ({ household_serial: h.household_serial, status: h.status, members: h.record_ids.length, record_ids: h.record_ids, errors: h.errors, warnings: h.warnings, content_hash: h.content_hash, deliveries: [] })),
      request: envelope ? { method: 'POST', url: cfg.endpoint, headers: { 'Content-Type': 'application/json' }, format, body: envelope } : null,
      body_bytes: envelope ? Buffer.byteLength(JSON.stringify(envelope)) : 0,
    };
  }
  // Sends these households now instead of waiting for Load. Each must be staged in an approved batch.
  async function submit(body, { single, operator, idempotencyKey }) {
    needEnabled();
    if (!body || body.confirm !== true) throw new NsrError(400, 'CONFIRMATION_REQUIRED', 'Preview first, then send "confirm": true to submit');
    const serials = serialsFrom(cfg, body, single), format = single ? 'single' : formatFrom(body, serials.length);
    const out = await db.tx(async (t) => {
      await packLock(t);
      if (idempotencyKey) {
        const prior = (await t('SELECT * FROM control.nsr_delivery WHERE idempotency_key = $1', [idempotencyKey])).rows[0];
        if (prior) {
          if (prior.doc.households.map((h) => h.household_serial).sort().join() !== [...serials].sort().join()) throw new NsrError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for different households');
          return { replayed: prior.id };
        }
      }
      const where = await approvedBatch(t, serials, 'STAGED');
      const missing = serials.filter((s) => !where.has(s));
      if (missing.length) throw new NsrError(409, 'NOT_APPROVED', 'Only households of an approved batch that were not sent yet can be sent. Nothing was sent.', missing.map((s) => ({ household_serial: s })));
      if (new Set(where.values()).size > 1) throw new NsrError(409, 'SEVERAL_BATCHES', 'These households are in different batches. Send them separately. Nothing was sent.');
      const b = await beginLoading(t, await lockBatch(t, [...where.values()][0])).catch((e) => { throw e instanceof StopBatch ? new NsrError(409, 'BATCH_CHANGED', e.message) : e; });
      const q = await queueHouseholds(t, b, await takeHouseholds(t, b.id, serials), { operator, origin: 'manual', format, idempotencyKey });
      if (q.returned.length || q.refused.length || !q.deliveries.length) throw new NsrError(409, 'REVIEW_NEEDED', 'A member of these households was loaded in the meantime. The approver must decide. Nothing was sent.', q.returned.map((s) => ({ household_serial: s })));
      const bytes = Buffer.byteLength(JSON.stringify(crypt.open((await get(q.deliveries[0], t)).payload)));
      if (bytes > cfg.maxBodyBytes) throw new NsrError(413, 'BATCH_TOO_LARGE', `The message would be ${bytes} bytes; the limit is ${cfg.maxBodyBytes} (NSR_WEBHOOK_MAX_BODY_BYTES). Split the batch. Nothing was sent.`);
      return { id: q.deliveries[0] };
    });
    if (out.replayed) return { status: 200, delivery: summary(await get(out.replayed)), replayed: true };
    await sendNow(out.id, operator);
    return { status: 201, delivery: summary(await get(out.id)) };
  }
  async function sendNow(id, operator) {
    const row = await claim(id);
    if (row) await deliver(row, operator); // otherwise the sender already has it
  }
  // Queues the approved households among these. Load does the same by itself, so this mostly finds nothing left.
  async function queue(body, { operator }) {
    needEnabled();
    if (!cfg.autoSend) throw new NsrError(503, 'NSR_AUTO_SEND_DISABLED', 'Automatic sending is off (NSR_WEBHOOK_AUTO_SEND=false). Nothing was queued.');
    if (!body || body.confirm !== true) throw new NsrError(400, 'CONFIRMATION_REQUIRED', 'Send "confirm": true to queue households');
    const list = body.household_serials;
    if (!Array.isArray(list) || !list.length || list.length > MAX_QUEUE_SERIALS || list.some((s) => typeof s !== 'string' || !SERIAL.test(s))) throw new NsrError(400, 'INVALID_REQUEST', `Send { "household_serials": ["<serial>", ...] } with at most ${MAX_QUEUE_SERIALS} serials`);
    const serials = [...new Set(list)];
    const out = await db.tx(async (t) => {
      await packLock(t);
      const where = await approvedBatch(t, serials, 'STAGED');
      const res = { deliveries: [], skipped: serials.filter((s) => !where.has(s)).map((s) => ({ household_serial: s, codes: ['NOT_APPROVED'] })), queued: 0 };
      for (const id of new Set(where.values())) {
        const mine = serials.filter((s) => where.get(s) === id);
        const q = await queueHouseholds(t, await beginLoading(t, await lockBatch(t, id)), await takeHouseholds(t, id, mine), { operator, origin: 'auto' });
        res.deliveries.push(...q.deliveries);
        res.skipped.push(...q.returned.map((s) => ({ household_serial: s, codes: ['MEMBER_ALREADY_LOADED'] })), ...q.refused.map((r) => ({ household_serial: r.serial, codes: ['VALIDATION_FAILED'] })));
        res.queued += mine.length - q.returned.length - q.refused.length;
      }
      return res;
    }).catch((e) => { throw e instanceof StopBatch ? new NsrError(409, 'BATCH_CHANGED', e.message) : e; });
    kick();
    const rows = (await db.q('SELECT * FROM control.nsr_delivery WHERE id = ANY($1)', [out.deliveries])).rows;
    return { status: 202, body: { queued_households: out.queued, deliveries: rows.map(summary), skipped: out.skipped } };
  }

  async function retry(id, body, operator) {
    needEnabled();
    await db.tx(async (t) => {
      const r = await get(id, t);
      if (r.lease_until) throw new NsrError(409, 'IN_FLIGHT', 'This delivery is being sent right now');
      if (r.status === 'CONFIRMATION_PENDING' && !(body && body.confirm_not_received === true)) throw new NsrError(409, 'CONFIRMATION_REQUIRED', 'The outcome is uncertain. Check NSIPA Registry first: if the household is there, reconcile as ACCEPTED; if not, retry with "confirm_not_received": true');
      if (!['RETRY_SCHEDULED', 'DELIVERY_FAILED', 'CONFIRMATION_PENDING'].includes(r.status)) throw new NsrError(409, 'NOT_RETRYABLE', `A ${r.status} delivery cannot be retried`);
      const b = r.batch_id ? await lockBatch(t, r.batch_id) : null;
      if (!b || !SENDABLE.includes(b.status) || !r.payload) throw new NsrError(409, 'NOT_APPROVED', 'This delivery does not belong to an approved batch that is being sent. Upload the households again.');
      await t("UPDATE control.nsr_delivery SET status = 'RETRY_SCHEDULED', next_attempt_at = now(), updated_at = now(), doc = doc || jsonb_build_object('retry_budget_from', (doc->>'attempt_count')::int) WHERE id = $1", [id]);
      await t("UPDATE staging.household SET status = 'QUEUED' WHERE batch_id = $1 AND delivery_id = $2", [r.batch_id, id]);
      await audit(t, 'NSR_MANUAL_RETRY', id, operator, { previous_status: r.status });
    });
    await sendNow(id, operator);
    return summary(await get(id));
  }
  // ACCEPTED or NOT_RECEIVED: what the operator found for an uncertain message. GIVE_UP: a failed message will not be
  // sent again, so its households count as refused and the batch can finish.
  async function reconcile(id, body, operator) {
    const outcome = body && body.outcome, note = body && typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
    const correlation = body && body.correlation_id ? String(body.correlation_id).slice(0, 100) : null;
    await db.tx(async (t) => {
      const r = await get(id, t);
      if (r.status !== 'CONFIRMATION_PENDING' && !(r.status === 'DELIVERY_FAILED' && outcome === 'GIVE_UP')) throw new NsrError(409, 'NOT_RECONCILABLE', 'Only CONFIRMATION_PENDING deliveries are reconciled');
      if (!['ACCEPTED', 'NOT_RECEIVED', 'GIVE_UP'].includes(outcome) || (outcome === 'GIVE_UP' && r.status !== 'DELIVERY_FAILED') || note.length < 10) {
        throw new NsrError(400, 'INVALID_REQUEST', 'Send { "outcome": "ACCEPTED" | "NOT_RECEIVED", "note": "<what you checked, at least 10 characters>" }; "GIVE_UP" for a failed delivery');
      }
      const status = { ACCEPTED: 'ACCEPTED', NOT_RECEIVED: 'DELIVERY_FAILED', GIVE_UP: 'REJECTED' }[outcome];
      const d = { ...r.doc, updated_at: new Date().toISOString(), reconciliation: { at: new Date().toISOString(), by: operator, outcome, note } };
      if (correlation) d.correlation_id = correlation;
      await t(`UPDATE control.nsr_delivery SET status = $2, doc = $3, updated_at = now()${status === 'DELIVERY_FAILED' ? '' : ', payload = NULL'} WHERE id = $1`, [id, status, JSON.stringify(d)]);
      await audit(t, 'NSR_RECONCILED', id, operator, { outcome, status, correlation_id: d.correlation_id });
      if (r.batch_id) {
        await households(t, r.batch_id, id, status, { outcome: `OPERATOR_${outcome}`, reason: note, correlation_id: d.correlation_id, at: d.reconciliation.at });
        await settle(t, r.batch_id);
      }
    });
    jobs.kick();
    return summary(await get(id));
  }
  async function list(query) {
    const page = Math.max(1, Math.floor(Number(query.page)) || 1), size = Math.min(200, Math.max(1, Number(query.page_size) || 50));
    const where = ['true'], params = [size, (page - 1) * size];
    const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (query.status) add('status = ?', String(query.status));
    if (query.batch_id) add('batch_id = ?', String(query.batch_id));
    if (query.household_serial) add("doc->'households' @> ?::jsonb", JSON.stringify([{ household_serial: String(query.household_serial) }]));
    const { rows } = await db.q(`SELECT *, count(*) OVER ()::int AS total FROM control.nsr_delivery WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id LIMIT $1 OFFSET $2`, params);
    const total = rows.length ? rows[0].total : 0;
    return { items: rows.map(summary), page, page_size: size, total, has_more: page * size < total };
  }
  const detail = async (id) => { const r = await get(id); return { ...summary(r), attempts: r.doc.attempts }; };

  // ---- for the batch page -------------------------------------------------------------------------------------------------
  async function view(b) {
    const [households_, deliveries, open, returned] = await Promise.all([
      countHouseholds(db.q, b.id),
      db.q('SELECT status, count(*)::int AS n FROM control.nsr_delivery WHERE batch_id = $1 GROUP BY 1', [b.id]),
      db.q("SELECT * FROM control.nsr_delivery WHERE batch_id = $1 AND status IN ('REJECTED', 'RETRY_SCHEDULED', 'CONFIRMATION_PENDING', 'DELIVERY_FAILED') ORDER BY created_at LIMIT $2", [b.id, LIST_SHOWN]),
      db.q("SELECT serial, member_count, review_reason FROM staging.household WHERE batch_id = $1 AND status = 'RETURNED' ORDER BY serial", [b.id]),
    ]);
    return {
      webhook_enabled: cfg.enabled, auto_send: cfg.autoSend, commit_check: infra.NSR_COMMIT_CHECK, households: households_, deliveries: Object.fromEntries(deliveries.rows.map((r) => [r.status, r.n])),
      problems: open.rows.map((r) => { const s = summary(r); return { id: s.id, status: s.status, households: s.households.length, attempt_count: s.attempt_count, next_attempt_at: s.next_attempt_at, last_reason: s.last_reason }; }),
      returned: returned.rows.map((r) => ({ household_serial: r.serial, members: r.member_count, reason: r.review_reason })),
    };
  }

  // ---- GET /api/v1/records: approved and loaded records, oldest change first -------------------------------------------------
  // One entry per person: the newest approved version, or else the newest loaded one.
  async function records(q, view_) {
    const { rows } = await db.q(`WITH x AS (
        SELECT l.internal_record_id AS id, l.record, l.loaded_at AS at, l.batch_id, l.id AS seq, 0 AS rank FROM loaded.record l WHERE NOT EXISTS (SELECT 1 FROM loaded.record n WHERE n.internal_record_id = l.internal_record_id AND n.id > l.id)
        UNION ALL SELECT m.record_id, m.record, b.decided_at, m.batch_id, m.row_no, 1 FROM staging.approved_member m JOIN control.import_batch b ON b.id = m.batch_id),
      one AS (SELECT DISTINCT ON (id) x.*, COALESCE(b.origin, 'UPLOAD') AS origin FROM x LEFT JOIN control.import_batch b ON b.id = x.batch_id ORDER BY id, rank DESC, at DESC)
      SELECT *, count(*) OVER ()::int AS total FROM one WHERE ($1::timestamptz IS NULL OR at > $1) AND ($2::text IS NULL OR (origin = 'PUSH') = ($2 = 'openg2p-push')) ORDER BY at, id LIMIT $3 OFFSET $4`,
    [q.since === null ? null : new Date(q.since), q.changedBy || null, q.pageSize, (q.page - 1) * q.pageSize]);
    const ids = rows.map((r) => r.id);
    const versions = new Map((await db.q('SELECT internal_record_id AS id, count(*)::int AS n, min(loaded_at) AS first FROM loaded.record WHERE internal_record_id = ANY($1) GROUP BY 1', [ids])).rows.map((r) => [r.id, r]));
    const total = rows.length ? rows[0].total : 0;
    return {
      ok: true, view: view_,
      items: rows.map((r) => {
        const v = versions.get(r.id) || { n: 0, first: r.at }, rec = crypt.openRecord(r.record);
        return { record: R.expandRecord(view_ === 'full' ? rec : R.maskRecord(rec)), meta: { version: v.n + r.rank, received_at: iso(v.first), updated_at: iso(r.at), origin: r.origin === 'PUSH' ? 'openg2p-push' : 'databridge-ingestion' } };
      }),
      page: q.page, page_size: q.pageSize, total, has_more: q.page * q.pageSize < total,
    };
  }

  // ---- at every start -------------------------------------------------------------------------------------------------------------
  // Records and messages from before batches existed (see migration 005).
  async function adoptEarlierRecords() {
    const fields = ((await db.q('SELECT fields FROM control.match_key_fields')).rows[0] || {}).fields || (await settings.current()).no_nin_match_fields;
    return db.tx(async (t) => {
      const why = 'From before approval was required. Upload the households again.';
      await t(`UPDATE control.nsr_delivery SET status = 'DELIVERY_FAILED', doc = (doc - 'messages') || jsonb_build_object('last_reason', $1::text) WHERE batch_id IS NULL AND status IN ('PENDING', 'RETRY_SCHEDULED')`, [why]);
      await t("UPDATE control.nsr_delivery SET doc = doc - 'messages' WHERE batch_id IS NULL AND doc ? 'messages'");
      const { rows } = await t('SELECT internal_record_id, record FROM control.legacy_outbound_record WHERE NOT checked ORDER BY internal_record_id FOR UPDATE');
      if (!rows.length) return 0;
      const sent = new Map();
      for (const d of (await t("SELECT id, doc, updated_at FROM control.nsr_delivery WHERE batch_id IS NULL AND status = 'ACCEPTED' ORDER BY created_at")).rows) for (const h of d.doc.households || []) for (const id of h.record_ids || []) sent.set(id, d);
      const moved = [];
      for (const r of rows) {
        const d = sent.get(r.internal_record_id);
        if (!d) { await t('UPDATE control.legacy_outbound_record SET checked = true, record = $2 WHERE internal_record_id = $1', [r.internal_record_id, JSON.stringify(crypt.sealRecord(r.record))]); continue; }
        moved.push({ internal_record_id: r.internal_record_id, household_serial: r.record.nsr_household_serial, ...identity(crypt, r.record, fields), record: crypt.sealRecord(r.record), delivery_id: d.id, ack_status: 'ACK', ingest_id: d.doc.correlation_id || null, loaded_at: iso(d.updated_at) });
      }
      await insertRows(t, 'loaded.record', ['internal_record_id text', 'household_serial text', 'nin_hash text', 'match_key text', 'content_hash text', 'record jsonb', 'delivery_id text', 'ack_status text', 'ingest_id text', 'loaded_at timestamptz'], moved, infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS);
      await t('DELETE FROM control.legacy_outbound_record WHERE internal_record_id = ANY($1)', [moved.map((m) => m.internal_record_id)]);
      await t('INSERT INTO control.match_key_fields (fields) VALUES ($1) ON CONFLICT DO NOTHING', [JSON.stringify(fields)]);
      return moved.length;
    });
  }
  // Approved batches that nobody is loading, for example approved while the webhook was off.
  async function resume() {
    if (!cfg.enabled) return;
    await db.tx(async (t) => { for (const r of (await t("SELECT id FROM control.import_batch b WHERE (status = 'APPROVED' AND $1) OR (status = 'LOADING' AND EXISTS (SELECT 1 FROM staging.household h WHERE h.batch_id = b.id AND h.status = 'STAGED'))", [automatic])).rows) await jobs.enqueue(t, r.id, 'LOAD'); });
  }
  // One-time copy of the JSON files used before PostgreSQL; the files stay in place. Only into empty tables, and
  // never a second time: the mark goes next to the migrations.
  async function importJsonFiles(files) {
    const read = (f) => (f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
    await db.tx(async (t) => {
      const first = await t("INSERT INTO control.schema_migration (name) VALUES ('json-files-imported') ON CONFLICT DO NOTHING");
      if (!first.rowCount || (await t('SELECT (SELECT count(*) FROM control.legacy_outbound_record) + (SELECT count(*) FROM control.nsr_delivery) + (SELECT count(*) FROM loaded.record) AS n')).rows[0].n !== '0') return;
      const records = Object.entries(read(files.records)).map(([id, v]) => ({ internal_record_id: id, record: v.record, meta: v.meta || {} }));
      const deliveries = Object.entries(read(files.deliveries)).map(([id, d]) => ({ id, status: d.status, doc: d, created_at: d.created_at || new Date().toISOString(), updated_at: d.updated_at || new Date().toISOString() }));
      await insertRows(t, 'control.legacy_outbound_record', ['internal_record_id text', 'record jsonb', 'meta jsonb'], records, infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS);
      await insertRows(t, 'control.nsr_delivery', ['id text', 'status text', 'doc jsonb', 'created_at timestamptz', 'updated_at timestamptz'], deliveries, infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS);
      if (records.length || deliveries.length) log(`Imported ${records.length} records and ${deliveries.length} NSIPA deliveries from the JSON files into PostgreSQL.`);
    });
  }
  async function prepare(jsonFiles) { await importJsonFiles(jsonFiles || {}); await adoptEarlierRecords(); await resume(); }

  return {
    load, commit, reconcileBatch, approved, transferNow, review, view, records, prepare, recover, tick, start, stop,
    listHouseholds, preview, submit, queue, retry, reconcile, list, detail, config: () => publicConfig(cfg),
  };
}

module.exports = { createLoader };
