# ETL pipeline: operations

For the people who run DataBridge with a database. Design and reasons: [../architecture/etl-implementation-plan.md](../architecture/etl-implementation-plan.md). Messages to the NSIPA Registry: [nsr-delivery-operations.md](nsr-delivery-operations.md).

## What happens to a file

1. **Upload.** The file is streamed to the file store, encrypted, while its SHA-256 is computed. A file with the same content as an earlier one is stopped, whatever its name.
2. **Landing.** A worker stores every row as received. These rows cannot be changed afterwards.
3. **Checks.** Clean, map, validate, look for duplicates, then check whole households. One failed member holds the whole household. Too many held households stop the file.
4. **Approval.** Somebody other than the person who sent it approves or rejects. No setting skips this.
5. **Load.** Approved households are packed into messages and sent. With `NSR_WEBHOOK_AUTO_SEND=false` (the default) an operator starts this with **Transfer to NSIPA Registry** on the batch page.
6. **Reconcile.** Rows received must equal rows loaded plus rows not loaded. A mismatch is flagged under *Needs attention*.

The browser can be closed after the upload. Every step stores its result before the next one reads it, so a restarted server goes on where it stopped.

## Statuses

| Status | Shown as | Earlier status | Meaning | Who acts next |
|---|---|---|---|---|
| `RECEIVED` | Received | — | File stored; rows are being read | Server |
| `LANDED` | Checking | — | Rows stored; checks are running | Server |
| `TRANSFORMED` | Checked | — | Checks finished; passes at once to the next status | Server |
| `PENDING_APPROVAL` | Awaiting approval | `AWAITING_APPROVAL`, `APPROVED` and not transferred | Waits for a decision | Approver |
| `APPROVED` | Approved | — | Approved; nothing sent yet | Server, or an operator when automatic sending is off |
| `REJECTED` | Returned for correction | `RETURNED` | Returned with a reason and a route | Operator |
| `LOADING` | Sending | — | Messages are going out. A failed or uncertain message keeps the batch here | Server, or an operator for such a message |
| `RETURNED_FOR_REVIEW` | Review needed | — | A member was loaded by another batch after the approval; the other households were sent | Approver |
| `ACKNOWLEDGED` | Received by NSIPA Registry | — | Every message was acknowledged. The save is not confirmed | Server |
| `LOADED` | Loaded | `TRANSFERRED` | The registry confirmed the save (`NSR_COMMIT_CHECK=poll` only) | Server |
| `PARTIALLY_LOADED` | Partly loaded | — | Some households were refused, rejected on review or not saved | Server |
| `RECONCILED` | Reconciled | — | Counts checked and the report stored. Final | — |
| `STOPPED` | Stopped | — | Repeated, unreadable or wrong file, or too many households held. Final | Operator: correct it and upload again |

With `NSR_COMMIT_CHECK=none` (the default) a batch goes from `ACKNOWLEDGED` straight to `RECONCILED`, and the page says "Received by the NSIPA Registry. Save not confirmed."

## Settings

- **Server settings** come from the environment and are read once at startup. Each one, with its default, is in [.env.example](../../.env.example), `docker-compose.yml` and `k8s/03-etl-config.yaml`. A value that does not fit stops the server with a message that names it.
- **Business settings** are edited by a Platform Admin under Settings → Pipeline Settings. A value saved there wins over the environment, applies at once and is audited.

## Retention

| What | Setting | Default | Removed when |
|---|---|---|---|
| Rows as received | `landing_retention_days` | 30 | The batch is finished and older than this |
| Uploaded files | `file_retention_days` | as above | The same |
| Held households | `rejects_retention_days` | 90 | The same |
| Checked households | `staging_retention_after_reconcile_days` | 7 | This long after `RECONCILED` |
| Loaded records, batches, counts, events, messages, audit log | none | permanent | Never |

*Finished* means `RECONCILED`, `STOPPED`, or `REJECTED` by any route except suspicious updates. An unfinished batch keeps its data, however old, because it can still be approved. So decide old batches: they are the only ones that outlive the retention period. Checked households of a rejected batch are also kept, because the rule is "only after `RECONCILED`".

The job runs at every start and then every `DATABRIDGE_PURGE_INTERVAL_HOURS`. With `DATABRIDGE_PURGE_AT` (HH:MM, server time) it runs daily at that time only. Each run that removes something writes `RETENTION_RUN` to the audit log, and the batch page says what was removed and when. A repeated file is still recognised, because its checksum stays.

## The encryption key

`DATABRIDGE_PII_KEY` encrypts landing rows, uploaded files, held rows and queued messages completely, and the fields in `DATABRIDGE_PII_FIELDS` in checked and loaded records. NINs are matched through a keyed hash. The server does not start without the key in integration mode.

- **Keep a copy outside the server**, for example in the vault. Without it, stored values cannot be read again.
- **Do not change it on a database in use.** Values written with the old key become unreadable, and people already loaded are no longer recognised. Changing the key needs a conversion, which does not exist yet.
- **Set it before the first real record.** Values stored without a key stay readable and are not encrypted later.

## Upgrading from a version without the pipeline

1. Back up the database: `pg_dump -Fc -f databridge-before-etl.dump <DATABASE_URL>`.
2. Set `DATABRIDGE_PII_KEY`.
3. Start the new version. The migrations run once, in order, and are listed in `control.schema_migration`.

What changes in the data:

- Tables move from `public` to the `control` schema.
- Batches get the statuses in the table above. Batches that waited for approval, and approved ones that were not transferred, are checked again by the server and need a new approval.
- Records in a message the registry acknowledged move to `loaded.record`. All others stay in `control.legacy_outbound_record`, never sent, because nobody approved them.

There is no way back other than restoring the backup.

## Several servers

Workers share the queue, so several processes can run against one database. All of them need the same file store. `NSR_SEND_CONCURRENCY` and `NSR_SEND_RATE_PER_SEC` count per process. Console sessions are kept in the memory of one process, so the console itself still needs one replica (or sticky sessions). `DATABRIDGE_WORKER_ENABLED=false` gives a process without background jobs or retention.

## Speed

```bash
BENCH_DATABASE_URL=postgres://databridge:<password>@localhost:5432/databridge_bench node scripts/bench-etl.js 4000,100000,4000 --latency 200
```

This **wipes** the database it is given, so its name must contain `bench` or `test`. It uses a stub registry. If a target is missed, the table shows the slow stage:

| Slow stage | Try |
|---|---|
| landing, checks | Faster disk for PostgreSQL; a higher `DATABRIDGE_DB_WRITE_CHUNK_ROWS` and `DATABRIDGE_TRANSFORM_CHUNK_ROWS` (more memory) |
| queue | A higher `DATABRIDGE_DB_WRITE_CHUNK_ROWS` |
| send | `NSR_SEND_CONCURRENCY`, or more households per message (`NSR_WEBHOOK_MAX_BATCH_HOUSEHOLDS`). Agree both with the NSR team first |

## Problems

| Symptom | Cause and fix |
|---|---|
| The server stops at once and names a setting | The value is out of range. Correct it |
| `DATABRIDGE_FILE_STORE_PATH (…) is not writable` | The volume is missing or belongs to another user. The container runs as user 1000 |
| A batch stays *Received* or *Checking* | No worker: check `DATABRIDGE_WORKER_ENABLED` and the log. After a crash, another worker takes the job when its lease ends (`DATABRIDGE_JOB_LEASE_MS`, 5 minutes) |
| A batch stays *Approved* | The webhook is off, or automatic sending is off and nobody started the transfer |
| A batch stays *Sending* | A message failed or is uncertain. Settle it on the batch page |
| *Stopped: … likely the wrong file or field mapping* | More households were held than `hold_threshold_pct`. Correct the file, or the mapping |
| *This value was encrypted with another DATABRIDGE_PII_KEY* | The key was changed. Put the earlier one back |
