// What the approver sees of a batch. Values are masked with the build sheet's rules (server/records.js).
'use strict';
const R = require('../records.js');

function createReview({ db, settings, crypt }) {
  // A sample of the staged people, spread over the batch, then the first rows that were rejected.
  async function sample(id) {
    const n = (await settings.current()).approver_sample_size;
    const good = (await db.q(`SELECT row_no, kind, record FROM (SELECT m.*, row_number() OVER (ORDER BY row_no) AS i, count(*) OVER () AS total FROM staging.member m WHERE batch_id = $1) m
      WHERE (i - 1) % GREATEST(1, ceil(total::numeric / GREATEST($2::int, 1))::int) = 0 ORDER BY row_no LIMIT $2`, [id, n])).rows;
    const bad = (await db.q('SELECT row_no, outcome, issues FROM rejects.row WHERE batch_id = $1 ORDER BY row_no LIMIT $2', [id, n])).rows;
    return [
      ...good.map((m) => ({ row_no: m.row_no, source_ref: `row ${m.row_no}`, status: 'ACCEPTED', kind: m.kind, mapped: R.maskRecord(crypt.openRecord(m.record)), raw: null, issues: [] })),
      ...bad.map((r) => ({ row_no: r.row_no, source_ref: `row ${r.row_no}`, status: r.outcome === 'FAILED' ? 'INVALID' : r.outcome, mapped: null, raw: null, issues: r.issues.map((i) => ({ code: i.rule, field: i.field, severity: 'ERROR', message: i.reason })) })),
    ];
  }
  return { sample };
}

module.exports = { createReview };
