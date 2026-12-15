// Background jobs in PostgreSQL. Any number of processes may run workers: FOR UPDATE SKIP LOCKED gives each job
// to one of them, and a lease (renewed while the job runs) lets another take it over after a crash. Handlers
// store their progress as they go, so a job that is taken over continues where the last stored chunk ended.
'use strict';
const crypto = require('node:crypto');
const os = require('node:os');
const { StopBatch, LeaseLost } = require('./errors.js');

// handlers: { KIND: async (job, ctx) }. onStop(job, message): the batch cannot go on. onFailed(job, message): attempts used up.
function createJobs({ db, infra, handlers, onStop, onFailed, log }) {
  const me = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
  const leaseMs = infra.DATABRIDGE_JOB_LEASE_MS, pollMs = infra.DATABRIDGE_WORKER_POLL_MS;
  const running = new Set();
  let timer = null, stopped = true, pumping = null;

  // One open job per batch and kind: asking again changes nothing. runAfterMs delays the start.
  async function enqueue(t, batchId, kind, runAfterMs) {
    await t(`INSERT INTO control.job (batch_id, kind, run_after) VALUES ($1, $2, now() + make_interval(secs => $3))
      ON CONFLICT (batch_id, kind) WHERE status IN ('QUEUED', 'RUNNING') DO NOTHING`, [batchId, kind, (runAfterMs || 0) / 1000]);
  }
  async function claim() {
    const { rows } = await db.q(`UPDATE control.job SET status = 'RUNNING', attempts = attempts + 1, lease_owner = $1, lease_until = now() + make_interval(secs => $2)
      WHERE id = (SELECT id FROM control.job WHERE kind = ANY($3) AND ((status = 'QUEUED' AND run_after <= now()) OR (status = 'RUNNING' AND lease_until < now()))
        ORDER BY run_after, id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [me, leaseMs / 1000, Object.keys(handlers)]);
    return rows[0] || null;
  }

  async function run(job) {
    // guard(t): inside a transaction, proves this worker still holds the job. Every write of a handler starts with it.
    const guard = async (t) => {
      const { rowCount } = await t("SELECT 1 FROM control.job WHERE id = $1 AND status = 'RUNNING' AND lease_owner = $2 AND attempts = $3 FOR UPDATE", [job.id, me, job.attempts]);
      if (!rowCount) throw new LeaseLost();
    };
    const tx = (fn) => db.tx(async (t) => { await guard(t); return fn(t); });
    let beating = false; // a long transaction of the handler holds the job row: one waiting renewal is enough
    const beat = setInterval(() => {
      if (beating) return;
      beating = true;
      db.q("UPDATE control.job SET lease_until = now() + make_interval(secs => $3) WHERE id = $1 AND lease_owner = $2 AND status = 'RUNNING'", [job.id, me, leaseMs / 1000]).catch(() => {}).finally(() => { beating = false; });
    }, Math.max(1, Math.floor(leaseMs / 3)));
    const done = (t) => t("UPDATE control.job SET status = 'DONE', finished_at = now(), last_error = NULL WHERE id = $1 AND status = 'RUNNING'", [job.id]);
    try {
      if (job.attempts > infra.DATABRIDGE_JOB_MAX_ATTEMPTS) throw Object.assign(new Error(job.last_error || 'The server stopped each time this step ran'), { final: true });
      // ctx.done(t) closes the job in the handler's own last transaction, so the result and the job end together.
      const result = await handlers[job.kind](job, { tx, done, stopping: () => stopped });
      if (result && result.againMs !== undefined) { // not yet: look again later, without counting it as an attempt
        await tx((t) => t("UPDATE control.job SET status = 'QUEUED', attempts = attempts - 1, lease_until = NULL, run_after = now() + make_interval(secs => $2) WHERE id = $1", [job.id, result.againMs / 1000]));
        return;
      }
      await db.q("UPDATE control.job SET status = 'DONE', finished_at = now(), last_error = NULL WHERE id = $1 AND status = 'RUNNING' AND lease_owner = $2", [job.id, me]);
    } catch (e) {
      if (e instanceof LeaseLost) { log(`job ${job.kind} ${job.batch_id}: ${e.message}`); return; }
      try {
        if (e instanceof StopBatch) { await tx(async (t) => { await onStop(t, job, e.message); await done(t); }); return; }
        const final = e.final || job.attempts >= infra.DATABRIDGE_JOB_MAX_ATTEMPTS;
        log(`job ${job.kind} ${job.batch_id} attempt ${job.attempts} failed: ${e.message}`);
        await tx(async (t) => {
          await t(`UPDATE control.job SET status = $2, last_error = $3, run_after = now() + make_interval(secs => $4), lease_until = NULL, finished_at = CASE WHEN $2 = 'FAILED' THEN now() END WHERE id = $1`,
            [job.id, final ? 'FAILED' : 'QUEUED', String(e.message).slice(0, 500), (pollMs * 2 ** job.attempts) / 1000]);
          if (final) await onFailed(t, job, e.message);
        });
      } catch (e2) { if (!(e2 instanceof LeaseLost)) log(`job ${job.id}: could not record the failure: ${e2.message}`); } // the lease runs out and the job is tried again
    } finally { clearInterval(beat); }
  }

  // Fills the free places. Called by the timer, after each job, and by kick() when something was just queued.
  function pump() {
    if (!stopped && !pumping) pumping = fill().finally(() => { pumping = null; });
  }
  async function fill() {
    try {
      while (!stopped && running.size < infra.DATABRIDGE_WORKER_CONCURRENCY) {
        const job = await claim();
        if (!job) break;
        const p = run(job).finally(() => { running.delete(p); pump(); });
        running.add(p);
      }
    } catch (e) { if (!stopped) log(`job queue: ${e.message}`); }
  }
  const kick = () => { setImmediate(pump); };
  function start() {
    if (!infra.DATABRIDGE_WORKER_ENABLED || !stopped) return;
    stopped = false;
    timer = setInterval(pump, pollMs);
    timer.unref();
    kick();
  }
  // Waits for what is running, including a job that was being claimed at this moment.
  async function stop() { stopped = true; clearInterval(timer); await pumping; await Promise.allSettled([...running]); }

  return { enqueue, kick, start, stop, owner: me };
}

module.exports = { createJobs };
