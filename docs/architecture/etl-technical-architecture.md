# DataBridge ETL: technical architecture

How DataBridge takes a file of any size, checks it, gets it approved and transfers it to the NSIPA Registry. For engineers and technical reviewers. Running it day to day: [../operations/etl-operations.md](../operations/etl-operations.md). Design decisions: [etl-implementation-plan.md](etl-implementation-plan.md).

## 1. In short

- **One file is one batch.** The batch is the unit of approval, transfer and reconciliation.
- **The browser only uploads.** Background workers in the Node.js server do everything else, so the page can be closed.
- **PostgreSQL is the record store, the staging area and the job queue.** There is no message broker and no in-memory copy of the records.
- **A batch is never held in memory.** It is streamed and worked through in chunks whose sizes are settings.
- **Each stage saves its result before the next one reads it.** After a crash, work continues from the last saved chunk.
- **Nothing is sent without the approval of a second person.** No setting turns this off.

## 2. ETL flow

```mermaid
flowchart TB
  OP["Operator<br/>CSV or Excel file"] -->|"streamed upload"| EX
  API["API push<br/>POST /api/v1/records"] -->|"collected into a batch"| LAND

  subgraph E["EXTRACT"]
    EX["Upload<br/>SHA-256, type, size, signature,<br/>repeated-file check"] --> LAND["Job LAND<br/>read row by row,<br/>write 1,000 rows at a time"]
  end

  subgraph T["TRANSFORM"]
    TR["Job TRANSFORM<br/>clean, map, validate<br/>2,000 rows at a time"] --> DUP["Duplicates and<br/>whole households"]
  end

  LAND --> TR
  DUP -->|"too many households held"| STOP["STOPPED<br/>with the reason"]
  DUP -->|"valid households"| AP{"Approver<br/>not the submitter"}
  AP -->|"reject"| REJ["REJECTED<br/>correct and upload again"]

  subgraph L["LOAD"]
    LO["Job LOAD<br/>re-check, pack 50 households<br/>per message"] --> SE["Sender<br/>4 messages at a time"]
  end

  AP -->|"approve"| LO
  SE <-->|"HTTPS"| NSR["NSIPA Registry"]
  SE --> RE["Job RECONCILE<br/>received = loaded + not loaded"]

  EX -.-> FS[("File store<br/>encrypted")]
  LAND -.-> D1[("landing")]
  DUP -.-> D2[("staging")]
  DUP -.-> D3[("rejects")]
  SE -.-> D4[("loaded")]
  RE -.-> D5[("control")]
```

Solid arrows show the order of work. Dotted arrows show where each step writes its result. The numbers are the defaults.

## 3. How the database is used

One PostgreSQL database with five schemas, one per stage, so each kind of data has its own rules for access and retention.

| Schema | Main tables | Written by | Read by | Kept |
|---|---|---|---|---|
| `control` | `import_batch`, `batch_event`, `job`, `nsr_delivery`, `file_object`, `app_setting`, `audit_log`, users, sources, mappings | Every stage | Console, workers | Permanently |
| `landing` | `raw_row`: each row as received. A trigger refuses changes | LAND | TRANSFORM, RECONCILE | 30 days |
| `staging` | `work_row`: progress of the checks. `household`, `member`: complete, valid households | TRANSFORM | Approver, LOAD | 7 days after reconciliation |
| `rejects` | `household`, `row`: held households, with the rule, field and reason | TRANSFORM, reviewer | Operator (CSV download) | 90 days |
| `loaded` | `record`: one line per person version the registry acknowledged | Sender | Duplicate check, pull API | Permanently |

The retention periods are settings. They apply once a batch is finished; an undecided batch keeps its data.

- **Bulk writes.** Rows go in with one statement per chunk (`INSERT … SELECT FROM jsonb_to_recordset`), not one statement per row.
- **Duplicate checks run in SQL** on indexed columns. The NIN is compared through a keyed hash, so it is never stored in plain text once `DATABRIDGE_PII_KEY` is set.
- **Status changes are transactions.** The new status, the event and the audit entry are saved together, or not at all.
- **Uploaded files are not in the database.** They are in the file store; `control.file_object` holds their checksum and path.

## 4. How many batches, chunks and messages

A file is not split into several batches. It stays one batch, so one person can approve it as a whole, and its parts are worked through in chunks.

| | 4,000 rows | 100,000 rows | Set by |
|---|---|---|---|
| Batches | 1 | 1 | One per file |
| Background jobs | 4 | 4 | LAND, TRANSFORM, LOAD, RECONCILE |
| Landing writes | 4 | 100 | `DATABRIDGE_DB_WRITE_CHUNK_ROWS` = 1,000 |
| Check rounds | 2 | 50 | `DATABRIDGE_TRANSFORM_CHUNK_ROWS` = 2,000 |
| Households (test data, about 3 people each) | 1,334 | 33,334 | The file |
| Messages to the registry | 27 | 667 | `NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS` = 50 |
| Messages in flight | 4 | 4 | `NSR_SEND_CONCURRENCY` = 4 |

A message also closes early when it reaches `NSR_WEBHOOK_MAX_BODY_BYTES` (2 MB). With `NSR_COMMIT_CHECK=poll` there is a fifth job, COMMIT.

Any number of batches can be open at the same time. Each server process works on `DATABRIDGE_WORKER_CONCURRENCY` jobs at once (2 by default); the others wait in the queue, oldest first. Records pushed through the API are collected in one open batch per key. It closes after 5 quiet minutes or at 1,000 rows.

## 5. How a batch runs in the background

Jobs are rows in `control.job`. The server process runs the workers itself; there is no separate scheduler.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant S as Server (API)
  participant DB as PostgreSQL
  participant W as Worker
  participant R as NSIPA Registry
  B->>S: Upload file (streamed)
  S->>DB: Batch RECEIVED + job LAND, one transaction
  S-->>B: Batch ID, at once
  W->>DB: Claim job LAND (FOR UPDATE SKIP LOCKED, lease)
  loop every 1,000 rows
    W->>DB: Store chunk in landing
  end
  W->>DB: LANDED + job TRANSFORM
  loop every 2,000 rows
    W->>DB: Read landing, check, store work_row
  end
  W->>DB: staging + rejects, PENDING_APPROVAL
  B->>S: Approver approves
  S->>DB: APPROVED + job LOAD
  W->>DB: Pack households into messages
  par up to 4 messages at a time
    W->>R: POST message
    R-->>W: ACK
    W->>DB: Answer + loaded.record, one transaction
  end
  W->>DB: ACKNOWLEDGED, then job RECONCILE, RECONCILED
```

With `NSR_WEBHOOK_AUTO_SEND=false` (the default), job LOAD is created when an operator starts the transfer, not by the approval. The page shows progress by asking for the batch every 2 seconds.

| Mechanism | What it does |
|---|---|
| Wake-up | A new job wakes the workers of the same process at once. Other processes find it at their next poll (`DATABRIDGE_WORKER_POLL_MS`, 2 s) |
| Claim | `SELECT … FOR UPDATE SKIP LOCKED` gives each job to exactly one worker, across all processes |
| Lease | A worker renews its claim while it runs. If it dies, another takes over when the lease ends (`DATABRIDGE_JOB_LEASE_MS`, 5 minutes) |
| Fencing | Before each write a worker proves it still holds the job, so a worker that was replaced can no longer write |
| Resume | LAND and TRANSFORM continue after the last stored row. The file is never requested again |
| Retry | A failing job is tried 3 times with growing pauses (`DATABRIDGE_JOB_MAX_ATTEMPTS`). If LAND or TRANSFORM still fails, the batch is stopped with a reason |
| Uncertain sends | If it is unclear whether the registry received a message, it is **not** sent again. A person checks and decides |

### Batch statuses

```mermaid
stateDiagram-v2
  [*] --> RECEIVED
  RECEIVED --> LANDED
  LANDED --> TRANSFORMED
  TRANSFORMED --> PENDING_APPROVAL
  RECEIVED --> STOPPED
  LANDED --> STOPPED
  PENDING_APPROVAL --> APPROVED
  PENDING_APPROVAL --> REJECTED
  REJECTED --> PENDING_APPROVAL: suspicious updates confirmed
  APPROVED --> LOADING
  LOADING --> ACKNOWLEDGED
  LOADING --> PARTIALLY_LOADED
  LOADING --> RETURNED_FOR_REVIEW
  RETURNED_FOR_REVIEW --> PENDING_APPROVAL
  ACKNOWLEDGED --> LOADED: save confirmed
  ACKNOWLEDGED --> PARTIALLY_LOADED
  ACKNOWLEDGED --> RECONCILED: no save check
  LOADED --> RECONCILED
  PARTIALLY_LOADED --> RECONCILED
  RECONCILED --> [*]
  STOPPED --> [*]
```

The allowed changes are in one table in [statuses.js](../../server/etl/statuses.js). Every change goes through it.

## 6. Configuration

| Kind | Where | Takes effect |
|---|---|---|
| Server settings (`DATABRIDGE_*`, `NSR_*`) | Environment: `.env`, Compose or the Kubernetes ConfigMap | After a restart. A bad value stops the start with a message |
| Business settings | Console → Settings → Pipeline Settings (Platform Admin) | At once. Each change is audited |

The settings that matter most for volume and speed:

| Setting | Default | Raise it to | Cost |
|---|---|---|---|
| `DATABRIDGE_UPLOAD_MAX_BYTES` / `_MAX_ROWS` | 200 MB / 1,000,000 | Accept larger files | Disk, longer runs |
| `DATABRIDGE_DB_WRITE_CHUNK_ROWS` | 1,000 | Use fewer, larger writes; also households packed per round | Memory, longer transactions |
| `DATABRIDGE_TRANSFORM_CHUNK_ROWS` | 2,000 | Check more rows per round | Memory; more work repeated after a crash |
| `DATABRIDGE_WORKER_CONCURRENCY` | 2 | Work on more batches at once | Database connections. Node runs JavaScript on one core, so add processes for more CPU |
| `DATABRIDGE_DB_POOL_MAX` | 10 | Match more workers and senders | PostgreSQL `max_connections` across all processes |
| `NSR_SEND_CONCURRENCY` | 4 | Send faster | Load on the registry: agree it with the NSR team |
| `NSR_SEND_RATE_PER_SEC` | 0 (no limit) | Set it to protect the registry | Slower transfer |
| `NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS` | 50 | Use fewer messages | One refused message refuses more households |

Business settings cover the share of held households that stops a file (20%), retention periods, the repeated-file check, the fields that identify a person without a NIN, the approver's sample size and the limits of API batches. The full list with comments is in [.env.example](../../.env.example).

Not configurable, on purpose: approval before sending, a different person approving, unchangeable landing rows, and the append-only audit log.

## 7. Why this suits large files

| Problem with large files | What DataBridge does |
|---|---|
| The request times out | The request ends when the file is stored. Processing is a background job |
| The server runs out of memory | Upload, hashing and CSV reading are streamed. Peak memory was 126 MB at 4,000 rows and 182 MB at 100,000 |
| One request or statement per record | One upload and one statement per chunk. Before: one request per record |
| It gets slower as data grows | Lookups use indexes. 100,000 rows took 141 s on a nearly empty store and 132 s with 108,000 people loaded |
| A crash near the end | Work continues from the last stored chunk |
| A wrong file is sent by accident | Repeated files and files with too many held households stop before approval |
| Households arrive incomplete | A household is sent whole or not at all |

**Measured** on a laptop (i5-1135G7, local PostgreSQL 17, encryption on, stub registry answering in 200 ms):

| Stage | 4,000 rows | 100,000 rows |
|---|---|---|
| Upload and landing | 0.4–1.3 s | 8–13 s |
| Checks and staging | 5–8 s | 93–99 s |
| Packing messages | 0.8–1.2 s | 29–32 s |
| **Upload to all messages queued** | **7–10 s** (target 10 s) | **132–141 s** (target 180 s) |
| Sending and reconciling | 2 s | 35–44 s |

Sending time is roughly `messages × answer time ÷ NSR_SEND_CONCURRENCY`. With a slow registry it becomes the longest stage. Repeat the measurement with [bench-etl.js](../../scripts/bench-etl.js).

### Why not another approach

| Alternative | Why not now |
|---|---|
| Processing in the browser (the earlier design) | Closing the tab stopped it, its results could not be trusted, and it needed one request per record |
| RabbitMQ, Kafka or Celery | Another system to run. With the queue in PostgreSQL, a status change and its next job are saved in one transaction, so neither can be lost alone. A broker pays off at far more jobs than four per file |
| Splitting a file into many batches | Each part needs its own approval, and a household could be split between parts |
| PostgreSQL `COPY` | Faster raw loading, but landing is only about 7% of the time at 100,000 rows. Worth it only if landing becomes the slow stage |

## 8. Scaling

Take these steps in order. The first needs no change to the code or the deployment.

1. **Tune one server.** Fast disk for PostgreSQL first, then chunk sizes and send concurrency.
2. **Separate the workers.** Run the console with `DATABRIDGE_WORKER_ENABLED=false` and one or more worker processes from the same image with `true`. All of them need the same database, the same `DATABRIDGE_PII_KEY` and a **shared file store** (ReadWriteMany in Kubernetes; the current volume is ReadWriteOnce).
3. **Add worker processes** for more batches at the same time. Set `NSR_SEND_CONCURRENCY` and the rate limit with the number of processes in mind, because they count per process.
4. **Grow the data tier.** For many millions of people: partition `landing.raw_row`, `staging.member` and `loaded.record`, and keep files in object storage (S3 or MinIO). Neither is built. The file store is behind one interface, [file-store.js](../../server/etl/file-store.js).

Current limits:

| Limit | Effect |
|---|---|
| A single batch is checked by one worker | More workers finish more batches at once. They do not make one large file faster |
| Duplicate matching runs one batch at a time, and so does packing | Two batches can never pass the same person unnoticed. Very many large files at once wait for each other here |
| Staging a batch is one transaction | Tested to 100,000 rows. The default limit of 1,000,000 rows has **not** been measured; run the benchmark at that size before relying on it |
| Console sessions are in memory | One console process, or sticky sessions |
| Excel keeps repeated text in one table in memory | Capped at 64 MB. Use CSV for very large files |
| The registry's own speed is unknown | Batches of this size are not yet proven against the real registry |

## 9. Security

- **Encryption at rest** with `DATABRIDGE_PII_KEY`: AES-256-GCM for values, AES-256-CTR for files, HMAC for matching. Landing rows, held rows, queued messages and files are encrypted whole; staged and loaded records in their sensitive fields. The key is required in integration mode. Without it, in demo mode, values are stored in plain text.
- **Masking.** The console shows masked values. Unmasked rows need the `payload.view` permission and a reason, and each page opened is audited. The download of held households has full values, for the operator who corrects them, and is audited too.
- **The approval is tied to the data.** A hash over the staged households is checked at approval and again before sending. If anything changed, nothing is sent.

## 10. Where it is in the code

| File in `server/` | Role |
|---|---|
| `etl/pipeline.js` | Puts the stages together |
| `etl/jobs.js` | Job queue, leases, retries |
| `etl/extract.js`, `parse-csv.js`, `parse-xlsx.js`, `file-store.js` | Upload and landing |
| `etl/transform.js` | Checks, duplicates, households. The rules themselves are in `prototype/engine.js` and `server/records.js` |
| `etl/review.js`, `etl/statuses.js` | Approval, corrections, allowed status changes |
| `etl/load.js`, `integrations/nsr/` | Packing, sending, loaded records, reconciliation |
| `etl/retention.js`, `etl/crypto.js`, `etl/settings.js` | Clean-up, encryption, settings |
| `db/migrations/` | All tables, as numbered SQL files |
