// Was an acknowledged message really saved in the NSIPA Registry? The NSR team has not said yet how to find out
// (open decision), so the check is a setting:
//   NSR_COMMIT_CHECK=none   nothing is asked; a batch ends as "Acknowledged", the save not confirmed (default)
//   NSR_COMMIT_CHECK=poll   asks NSR_COMMIT_CHECK_URL, with {correlation_id} filled in, until it answers
//                           { "status": "SAVED" | "NOT_SAVED" | "PENDING" }. That answer is our proposal; when the real
//                           interface is known, only this file changes.
'use strict';

const ANSWERS = new Set(['SAVED', 'NOT_SAVED', 'PENDING']);

// Returns async (correlationId) => 'SAVED' | 'NOT_SAVED' | 'PENDING'.
function createCommitCheck(infra, cfg) {
  if (infra.NSR_COMMIT_CHECK !== 'poll') return async () => 'PENDING';
  const url = infra.NSR_COMMIT_CHECK_URL;
  return async (id) => {
    if (!id) return 'PENDING';
    try {
      const res = await fetch(url.replace('{correlation_id}', encodeURIComponent(id)), { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(cfg.timeoutMs) });
      const body = res.ok ? await res.json() : null;
      return body && ANSWERS.has(body.status) ? body.status : 'PENDING';
    } catch (e) { return 'PENDING'; } // asked again after NSR_COMMIT_CHECK_INTERVAL_MS
  };
}
// Problems with the settings, found at startup.
function commitCheckError(infra, cfg) {
  if (infra.NSR_COMMIT_CHECK !== 'poll') return null;
  const url = infra.NSR_COMMIT_CHECK_URL;
  if (!url || !url.includes('{correlation_id}')) return 'NSR_COMMIT_CHECK=poll needs NSR_COMMIT_CHECK_URL with {correlation_id} in it.';
  try { if (new URL(url).origin === new URL(cfg.baseUrl).origin) return null; } catch (e) { /* below */ }
  return 'NSR_COMMIT_CHECK_URL must be on the same host as NSR_WEBHOOK_BASE_URL.';
}

module.exports = { createCommitCheck, commitCheckError };
