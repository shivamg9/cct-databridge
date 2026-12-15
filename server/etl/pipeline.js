// Puts the pipeline stages together: what runs as a job, and what happens when a job cannot go on.
'use strict';
const { createCrypto } = require('./crypto.js');
const { createFileStore } = require('./file-store.js');
const { createJobs } = require('./jobs.js');
const { createExtract } = require('./extract.js');
const { createTransform } = require('./transform.js');
const { createLoader } = require('./load.js');
const { createRetention } = require('./retention.js');
const { createReview } = require('./review.js');
const { transition, stageEvent, isAllowed } = require('./statuses.js');

const SYSTEM = { actor: 'system', origin: 'server' };

function createPipeline({ db, settings, mode, nsr, log }) {
  const say = log || ((m) => console.log(m));
  const { infra } = settings;
  const crypt = createCrypto(infra.DATABRIDGE_PII_KEY, infra.DATABRIDGE_PII_FIELDS);
  const files = createFileStore({ kind: infra.DATABRIDGE_FILE_STORE, root: infra.DATABRIDGE_FILE_STORE_PATH, fileKey: crypt.fileKey });
  files.check();

  const handlers = {};
  async function stopBatch(t, job, reason) {
    const b = (await t('SELECT status FROM control.import_batch WHERE id = $1', [job.batch_id])).rows[0];
    if (isAllowed(b.status, 'STOPPED')) await transition(db, t, job.batch_id, 'STOPPED', SYSTEM, { set: { stop_reason: reason }, detail: reason });
    else await stageEvent(t, job.batch_id, 'system', { failed: job.kind, note: reason });
  }
  const jobs = createJobs({
    db, infra, handlers, log: say, onStop: stopBatch,
    onFailed: (t, job) => stopBatch(t, job, 'This batch could not be processed because of a server error. Upload the file again, or ask an administrator.'),
  });
  const ctx = { db, settings, crypt, files, jobs, mode, nsr, log: say };
  const extract = createExtract(ctx);
  const transform = createTransform(ctx, extract);
  const review = createReview(ctx);
  const loader = createLoader(ctx);
  const retention = createRetention(ctx);
  Object.assign(handlers, { LAND: extract.landFile, TRANSFORM: transform.run, LOAD: loader.load, COMMIT: loader.commit, RECONCILE: loader.reconcileBatch });

  return { ...ctx, extract, transform, review, loader, retention,
    // Once at every start, before anything runs: data from earlier versions, and approved batches to go on with.
    prepare: async (jsonFiles) => { await transform.adoptBrowserBatches(); await loader.prepare(jsonFiles); },
    start: () => { jobs.start(); loader.start(); },
    stop: async () => { await jobs.stop(); await loader.stop(); },
  };
}

module.exports = { createPipeline };
