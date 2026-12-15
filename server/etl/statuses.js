// Batch statuses (DataBridge ETL architecture, "Batch statuses") and the only table of allowed changes.
// Every change goes through transition(): checked, made under a row lock in the caller's transaction, written
// to control.batch_event and audited.
'use strict';

// status -> next: the statuses it may change to; at: the column that records when the batch got there.
const STATUSES = {
  RECEIVED: { next: ['LANDED', 'STOPPED'], at: null }, // submitted_at
  LANDED: { next: ['TRANSFORMED', 'STOPPED'], at: 'landed_at' },
  TRANSFORMED: { next: ['PENDING_APPROVAL'], at: 'transformed_at' },
  PENDING_APPROVAL: { next: ['APPROVED', 'REJECTED'], at: 'approval_requested_at' },
  APPROVED: { next: ['LOADING'], at: 'decided_at' },
  REJECTED: { next: ['PENDING_APPROVAL'], at: 'decided_at' }, // only on the SUSPICIOUS_UPDATES route
  LOADING: { next: ['ACKNOWLEDGED', 'PARTIALLY_LOADED', 'RETURNED_FOR_REVIEW'], at: 'loading_at' },
  RETURNED_FOR_REVIEW: { next: ['PENDING_APPROVAL'], at: 'returned_at' },
  // RECONCILED straight from ACKNOWLEDGED: NSR_COMMIT_CHECK=none, so the registry's save is not confirmed.
  ACKNOWLEDGED: { next: ['LOADED', 'PARTIALLY_LOADED', 'RECONCILED'], at: 'acknowledged_at' },
  LOADED: { next: ['RECONCILED'], at: 'loaded_at' },
  PARTIALLY_LOADED: { next: ['RECONCILED'], at: 'loaded_at' },
  RECONCILED: { next: [], at: 'reconciled_at' },
  STOPPED: { next: [], at: 'stopped_at' },
};
// Columns a caller may set together with the status.
const SETTABLE = new Set(['decision_reason', 'reject_route', 'stop_reason', 'batch_hash', 'rule_version', 'stage_counts', 'report',
  'transfer_ref', 'transferred_by', 'transferred_at', 'transfer_result', 'rows_uploaded', 'rows_passed', 'rows_with_issues', 'rows_excluded']);
const JSON_COLUMNS = new Set(['stage_counts', 'report', 'transfer_result']);
const HTTP = { NOT_FOUND: 404, SAME_PERSON: 403, STATUS_NOT_ALLOWED: 409 };

class TransitionError extends Error { constructor(code, message) { super(message); this.code = code; this.status = HTTP[code]; } }

const isAllowed = (from, to) => Object.hasOwn(STATUSES, from) && STATUSES[from].next.includes(to);

// t: query function of the open transaction. who: { actor, role, origin }. opts: { set, detail }.
async function transition(db, t, id, to, who, opts) {
  opts = opts || {};
  const b = (await t('SELECT * FROM control.import_batch WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!b) throw new TransitionError('NOT_FOUND', 'Batch not found.');
  if (!isAllowed(b.status, to)) throw new TransitionError('STATUS_NOT_ALLOWED', `A batch cannot go from ${b.status} to ${to}.`);
  if (b.status === 'REJECTED' && b.reject_route !== 'SUSPICIOUS_UPDATES') throw new TransitionError('STATUS_NOT_ALLOWED', 'A rejected batch is corrected at the source and uploaded again.');
  const decision = to === 'APPROVED' || to === 'REJECTED';
  // Maker-checker. The table has the same rule as a CHECK constraint; no setting switches it off.
  if (decision && (!who.actor || who.actor === 'system' || who.actor === b.submitted_by)) throw new TransitionError('SAME_PERSON', 'You sent this batch. Another person must approve it.');

  const cols = ['status = $2'], params = [id, to];
  const put = (k, v) => { params.push(v); cols.push(`${k} = $${params.length}`); };
  for (const [k, v] of Object.entries(opts.set || {})) {
    if (!SETTABLE.has(k)) throw new Error(`transition() cannot set ${k}`);
    put(k, JSON_COLUMNS.has(k) && v !== null ? JSON.stringify(v) : v);
  }
  if (decision) put('decided_by', who.actor);
  // Back for a new decision: the earlier one stays in batch_event and the audit log.
  if (to === 'PENDING_APPROVAL') cols.push('decided_by = NULL', 'decided_at = NULL', 'reject_route = NULL');
  if (STATUSES[to].at) cols.push(`${STATUSES[to].at} = now()`);
  const out = await t(`UPDATE control.import_batch SET ${cols.join(', ')} WHERE id = $1 RETURNING *`, params);
  await recordStatus(db, t, id, b.status, to, who, opts.detail);
  return out.rows[0];
}

async function recordStatus(db, t, id, from, to, who, detail) {
  await t("INSERT INTO control.batch_event (batch_id, kind, from_status, to_status, actor, detail) VALUES ($1, 'STATUS', $2, $3, $4, $5)",
    [id, from, to, who.actor || 'system', JSON.stringify(detail ? { note: String(detail).slice(0, 1000) } : {})]);
  await db.audit({ actor: who.actor, role: who.role, action: `BATCH_${to}`, target: id, detail, origin: who.origin || 'server' }, t);
}
// The first status of a batch that was just inserted.
const created = (db, t, id, who, detail) => recordStatus(db, t, id, null, 'RECEIVED', who, detail);

// A stage result that is not a status change (counts, a resume after a crash).
const stageEvent = (t, id, actor, detail) => t("INSERT INTO control.batch_event (batch_id, kind, actor, detail) VALUES ($1, 'STAGE', $2, $3)", [id, actor || 'system', JSON.stringify(detail)]);

module.exports = { STATUSES, isAllowed, transition, created, stageEvent, TransitionError };
