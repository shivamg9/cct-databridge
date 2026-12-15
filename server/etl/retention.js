// Retention: removes personal values that are no longer needed, store by store, batch by batch.
//   landing  rows as received        landing_retention_days                  once the batch is finished
//   files    uploaded files          file_retention_days (empty: as landing) once the batch is finished
//   rejects  held households         rejects_retention_days                  once the batch is finished
//   staging  checked households      staging_retention_after_reconcile_days  after RECONCILED only
// An unfinished batch keeps everything: its checks, decisions and counts still read these rows. loaded and control
// are permanent; the one exception is control.batch_row, which holds row values from before this pipeline.
'use strict';
const { stageEvent } = require('./statuses.js');

// Held as suspicious is not finished: such a batch can still go back to its approver.
const FINISHED = "(b.status IN ('RECONCILED', 'STOPPED') OR (b.status = 'REJECTED' AND b.reject_route IS DISTINCT FROM 'SUSPICIOUS_UPDATES'))";
const older = (at) => `${at} < now() - make_interval(days => $1)`;

function createRetention({ db, settings, files, log }) {
  const remove = (sql) => async (t, id) => (await t(sql, [id])).rowCount;
  // due: which batches b, for $1 days. has: there is something left to remove.
  const STORES = {
    landing: {
      days: (s) => s.landing_retention_days,
      due: `${FINISHED} AND ${older('COALESCE(b.landed_at, b.submitted_at)')}`,
      has: 'EXISTS (SELECT 1 FROM landing.raw_row r WHERE r.batch_id = b.id)',
      remove: remove('DELETE FROM landing.raw_row WHERE batch_id = $1'),
    },
    files: {
      days: (s) => s.file_retention_days || s.landing_retention_days,
      due: `${FINISHED} AND ${older('b.submitted_at')}`,
      has: 'EXISTS (SELECT 1 FROM control.file_object f WHERE f.batch_id = b.id AND f.deleted_at IS NULL)',
      // The file goes first. After a crash in between, the next run finds the line again and finishes.
      remove: async (t, id) => {
        const list = (await t('SELECT id, path FROM control.file_object WHERE batch_id = $1 AND deleted_at IS NULL FOR UPDATE', [id])).rows;
        for (const f of list) await files.remove(f.path);
        await t('UPDATE control.file_object SET deleted_at = now() WHERE id = ANY($1)', [list.map((f) => f.id)]);
        return list.length;
      },
    },
    rejects: {
      days: (s) => s.rejects_retention_days,
      due: `${FINISHED} AND ${older('COALESCE(b.transformed_at, b.stopped_at, b.submitted_at)')}`,
      has: 'EXISTS (SELECT 1 FROM rejects.row r WHERE r.batch_id = b.id)',
      remove: async (t, id) => {
        const n = (await t('DELETE FROM rejects.row WHERE batch_id = $1', [id])).rowCount;
        await t('DELETE FROM rejects.household WHERE batch_id = $1', [id]);
        return n;
      },
    },
    staging: {
      days: (s) => s.staging_retention_after_reconcile_days,
      due: `b.status = 'RECONCILED' AND ${older('b.reconciled_at')}`,
      has: 'EXISTS (SELECT 1 FROM staging.household h WHERE h.batch_id = b.id)',
      remove: remove('DELETE FROM staging.household WHERE batch_id = $1'), // members go with their household
    },
  };

  // One store of one batch, in its own transaction. Checked again under the lock; a batch that another process
  // holds waits for the next run.
  const purgeBatch = (store, id, days) => db.tx(async (t) => {
    const s = STORES[store];
    if (!(await t(`SELECT 1 FROM control.import_batch b WHERE ${s.due} AND b.id = $2 FOR UPDATE SKIP LOCKED`, [days, id])).rowCount) return 0;
    const n = await s.remove(t, id);
    await t('UPDATE control.import_batch SET purged = purged || jsonb_build_object($2::text, now()) WHERE id = $1', [id, store]);
    await stageEvent(t, id, 'system', { purged: store, rows: n, after_days: days });
    return n;
  });

  // Returns { landing: { batches, rows }, ... }. A problem with one batch does not stop the others.
  async function run() {
    const now = await settings.current(), out = {};
    for (const [store, s] of Object.entries(STORES)) {
      const days = s.days(now), sum = { batches: 0, rows: 0 };
      const due = (await db.q(`SELECT b.id FROM control.import_batch b WHERE ${s.due} AND ${s.has} ORDER BY b.submitted_at`, [days])).rows;
      for (const { id } of due) {
        try {
          const n = await purgeBatch(store, id, days);
          if (n) { sum.batches++; sum.rows += n; }
        } catch (e) { log(`Retention: ${store} of ${id} was not removed: ${e.message}`); }
      }
      out[store] = sum;
    }
    // Row values the console stored before this pipeline, and uploads that broke off and never became a batch.
    out.earlier = { rows: (await db.q(`DELETE FROM control.batch_row r USING control.import_batch b WHERE r.batch_id = b.id AND b.status NOT IN ('RECEIVED', 'PENDING_APPROVAL') AND ${older('b.submitted_at')}`, [now.landing_retention_days])).rowCount };
    out.incoming = { rows: await files.sweep('incoming', STORES.files.days(now) * 86400000) };

    const text = Object.entries(out).filter(([, v]) => v.rows).map(([k, v]) => `${k} ${v.rows}${v.batches ? ` (batches: ${v.batches})` : ''}`).join(', ');
    if (text) {
      await db.audit({ actor: 'system', action: 'RETENTION_RUN', target: 'retention', detail: `Removed: ${text}`, origin: 'server' });
      log(`Retention: removed ${text}.`);
    }
    return out;
  }
  return { run };
}

module.exports = { createRetention };
