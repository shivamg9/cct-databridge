# Server-side ETL pipeline: implementation plan

Branch `feature/server-etl-pipeline`, from `feature/approval-postgres-etl` (905f086). Requirements come from the build request and *DataBridge ETL architecture* (14 Dec 2026).

**Status: approved on 15 December 2026 and built.** How it runs, the status mapping and retention: [../operations/etl-operations.md](../operations/etl-operations.md). Approval and reconciliation ended up in `review.js` and `load.js` instead of files of their own.

Pipeline: Extract → Landing → Transform → Staging → Approval → Load → Reconcile. Each stage is a server job that reads what the previous stage stored.

## 1. Decisions

| # | Question | Decision |
|---|---|---|
| D1 | Where does the local 4,000-record test send? | To the real registry (`docker-compose.nsr-real.yml`, `staff-nsr.openg2p.dpiforall.com`). Automated tests and the benchmark use a local stub only. |
| D2 | Which final status does a batch get while the registry commit check is open (`NSR_COMMIT_CHECK=none`)? | RECONCILED once the counts match. Its registry state stays "Acknowledged, save not confirmed", shown on the batch page and in the report. |
| D3 | "Submit for approval" and "Transfer" lose their purpose. | Both are removed in database mode. A clean batch goes to approval by itself, and Load starts on approval. |
| D4 | `GET /api/v1/records` returns unapproved records today. | It returns only approved and loaded records. |
| D5 | Which XLSX reader? | `yauzl` plus a small sheet reader of our own (section 3). |

## 2. Interpretations

These fill gaps in the requirements. Confirmed on 15 December 2026.

1. **Repeated person in one file.** In the same household, the extra row goes to Rejects and the household continues. In a different household, the later household is held, because removing one member would split the family.
2. **New, update or duplicate is decided per household.** If every member is already loaded and unchanged, the household is removed as a duplicate. If any member is new or changed, the whole household is sent as an update, because the registry message carries the whole household.
3. **Re-check before Load.** An approved update always matches a loaded person. The re-check therefore returns a household only if the match appeared or changed after the batch was transformed.
4. **RETURNED_FOR_REVIEW.** The decision is stored per household. The batch takes this status after its other households have been sent.
5. **SUSPICIOUS_UPDATES.** The batch is REJECTED with that route. This is the only route that allows REJECTED → PENDING_APPROVAL, and it needs a note that the source confirmed.
6. **Threshold.** Held households ÷ all households in the file. The batch stops when the result is above the setting, not equal to it.
7. **Pushed records.** Pushes collect in one open API batch per key. It closes after an idle period or at a row limit, so members pushed one at a time stay together. The key is recorded as the submitter.
8. **Without `DATABASE_URL`.** There are no batches, so there can be no approval and nothing can be sent. Startup fails if `NSR_WEBHOOK_ENABLED=true` without a database. The browser demo remains, labelled demo-only.
9. **Encryption covers more than the request lists.** Landing rows are encrypted whole, because source column names vary. Stored files, loaded records and queued registry messages are also encrypted, since they hold the same data.

## 3. New dependencies

`pg` is the only dependency today.

| Package | Why | Alternative |
|---|---|---|
| `csv-parse` 7.0.3 | Streaming CSV; no dependencies | Extending `engine.parseCsv`, which needs the whole text in memory |
| `yauzl` 3.4.0 | Reads a ZIP entry by entry; one small dependency. Our reader turns sheet XML into rows and limits the unpacked size | `exceljs` 4.4.0 |
| `busboy` 1.6.0 | Streams multipart uploads; one small dependency | Our own multipart parser, which is easy to get wrong |

`exceljs` does stream. On this laptop, a sheet with the template's 133 columns gave:

| Rows | Time | Peak memory, shared strings | Peak memory, inline strings |
|---|---|---|---|
| 4,000 | 1.3–1.5 s | 94 MB | 88 MB |
| 50,000 | 13.9–15.5 s | 252 MB | 94 MB |

The reasons against it are its size (9 direct dependencies, and most of the 196 packages in the trial install) and its audit result. `npm audit` on the trial install reported 8 issues (2 high), including `unzipper` and `uuid`, which `exceljs` pulls in. The high `unzipper` issue concerns extracting files to disk, which we would not do.

**Limit:** Excel keeps repeated text in one shared table, so XLSX memory grows with the number of distinct values. The reader will cap that table and stop the file with a message to use CSV. The constant-memory target therefore applies to CSV.

## 4. Design

**Server modules** (`server/etl/`)

| File | Purpose |
|---|---|
| `statuses.js` | The 13 statuses and the only transition table. `transition()` checks, updates, writes `batch_event` and audits in one transaction |
| `settings.js` | Env and `app_setting` definitions: type, range, default, description |
| `jobs.js` | Claim with `FOR UPDATE SKIP LOCKED`, lease renewal, retry, resume |
| `file-store.js` | `fs` store: stream in with SHA-256, stream out, delete |
| `crypto.js` | AES-256-GCM, plus HMAC keys for NIN and no-NIN matching, derived from `DATABRIDGE_PII_KEY` |
| `extract.js`, `parse-csv.js`, `parse-xlsx.js` | Upload checks and Landing |
| `transform.js`, `approval.js`, `load.js`, `reconcile.js`, `retention.js` | One file per stage |
| `commit-check.js` | `none` or `poll` |

**Shared rules.** `prototype/engine.js` stays the only copy. Changes to it:

- Export the clean, map, validate and header-check steps so they run on a chunk of rows.
- Split `derive()` into a per-row part and a per-household part. Today it scans the whole run for every record and counts failed rows in `member_count`.
- Pass the upload limit in, replacing the fixed 5 MB.
- The server also runs `DB.backendRecord` and `validateRecord`. Today, errors in columns outside the upload mapping appear only when saving.

**Memory.** A household can span chunks. Each chunk writes its results to a work table, `staging.work_row`. Duplicate matching then runs as SQL over the batch, and households are read back in pages ordered by serial. After a crash, Transform continues from the last stored chunk.

**Tables**

| Schema | Tables |
|---|---|
| `control` | `import_batch`, `batch_event`, `app_setting`, `file_object`, `job`, `schema_migration`, plus the existing user, source, mapping, destination, `nsr_delivery` and `audit_log` tables |
| `landing` | `raw_row` |
| `staging` | `work_row`, `household`, `member` |
| `rejects` | `household`, `row` |
| `loaded` | `record` |

**Transitions**

| From | To |
|---|---|
| RECEIVED | LANDED, STOPPED |
| LANDED | TRANSFORMED, STOPPED |
| TRANSFORMED | PENDING_APPROVAL |
| PENDING_APPROVAL | APPROVED, REJECTED |
| REJECTED | PENDING_APPROVAL (SUSPICIOUS_UPDATES only) |
| APPROVED | LOADING |
| LOADING | ACKNOWLEDGED, PARTIALLY_LOADED, RETURNED_FOR_REVIEW |
| RETURNED_FOR_REVIEW | PENDING_APPROVAL |
| ACKNOWLEDGED | LOADED, PARTIALLY_LOADED, RECONCILED (D2) |
| LOADED, PARTIALLY_LOADED | RECONCILED |

After RETURNED_FOR_REVIEW, the second approval covers only the returned households.

**Migration of existing data**

The local `databridge` database has 3 batches, 96 outbound records and 3 accepted deliveries. I will take a `pg_dump` before the new version first connects to it.

| Today | After |
|---|---|
| AWAITING_APPROVAL | PENDING_APPROVAL, with Transform run again from the stored rows |
| APPROVED, not transferred | PENDING_APPROVAL. Its approval has no batch hash, and Load would otherwise send it as soon as the server starts |
| RETURNED / TRANSFERRED | REJECTED / LOADED |
| Outbound records in an accepted delivery | `loaded.record` |
| Other outbound records | Kept in `control.legacy_outbound_record`. They are not treated as loaded, because no accepted delivery shows they were sent |

## 5. Work by phase

### Phase 1: schema, statuses, configuration

| Item | Exists | Change | Files |
|---|---|---|---|
| Migrations | One idempotent `schema.sql` in `public` | Numbered migrations with a version table, run under an advisory lock | `server/db/migrations/*.sql`, `server/db.js` |
| Five schemas | None | Tables in section 4. A trigger refuses UPDATE on `landing.raw_row`; retention may delete | migrations |
| Statuses | 4, changed by direct SQL | 13, through `transition()` only | `server/etl/statuses.js`, `server/console.js`, `prototype/ui-terms.js` |
| Env settings | Partly validated; pool size and purge interval fixed | All listed settings validated at startup; a bad value stops the server with a clear message | `server/etl/settings.js`, `server/api.js`, `.env.example`, `docker-compose*.yml`, `k8s/` |
| Business settings | None | `app_setting` with env defaults; GET and PUT `/console/settings`; every change audited | `server/etl/settings.js`, `server/console.js` |
| Test setup | Drops only `public` | Drops all the schemas | `tests/db.test.js` |

### Phase 2: Extract and Landing

| Item | Exists | Change | Files |
|---|---|---|---|
| Upload | Browser parses the file and posts rows as JSON (16 MB, 50,000 rows) | `POST /console/uploads` streams to the file store and returns the batch id | `server/etl/extract.js`, `server/console.js` |
| File checks | `engine.validateUpload`, browser only | Same function on the server, before any row is read | `prototype/engine.js` |
| Repeat file | Checksum stored, never compared | Compared under a lock, so two simultaneous uploads cannot both pass | `server/etl/extract.js` |
| Parsing | Whole file in memory | Background job, streamed into `landing.raw_row` in chunks | `server/etl/parse-*.js` |
| Proxy limit | nginx rejects bodies over 128 KB | Upload route is unbuffered; the server setting is the only limit | `docker/nginx.conf`, `k8s/proxy/databridge.conf` |
| Pushed records | Written straight to the outbox | Same checks and the same 201/200 reply, plus `batch_id`; then the API batch | `server/api.js`, `server/records.js` |
| API sources | Simulated in the browser; no real connector | Simulated rows enter through the server, in demo mode only | `server/etl/extract.js` |

### Phase 3: Transform

| Item | Exists | Change | Files |
|---|---|---|---|
| Workers | Delivery timer only | Job queue with leases and resume | `server/etl/jobs.js` |
| Rules | Run in the browser | Run on the server in fixed order: clean, map, validate, duplicate check | `prototype/engine.js`, `server/etl/transform.js` |
| Duplicates | Same file only | Same file, loaded, approved, pending (warning), and no-NIN possible duplicates | `server/etl/transform.js` |
| Whole households | Decided per record | Held whole; `member_count` and `household_name` come from complete households | `server/etl/transform.js` |
| Threshold and counts | None | STOPPED above the threshold; counts stored per stage | `server/etl/transform.js` |
| `submit()` | Trusts browser values | The existing route accepts raw rows only and ignores any status sent | `server/console.js` |

### Phase 4: Approval

| Item | Exists | Change | Files |
|---|---|---|---|
| Approve checks | Maker-checker, also a database CHECK | Adds possible duplicates resolved and batch hash unchanged, checked in the decision's transaction | `server/etl/approval.js` |
| Approver data | All rows, unmasked | Summary, grouped reasons, warnings and a masked sample; full values need `payload.view` and are audited | `server/console.js` |
| Rejection | Reason only | Reason and route | `server/etl/approval.js` |
| Rejects download | Browser report | CSV in the template layout with a reason column, streamed; the upload ignores that column | `server/etl/approval.js` |
| Corrections | None | `parent_batch_id` and household accounting across linked batches | `server/etl/approval.js` |

### Phase 5: Load and Reconcile

| Item | Exists | Change | Files |
|---|---|---|---|
| Approval gate | None on any send path | One check inside the delivery service, used by submit, batch, auto, retry and the worker. Without a database it refuses everything | `server/integrations/nsr/delivery-service.js` |
| Re-check | None | Interpretation 3, immediately before queuing | `server/etl/load.js` |
| Building messages | Scans the whole store on each call | Reads staged households by key and inserts deliveries in bulk | `server/etl/load.js`, `household-mapper.js` (reused) |
| Sending | One at a time, new connection each time | Parallel, keep-alive, optional rate limit. Concurrency and rate apply per server process | `client.js`, `delivery-service.js` |
| Crash while sending | CONFIRMATION_PENDING | Same rule, triggered when the lease expires | `delivery-service.js` |
| Loaded records | Purged after 30 days | Permanent; written in bulk per acknowledged delivery | `server/etl/load.js` |
| Memory store | Rewrites or scans everything on each save | Not used in database mode, which also fixes the purge write-back | `server/db.js`, `server/api.js` |
| Browser save loop | One request per record | Deleted, with the browser transfer re-run | `prototype/app.js` |
| Reconcile | Browser summary | Job that checks counts, stores the report and flags a mismatch | `server/etl/reconcile.js` |

### Phase 6: Console

| Item | Change | Files |
|---|---|---|
| Data Imports | Same wizard. Upload shows progress, then the batch page shows the timeline, counts, stop reason, rejects and corrections, refreshed by polling | `prototype/app.js` |
| Approvals | Phase 4 summary inside the existing batch page | `prototype/app.js` |
| Transfers | 13 plain-language statuses, newest first, paged by the server. Simulated history no longer appears in database mode | `prototype/app.js`, `ui-terms.js` |
| Settings | One new entry: editable business settings and read-only server values | `prototype/app.js`, `ui-terms.js` |

### Phase 7: retention, security, deployment, docs

| Item | Change | Files |
|---|---|---|
| Retention | Per store. Staging only after RECONCILED; Loaded and Control never | `server/etl/retention.js` |
| Encryption | Built with each table in Phases 2–5; this phase adds the masking review and tests | `server/etl/crypto.js` |
| Docker | `NSR_WEBHOOK_ENABLED` from env; new modules copied into the image | `docker-compose*.yml`, `Dockerfile` |
| Kubernetes | `DATABASE_URL`, the new settings and a file-store volume | `k8s/*.yaml` |
| Docs | README, operations guide and status mapping | `README.md`, `docs/` |

Files that a phase needs to run (Dockerfile, nginx, compose) change in that phase, so every commit can be started.

## 6. Settings added beyond the request

| Setting | Default | Why |
|---|---|---|
| `api_batch_idle_minutes` (business) | 5 | Closes an open API batch |
| `api_batch_max_rows` (business) | 1000 | Closes an open API batch |
| `DATABRIDGE_JOB_MAX_ATTEMPTS` | 3 | Stops a failing job from repeating forever |
| `DATABRIDGE_XLSX_MAX_UNPACKED_BYTES` | 2147483648 | Protects against ZIP bombs |
| `DATABRIDGE_XLSX_MAX_STRINGS_BYTES` | 67108864 | Caps the shared text table |
| `DATABRIDGE_UI_POLL_MS` | 2000 | Batch page refresh |
| `NSR_COMMIT_CHECK_INTERVAL_MS` | 60000 | Used only with `poll` |

`DATABRIDGE_STAGING_RETENTION_DAYS` is replaced by the per-store settings. If it is still set, startup logs a warning.

## 7. Tests and benchmark

- **Baseline:** 123 tests: 100 pass, 23 skipped, 0 fail. The skipped ones need `TEST_DATABASE_URL` or `jsdom`.
- **At each commit** the full suite runs against the local `databridge_test` database with `jsdom` available, so those tests run too. The tests wipe `databridge_test`; they never use `databridge`.
- **Existing tests that must change**, each named in its commit:
  - Delivery tests that send without approval get an explicit test approval.
  - Tests that expect the old statuses, the Submit and Transfer buttons, or the per-record save.
- **Benchmark:** `scripts/bench-etl.js` runs against `databridge_test` with a stub registry. Targets: 4,000 rows queued in under 10 s; 100,000 in under 3 minutes; flat memory and per-row cost.
- **Early evidence:** mapping and validating 4,000 rows takes about 0.35 s in Node, so the rules are unlikely to be the bottleneck.

## 8. Not covered

| Item | Reason |
|---|---|
| Real API source connectors | None exist; sources are simulated |
| A working `poll` commit check | The NSR team has not defined the method. The interface and a tested stub will exist |
| Several web replicas | Console sessions are in memory. Workers can run as several replicas if they share the file store |
| Encryption key rotation | Each value stores a key id, so it can be added later |

## 9. Open decisions for the PR description

- Failure threshold: 20% proposed.
- Landing retention: 30 days; needs the data protection owner.
- Maximum upload size: 200 MB proposed.
- Registry commit check: open with the NSR team.
- Staging encryption: the default list is the 21 fields marked High. Whether to add Medium fields needs the data protection owner.
