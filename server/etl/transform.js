// Transform: clean -> map -> validate -> find duplicates -> check households, then staging and rejects.
// The rules are the ones in prototype/engine.js, server/records.js and the NSIPA household mapper; this file
// only runs them in order. Rows are checked in chunks that are stored as they finish (staging.work_row), so a job
// that is taken over continues there. Everything after that is one transaction.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const SCHEMA = require('../../prototype/schema.js');
const DB = require('../../prototype/engine.js');
const R = require('../records.js');
const { buildHousehold } = require('../integrations/nsr/household-mapper.js');
const { transition, stageEvent } = require('./statuses.js');
const { StopBatch } = require('./errors.js');

const SYSTEM = { actor: 'system', origin: 'server' };
const SERIAL = /^[A-Za-z0-9._\/-]{1,100}$/; // what the send API accepts as a household serial
// Not part of "did this person's details change?": they follow from the household, the source or the system.
const NOT_CONTENT = new Set(['internal_record_id', 'member_count', 'household_name', 'data_source', 'synthetic', 'is_household_head']);
// Which rules a batch was checked with: a fingerprint of the rule files.
const RULE_VERSION = crypto.createHash('sha256').update(['../../prototype/engine.js', '../../prototype/schema.js', '../records.js', '../integrations/nsr/mapping.json']
  .map((f) => fs.readFileSync(require.resolve(f), 'utf8').replace(/\r\n/g, '\n')).join('\0')).digest('hex').slice(0, 12);

const low = (v) => String(v === undefined || v === null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase();
const contentOf = (rec) => Object.fromEntries(Object.entries(rec).filter(([k]) => !NOT_CONTENT.has(k)));
const issue = (rule, field, reason) => ({ rule, field, reason });

// What is stored next to a record to recognise the person and a change of details. Keyed hashes only.
const identity = (crypt, rec, fields) => ({
  nin_hash: rec.nin ? crypt.hash('nin', rec.nin) : null,
  match_key: crypt.hash('match', JSON.stringify(fields.map((f) => low(rec[f])))),
  content_hash: crypt.hash('content', R.hash(contentOf(rec))),
});

// columns: ['name type', ...] of the rows (objects). Written DATABRIDGE_DB_WRITE_CHUNK_ROWS at a time.
async function insertRows(t, table, columns, rows, size) {
  const names = columns.map((c) => c.split(' ')[0]).join(', ');
  for (let i = 0; i < rows.length; i += size) {
    await t(`INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_to_recordset($1::jsonb) AS x(${columns.join(', ')})`, [JSON.stringify(rows.slice(i, i + size))]);
  }
}

function createTransform({ db, settings, crypt, jobs, mode, nsr }, extract) {
  const { infra } = settings;
  const engine = DB.createEngine(SCHEMA, { replica: false });
  const insert = (t, table, columns, rows) => insertRows(t, table, columns, rows, infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS);

  // ---- one row ------------------------------------------------------------------------------------
  // raw: the cells in the order of the batch's columns, or (pushed records) the record itself.
  function checkRow(b, raw) {
    let rec, issues = [];
    if (b.origin === 'PUSH') rec = raw;
    else {
      const row = DB.cleanRow(Object.fromEntries(b.columns.map((c, i) => [c, raw[i] === undefined || raw[i] === null ? '' : raw[i]])));
      const mapped = engine.applyMapping(b.mapping, row);
      issues = mapped.issues.map((x) => issue(x.code, x.field, x.message));
      const canonical = engine.deriveRow(mapped.out, {}, { name: b.source_name });
      // Demo mode holds test data only. Otherwise a file is real unless it says it is not.
      canonical.synthetic = mode === 'demo' || /^(1|y|yes|true)$/i.test(row.synthetic || '');
      rec = DB.backendRecord(SCHEMA, { raw: row, canonical });
    }
    const v = R.validateRecord(rec, { mode });
    const reported = new Set(issues.map((i) => i.field));
    for (const e of v.errors) if (!reported.has(e.field)) issues.push(issue(e.code, e.field, e.message));
    const serial = typeof rec.nsr_household_serial === 'string' ? rec.nsr_household_serial.trim() : '';
    if (serial && !SERIAL.test(serial)) issues.push(issue('FIELD_VALIDATION_FAILED', 'nsr_household_serial', 'nsr_household_serial may hold letters, digits and . _ / - only (at most 100)'));
    const warnings = v.warnings.filter((w) => w.code !== 'CONSENT_NOT_GIVEN').map(({ code, field, message }) => ({ code, field, message })); // consent is a household rule
    return { record: issues.length ? null : v.record, issues, serial: serial.slice(0, 100).replace(/\0/g, ''), warnings };
  }
  function workRow(b, fields, rowNo, stored) {
    const r = checkRow(b, crypt.open(stored));
    const base = { batch_id: b.id, row_no: rowNo, serial: r.serial || `(row ${rowNo})`, issues: r.issues, warnings: r.warnings };
    if (!r.record) return { ...base, status: 'FAILED' };
    const c = r.record;
    return {
      ...base, status: 'VALID', record_id: c.internal_record_id, ...identity(crypt, c, fields), record: crypt.sealRecord(c),
      person_key: crypt.hash('person', JSON.stringify([c.nsr_household_serial, low(c.given_name), low(c.family_name), c.birth_date])),
    };
  }
  const WORK_COLUMNS = ['batch_id text', 'row_no int', 'serial text', 'issues jsonb', 'warnings jsonb', 'status text', 'record_id text', 'nin_hash text', 'match_key text', 'person_key text', 'content_hash text', 'record jsonb'];

  // ---- job TRANSFORM --------------------------------------------------------------------------------
  async function run(job, ctx) {
    const b = (await db.q('SELECT * FROM control.import_batch WHERE id = $1', [job.batch_id])).rows[0];
    if (b.status !== 'LANDED') return undefined;
    if (b.origin !== 'PUSH') {
      const m = (await db.q('SELECT rows FROM control.mapping_version WHERE source_id = $1 AND version = $2', [b.source_id, b.mapping_version])).rows[0];
      if (!m) throw new StopBatch('The field mapping of this batch was not found.');
      b.mapping = m.rows;
    }
    // The match fields are fixed when the batch starts, also for a worker that takes it over.
    const started = (await db.q("SELECT detail FROM control.batch_event WHERE batch_id = $1 AND kind = 'STAGE' AND detail ? 'match_fields' ORDER BY id DESC LIMIT 1", [b.id])).rows[0];
    const cfg = await settings.current();
    const fields = started ? started.detail.match_fields : cfg.no_nin_match_fields;
    let at = (await db.q('SELECT COALESCE(max(row_no), 0) AS n FROM staging.work_row WHERE batch_id = $1', [b.id])).rows[0].n;
    if (!started) await ctx.tx((t) => stageEvent(t, b.id, 'system', { note: 'Checking rows', match_fields: fields }));
    else if (at) await ctx.tx((t) => stageEvent(t, b.id, 'system', { note: `Continued after an interruption at row ${at + 1}` }));

    for (;;) {
      if (ctx.stopping()) return { againMs: 0 };
      const { rows } = await db.q('SELECT row_no, raw FROM landing.raw_row WHERE batch_id = $1 AND row_no > $2 ORDER BY row_no LIMIT $3', [b.id, at, infra.DATABRIDGE_TRANSFORM_CHUNK_ROWS]);
      if (!rows.length) break;
      const out = rows.map((r) => workRow(b, fields, r.row_no, r.raw));
      await ctx.tx((t) => insert(t, 'staging.work_row', WORK_COLUMNS, out));
      at = rows[rows.length - 1].row_no;
    }
    await ctx.tx((t) => finish(t, b, fields, cfg, ctx));
    return undefined;
  }

  // ---- duplicates -------------------------------------------------------------------------------------
  const plus = (rule, field, reason) => `w.issues || jsonb_build_array(jsonb_build_object('rule', '${rule}', 'field', '${field}', 'reason', ${reason}))`;
  const warn = (code, message, more) => `jsonb_build_array(jsonb_build_object('code', '${code}', 'message', ${message}${more || ''}))`;
  async function findDuplicates(t, id, push) {
    // A record that was pushed again: the last version counts.
    if (push) {
      await t(`UPDATE staging.work_row w SET status = 'DUPLICATE', issues = ${plus('REPLACED', 'internal_record_id', "'A later version of this record is in row ' || f.last_row")}
        FROM (SELECT row_no, max(row_no) OVER (PARTITION BY record_id) AS last_row FROM staging.work_row WHERE batch_id = $1 AND status = 'VALID') f
        WHERE w.batch_id = $1 AND w.row_no = f.row_no AND f.last_row <> f.row_no`, [id]);
    }
    // The same NIN again in this file. Same household: only the extra row goes. Another household: nobody can be
    // in two, so the later household is held.
    await t(`UPDATE staging.work_row w SET status = CASE WHEN f.serial = f.first_serial THEN 'DUPLICATE' ELSE 'FAILED' END,
        issues = ${plus('DUPLICATE_IN_FILE', 'nin', "'Same NIN as row ' || f.first_row || CASE WHEN f.serial = f.first_serial THEN '' ELSE ', in household ' || f.first_serial END")}
      FROM (SELECT row_no, serial, first_value(row_no) OVER p AS first_row, first_value(serial) OVER p AS first_serial FROM staging.work_row
            WHERE batch_id = $1 AND status = 'VALID' AND nin_hash IS NOT NULL WINDOW p AS (PARTITION BY nin_hash ORDER BY row_no)) f
      WHERE w.batch_id = $1 AND w.row_no = f.row_no AND f.first_row <> f.row_no`, [id]);
    // The same name and date of birth again in one household, where a NIN does not tell them apart.
    await t(`UPDATE staging.work_row w SET status = 'DUPLICATE', issues = ${plus('DUPLICATE_IN_FILE', 'given_name', "'Same name and date of birth as row ' || f.first_row || ' of this household'")}
      FROM (SELECT row_no, nin_hash, first_value(row_no) OVER p AS first_row FROM staging.work_row
            WHERE batch_id = $1 AND status = 'VALID' WINDOW p AS (PARTITION BY person_key ORDER BY (nin_hash IS NULL), row_no)) f
      WHERE w.batch_id = $1 AND w.row_no = f.row_no AND f.first_row <> f.row_no AND f.nin_hash IS NULL`, [id]);
    await t(`UPDATE staging.work_row w SET status = 'FAILED', issues = ${plus('DUPLICATE_IN_FILE', 'internal_record_id', "'Same record ID as row ' || f.first_row")}
      FROM (SELECT row_no, first_value(row_no) OVER (PARTITION BY record_id ORDER BY row_no) AS first_row FROM staging.work_row WHERE batch_id = $1 AND status = 'VALID') f
      WHERE w.batch_id = $1 AND w.row_no = f.row_no AND f.first_row <> f.row_no`, [id]);

    // Already in Loaded records: found by NIN, else by record ID, else by the match fields in the same household
    // when one side has no NIN. The newest version is the one to compare with.
    const loaded = (on) => t(`UPDATE staging.work_row w SET kind = CASE WHEN l.content_hash = w.content_hash THEN 'UNCHANGED' ELSE 'UPDATE' END, matched_loaded_id = l.id,
        record_id = CASE WHEN w.record_id LIKE 'UPL-%' THEN l.internal_record_id ELSE w.record_id END,
        warnings = w.warnings || CASE WHEN l.household_serial = w.serial THEN '[]'::jsonb ELSE ${warn('OTHER_HOUSEHOLD', "'Was loaded in household ' || l.household_serial")} END
          || CASE WHEN l.nin_hash <> w.nin_hash THEN ${warn('NIN_CHANGED', "'The NIN of this person is not the one that was loaded'")} ELSE '[]'::jsonb END
      FROM (SELECT DISTINCT ON (x.row_no) x.row_no AS for_row, l.* FROM staging.work_row x JOIN loaded.record l ON ${on}
            WHERE x.batch_id = $1 AND x.status = 'VALID' AND x.matched_loaded_id IS NULL ORDER BY x.row_no, l.id DESC) l
      WHERE w.batch_id = $1 AND w.row_no = l.for_row`, [id]);
    await loaded('l.nin_hash = x.nin_hash');
    await loaded('l.internal_record_id = x.record_id');
    await loaded('l.match_key = x.match_key AND l.household_serial = x.serial AND (l.nin_hash IS NULL OR x.nin_hash IS NULL)');
    // In a batch that is approved and on its way: that version is newer, so compare with it.
    const approved = (on) => t(`UPDATE staging.work_row w SET kind = CASE WHEN a.content_hash = w.content_hash THEN 'UNCHANGED' ELSE 'UPDATE' END,
        warnings = w.warnings || ${warn('IN_APPROVED_BATCH', "'Also in approved batch ' || a.batch_id", ", 'batch_id', a.batch_id")}
      FROM (SELECT DISTINCT ON (x.row_no) x.row_no, m.batch_id, m.content_hash FROM staging.work_row x JOIN staging.approved_member m ON ${on}
            WHERE x.batch_id = $1 AND x.status = 'VALID' AND NOT x.warnings @> '[{"code": "IN_APPROVED_BATCH"}]' ORDER BY x.row_no, m.batch_id DESC) a
      WHERE w.batch_id = $1 AND w.row_no = a.row_no`, [id]);
    await approved('m.nin_hash = x.nin_hash');
    await approved('m.match_key = x.match_key AND m.serial = x.serial AND (m.nin_hash IS NULL OR x.nin_hash IS NULL)');

    // No NIN to prove it: somebody with the same details in another household. A person decides at approval.
    const from = (place, batch, serial, record, join) => `SELECT x.row_no, '${place}' AS place, ${batch} AS batch_id, ${serial} AS serial, ${record} AS record_id FROM staging.work_row x JOIN ${join}
      WHERE x.batch_id = $1 AND x.status = 'VALID' AND x.kind = 'NEW' AND (x.nin_hash IS NULL OR o.nin_hash IS NULL)`;
    await t(`UPDATE staging.work_row w SET possible_duplicate = p.found FROM (
        SELECT row_no, jsonb_agg(DISTINCT jsonb_build_object('where', place, 'batch_id', batch_id, 'household_serial', serial, 'record_id', record_id)) AS found FROM (
          ${from('LOADED', 'o.batch_id', 'o.household_serial', 'o.internal_record_id', 'loaded.record o ON o.match_key = x.match_key')}
          UNION ALL ${from('APPROVED', 'o.batch_id', 'o.serial', 'o.record_id', 'staging.approved_member o ON o.match_key = x.match_key')}
          UNION ALL ${from('FILE', 'o.batch_id', 'o.serial', 'o.record_id', "staging.work_row o ON o.batch_id = $1 AND o.match_key = x.match_key AND o.row_no < x.row_no AND o.serial <> x.serial AND o.status = 'VALID'")}
        ) f GROUP BY row_no) p
      WHERE w.batch_id = $1 AND w.row_no = p.row_no`, [id]);
    // Waiting in another batch: a warning only.
    await t(`UPDATE staging.work_row w SET warnings = w.warnings || p.found FROM (
        SELECT row_no, jsonb_agg(jsonb_build_object('code', 'IN_PENDING_BATCH', 'batch_id', batch_id, 'message', 'Also in batch ' || batch_id || ', which waits for approval')) AS found FROM (
          SELECT x.row_no, m.batch_id FROM staging.work_row x JOIN staging.pending_member m ON m.nin_hash = x.nin_hash WHERE x.batch_id = $1 AND x.status = 'VALID' AND m.batch_id <> $1
          UNION SELECT x.row_no, m.batch_id FROM staging.work_row x JOIN staging.pending_member m ON m.match_key = x.match_key AND (m.nin_hash IS NULL OR x.nin_hash IS NULL) WHERE x.batch_id = $1 AND x.status = 'VALID' AND m.batch_id <> $1
        ) f GROUP BY row_no) p
      WHERE w.batch_id = $1 AND w.row_no = p.row_no`, [id]);
  }

  // Stored match keys follow the setting no_nin_match_fields. Runs under the lock that finish() holds.
  async function keepMatchKeys(t, fields) {
    const now = (await t('SELECT fields FROM control.match_key_fields')).rows[0];
    if (now && JSON.stringify(now.fields) === JSON.stringify(fields)) return;
    if (now) {
      for (const [table, key, type] of [['loaded.record', 'id', 'bigint'], ['staging.member', "batch_id || ':' || row_no", 'text']]) {
        for (let last = null; ;) {
          const { rows } = await t(`SELECT ${key} AS k, record FROM ${table} ${last === null ? '' : `WHERE ${key} > $2`} ORDER BY 1 LIMIT $1`, [infra.DATABRIDGE_TRANSFORM_CHUNK_ROWS, ...(last === null ? [] : [last])]);
          if (!rows.length) break;
          await t(`UPDATE ${table} SET match_key = x.m FROM jsonb_to_recordset($1::jsonb) AS x(k ${type}, m text) WHERE ${key} = x.k`,
            [JSON.stringify(rows.map((r) => ({ k: r.k, m: identity(crypt, crypt.openRecord(r.record), fields).match_key })))]);
          last = rows[rows.length - 1].k;
        }
      }
    }
    await t('INSERT INTO control.match_key_fields (fields) VALUES ($1) ON CONFLICT (only_row) DO UPDATE SET fields = $1', [JSON.stringify(fields)]);
  }

  // ---- households ---------------------------------------------------------------------------------------
  // The message a household becomes must fit the NSIPA Registry's limits, or it could never be sent.
  const limits = { maxMembers: nsr && nsr.maxMembers, allowSynthetic: nsr && nsr.enabled ? nsr.allowSynthetic : undefined };
  const maxMessage = nsr && nsr.maxBodyBytes ? nsr.maxBodyBytes - 1024 : Infinity; // 1024: header and signature
  const showNames = !['given_name', 'family_name', 'household_name'].some((f) => infra.DATABRIDGE_PII_FIELDS.includes(f));

  async function stageHouseholds(t, b) {
    let rest = [], after = null;
    for (;;) {
      const { rows } = await t(`SELECT row_no, serial, record_id, nin_hash, match_key, content_hash, kind, matched_loaded_id, warnings, possible_duplicate, record FROM staging.work_row
        WHERE batch_id = $1 AND status = 'VALID' ${after ? 'AND (serial, row_no) > ($3, $4)' : ''} ORDER BY serial, row_no LIMIT $2`, [b.id, infra.DATABRIDGE_TRANSFORM_CHUNK_ROWS, ...(after ? [after.serial, after.row_no] : [])]);
      const groups = new Map();
      for (const r of rest.concat(rows)) { if (!groups.has(r.serial)) groups.set(r.serial, []); groups.get(r.serial).push(r); }
      rest = [];
      if (rows.length) { // the last household may go on in the next page
        after = rows[rows.length - 1];
        rest = groups.get(after.serial);
        groups.delete(after.serial);
      }
      if (groups.size) await stagePage(t, b, groups);
      if (!rows.length) return;
    }
  }
  async function stagePage(t, b, groups) {
    const households = [], members = [], held = [], unchanged = [];
    // Nobody's details changed. It is still an update when somebody left the household since it was loaded.
    const same = [...groups.values()].filter((g) => g.every((m) => m.kind === 'UNCHANGED') && g[0].matched_loaded_id);
    const size = new Map(!same.length ? [] : (await t(`SELECT l.id, (SELECT count(*)::int FROM loaded.record x WHERE x.household_serial = l.household_serial AND x.batch_id IS NOT DISTINCT FROM l.batch_id AND x.delivery_id IS NOT DISTINCT FROM l.delivery_id) AS n
      FROM loaded.record l WHERE l.id = ANY($1)`, [same.map((g) => g[0].matched_loaded_id)])).rows.map((r) => [r.id, r.n]));
    for (const [serial, rows] of groups) {
      const first = rows[0].matched_loaded_id;
      if (rows.every((m) => m.kind === 'UNCHANGED') && (!first || size.get(first) === rows.length)) { unchanged.push(serial); continue; }
      const records = rows.map((m) => ({ ...crypt.openRecord(m.record), internal_record_id: m.record_id }));
      if (b.origin !== 'PUSH') engine.deriveHousehold(records); // a pushed record states its own household size
      const h = buildHousehold(serial, records, limits);
      const errors = h.errors.map((e) => issue(e.code, e.field, e.message));
      if (!errors.length && Buffer.byteLength(JSON.stringify(h.message)) > maxMessage) errors.push(issue('HOUSEHOLD_TOO_LARGE', 'nsr_household_serial', `This household does not fit in one message (${nsr.maxBodyBytes} bytes, NSR_WEBHOOK_MAX_BODY_BYTES)`));
      if (errors.length) { held.push({ serial, issues: errors }); continue; }
      const sent = h.warnings.filter((w) => ['VALUE_NOT_SENT', 'VALUE_GENERALISED'].includes(w.code)).map(({ code, field, message }) => ({ code, field, message }));
      households.push({
        batch_id: b.id, serial, kind: rows.some((m) => m.kind !== 'NEW') ? 'UPDATE' : 'NEW', name: showNames ? records[0].household_name || null : null, member_count: rows.length,
        content_hash: crypt.hash('household', h.content_hash), warnings: rows.flatMap((m) => m.warnings.map((w) => ({ ...w, row_no: m.row_no }))).concat(sent),
      });
      rows.forEach((m, i) => members.push({ ...m, batch_id: b.id, record: crypt.sealRecord(records[i]) }));
    }
    await insert(t, 'staging.household', ['batch_id text', 'serial text', 'kind text', 'name text', 'member_count int', 'content_hash text', 'warnings jsonb'], households);
    await insert(t, 'staging.member', ['batch_id text', 'row_no int', 'serial text', 'record_id text', 'nin_hash text', 'match_key text', 'content_hash text', 'kind text', 'matched_loaded_id bigint', 'possible_duplicate jsonb', 'warnings jsonb', 'record jsonb'], members);
    if (held.length) await t("UPDATE staging.work_row w SET status = 'HELD', issues = w.issues || x.issues FROM jsonb_to_recordset($2::jsonb) AS x(serial text, issues jsonb) WHERE w.batch_id = $1 AND w.serial = x.serial AND w.status = 'VALID'", [b.id, JSON.stringify(held)]);
    if (unchanged.length) await t(`UPDATE staging.work_row w SET status = 'UNCHANGED', issues = ${plus('ALREADY_LOADED', 'nsr_household_serial', "'Already loaded or approved, and nothing changed'")} WHERE w.batch_id = $1 AND w.serial = ANY($2) AND w.status = 'VALID'`, [b.id, unchanged]);
  }

  // ---- the rest of the batch, in one transaction ----------------------------------------------------------
  async function finish(t, b, fields, cfg, ctx) {
    const id = b.id;
    // One batch at a time looks for duplicates, so two batches with the same person always see each other.
    await t("SELECT pg_advisory_xact_lock(hashtext('databridge-duplicates'))");
    await keepMatchKeys(t, fields);
    await t('ANALYZE staging.work_row');
    await findDuplicates(t, id, b.origin === 'PUSH');
    // One failed row holds its whole household.
    await t("UPDATE staging.work_row w SET status = 'HELD' WHERE w.batch_id = $1 AND w.status = 'VALID' AND w.serial IN (SELECT serial FROM staging.work_row WHERE batch_id = $1 AND status = 'FAILED')", [id]);
    await stageHouseholds(t, b);

    await t(`INSERT INTO rejects.row (batch_id, row_no, serial, outcome, issues, raw)
      SELECT w.batch_id, w.row_no, w.serial, CASE w.status WHEN 'UNCHANGED' THEN 'DUPLICATE' ELSE w.status END,
        CASE WHEN w.status = 'HELD' AND w.issues = '[]' THEN jsonb_build_array(jsonb_build_object('rule', 'HOUSEHOLD_HELD', 'field', 'nsr_household_serial', 'reason', 'Another row of this household failed: row ' || f.failed)) ELSE w.issues END, r.raw
      FROM staging.work_row w JOIN landing.raw_row r ON r.batch_id = w.batch_id AND r.row_no = w.row_no
      LEFT JOIN (SELECT serial, string_agg(row_no::text, ', ' ORDER BY row_no) AS failed FROM staging.work_row WHERE batch_id = $1 AND status = 'FAILED' GROUP BY serial) f ON f.serial = w.serial
      WHERE w.batch_id = $1 AND w.status <> 'VALID'`, [id]);
    await t(`INSERT INTO rejects.household (batch_id, serial, reason, row_count, failed_rows)
      SELECT $1, serial, CASE WHEN bool_or(status = 'UNCHANGED') THEN 'ALREADY_LOADED' WHEN bool_or(status = 'FAILED') THEN 'VALIDATION_FAILED' ELSE 'HOUSEHOLD_RULE' END, count(*), count(*) FILTER (WHERE status = 'FAILED')
      FROM staging.work_row WHERE batch_id = $1 GROUP BY serial HAVING bool_or(status IN ('FAILED', 'HELD', 'UNCHANGED'))`, [id]);

    const c = (await t(`SELECT count(*)::int AS rows, count(DISTINCT serial)::int AS households,
        count(DISTINCT serial) FILTER (WHERE status = 'VALID')::int AS valid_households, count(*) FILTER (WHERE status = 'VALID')::int AS valid_members,
        count(*) FILTER (WHERE status = 'FAILED')::int AS failed_rows, count(*) FILTER (WHERE status = 'HELD')::int AS held_rows,
        count(*) FILTER (WHERE status IN ('DUPLICATE', 'UNCHANGED'))::int AS duplicates_removed,
        count(*) FILTER (WHERE status = 'VALID' AND kind = 'NEW')::int AS new_members, count(*) FILTER (WHERE status = 'VALID' AND kind = 'UPDATE')::int AS updated_members, count(*) FILTER (WHERE status = 'VALID' AND kind = 'UNCHANGED')::int AS unchanged_members,
        count(*) FILTER (WHERE status = 'VALID' AND possible_duplicate IS NOT NULL)::int AS possible_duplicates,
        count(*) FILTER (WHERE status = 'VALID' AND warnings @> '[{"code": "IN_PENDING_BATCH"}]')::int AS pending_batch_warnings
      FROM staging.work_row WHERE batch_id = $1`, [id])).rows[0];
    Object.assign(c, (await t("SELECT count(*) FILTER (WHERE reason <> 'ALREADY_LOADED')::int AS held_households, count(*) FILTER (WHERE reason = 'ALREADY_LOADED')::int AS unchanged_households FROM rejects.household WHERE batch_id = $1", [id])).rows[0]);
    Object.assign(c, (await t("SELECT count(*) FILTER (WHERE kind = 'NEW')::int AS new_households, count(*) FILTER (WHERE kind = 'UPDATE')::int AS updated_households, COALESCE(sum(jsonb_array_length(warnings)), 0)::int AS warnings FROM staging.household WHERE batch_id = $1", [id])).rows[0]);
    const landed = (await t('SELECT count(*)::int AS n FROM landing.raw_row WHERE batch_id = $1', [id])).rows[0].n;
    if (c.rows !== landed || c.rows !== c.valid_members + c.failed_rows + c.held_rows + c.duplicates_removed) throw new Error(`rows do not add up: ${JSON.stringify({ landed, ...c })}`);
    const set = { rule_version: RULE_VERSION, stage_counts: { ...b.stage_counts, transform: c }, rows_passed: c.valid_members, rows_with_issues: c.failed_rows, rows_excluded: c.held_rows + c.duplicates_removed };

    await t('DELETE FROM staging.work_row WHERE batch_id = $1', [id]);
    await ctx.done(t);
    const share = (c.held_households / c.households) * 100;
    const reason = share > cfg.hold_threshold_pct ? `${c.held_households} of ${c.households} households did not pass the checks (${Math.round(share * 10) / 10}%; the limit is ${cfg.hold_threshold_pct}%). This is likely the wrong file or field mapping.`
      : c.valid_households ? null : c.held_households ? 'No household passed the checks.' : 'Every household in this file is already loaded or approved, and nothing changed.';
    if (reason) {
      await t('DELETE FROM staging.household WHERE batch_id = $1', [id]);
      await transition(db, t, id, 'STOPPED', SYSTEM, { set: { ...set, stop_reason: reason }, detail: reason });
      return;
    }
    await t('ANALYZE staging.household (batch_id, serial, status, delivery_id), staging.member (batch_id, serial, row_no, record_id, nin_hash, match_key)'); // Load and the approver's page read this batch before autovacuum has seen it
    const hash = (await t('SELECT staging.batch_hash($1) AS h', [id])).rows[0].h;
    await transition(db, t, id, 'TRANSFORMED', SYSTEM, { set: { ...set, batch_hash: hash }, detail: `${c.valid_households} households (${c.valid_members} people) ready, ${c.held_households} households held` });
    await transition(db, t, id, 'PENDING_APPROVAL', SYSTEM);
  }

  // Batches that were validated in the browser before this version (see migration 004): their rows as received move
  // to Landing, and Transform checks them like any other batch.
  async function adoptBrowserBatches() {
    const { rows } = await db.q("SELECT id, source_id FROM control.import_batch b WHERE status = 'RECEIVED' AND EXISTS (SELECT 1 FROM control.batch_row r WHERE r.batch_id = b.id)");
    for (const b of rows) {
      const e = await extract.configuredEngine();
      await db.tx(async (t) => {
        const still = (await t("SELECT mapping_version FROM control.import_batch WHERE id = $1 AND status = 'RECEIVED' FOR UPDATE", [b.id])).rows[0];
        if (!still) return;
        const raws = (await t('SELECT raw FROM control.batch_row WHERE batch_id = $1 ORDER BY row_no', [b.id])).rows.map((r) => r.raw || {});
        e.state.mappings[b.source_id].rows = e.state.mappings[b.source_id].versions[still.mapping_version];
        await extract.landObjects(t, b.id, b.source_id, e, raws);
        await t('DELETE FROM control.batch_row WHERE batch_id = $1', [b.id]);
      });
    }
    // Nothing is left of its rows: say so, instead of waiting for ever.
    const why = 'The rows of this batch are no longer stored. Upload the file again.';
    for (const b of (await db.q(`SELECT id FROM control.import_batch b WHERE status = 'RECEIVED' AND origin <> 'PUSH' AND NOT EXISTS (SELECT 1 FROM control.batch_row r WHERE r.batch_id = b.id)
      AND NOT EXISTS (SELECT 1 FROM control.file_object f WHERE f.batch_id = b.id)`)).rows) await db.tx((t) => transition(db, t, b.id, 'STOPPED', SYSTEM, { set: { stop_reason: why }, detail: why }));
    return rows.length;
  }

  return { run, adoptBrowserBatches };
}

module.exports = { createTransform, identity, insertRows, RULE_VERSION };
