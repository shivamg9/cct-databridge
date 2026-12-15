// Extract and Landing: receives files, API-source pulls and pushed records, makes a batch of each, and stores
// every row exactly as received (landing.raw_row). Nothing here looks at the values; Transform does.
'use strict';
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const busboy = require('busboy');
const SCHEMA = require('../../prototype/schema.js');
const DB = require('../../prototype/engine.js');
const R = require('../records.js');
const { transition, created, stageEvent } = require('./statuses.js');
const { StopBatch, EtlError } = require('./errors.js');
const { FileTooLarge } = require('./file-store.js');
const { csvRows } = require('./parse-csv.js');
const { xlsxRows } = require('./parse-xlsx.js');

const SYSTEM = { actor: 'system', origin: 'server' };
const PUSH_SOURCE = 'OpenG2P push';
const mb = (n) => `${Math.round(n / 104857.6) / 10} MB`;

// An engine that holds the saved sources and mappings, for the rules that depend on them.
async function configuredEngine(db) {
  const cfg = await db.loadConfig();
  const e = DB.createEngine(SCHEMA, { replica: false, now: Date.now() });
  Object.assign(e.state, { sources: cfg.sources, destinations: cfg.destinations });
  for (const m of Object.values(cfg.mappings)) e.state.mappings[m.sourceId] = m;
  return e;
}

function createExtract({ db, settings, crypt, files, jobs, mode }) {
  const { infra } = settings;

  // ---- batches and rows -----------------------------------------------------------------------
  async function newBatch(t, b, who, detail) {
    const n = (await t("SELECT nextval('control.import_batch_seq') AS n")).rows[0].n;
    const id = `BAT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(n).padStart(4, '0')}`;
    await t(`INSERT INTO control.import_batch (id, source_id, source_name, mode, origin, file_name, file_checksum, file_meta, mapping_version, parent_batch_id, columns, status, submitted_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'RECEIVED', $12)`,
    [id, b.sourceId || null, b.sourceName, b.mode, b.origin, b.fileName || null, b.checksum || null, b.fileMeta ? JSON.stringify(b.fileMeta) : null, b.mappingVersion || 0, b.parentId || null, b.columns ? JSON.stringify(b.columns) : null, who.actor]);
    await created(db, t, id, who, detail);
    return id;
  }
  // rows: the values as received, one entry per row (an array of cells, or one record). First row number: from.
  async function land(t, batchId, from, rows, checksum) {
    const size = infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS;
    for (let i = 0; i < rows.length; i += size) {
      let json = JSON.stringify(rows.slice(i, i + size).map((raw, k) => ({ n: from + i + k, raw: crypt.seal(raw) })));
      if (json.includes('\\u0000')) json = json.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1'); // PostgreSQL text cannot hold NUL
      await t('INSERT INTO landing.raw_row (batch_id, row_no, raw, file_checksum) SELECT $1, x.n, x.raw, $3 FROM jsonb_to_recordset($2::jsonb) AS x(n int, raw jsonb)', [batchId, json, checksum || null]);
    }
  }
  async function landed(t, id, rows, who, extra) {
    await transition(db, t, id, 'LANDED', who, { set: { rows_uploaded: rows, stage_counts: { landing: { rows, ...extra } } }, detail: `${rows} rows stored as received` });
    await jobs.enqueue(t, id, 'TRANSFORM');
  }
  async function usableSource(t, id) {
    const s = (await t('SELECT s.*, (SELECT max(version) FROM control.mapping_version m WHERE m.source_id = s.id) AS mapping_version FROM control.source s WHERE id = $1', [id])).rows[0];
    if (!s || s.removed || !s.enabled) throw new EtlError(422, 'SOURCE_UNAVAILABLE', 'This source is disabled or removed.');
    return s;
  }
  // The earlier batch that brought the same content, if any. The lock makes two simultaneous uploads of one
  // file take turns. A file that was itself stopped does not count: it may be sent again once the cause
  // (for example the mapping) is fixed.
  async function earlierUpload(t, checksum) {
    if (!(await settings.current(t)).repeat_file_check) return null;
    await t("SELECT pg_advisory_xact_lock(hashtext('databridge-file:' || $1))", [checksum]);
    return (await t("SELECT id, submitted_by, submitted_at FROM control.import_batch WHERE file_checksum = $1 AND status <> 'STOPPED' ORDER BY submitted_at LIMIT 1", [checksum])).rows[0] || null;
  }
  const repeatMessage = (b) => `This file was already uploaded on ${new Date(b.submitted_at).toISOString().slice(0, 10)} by ${b.submitted_by} as batch ${b.id}`;
  async function checkParent(t, parentId, sourceId) {
    if (!parentId) return null;
    const p = (await t('SELECT id, source_id FROM control.import_batch WHERE id = $1', [parentId])).rows[0];
    if (!p) throw new EtlError(422, 'PARENT_NOT_FOUND', 'The batch to correct was not found.');
    if (p.source_id !== sourceId) throw new EtlError(422, 'PARENT_OTHER_SOURCE', 'A correction must use the same source as the original batch.');
    return p.id;
  }

  // ---- file upload ----------------------------------------------------------------------------
  // Streams the one file of a multipart request to the store. Resolves with { name, mime, tmp, size, sha256, head }.
  async function readMultipart(req) {
    let bb;
    try { bb = busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { files: 1, fields: 0 } }); } catch (e) { throw new EtlError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the file as multipart/form-data.'); }
    const tmp = `incoming/${crypto.randomUUID()}`;
    let write = null;
    bb.on('file', (field, stream, info) => {
      // A failed write destroys its input. The busboy stream must survive that, or the rest of the request is
      // never read and the sender never gets the answer.
      const content = new PassThrough();
      stream.on('error', (e) => content.destroy(e));
      stream.pipe(content);
      write = files.write(tmp, content, infra.DATABRIDGE_UPLOAD_MAX_BYTES).then((w) => ({ ...w, tmp, name: info.filename || 'upload', mime: info.mimeType }));
      write.catch(() => { stream.unpipe(content); stream.resume(); }); // reported below
    });
    try { await pipeline(req, bb); } catch (e) {
      if (write) { await write.catch(() => {}); await files.remove(tmp); }
      throw new EtlError(400, 'UPLOAD_INCOMPLETE', 'The upload was interrupted. Try again.');
    }
    if (!write) throw new EtlError(400, 'INVALID_REQUEST', 'No file in the request.');
    try { return await write; } catch (e) {
      if (e instanceof FileTooLarge) throw new EtlError(413, 'FILE_TOO_LARGE', `The file is larger than ${mb(infra.DATABRIDGE_UPLOAD_MAX_BYTES)}. Split it, or ask an administrator.`);
      throw e;
    }
  }

  // POST /uploads?source_id=...&parent_batch_id=... Returns the batch ID at once; reading the rows is a job.
  async function receiveUpload(req, query, who) {
    const sourceId = String(query.source_id || '');
    await usableSource(db.q, sourceId); // before any byte is stored
    const parent = await checkParent(db.q, query.parent_batch_id, sourceId);
    const up = await readMultipart(req);
    const rules = DB.createEngine(SCHEMA, { now: Date.now() });
    const check = rules.validateUpload({ name: up.name, size: up.size, mime: up.mime, headBytes: up.head }, { maxBytes: infra.DATABRIDGE_UPLOAD_MAX_BYTES, types: infra.DATABRIDGE_UPLOAD_TYPES });
    const fileId = crypto.randomUUID();
    const kept = `${new Date().toISOString().slice(0, 7)}/${fileId}.${check.ext || 'bin'}`;
    let id, refused;
    try {
      id = await db.tx(async (t) => {
        const src = await usableSource(t, sourceId);
        const earlier = check.ok ? await earlierUpload(t, up.sha256) : null;
        const bid = await newBatch(t, { sourceId, sourceName: src.name, mode: 'IMPORT', origin: 'UPLOAD', fileName: check.safeName, checksum: up.sha256, mappingVersion: src.mapping_version, parentId: parent,
          fileMeta: { name: check.safeName, safeName: check.safeName, size: up.size, mime: up.mime, checksum: up.sha256, checks: check.checks } }, who, `${check.safeName} · ${mb(up.size)}${parent ? ` · corrects ${parent}` : ''}`);
        refused = !check.ok ? `This file was refused. ${check.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; ')}` : earlier ? repeatMessage(earlier) : null;
        await t('INSERT INTO control.file_object (id, batch_id, store, path, file_name, mime, size, sha256, uploaded_by, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [fileId, bid, files.kind, kept, check.safeName, up.mime, up.size, up.sha256, who.actor, refused ? new Date() : null]);
        if (refused) await transition(db, t, bid, 'STOPPED', { ...SYSTEM }, { set: { stop_reason: refused }, detail: refused });
        else { await files.rename(up.tmp, kept); await jobs.enqueue(t, bid, 'LAND'); }
        return bid;
      });
    } catch (e) { await files.remove(up.tmp); await files.remove(kept); throw e; }
    if (refused) await files.remove(up.tmp); // the batch and the checksum stay as the record of it
    jobs.kick();
    return id;
  }

  // Job LAND: reads the stored file row by row. Taken over after a crash, it skips the rows already stored.
  async function landFile(job, ctx) {
    const b = (await db.q('SELECT * FROM control.import_batch WHERE id = $1', [job.batch_id])).rows[0];
    if (b.status !== 'RECEIVED') return undefined;
    if (b.origin === 'PUSH') return closePush(b, ctx);
    const f = (await db.q('SELECT * FROM control.file_object WHERE batch_id = $1 AND deleted_at IS NULL', [b.id])).rows[0];
    if (!f) throw new StopBatch('The uploaded file is no longer stored.');
    if ((await files.sha256(f.path)) !== f.sha256) throw new StopBatch('The stored file no longer matches its checksum.');
    const engine = await configuredEngine(db);
    engine.state.mappings[b.source_id].rows = (await db.q('SELECT rows FROM control.mapping_version WHERE source_id = $1 AND version = $2', [b.source_id, b.mapping_version])).rows[0].rows;
    const stored = (await db.q('SELECT COALESCE(max(row_no), 0) AS n FROM landing.raw_row WHERE batch_id = $1', [b.id])).rows[0].n;
    if (stored) await ctx.tx((t) => stageEvent(t, b.id, 'system', { note: `Continued after an interruption at row ${stored + 1}` }));

    const limits = { maxRowBytes: infra.DATABRIDGE_UPLOAD_MAX_ROW_BYTES, maxUnpackedBytes: infra.DATABRIDGE_XLSX_MAX_UNPACKED_BYTES, maxStringsBytes: infra.DATABRIDGE_XLSX_MAX_STRINGS_BYTES };
    const handle = await files.open(f.path);
    const rows = (/\.xlsx$/i.test(f.path) ? xlsxRows : csvRows)(handle, limits);
    let columns = null, n = 0, part = [];
    const flush = async () => {
      if (!part.length) return;
      const from = n - part.length + 1, chunk = part;
      part = [];
      await ctx.tx((t) => land(t, b.id, from, chunk, f.sha256));
    };
    for await (const row of rows) {
      if (!columns) {
        columns = row.map((c) => c.trim());
        const h = engine.checkHeaders(b.source_id, columns);
        if (!h.ok) throw new StopBatch(`The file does not have the columns of this source. Missing: ${h.blocking.slice(0, 10).join(', ')}${h.blocking.length > 10 ? ` and ${h.blocking.length - 10} more` : ''}.`);
        await ctx.tx((t) => t('UPDATE control.import_batch SET columns = $2 WHERE id = $1', [b.id, JSON.stringify(columns)]));
        continue;
      }
      if (++n > infra.DATABRIDGE_UPLOAD_MAX_ROWS) throw new StopBatch(`The file has more than ${infra.DATABRIDGE_UPLOAD_MAX_ROWS} rows. Split it and upload the parts.`);
      if (n <= stored) continue;
      part.push(row);
      if (part.length >= infra.DATABRIDGE_DB_WRITE_CHUNK_ROWS) await flush();
    }
    await flush();
    if (!n) throw new StopBatch('The file has no data rows.');
    await ctx.tx(async (t) => { await landed(t, b.id, n, SYSTEM, { columns: columns.length }); await ctx.done(t); });
    jobs.kick();
    return undefined;
  }

  // ---- API sources ------------------------------------------------------------------------------
  // There is no connector to a real source registry yet. In demo mode the engine's simulated source gives the rows.
  async function pullSource(sourceId, sim, who) {
    if (mode !== 'demo') throw new EtlError(501, 'NO_CONNECTOR', 'There is no connector for this source yet. Upload its file instead.');
    const engine = await configuredEngine(db);
    const id = await db.tx(async (t) => {
      const src = await usableSource(t, sourceId);
      const last = Number((await t("SELECT last_value AS n FROM control.import_batch_seq")).rows[0].n);
      // Each pull brings other people: the simulator counts on from the batch number.
      Object.assign(engine.state.seq, { hh: last * 50, id: last * 100 });
      engine.state.role = 'PLATFORM_ADMIN';
      const run = engine.startRun(sourceId, { mode: 'API', sim: sim || {}, dryRun: true });
      while (!run.fatal && !run.blocked && !['SCHEMA_CHECK', 'MAP_TRANSFORM'].includes(run.stages[run.stageIdx].key)) engine.stepRun(run);
      const bid = await newBatch(t, { sourceId, sourceName: src.name, mode: 'API', origin: 'API_SOURCE', mappingVersion: src.mapping_version }, who, `${src.name} (simulated source)`);
      if (run.fatal || run.blocked) { const why = run.fatal ? run.fatal.message : 'The source configuration is incomplete.'; await transition(db, t, bid, 'STOPPED', SYSTEM, { set: { stop_reason: why }, detail: why }); return bid; }
      await landObjects(t, bid, sourceId, engine, run.records.map((r) => r.raw));
      return bid;
    });
    jobs.kick();
    return id;
  }
  // Rows read by the caller: [{ raw: { column: value } }]. Anything else in them (a status, mapped values) is ignored.
  async function submitRows(b, who) {
    const raws = b.rows.map((r) => (r && r.raw && typeof r.raw === 'object' && !Array.isArray(r.raw) ? r.raw : null));
    if (raws.includes(null)) throw new EtlError(400, 'INVALID_REQUEST', 'Each row needs "raw": the values as received.');
    const checksum = crypto.createHash('sha256').update(JSON.stringify(raws)).digest('hex');
    const engine = await configuredEngine(db);
    const id = await db.tx(async (t) => {
      const src = await usableSource(t, String(b.source_id || ''));
      if (b.mapping_version !== undefined && b.mapping_version !== src.mapping_version) throw new EtlError(409, 'MAPPING_CHANGED', 'The field mapping changed. Validate the file again.');
      const earlier = await earlierUpload(t, checksum);
      const name = b.file_meta && b.file_meta.name ? engine.validateUpload({ name: b.file_meta.name, size: 1 }).safeName : null;
      const bid = await newBatch(t, { sourceId: src.id, sourceName: src.name, mode: b.mode, origin: b.mode === 'API' ? 'API_SOURCE' : 'UPLOAD', fileName: name, checksum, mappingVersion: src.mapping_version,
        fileMeta: name ? { name, safeName: name, size: Number(b.file_meta.size) || null, checksum } : null }, who, `${src.name} · ${raws.length} rows`);
      if (earlier) { const why = repeatMessage(earlier); await transition(db, t, bid, 'STOPPED', SYSTEM, { set: { stop_reason: why }, detail: why }); } else await landObjects(t, bid, src.id, engine, raws, checksum);
      return bid;
    });
    jobs.kick();
    return id;
  }

  // Rows that arrive as objects (column -> value): stored as cells, like a file.
  async function landObjects(t, id, sourceId, engine, objects, checksum) {
    const columns = [...new Set(objects.flatMap((o) => Object.keys(o)))];
    await t('UPDATE control.import_batch SET columns = $2 WHERE id = $1', [id, JSON.stringify(columns)]);
    const h = engine.checkHeaders(sourceId, columns);
    if (!h.ok) { const why = `Missing columns: ${h.blocking.join(', ')}.`; await transition(db, t, id, 'STOPPED', SYSTEM, { set: { stop_reason: why }, detail: why }); return; }
    await land(t, id, 1, objects.map((o) => columns.map((c) => (o[c] === undefined || o[c] === null ? '' : String(o[c])))), checksum);
    await landed(t, id, objects.length, SYSTEM, { columns: columns.length });
  }

  // ---- pushed records (POST /api/v1/records) ------------------------------------------------------
  // Checks the record as before, then adds it to the caller's open batch. Nothing goes to the outbox from here.
  async function push(body, level) {
    const now = await settings.current();
    if (now.push_api_mode === 'disabled') throw new EtlError(403, 'PUSH_DISABLED', 'Pushing records is switched off. Upload a file in the console instead.');
    const actor = `api:${level}`;
    const id = body && typeof body === 'object' && typeof body.internal_record_id === 'string' ? body.internal_record_id.trim() : null;
    const out = await db.tx(async (t) => {
      await t("SELECT pg_advisory_xact_lock(hashtext('databridge-push:' || $1))", [actor]);
      const prev = id ? (await t(`SELECT p.*, b.status AS batch_status,
        EXISTS (SELECT 1 FROM rejects.household h WHERE h.batch_id = p.batch_id AND h.serial = p.household_serial)
        OR (b.purged ? 'rejects' AND NOT EXISTS (SELECT 1 FROM loaded.record l WHERE l.batch_id = p.batch_id AND l.household_serial = p.household_serial)) AS held FROM control.pushed_record p JOIN control.import_batch b ON b.id = p.batch_id WHERE internal_record_id = $1`, [id])).rows[0] : null;
      const v = R.validateRecord(body, { mode, defaults: prev ? prev.system_values : null });
      if (!v.record) return { ok: false, errors: v.errors };
      const h = crypt.hash('pushed', R.hash(v.record));
      const same = prev && prev.content_hash === h;
      const at = new Date();
      const reply = (status, version, received, batchId) => ({ ok: true, status, internal_record_id: id, version, received_at: received.toISOString(), updated_at: (same ? prev.updated_at : at).toISOString(), warnings: v.warnings, batch_id: batchId });
      // An unchanged record is taken in again only if it did not get through the last time.
      if (same && !prev.held && !['REJECTED', 'STOPPED'].includes(prev.batch_status)) return reply('UNCHANGED', prev.version, prev.received_at, prev.batch_id);

      let b = (await t("SELECT id, rows_uploaded FROM control.import_batch WHERE origin = 'PUSH' AND status = 'RECEIVED' AND submitted_by = $1 ORDER BY submitted_at DESC LIMIT 1 FOR UPDATE", [actor])).rows[0];
      if (!b) {
        b = { id: await newBatch(t, { sourceName: PUSH_SOURCE, mode: 'API', origin: 'PUSH' }, { actor, origin: 'server' }, 'Records pushed through the API'), rows_uploaded: 0 };
        await jobs.enqueue(t, b.id, 'LAND', now.api_batch_idle_minutes * 60000);
      }
      const n = b.rows_uploaded + 1;
      await land(t, b.id, n, [v.record]);
      await t('UPDATE control.import_batch SET rows_uploaded = $2 WHERE id = $1', [b.id, n]);
      const version = prev ? prev.version + (same ? 0 : 1) : 1, received = prev ? prev.received_at : at;
      await t(`INSERT INTO control.pushed_record VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (internal_record_id) DO UPDATE
        SET household_serial = $2, batch_id = $3, version = $4, content_hash = $5, system_values = $6, updated_at = $8`,
      [id, v.record.nsr_household_serial || null, b.id, version, h, JSON.stringify(Object.fromEntries(Object.keys(R.SYSTEM_DEFAULTS).map((k) => [k, v.record[k]]))), received, same ? prev.updated_at : at]);
      if (n >= now.api_batch_max_rows) await landed(t, b.id, n, SYSTEM);
      return reply(same ? 'UNCHANGED' : prev ? 'UPDATED' : 'CREATED', version, received, b.id);
    });
    jobs.kick();
    return out;
  }
  // Job LAND on an open push batch: closes it once no record has arrived for the idle period.
  async function closePush(b, ctx) {
    const idleMs = (await settings.current()).api_batch_idle_minutes * 60000;
    const again = await ctx.tx(async (t) => {
      const r = (await t('SELECT rows_uploaded, status FROM control.import_batch WHERE id = $1 FOR UPDATE', [b.id])).rows[0];
      if (r.status !== 'RECEIVED') return null;
      const quiet = Number((await t('SELECT extract(epoch FROM now() - max(received_at)) * 1000 AS ms FROM landing.raw_row WHERE batch_id = $1', [b.id])).rows[0].ms);
      if (quiet < idleMs) return idleMs - quiet;
      await landed(t, b.id, r.rows_uploaded, SYSTEM);
      await ctx.done(t);
      return null;
    });
    if (again === null) jobs.kick();
    return again === null ? undefined : { againMs: again };
  }

  return { receiveUpload, pullSource, push, submitRows, landFile, landObjects, configuredEngine: () => configuredEngine(db) };
}

module.exports = { createExtract, configuredEngine };
