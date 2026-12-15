// Approval: what the approver sees of a batch, possible duplicates, the hash check, the rejects download and the
// accounting of corrections. Values are masked with the build sheet's rules (server/records.js) everywhere except
// the two audited exceptions: staged rows for payload.view, and the rejects file for the operator who corrects it.
'use strict';
const DB = require('../../prototype/engine.js');
const R = require('../records.js');
const { stageEvent } = require('./statuses.js');
const { EtlError } = require('./errors.js');

const DUPLICATES_SHOWN = 100; // per request; the next ones follow once these are resolved
const RULES_SHOWN = 100;
const CSV_PAGE = 500;

function createReview({ db, settings, crypt }) {
  const person = (stored) => R.maskRecord(crypt.openRecord(stored));
  // Names of the fields that differ between two versions of a record. Never the values.
  function changedFields(a, b) {
    const [x, y] = [crypt.openRecord(a), crypt.openRecord(b)];
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !['internal_record_id', 'member_count', 'household_name', 'data_source', 'synthetic'].includes(k) && R.stable(x[k] === undefined ? null : x[k]) !== R.stable(y[k] === undefined ? null : y[k])).sort();
  }

  // ---- the approver's view --------------------------------------------------------------------------
  // n people spread over the whole batch. Up to half of them are updates, so a few updates in a large batch show.
  async function sample(id) {
    const n = (await settings.current()).approver_sample_size;
    const spread = async (where, limit) => (limit < 1 ? [] : (await db.q(`SELECT m.row_no, m.serial, m.kind, m.record, l.record AS before FROM (
        SELECT *, row_number() OVER (ORDER BY row_no) AS i, count(*) OVER () AS total FROM staging.member WHERE batch_id = $1 AND ${where}) m
      LEFT JOIN loaded.record l ON l.id = m.matched_loaded_id WHERE i * $2::bigint / total > (i - 1) * $2::bigint / total ORDER BY m.row_no`, [id, limit])).rows);
    const updates = await spread("kind = 'UPDATE'", Math.floor(n / 2));
    const others = await spread("kind <> 'UPDATE'", n - updates.length);
    const good = updates.concat(others).sort((a, b) => a.row_no - b.row_no);
    const bad = (await db.q('SELECT row_no, serial, outcome, issues FROM rejects.row WHERE batch_id = $1 ORDER BY row_no LIMIT $2', [id, n])).rows;
    return [
      ...good.map((m) => ({ row_no: m.row_no, source_ref: `Row ${m.row_no}`, household_serial: m.serial, status: 'ACCEPTED', kind: m.kind, changed: m.kind === 'UPDATE' && m.before ? changedFields(m.before, m.record) : [], mapped: person(m.record), raw: null, issues: [] })),
      ...bad.map((r) => ({ row_no: r.row_no, source_ref: `Row ${r.row_no}`, household_serial: r.serial, status: r.outcome === 'FAILED' ? 'INVALID' : r.outcome, kind: null, changed: [], mapped: null, raw: null, issues: r.issues.map((i) => ({ code: i.rule, field: i.field, severity: 'ERROR', message: i.reason })) })),
    ];
  }
  // People without a NIN whose details match somebody else: unresolved ones first.
  async function possibleDuplicates(id) {
    const { rows } = await db.q('SELECT row_no, serial, record, possible_duplicate, resolution, resolved_by, resolved_at FROM staging.member WHERE batch_id = $1 AND possible_duplicate IS NOT NULL ORDER BY (resolution IS NOT NULL), row_no LIMIT $2', [id, DUPLICATES_SHOWN]);
    const other = { // where: the query that finds the matching record
      LOADED: 'SELECT record FROM loaded.record WHERE batch_id IS NOT DISTINCT FROM $1 AND internal_record_id = $2 ORDER BY id DESC LIMIT 1',
      APPROVED: 'SELECT record FROM staging.member WHERE batch_id = $1 AND record_id = $2 ORDER BY row_no DESC LIMIT 1',
    };
    other.FILE = other.APPROVED;
    const out = [];
    for (const r of rows) {
      const matches = [];
      for (const m of r.possible_duplicate) {
        const hit = (await db.q(other[m.where], [m.batch_id, m.record_id])).rows[0];
        matches.push({ where: m.where, batch_id: m.batch_id, household_serial: m.household_serial, person: hit ? person(hit.record) : null, differs: hit ? changedFields(hit.record, r.record).filter((f) => f !== 'nsr_household_serial') : null });
      }
      out.push({ row_no: r.row_no, household_serial: r.serial, person: person(r.record), matches, resolution: r.resolution, resolved_by: r.resolved_by, resolved_at: r.resolved_at });
    }
    return out;
  }
  const unresolved = async (t, id) => (await t('SELECT count(*)::int AS n FROM staging.member WHERE batch_id = $1 AND possible_duplicate IS NOT NULL AND resolution IS NULL', [id])).rows[0].n;

  async function view(b) {
    const id = b.id;
    const [rows, duplicates, open, rules, pending, warnings, events, file, accounting] = await Promise.all([
      sample(id), possibleDuplicates(id), unresolved(db.q, id),
      db.q(`SELECT i->>'rule' AS rule, i->>'field' AS field, min(i->>'reason') AS example, count(*)::int AS rows, count(DISTINCT r.serial)::int AS households
        FROM rejects.row r, jsonb_array_elements(r.issues) i WHERE r.batch_id = $1 AND i->>'rule' <> 'HOUSEHOLD_HELD' GROUP BY 1, 2 ORDER BY rows DESC, rule, field LIMIT $2`, [id, RULES_SHOWN]),
      db.q(`SELECT w->>'batch_id' AS batch_id, count(DISTINCT m.row_no)::int AS people FROM staging.member m, jsonb_array_elements(m.warnings) w WHERE m.batch_id = $1 AND w->>'code' = 'IN_PENDING_BATCH' GROUP BY 1 ORDER BY 1`, [id]),
      db.q(`SELECT w->>'code' AS code, w->>'field' AS field, min(w->>'message') AS example, count(*)::int AS n FROM staging.household h, jsonb_array_elements(h.warnings) w WHERE h.batch_id = $1 AND w->>'code' <> 'IN_PENDING_BATCH' GROUP BY 1, 2 ORDER BY n DESC LIMIT $2`, [id, RULES_SHOWN]),
      db.q('SELECT at, kind, from_status, to_status, actor, detail FROM control.batch_event WHERE batch_id = $1 ORDER BY id', [id]),
      db.q('SELECT file_name, mime, size, sha256, uploaded_by, uploaded_at, deleted_at FROM control.file_object WHERE batch_id = $1', [id]),
      account(b),
    ]);
    return {
      rows, possible_duplicates: duplicates, unresolved_duplicates: open, reject_rules: rules.rows, pending_batches: pending.rows, warnings: warnings.rows,
      events: events.rows.map((e) => ({ ...e, detail: e.detail.note || '' })), file: file.rows[0] || null, accounting,
    };
  }

  // ---- decisions ---------------------------------------------------------------------------------------
  // Why this batch cannot be approved now, or null. b: the locked row. The caller has checked who approves.
  async function blocker(t, b) {
    const n = await unresolved(t, b.id);
    if (n) return new EtlError(409, 'UNRESOLVED_DUPLICATES', `${n} possible duplicate${n === 1 ? '' : 's'} must be resolved first.`);
    const households = (await t('SELECT count(*)::int AS n FROM staging.household WHERE batch_id = $1', [b.id])).rows[0].n;
    if (!households) return new EtlError(409, 'NOTHING_TO_LOAD', 'No household is left in this batch. Reject it.');
    const hash = (await t('SELECT staging.batch_hash($1) AS h', [b.id])).rows[0].h;
    if (!b.batch_hash || hash !== b.batch_hash) return new EtlError(409, 'BATCH_CHANGED', 'The stored households are not the ones that were checked. This batch cannot be approved; reject it and upload the file again.');
    return null;
  }

  // NEW_PERSON: not the person it looks like. DUPLICATE: the same person, so this household is wrong as it is and
  // goes to rejects as a whole (only complete households are sent).
  async function resolve(id, rowNo, resolution, who) {
    if (!['NEW_PERSON', 'DUPLICATE'].includes(resolution) || !Number.isInteger(rowNo)) throw new EtlError(400, 'INVALID_REQUEST', 'Send { "row_no": <number>, "resolution": "NEW_PERSON" or "DUPLICATE" }.');
    return db.tx(async (t) => {
      const b = (await t('SELECT * FROM control.import_batch WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!b) throw new EtlError(404, 'NOT_FOUND', 'Batch not found.');
      if (b.status !== 'PENDING_APPROVAL') throw new EtlError(409, 'ALREADY_DECIDED', 'This batch does not wait for a decision.');
      if (b.submitted_by === who.actor) throw new EtlError(403, 'SAME_PERSON', 'You sent this batch. Another person must decide.');
      const m = (await t('SELECT serial FROM staging.member WHERE batch_id = $1 AND row_no = $2 AND possible_duplicate IS NOT NULL AND resolution IS NULL', [id, rowNo])).rows[0];
      if (!m) throw new EtlError(409, 'ALREADY_RESOLVED', 'This row has no open question.');
      await db.audit({ ...who, action: 'DUPLICATE_RESOLVED', target: id, detail: `Row ${rowNo}: ${resolution === 'DUPLICATE' ? `the same person; household ${m.serial} held` : 'a new person'}` }, t);
      await t('UPDATE staging.member SET resolution = $3, resolved_by = $4, resolved_at = now() WHERE batch_id = $1 AND row_no = $2', [id, rowNo, resolution, who.actor]);
      if (resolution === 'DUPLICATE') await holdHousehold(t, b, m.serial, rowNo, who);
    });
  }
  async function holdHousehold(t, b, serial, rowNo, who) {
    const id = b.id;
    const people = (await t('SELECT row_no, kind FROM staging.member WHERE batch_id = $1 AND serial = $2', [id, serial])).rows;
    const kind = (await t('SELECT kind FROM staging.household WHERE batch_id = $1 AND serial = $2', [id, serial])).rows[0].kind;
    await t(`INSERT INTO rejects.row (batch_id, row_no, serial, outcome, issues, raw)
      SELECT m.batch_id, m.row_no, m.serial, CASE WHEN m.row_no = $3 THEN 'DUPLICATE' ELSE 'HELD' END,
        jsonb_build_array(jsonb_build_object('rule', CASE WHEN m.row_no = $3 THEN 'DUPLICATE_PERSON' ELSE 'HOUSEHOLD_HELD' END, 'field', 'nsr_household_serial',
          'reason', CASE WHEN m.row_no = $3 THEN 'The approver found that this person is already in another household' ELSE 'Row ' || $3 || ' of this household is a duplicate person' END)), r.raw
      FROM staging.member m JOIN landing.raw_row r ON r.batch_id = m.batch_id AND r.row_no = m.row_no WHERE m.batch_id = $1 AND m.serial = $2`, [id, serial, rowNo]);
    await t("INSERT INTO rejects.household (batch_id, serial, reason, row_count, failed_rows) VALUES ($1, $2, 'DUPLICATE', $3, 1)", [id, serial, people.length]);
    await t('DELETE FROM staging.household WHERE batch_id = $1 AND serial = $2', [id, serial]);
    const c = { ...b.stage_counts.transform };
    const add = (k, n) => { c[k] += n; };
    add('valid_households', -1); add('held_households', 1); add('valid_members', -people.length); add('held_rows', people.length - 1); add('duplicates_removed', 1);
    add(kind === 'UPDATE' ? 'updated_households' : 'new_households', -1);
    for (const p of people) add({ NEW: 'new_members', UPDATE: 'updated_members', UNCHANGED: 'unchanged_members' }[p.kind], -1);
    await t(`UPDATE control.import_batch SET stage_counts = jsonb_set(stage_counts, '{transform}', $2), rows_passed = $3, rows_excluded = $4, batch_hash = staging.batch_hash($1) WHERE id = $1`,
      [id, JSON.stringify(c), c.valid_members, c.held_rows + c.duplicates_removed]);
    await stageEvent(t, id, who.actor, { note: `Household ${serial} held: row ${rowNo} is a duplicate person` });
  }

  // ---- rows and downloads ----------------------------------------------------------------------------------
  // Every staged row, page by page: masked, or as stored for an audited request.
  async function rows(id, query, unmasked) {
    const size = Math.min(200, Math.max(1, Number(query.page_size) || 50)), page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const { rows: list } = await db.q('SELECT row_no, serial, kind, record, count(*) OVER ()::int AS total FROM staging.member WHERE batch_id = $1 ORDER BY row_no LIMIT $2 OFFSET $3', [id, size, (page - 1) * size]);
    return { view: unmasked ? 'full' : 'masked', items: list.map((m) => ({ row_no: m.row_no, household_serial: m.serial, kind: m.kind, record: unmasked ? crypt.openRecord(m.record) : person(m.record) })), page, page_size: size, total: list.length ? list[0].total : 0 };
  }

  // Every row of the held households as it was received, with the reason, in the layout of the file. The three
  // extra columns are ignored when the corrected file is uploaded.
  const EXTRA = ['databridge_row', 'databridge_result', 'databridge_reason'];
  async function* rejectsCsv(b) {
    const push = b.origin === 'PUSH';
    const columns = push ? R.CANONICAL : b.columns || [];
    const line = (cells) => cells.map(DB.csvCell).join(',') + '\r\n';
    yield line([...columns, ...EXTRA]);
    let after = null;
    for (;;) {
      const { rows: page } = await db.q(`SELECT r.serial, r.row_no, r.outcome, r.issues, r.raw FROM rejects.row r JOIN rejects.household h ON h.batch_id = r.batch_id AND h.serial = r.serial
        WHERE r.batch_id = $1 AND h.reason <> 'ALREADY_LOADED' ${after ? 'AND (r.serial, r.row_no) > ($3, $4)' : ''} ORDER BY r.serial, r.row_no LIMIT $2`, [b.id, CSV_PAGE, ...(after ? [after.serial, after.row_no] : [])]);
      if (!page.length) return;
      after = page[page.length - 1];
      yield page.map((r) => {
        const raw = crypt.open(r.raw);
        const cells = push ? columns.map((c) => (Array.isArray(raw[c]) ? raw[c].join(';') : raw[c])) : columns.map((c, i) => raw[i]);
        return line([...cells, r.row_no, { FAILED: 'Correct this row', DUPLICATE: 'Duplicate', HELD: 'Held with its household' }[r.outcome], r.issues.map((i) => `${i.field}: ${i.reason}`).join('; ')]);
      }).join('');
    }
  }

  // ---- corrections --------------------------------------------------------------------------------------------
  // How many of a batch's households are loaded, directly or through the batches that correct it.
  async function account(b) {
    const children = (await db.q(`WITH RECURSIVE c AS (SELECT id, status, submitted_at FROM control.import_batch WHERE parent_batch_id = $1
      UNION SELECT x.id, x.status, x.submitted_at FROM control.import_batch x JOIN c ON x.parent_batch_id = c.id) SELECT id, status FROM c ORDER BY submitted_at`, [b.id])).rows;
    const counts = b.stage_counts.transform;
    if (!counts) return { parent: b.parent_batch_id, children: children.map((c) => ({ ...c, households: 0 })), loaded_first: 0, still_open: 0 };
    const loadedIn = async (id) => (await db.q('SELECT DISTINCT household_serial AS s FROM loaded.record WHERE batch_id = $1', [id])).rows.map((r) => r.s);
    const own = new Set(await loadedIn(b.id));
    const held = new Set((await db.q("SELECT serial FROM rejects.household WHERE batch_id = $1 AND reason <> 'ALREADY_LOADED'", [b.id])).rows.map((r) => r.serial));
    let open = counts.held_households; // also after the rejects themselves were removed
    const done = new Set();
    const list = [];
    for (const c of children) {
      let n = 0;
      for (const s of await loadedIn(c.id)) {
        // A household that had no serial before counts for one of those; anything else in the file is not a correction.
        const blank = held.has(s) || !held.size ? s : [...held].find((h) => h.startsWith('(row ') && !done.has(h));
        if (own.has(s) || !blank || done.has(blank) || n >= open) continue;
        done.add(blank); n++;
      }
      open -= n;
      list.push({ ...c, households: n });
    }
    return { parent: b.parent_batch_id, children: list, loaded_first: own.size, still_open: open };
  }

  return { view, blocker, resolve, rows, rejectsCsv };
}

module.exports = { createReview };
