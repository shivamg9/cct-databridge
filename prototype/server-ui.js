/* CCT DataBridge console with a database: Home, Data Imports, the batch page, Transfers and Pipeline Settings.
 * Everything shown here comes from the server, which reads the file, checks it, sends it and reconciles it. This
 * file only uploads, shows and records decisions: no row is parsed, checked or sent in the browser.
 * app.js keeps the shell, sign-in and configuration pages, and passes the helpers in (h). */
(function () {
  'use strict';
  window.ServerConsole = function (h) {
    const { UI, E, S, T, html, raw, num, fmtTime, table, pager, empty, head, kpi, moreDetails, techDetails, fieldLabel, issueText, toast, go, render, srv, dis, roleName, nsrPill, manyCell, reviewVal, isOpen, toCsv } = h;
    const ms = (t) => (t ? Date.parse(t) : null);
    const when = (t) => (t ? fmtTime(ms(t), false) : '—');
    const n = (x, one, many) => `${num(x)} ${x === 1 ? one : many || `${one}s`}`;
    const size = (b) => (b === null || b === undefined ? '—' : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
    const pillOf = (st) => { const [l, tone] = T.BATCH_STATUS[st] || [st, '']; return html`<span class="pill ${tone}">${l}</span>`; };
    const PROBLEMS = { DELIVERY_FAILED: 1, CONFIRMATION_PENDING: 1 };
    let cfg = { poll_ms: 2000, upload_max_bytes: null, upload_types: ['csv', 'xlsx'] };

    // ---------------------------------------------------------------------------
    // Lists that live on the server. A page asks for what it shows; the answer arrives a moment later and the page
    // is drawn again. The last answer stays on screen meanwhile.
    // ---------------------------------------------------------------------------
    let cache = {};
    function get(key, url) {
      const c = cache[key] || (cache[key] = { data: null, error: null });
      if (c.url !== url || c.old) {
        c.url = url; c.old = false;
        srv('GET', url, undefined, null).then((d) => { if (c.url === url) { const same = JSON.stringify(d) === JSON.stringify(c.data); c.data = d; if (same && !c.error) return; c.error = null; render(); } })
          .catch((e) => { if (c.url === url && e.code !== 'SESSION') { c.error = e.message; render(); } });
      }
      return c;
    }
    const refresh = () => { for (const c of Object.values(cache)) c.old = true; };
    function getPage(key, path, params) {
      const sig = JSON.stringify(params);
      const st = UI.pages[key] && UI.pages[key].sig === sig ? UI.pages[key] : (UI.pages[key] = { page: 1, sig });
      const c = get(`list:${key}`, `${path}?${new URLSearchParams({ ...params, page: st.page, page_size: T.PAGE_SIZE })}`);
      if (!c.data) return { error: c.error };
      const pg = T.paginate(c.data.total, st.page);
      if (pg.page !== st.page) { st.page = pg.page; setTimeout(render); } // the list became shorter
      return { items: c.data.items, total: c.data.total, pager: pager(key, pg), error: c.error };
    }
    const waiting = (x) => (x.error ? html`<div class="callout crit" role="alert">${x.error}</div>` : empty('Loading…'));
    const summary = () => get('summary', '/summary').data;

    // ---------------------------------------------------------------------------
    // Home
    // ---------------------------------------------------------------------------
    const importsButton = (cls) => (E.can('run.start') || !E.can('batch.approve') ? html`<button class="btn primary ${cls || ''}" data-act="nav" data-arg="ingest" ${dis('run.start')}>Data Imports</button>` : '');
    function pageHome() {
      const s = summary();
      if (!s) return html`${head('Home', null, importsButton('lg'))}${waiting(cache.summary)}`;
      return html`${head('Home', null, importsButton('lg'))}
        ${E.can('batch.approve') && s.awaiting_approval ? html`<div class="callout info alert-row" role="status"><b>${num(s.awaiting_approval)} ${s.awaiting_approval === 1 ? 'batch is' : 'batches are'} awaiting approval.</b><button class="btn" data-act="approval-all">Review</button></div>` : ''}
        ${s.attention ? html`<div class="callout warn alert-row" role="status"><b>${n(s.attention, 'batch needs', 'batches need')} attention.</b><button class="btn" data-act="attention-all">View</button></div>` : html`<div class="callout ok" role="status">Nothing needs attention.</div>`}
        <div class="kpis kpis-3">
          ${kpi('Records received', num(s.received), '', '', 'nav', 'runs')}
          ${kpi('Records transferred', num(s.transferred), '', 'good', 'nav', 'runs')}
          ${kpi('Needs Attention', num(s.attention), '', s.attention ? 'crit' : '', 'attention-all', '')}
        </div>`;
    }

    // ---------------------------------------------------------------------------
    // Transfer history
    // ---------------------------------------------------------------------------
    const nameOf = (b) => (b.file_meta ? b.file_meta.safeName || b.file_meta.name : b.origin === 'PUSH' ? 'Records pushed through the API' : b.source_name);
    function batchList(key, params, none) {
      const l = getPage(key, '/batches', params);
      if (!l.items) return waiting(l);
      if (!l.items.length) return empty(none || 'No batches.');
      return html`<div class="batch-list">${l.items.map((b) => html`<button class="batch" data-act="batch" data-arg="${b.id}">
        <span class="batch-ico" aria-hidden="true">${raw(h.FILE_ICON)}</span>
        <span class="batch-main"><b>${nameOf(b)}</b><span class="small muted">${b.source_name} · ${num(b.counts.received)} rows · ${when(b.submitted_at)}</span><span class="small muted">Reference ${b.id}${b.parent_batch_id ? ` · corrects ${b.parent_batch_id}` : ''}</span></span>
        ${pillOf(b.status)}<span class="batch-go" aria-hidden="true">→</span></button>`)}${l.pager}</div>`;
    }
    function pageRuns() {
      const s = summary() || { batches: null, awaiting_approval: null, attention: null };
      const views = [['list', 'All batches', s.batches], ['approval', 'Awaiting approval', s.awaiting_approval], ['attention', 'Needs attention', s.attention]].concat(E.can('nsr.preview') ? [['nsr', 'Sent to NSIPA Registry', null]] : []);
      if (UI.tview === 'nsr' && !E.can('nsr.preview')) UI.tview = 'list';
      let body;
      if (UI.tview === 'attention') body = html`<section class="panel"><div class="body">${batchList('attention', { view: 'attention' }, 'Nothing needs attention.')}</div></section>`;
      else if (UI.tview === 'approval') body = html`<section class="panel"><div class="body">${batchList('approval', { status: 'PENDING_APPROVAL' })}</div></section>`;
      else if (UI.tview === 'nsr') body = sendHistory();
      else body = html`<div class="filters"><label class="field">Status<select id="batch-status" data-change="bind" data-key="tstatus"><option value="">All</option>${Object.entries(T.BATCH_STATUS).map(([k, [l]]) => html`<option value="${k}" ${raw(UI.tstatus === k ? 'selected' : '')}>${l}</option>`)}</select></label></div>
        <section class="panel"><div class="body">${batchList('runs', UI.tstatus ? { status: UI.tstatus } : {})}</div></section>`;
      return html`${head('Transfer history', null, importsButton(), null, { icon: h.ICON_HISTORY, sub: 'Follow submissions from upload through NSIPA Registry ingestion.' })}
        <div class="chips" role="tablist">${views.map(([k, l, c]) => html`<button role="tab" aria-selected="${UI.tview === k}" data-act="tview" data-arg="${k}">${l}${c === null ? '' : html` <span class="count">${num(c)}</span>`}</button>`)}</div>
        ${body}`;
    }
    function sendHistory() {
      const l = getPage('nsr-history', '/deliveries', {});
      if (!l.items) return html`<section class="panel"><div class="body">${waiting(l)}</div></section>`;
      const cols = [['Queued', 130], ['First sent', 130], ['Last try', 130], ['Households', 250], ['Records', 90, 'num'], ['How', 100], ['Batch', 200], ['By', 190], ['Status', 220], ['NSIPA Registry reference', 260], ['Tries', 70, 'num']];
      return html`<section class="panel"><header><h3>Send History</h3><span class="sub">${num(l.total)}</span></header><div class="body flush">${l.items.length ? html`<div class="tbl-wrap"><table class="t" style="min-width:${cols.reduce((a, c) => a + c[1], 0)}px"><colgroup>${cols.map((c) => html`<col style="width:${c[1]}px">`)}</colgroup>
        <thead><tr>${cols.map((c) => html`<th class="${c[2] || ''}">${c[0]}</th>`)}</tr></thead><tbody>${l.items.map((d) => html`<tr><td>${when(d.created_at)}</td><td>${when(d.first_attempt_at)}</td><td>${when(d.last_attempt_at)}</td>${manyCell(`hist:${d.id}`, d.households.map((x) => x.household_serial), 'small')}<td class="num">${num(d.record_count)}</td>
          <td>${d.origin === 'manual' ? 'Manual' : 'Automatic'}</td><td class="small">${d.batch_id ? html`<button class="cell-more" data-act="batch" data-arg="${d.batch_id}">${d.batch_id}</button>` : '—'}</td><td class="small">${d.created_by}</td><td>${nsrPill(d.status)}</td><td class="small">${d.correlation_id || '—'}</td><td class="num">${num(d.attempt_count)}</td></tr>`)}</tbody></table></div>${l.pager}` : empty('Nothing sent yet.')}</div></section>
        <p class="small muted" style="margin:0">Received means the NSIPA Registry acknowledged the message. A message that needs a person is settled on its batch.</p>`;
    }

    // ---------------------------------------------------------------------------
    // Data Imports: source, then file or pull. The batch page follows the rest.
    // ---------------------------------------------------------------------------
    const STEPS = ['Select Source', 'Upload or Receive', 'Check and Approve'];
    function pageIngest() {
      const w = UI.wiz, s = w.sourceId && E.getSource(w.sourceId);
      let body;
      if (w.step === 1 || !s) body = h.sourcePicker();
      else body = html`<h2 class="q">${s.name}</h2>
        ${w.parent ? html`<div class="callout info" role="status"><b>Correction of batch ${w.parent}.</b><div>The counts of both batches are shown together.</div></div>` : ''}
        ${s.modes.length > 1 ? html`<div class="choice big">
          <button data-act="wiz-mode" data-arg="IMPORT" aria-pressed="${w.mode === 'IMPORT'}"><b>Upload File</b><span>CSV or Excel</span></button>
          <button data-act="wiz-mode" data-arg="API" aria-pressed="${w.mode === 'API'}"><b>Receive from Source</b><span>New records</span></button></div>` : ''}
        ${w.mode === 'IMPORT' ? uploadStep(w) : w.mode === 'API' ? html`<p style="margin:0">New records since ${fmtTime(s.watermark, false)}.</p><div><button class="btn primary lg" data-act="wiz-receive" ${dis('run.start')}>Receive Records</button></div>` : ''}`;
      return html`${head('Data Imports', null, null, null, { icon: h.ICON_IMPORT, sub: h.IMPORTS_SUB })}
        <section class="panel"><header><ol class="steps big" aria-label="Steps">${STEPS.map((l, i) => { const ok = i + 1 < w.step; return html`<li class="step-chip ${ok ? 'done' : ''}" ${raw(i + 1 === w.step ? 'aria-current="step"' : '')}><b>${ok ? '✓' : i + 1}</b>${l}</li>`; })}</ol></header>
          <div class="body stack">${body}
          ${w.step > 1 && !(w.up && w.up.busy) ? html`<div class="wiz-foot"><button class="btn" data-act="wiz-step" data-arg="1">Back</button></div>` : ''}</div></section>`;
    }
    function uploadStep(w) {
      const u = w.up;
      if (u && u.busy) {
        return html`<h2 class="q">Uploading ${u.name}</h2><div class="progress" role="progressbar" aria-label="Upload progress" aria-valuenow="${u.pct}" aria-valuemin="0" aria-valuemax="100"><i id="up-bar" style="width:${u.pct}%"></i></div>
          <p class="small muted" style="margin:0">${u.pct < 100 ? 'Keep this page open until the file has arrived. After that you can leave it.' : 'Storing the file…'}</p><div><button class="btn" data-act="wiz-cancel">Cancel</button></div>`;
      }
      const types = cfg.upload_types.map((t) => `.${t}`).join(', ');
      return html`<div class="drop" id="drop"><p style="margin:0 0 12px"><b>Drop a CSV or Excel file here</b></p><label class="btn primary lg" for="wiz-file">Choose File</label><input type="file" id="wiz-file" accept="${types}" hidden>
          <p class="small muted" style="margin:12px 0 0">${types}${cfg.upload_max_bytes ? `, up to ${size(cfg.upload_max_bytes)}` : ''}</p>
          <div class="btns" style="justify-content:center;margin-top:12px"><button class="btn sm ghost" data-act="template">Download Template</button></div></div>
        ${u && u.error ? html`<div class="callout crit result" role="alert"><b>File not uploaded</b><div>${u.error}</div></div>` : ''}
        ${moreDetails('Sample Files', html`<div class="btns">${[['good', 'Valid'], ['duplicates', 'Duplicates'], ['drift', 'Schema mismatch'], ['malicious', 'Malicious']].map(([k, l]) => html`<button class="btn sm" data-act="wiz-sample" data-arg="${k}">${l}</button>`)}</div>`)}`;
    }
    let request = null;
    function upload(file, name) {
      const w = UI.wiz;
      if (!E.can('run.start') || !w.sourceId || (w.up && w.up.busy)) return;
      const u = w.up = { name: name || file.name, pct: 0, busy: true, error: null };
      const form = new window.FormData();
      form.append('file', file, u.name);
      const x = request = new window.XMLHttpRequest();
      x.open('POST', `/api/v1/console/uploads?${new URLSearchParams({ source_id: w.sourceId, ...(w.parent ? { parent_batch_id: w.parent } : {}) })}`);
      x.setRequestHeader('Authorization', `Bearer ${h.token()}`);
      x.upload.onprogress = (e) => { if (e.lengthComputable) { const p = Math.floor((e.loaded / e.total) * 100); if (p !== u.pct) { u.pct = p; if (UI.wiz === w) render(); } } };
      const failed = (message) => { u.busy = false; u.error = message; request = null; render(); };
      x.onerror = () => failed('The server cannot be reached. Check your connection and try again.');
      x.onabort = () => { w.up = null; request = null; render(); };
      x.onload = () => {
        let d = null;
        try { d = JSON.parse(x.responseText); } catch (_) { /* not JSON */ }
        if (x.status === 401) { failed(''); h.expireSession(); return; }
        if (x.status >= 300 || !d || !d.id) { failed((d && d.error && d.error.message) || `Upload failed (${x.status}).`); return; }
        request = null;
        opened(d);
        // The person may have moved to another page while a large file was on its way.
        if (UI.page === 'ingest' && UI.wiz === w) openBatch(d.id); else if (UI.wiz === w) UI.wiz = h.newWizard();
        toast(`${u.name} received as batch ${d.id}.`);
        render();
      };
      x.send(form);
      render();
    }
    const opened = () => { refresh(); };

    // ---------------------------------------------------------------------------
    // One batch: what happened, what is needed now, what was found
    // ---------------------------------------------------------------------------
    function openBatch(id) {
      UI.wiz = h.newWizard();
      UI.sb = UI.sb && UI.sb.id === id ? UI.sb : { id, d: null, error: null };
      go('batch', { batchId: id, batchReason: '', batchRoute: 'BAD_VALUES', batchNote: '', batchIssuesOnly: false, decisions: {}, notes: {}, allRows: false, unmask: { id, reason: '', on: false } });
      load(id, true);
    }
    // quiet: no loader and no toast (polling).
    function load(id, loud) {
      return srv('GET', `/batches/${id}`, undefined, loud ? 'Loading batch…' : null)
        .then((d) => { if (UI.sb && UI.sb.id === id) show(d); })
        .catch((e) => { if (loud && e.code !== 'SESSION') { UI.sb = { id, d: null, error: e.message }; render(); } });
    }
    function show(d) {
      const same = UI.sb && UI.sb.d && JSON.stringify(UI.sb.d) === JSON.stringify(d);
      UI.sb = { id: d.id, d, error: null };
      if (!same) render();
    }
    // Sends one decision, then shows the batch as the server has it now.
    function change(path, body, label, done) {
      const id = UI.batchId;
      srv('POST', `/batches/${id}${path}`, body, label).then((d) => { toast(done); refresh(); return d.events ? show(d) : load(id, true); })
        .catch((e) => { h.notSaved(e); load(id); });
    }

    // The five steps, from the status and the events the server stored.
    const JOURNEY = ['Receive', 'Check', 'Approve', 'Send to NSIPA Registry', 'Reconcile'];
    function steps(d) {
      const at = {}; // the newest time each status was reached
      let stoppedFrom = 'RECEIVED';
      for (const e of d.events) if (e.kind === 'STATUS') { at[e.to_status] = e.at; if (e.to_status === 'STOPPED') stoppedFrom = e.from_status; }
      const c = d.stage_counts || {}, t = c.transform, L = d.load;
      const out = JOURNEY.map((name) => ({ name, state: 'Pending', tone: '', note: '', at: null }));
      const set = (i, state, tone, note, time) => Object.assign(out[i], { state, tone, note: note || '', at: time || null });
      const st = d.status;
      const reached = { RECEIVED: 0, LANDED: 1, TRANSFORMED: 1, PENDING_APPROVAL: 2, APPROVED: 3, REJECTED: 2, LOADING: 3, RETURNED_FOR_REVIEW: 3, ACKNOWLEDGED: 4, LOADED: 4, PARTIALLY_LOADED: 4, RECONCILED: 5, STOPPED: stoppedFrom === 'RECEIVED' ? 0 : ['LANDED', 'TRANSFORMED'].includes(stoppedFrom) ? 1 : 3 }[st];
      if (reached > 0) set(0, 'Done', 'good', `${num(d.counts.received)} rows stored`, at.LANDED);
      if (reached > 1 && t) set(1, t.held_households ? 'Done with warnings' : 'Done', t.held_households ? 'warn' : 'good', `${n(t.valid_households, 'household')} valid${t.held_households ? `, ${num(t.held_households)} held` : ''}`, at.TRANSFORMED);
      else if (reached > 1) set(1, 'Done', 'good', '', at.TRANSFORMED);
      if (reached > 2) set(2, 'Done', 'good', d.decided_by ? `by ${d.decided_by}` : '', at.APPROVED);
      if (reached > 3) set(3, st === 'PARTIALLY_LOADED' || (c.load && (c.load.refused || c.load.review_rejected)) ? 'Partly' : 'Done', c.load && (c.load.refused || c.load.review_rejected) ? 'warn' : 'good', c.load ? `${n(c.load.accepted, 'household')} received by the registry` : '', at.ACKNOWLEDGED || at.PARTIALLY_LOADED);
      if (reached > 4) set(4, 'Done', 'good', 'Every row accounted for', at.RECONCILED);
      const sent = L ? (L.households.ACCEPTED || 0) + (L.households.REFUSED || 0) : 0, all = L ? Object.values(L.households).reduce((a, x) => a + x, 0) : 0;
      if (st === 'RECEIVED') set(0, 'Running', 'info run', d.counts.received ? `${num(d.counts.received)} rows so far` : 'Reading the file');
      else if (st === 'LANDED' || st === 'TRANSFORMED') set(1, 'Running', 'info run', 'Checking rows and duplicates');
      else if (st === 'PENDING_APPROVAL') set(2, 'Waiting', 'info', 'Another person must approve');
      else if (st === 'REJECTED') set(2, 'Returned', 'warn', d.decided_by ? `by ${d.decided_by}` : '', at.REJECTED);
      else if (st === 'APPROVED') set(3, 'Waiting', L && L.webhook_enabled ? 'info' : 'warn', L && !L.webhook_enabled ? 'Sending is switched off' : L && !L.auto_send ? 'An operator starts it' : 'Starts by itself');
      else if (st === 'LOADING') set(3, L && L.problems.some((p) => PROBLEMS[p.status]) ? 'Needs attention' : 'Running', L && L.problems.some((p) => PROBLEMS[p.status]) ? 'warn' : 'info run', `${num(sent)} of ${n(all, 'household')}`);
      else if (st === 'RETURNED_FOR_REVIEW') set(3, 'Review needed', 'warn', n(L ? L.returned.length : 0, 'household'));
      else if (['ACKNOWLEDGED', 'LOADED', 'PARTIALLY_LOADED'].includes(st)) set(4, d.report && !d.report.balanced ? 'Mismatch' : 'Running', d.report && !d.report.balanced ? 'crit' : 'info run', d.report && !d.report.balanced ? `${num(Math.abs(d.report.difference))} rows unexplained` : 'Counting rows');
      else if (st === 'STOPPED') set(reached, 'Stopped', 'crit', '', at.STOPPED);
      return out;
    }
    const timeline = (d) => html`<section class="panel"><header><h3>Progress</h3></header><div class="body"><ol class="journey" aria-label="Progress">${steps(d).map((j, i) => html`<li data-tone="${j.tone}"><span class="j-n">${j.tone === 'good' ? '✓' : i + 1}</span><span class="j-l">${j.name}</span><span class="pill ${j.tone}">${j.state}</span>${j.note ? html`<span class="small muted">${j.note}</span>` : ''}${j.at ? html`<span class="small muted">${when(j.at)}</span>` : ''}</li>`)}</ol></div></section>`;

    // What this person can do now.
    function nextStep(d) {
      const mine = d.submitted_by === S.user, st = d.status, L = d.load;
      const fixed = E.can('run.start') ? html`<div><button class="btn primary" data-act="batch-correct" data-arg="${d.id}">Upload Corrected File</button></div>` : '';
      if (['RECEIVED', 'LANDED', 'TRANSFORMED'].includes(st)) return html`<div class="callout info" role="status"><b>The server is ${st === 'RECEIVED' ? (d.origin === 'PUSH' ? 'collecting pushed records' : 'reading the file') : 'checking the rows'}.</b><div>You can close this page. The batch goes on by itself, up to the approval.</div></div>`;
      if (st === 'STOPPED') return html`<div class="callout crit result" role="alert"><b>Stopped</b><div>${d.stop_reason || 'This batch cannot go on.'}</div></div>${d.mode === 'IMPORT' ? fixed : ''}`;
      if (st === 'PENDING_APPROVAL') {
        if (!E.can('batch.approve')) return html`<div class="callout info" role="status"><b>Sent for approval.</b><div>Nothing is transferred until an approver approves this batch.</div></div>`;
        if (mine) return html`<div class="callout warn" role="status"><b>You sent this batch.</b><div>Another person must approve it.</div></div>`;
        const why = d.unresolved_duplicates ? `${n(d.unresolved_duplicates, 'possible duplicate')} must be resolved first.` : !d.counts.passed ? 'No household is left in this batch.' : '';
        return html`${d.possible_duplicates.length ? duplicates(d) : ''}<section class="panel"><header><h3>Review decision</h3></header><div class="body stack">
          ${why ? html`<div class="callout warn small" role="status">${why}</div>` : ''}
          <div class="filters"><label class="field">If you return it, why<select id="batch-route" data-bind="batchRoute"><option value="BAD_VALUES" ${raw(UI.batchRoute === 'BAD_VALUES' ? 'selected' : '')}>Values need correction</option><option value="WRONG_FILE" ${raw(UI.batchRoute === 'WRONG_FILE' ? 'selected' : '')}>Wrong file</option><option value="SUSPICIOUS_UPDATES" ${raw(UI.batchRoute === 'SUSPICIOUS_UPDATES' ? 'selected' : '')}>Updates look suspicious: the source must confirm</option></select></label></div>
          <label class="field">Reason for returning this batch<textarea id="batch-reason" rows="3" maxlength="500" data-live data-bind="batchReason">${UI.batchReason}</textarea></label>
          <div class="btns"><button class="btn primary" data-act="batch-approve" data-arg="${d.id}" ${raw(why ? `disabled title="${why}"` : '')}>Approve batch</button><button class="btn" data-act="batch-return" data-arg="${d.id}" ${raw(UI.batchReason.trim() ? '' : 'disabled title="Enter the reason first."')}>Return for correction</button></div></div></section>`;
      }
      if (st === 'REJECTED' && d.reject_route === 'SUSPICIOUS_UPDATES') return html`<div class="callout warn" role="status"><b>Held by ${d.decided_by}, ${when(d.decided_at)}: the source must confirm the updates.</b><div>${d.decision_reason}</div></div>
        ${E.can('run.start') ? html`<section class="panel"><header><h3>Confirmed by the source?</h3></header><div class="body stack"><label class="field">Who confirmed the updates, and when<textarea id="batch-note" rows="2" maxlength="500" data-live data-bind="batchNote">${UI.batchNote}</textarea></label>
          <div class="btns"><button class="btn primary" data-act="batch-confirm" ${raw(UI.batchNote.trim() ? '' : 'disabled title="Enter who confirmed first."')}>Send Back for Approval</button><button class="btn" data-act="batch-correct" data-arg="${d.id}">Upload Corrected File</button></div></div></section>` : ''}`;
      if (st === 'REJECTED') return html`<div class="callout warn" role="status"><b>Returned for correction by ${d.decided_by}, ${when(d.decided_at)}.</b><div>${d.decision_reason}</div><div class="small">${d.reject_route === 'WRONG_FILE' ? 'This was the wrong file. Import the right one.' : 'Correct the file and import it again.'} This batch will not be transferred.</div></div>${fixed}`;
      if (st === 'APPROVED') {
        const start = L.webhook_enabled && !L.auto_send;
        return html`<div class="callout ${L.webhook_enabled ? 'ok' : 'warn'}" role="status"><b>Approved by ${d.decided_by}, ${when(d.decided_at)}.</b><div>${!L.webhook_enabled ? 'Sending to the NSIPA Registry is switched off in this environment, so nothing was sent.' : start ? (E.can('run.start') ? 'Ready to transfer.' : 'The operator can now transfer it.') : 'The transfer starts by itself.'}</div></div>
          ${start && E.can('run.start') ? html`<div><button class="btn primary lg" data-act="batch-transfer" data-arg="${d.id}">Transfer to NSIPA Registry</button></div>` : ''}`;
      }
      if (st === 'RETURNED_FOR_REVIEW') return returnedHouseholds(d, mine);
      if (st === 'LOADING') return html`<div class="callout info" role="status"><b>Sending to the NSIPA Registry.</b><div>You can close this page. The server goes on by itself.</div></div>`;
      const r = d.report;
      const confirmed = st === 'LOADED' || (r && r.commit_confirmed);
      const short = r && r.loaded < r.received;
      return html`<div class="callout ${r && !r.balanced ? 'crit' : short || d.events.some((e) => e.to_status === 'PARTIALLY_LOADED') ? 'warn' : 'ok'} result" role="status"><b>${confirmed ? 'Saved in the NSIPA Registry.' : 'Received by the NSIPA Registry. Save not confirmed.'}</b>
        <div>${r ? `${num(r.loaded)} of ${num(r.received)} records transferred.` : ''} ${confirmed ? '' : 'The registry acknowledged the messages and adds the households in the background. It does not tell DataBridge yet when they are saved: check a few in the registry.'}</div>
        ${r && !r.balanced ? html`<div>The counts do not add up: ${num(r.received)} rows received, ${num(r.received - r.difference)} accounted for. Ask an administrator.</div>` : ''}</div>`;
    }

    const PLACE = { LOADED: 'already loaded', APPROVED: 'in an approved batch', FILE: 'in this file' };
    const name = (p) => (p ? `${p.given_name || ''} ${p.family_name || ''}`.trim() || '—' : '—');
    function duplicates(d) {
      return html`<section class="panel"><header><div><h3>Possible duplicates (${num(d.unresolved_duplicates)} open)</h3><div class="sub">These people have no NIN and match somebody else. Decide each one before you approve.</div></div></header><div class="body"><div class="rec-list">
        ${h.pagedList(`dup:${d.id}`, d.possible_duplicates, (x) => html`<div class="review-item"><b>Row ${x.row_no}: ${name(x.person)}</b> <span class="small muted">Household ${x.household_serial} · born ${x.person.birth_date || '—'} · ${x.person.lga_name || ''}</span>
          <ul class="small">${x.matches.map((m) => html`<li>Matches ${name(m.person)}, household ${m.household_serial || '—'}, ${PLACE[m.where] || ''}${m.batch_id && m.where !== 'FILE' ? ` (${m.batch_id})` : ''}.${m.differs ? (m.differs.length ? ` Different: ${m.differs.map(fieldLabel).join(', ')}.` : ' Nothing else differs.') : ''}</li>`)}</ul>
          ${x.resolution ? html`<span class="small muted">${x.resolution === 'DUPLICATE' ? 'Same person' : 'New person'}, decided by ${x.resolved_by}</span>` : html`<div class="btns"><button class="btn sm" data-act="dup" data-arg="${x.row_no}|NEW_PERSON">New Person</button><button class="btn sm" data-act="dup" data-arg="${x.row_no}|DUPLICATE" title="The household is held, because only complete households are sent.">Same Person: Hold Household</button></div>`}</div>`)}</div></div></section>`;
    }
    function returnedHouseholds(d, mine) {
      const list = d.load.returned, can = E.can('batch.approve') && !mine;
      const open = list.filter((x) => !UI.decisions[x.household_serial]).length;
      return html`<div class="callout warn" role="status"><b>${n(list.length, 'household needs', 'households need')} a decision.</b><div>Since the approval, a member was loaded by another batch. The other households were sent.${can ? '' : mine ? ' You sent this batch, so another person must decide.' : ' An approver must decide.'}</div></div>
        <section class="panel"><header><h3>Returned for review</h3>${can ? html`<div class="btns"><button class="btn sm" data-act="ret-all" data-arg="SEND">Send All</button><button class="btn sm" data-act="ret-all" data-arg="REJECT">Reject All</button></div>` : ''}</header>
        ${table({ key: `returned:${d.id}`, items: list, cols: [['Household', 220], ['Members', 100, 'num'], ['Why', ''], ['Decision', 260]], row: (x) => html`<tr><td class="small">${x.household_serial}</td><td class="num">${num(x.members)}</td><td class="small wrap">${x.reason}</td><td>${can ? html`<div class="seg" role="group" aria-label="Decision for ${x.household_serial}">${[['SEND', 'Send'], ['REJECT', 'Reject']].map(([k, l]) => html`<button data-act="ret" data-arg="${x.household_serial}|${k}" aria-pressed="${UI.decisions[x.household_serial] === k}">${l}</button>`)}</div>` : ''}</td></tr>` })}
        ${can ? html`<div class="body stack"><label class="field">Note<textarea id="ret-note" rows="2" maxlength="300" data-live data-bind="batchReason">${UI.batchReason}</textarea></label><div><button class="btn primary" data-act="ret-save" ${raw(open ? `disabled title="${num(open)} still to decide."` : '')}>Save Decisions</button></div></div>` : ''}</section>`;
    }
    function deliveryProblems(d) {
      const list = d.load ? d.load.problems : [];
      if (!list.length) return '';
      const can = E.can('nsr.submit'), live = d.status === 'LOADING';
      const act = (p) => (!can || !live ? '' : p.status === 'CONFIRMATION_PENDING' ? html`<div class="btns nowrap"><button class="btn sm" data-act="dlv-settle" data-arg="${p.id}|ACCEPTED" ${raw(noteOk(p) ? '' : 'disabled title="Write what you checked first (10 characters)."')}>Found in NSIPA Registry</button><button class="btn sm" data-act="dlv-settle" data-arg="${p.id}|NOT_RECEIVED" ${raw(noteOk(p) ? '' : 'disabled title="Write what you checked first (10 characters)."')}>Not in NSIPA Registry</button></div>`
        : ['RETRY_SCHEDULED', 'DELIVERY_FAILED'].includes(p.status) ? html`<div class="btns nowrap"><button class="btn sm" data-act="dlv-retry" data-arg="${p.id}">Retry</button>${p.status === 'DELIVERY_FAILED' ? html`<button class="btn sm" data-act="dlv-settle" data-arg="${p.id}|GIVE_UP" ${raw(noteOk(p) ? '' : 'disabled title="Write the reason first (10 characters)."')}>Do Not Send</button>` : ''}</div>` : '');
      const note = (p) => (can && live && PROBLEMS[p.status] ? html`<input class="sm" id="note-${p.id}" placeholder="What did you check?" aria-label="What did you check in the NSIPA Registry?" data-live data-bind="notes.${p.id}" value="${UI.notes[p.id] || ''}">` : '');
      return html`<section class="panel"><header><div><h3>Messages that need attention</h3><div class="sub">A message with no clear answer is never sent again by itself. Look the households up in the NSIPA Registry first.</div></div></header>
        ${table({ key: `problems:${d.id}`, items: list, cols: [['Message', 150], ['Households', 110, 'num'], ['Status', 200], ['Tries', 70, 'num'], ['Why', ''], ['Note', 220], ['', 360]], row: (p) => html`<tr><td class="small mono">${p.id.slice(0, 12)}…</td><td class="num">${num(p.households)}</td><td>${nsrPill(p.status)}</td><td class="num">${num(p.attempt_count)}</td><td class="small wrap">${T.brand(p.last_reason || '')}</td><td>${note(p)}</td><td>${act(p)}</td></tr>` })}</section>`;
    }
    const noteOk = (p) => (UI.notes[p.id] || '').trim().length >= 10;

    function findings(d) {
      const t = d.stage_counts && d.stage_counts.transform;
      if (!t) return '';
      const tile = (v, l, tone) => html`<div class="tile" data-tone="${tone || ''}"><b>${num(v)}</b><span>${l}</span></div>`;
      return html`<section class="panel"><header><h3>Check results</h3></header><div class="body stack">
          <div class="tiles">${tile(t.new_members, 'New people', 'good')}${tile(t.updated_members, 'Updated people', t.updated_members ? 'warn' : '')}${tile(t.held_households, 'Households held', t.held_households ? 'warn' : '')}${tile(t.duplicates_removed, 'Duplicates removed')}</div>
          ${d.pending_batches.length ? html`<div class="callout warn" role="status"><b>Also in other batches that wait for approval.</b><div>${d.pending_batches.map((p) => `${n(p.people, 'person', 'people')} in ${p.batch_id}`).join(', ')}. The first one approved wins; the other is checked again before it is sent.</div></div>` : ''}</div>
        ${d.reject_rules.length ? html`<div class="body flush">${table({ key: `rules:${d.id}`, items: d.reject_rules, cols: [['Why rows were held', 260], ['Field', 240], ['Example', ''], ['Rows', 90, 'num'], ['Households', 110, 'num']], row: (r) => html`<tr><td>${T.ERROR_MESSAGES[r.rule] ? T.friendlyError(r.rule).title : T.sentence(r.rule)}</td><td class="small">${r.field ? fieldLabel(r.field) : '—'}</td><td class="small wrap">${T.brand(r.example)}</td><td class="num">${num(r.rows)}</td><td class="num">${num(r.households)}</td></tr>` })}</div>` : ''}
        ${d.warnings.length ? html`<div class="body">${moreDetails(`Notes for the NSIPA Registry team (${d.warnings.length})`, table({ key: `warn:${d.id}`, items: d.warnings, cols: [['Field', 240], ['Note', ''], ['Households', 110, 'num']], row: (w) => html`<tr><td class="small">${w.field ? fieldLabel(w.field) : '—'}</td><td class="small">${T.brand(w.example || T.sentence(w.code))}</td><td class="num">${num(w.n)}</td></tr>` }))}</div>` : ''}</section>`;
    }
    // "188 loaded first time, 11 loaded via correction batch BAT-…, 1 still needs correction"
    function accounting(d) {
      const a = d.accounting, r = d.report;
      if (!a.parent && !a.children.length && !r && !a.loaded_first) return '';
      const parts = [a.loaded_first || a.children.length ? `${n(a.loaded_first, 'household')} loaded first time` : ''].concat(a.children.filter((c) => c.households).map((c) => `${num(c.households)} loaded via correction batch ${c.id}`), a.still_open ? `${num(a.still_open)} still ${a.still_open === 1 ? 'needs' : 'need'} correction` : '').filter(Boolean);
      const link = (id) => html`<button class="btn sm" data-act="batch" data-arg="${id}">Open ${id}</button>`;
      const rows = r ? [['Rows received', r.received], ['Transferred', r.loaded], ['Held with their household', r.rejected], ['Duplicates removed', r.duplicates], ['Refused by the NSIPA Registry', r.refused], ['Rejected on review', r.review_rejected], ['Not saved by the NSIPA Registry', r.not_saved]].filter((x, i) => i < 2 || x[1]) : [];
      return html`<section class="panel"><header><h3>Reconciliation</h3>${r ? html`<span class="pill ${r.balanced ? 'good' : 'crit'}">${r.balanced ? 'Every row accounted for' : 'Counts do not add up'}</span>` : ''}</header><div class="body stack">
        ${parts.length ? html`<p style="margin:0">${parts.join(', ')}.</p>` : ''}
        ${a.parent || a.children.length ? html`<div class="btns">${a.parent ? html`<span class="small muted">Corrects</span>${link(a.parent)}` : ''}${a.children.length ? html`<span class="small muted">Corrected by</span>${a.children.map((c) => link(c.id))}` : ''}</div>` : ''}</div>
        ${rows.length ? table({ key: `report:${d.id}`, items: rows, cols: [['', ''], ['Rows', 140, 'num']], head: false, row: ([l, v]) => html`<tr><td>${l}</td><td class="num">${num(v)}</td></tr>` }) : ''}</section>`;
    }

    const ROW = { ACCEPTED: ['Passed', 'good'], INVALID: ['Has issues', 'warn'], HELD: ['Held', 'warn'], DUPLICATE: ['Duplicate', ''] };
    function sampleRows(d) {
      if (!d.rows.length) return '';
      const rows = UI.batchIssuesOnly ? d.rows.filter((r) => r.status !== 'ACCEPTED') : d.rows;
      const row = (r) => {
        const key = `srow:${d.id}:${r.row_no}`, [l, tone] = ROW[r.status] || [T.sentence(r.status), ''];
        const vals = Object.entries(r.mapped || {}).filter(([k, v]) => v !== null && v !== '' && SHOWN(k));
        return html`<details class="rec-row" data-key="${key}" ${raw(isOpen(key) ? 'open' : '')}><summary><span class="rec-n">Row ${r.row_no}</span><span class="small muted rec-ref">${r.household_serial || 'No household'}</span>${r.kind === 'UPDATE' ? html`<span class="pill warn">Update</span>` : ''}<span class="pill ${tone}">${l}</span></summary>
          <div class="rec-body">${r.issues.length ? html`<div class="callout warn small">${r.issues.map((i) => html`<div>${i.code === 'HOUSEHOLD_HELD' || !i.field ? T.brand(i.message) : issueText(i)}</div>`)}</div>` : ''}
            ${r.changed.length ? html`<div class="callout small">Changed since it was loaded: ${r.changed.map(fieldLabel).join(', ')}.</div>` : ''}
            ${vals.length ? html`<div class="tbl-wrap"><table class="t rec-t"><thead><tr><th>NSIPA Registry field</th><th>Value</th></tr></thead><tbody>${vals.map(([k, v]) => html`<tr><td class="small">${fieldLabel(k)}</td><td>${reviewVal(k, v)}</td></tr>`)}</tbody></table></div>` : ''}</div></details>`;
      };
      return html`<section class="panel"><header><div><h3>Reconcile records</h3><div class="sub">A sample of the rows, masked. Open one to see its values.</div></div>
          <label class="row small"><input type="checkbox" id="batch-issues-only" data-bind="batchIssuesOnly" data-type="check" ${raw(UI.batchIssuesOnly ? 'checked' : '')}> Issues and exclusions only</label></header>
        <div class="body"><div class="rec-list">${rows.length ? h.pagedList(`batch-rows:${d.id}`, rows, row, UI.batchIssuesOnly) : empty('No issues or exclusions.')}</div></div></section>${allRows(d)}`;
    }
    const SHOWN = (k) => !['internal_record_id', 'synthetic', 'data_source'].includes(k);
    // Every checked row, page by page. Unmasked only for payload.view with a reason; the server audits each page.
    function allRows(d) {
      if (!d.counts.passed || d.purged.staging) return '';
      const key = `allrows:${d.id}`, m = UI.unmask, full = m.on && m.id === d.id;
      const l = !UI.allRows ? null : getPage(key, `/batches/${d.id}/rows`, full ? { view: 'full', reason: m.reason } : {});
      const cols = [['Row', 80, 'num'], ['Household', 190], ['Name', 200], ['NIN', 150], ['Born', 130], ['LGA', 180], ['Change', 120]];
      const tbl = l && l.items ? html`<div class="tbl-wrap"><table class="t" style="min-width:1050px"><colgroup>${cols.map((c) => html`<col style="width:${c[1]}px">`)}</colgroup><thead><tr>${cols.map((c) => html`<th class="${c[2] || ''}">${c[0]}</th>`)}</tr></thead>
        <tbody>${l.items.map((r) => html`<tr><td class="num">${r.row_no}</td><td class="small">${r.household_serial}</td><td>${name(r.record)}</td><td class="mono small">${r.record.nin || '—'}</td><td class="small">${r.record.birth_date || '—'}</td><td class="small">${r.record.lga_name || '—'}</td><td class="small">${{ NEW: 'New', UPDATE: 'Update', UNCHANGED: 'Unchanged' }[r.kind] || ''}</td></tr>`)}</tbody></table></div>${l.pager}` : l ? waiting(l) : '';
      const ask = E.can('payload.view') ? (full ? html`<div class="callout warn small">Unmasked. Every page you open is audited. <button class="btn sm" data-act="unmask-off">Mask Again</button></div>`
        : html`<div class="filters"><label class="field">Reason for opening unmasked rows<input id="unmask-reason" data-live data-bind="unmask.reason" value="${m.reason}" maxlength="300"></label><button class="btn" data-act="unmask-on" ${raw(m.reason.trim() ? '' : 'disabled title="Enter the reason first. It is audited."')}>Show Unmasked Rows</button></div>`) : '';
      return html`<section class="panel"><div class="body"><div class="stack"><div><button class="btn sm" data-act="all-rows" aria-expanded="${String(!!UI.allRows)}">${UI.allRows ? 'Hide All Checked Rows' : `Show All Checked Rows (${num(d.counts.passed)})`}</button></div>${UI.allRows ? html`${ask}${tbl}` : ''}</div></div></section>`;
    }

    function pageBatch() {
      const sb = UI.sb;
      const top = head('Data Imports', null, null, null, { icon: h.ICON_IMPORT, sub: h.IMPORTS_SUB });
      if (!sb || sb.id !== UI.batchId || !sb.d) return html`${top}<section class="panel"><div class="body">${sb && sb.error ? html`<div class="callout crit" role="alert">${sb.error}</div>` : empty('Loading batch…')}</div></section>`;
      const removed = Object.entries({ files: 'the uploaded file', landing: 'rows as received', rejects: 'held households', staging: 'checked rows' }).filter(([k]) => sb.d.purged[k]).map(([k, l]) => `${l} (${when(sb.d.purged[k])})`);
      const d = sb.d, c = d.counts, f = d.file, held = d.stage_counts && d.stage_counts.transform ? d.stage_counts.transform.held_households : 0;
      const tile = (v, l, tone) => html`<div class="tile" data-tone="${tone || ''}"><b>${num(v)}</b><span>${l}</span></div>`;
      return html`${top}
        <section class="panel batch-card"><div class="body stack">
          <div class="batch-top"><button class="btn sm" data-act="nav" data-arg="runs">← Back to imports</button>${pillOf(d.status)}</div>
          <div><h2 class="batch-title">${nameOf(d)}</h2>
            <p class="small muted" style="margin:4px 0 0">${d.source_name} · Mapping version ${d.mapping_version} · Sent by ${d.submitted_by}, ${when(d.submitted_at)} · Reference ${d.id}</p>
            ${f ? html`<p class="small muted" style="margin:4px 0 0">${size(Number(f.size))} · Uploaded by ${f.uploaded_by} · Checksum <span class="mono" title="${f.sha256}">${f.sha256.slice(0, 16)}…</span></p>` : ''}</div>
          <div class="tiles">${tile(c.received, 'Rows uploaded')}${tile(c.passed, 'Passed import checks', 'good')}${tile(c.issues, 'Rows with issues', c.issues ? 'warn' : '')}${tile(c.excluded, 'Excluded')}</div>
          <div class="btns"><button class="btn sm" data-act="batch-report" data-arg="${d.id}" ${dis('report.download')}>Download audit report</button>
            ${held && E.can('run.start') ? html`${d.purged.rejects ? '' : html`<button class="btn sm" data-act="batch-rejects" data-arg="${d.id}">Download held households (${num(held)})</button>`}${d.mode === 'IMPORT' && !['REJECTED', 'STOPPED'].includes(d.status) ? html`<button class="btn sm" data-act="batch-correct" data-arg="${d.id}">Upload Corrected File</button>` : ''}` : ''}</div>
          ${removed.length ? html`<p class="small muted" style="margin:0">Removed after the retention period: ${removed.join(', ')}. The counts and the history stay.</p>` : ''}
        </div></section>
        ${timeline(d)}${nextStep(d)}${deliveryProblems(d)}${accounting(d)}${findings(d)}${sampleRows(d)}
        <section class="panel"><header><h3>History</h3></header>${table({ key: `batch-hist:${d.id}`, items: d.history, cols: [['Time', 160], ['By', 220], ['Role', 150], ['Action', 220], ['Note', '']],
          row: (a) => html`<tr><td class="small">${fmtTime(a.at)}</td><td class="small">${a.actor}</td><td class="small">${a.role ? roleName(a.role) : ''}</td><td>${T.auditAction(a.action)}</td><td class="small">${T.brand(a.detail)}</td></tr>` })}</section>
        ${techDetails(html`<dl class="kv small"><dt>Rules</dt><dd class="mono">${d.rule_version || '—'}</dd><dt>Checksum</dt><dd class="mono">${f ? f.sha256 : '—'}</dd><dt>Batch hash</dt><dd class="mono">${d.batch_hash || '—'}</dd></dl>`)}`;
    }
    function report(d) {
      const rows = [['item', 'value', 'by', 'role', 'note'], ['batch', d.id], ['source', d.source_name], ['file', nameOf(d)], ['checksum_sha256', d.file ? d.file.sha256 : ''], ['mapping_version', d.mapping_version], ['status', T.BATCH_STATUS[d.status][0]],
        ['rows_uploaded', d.counts.received], ['passed_import_checks', d.counts.passed], ['rows_with_issues', d.counts.issues], ['excluded', d.counts.excluded], ['corrects', d.parent_batch_id || '']]
        .concat(Object.entries(d.report || {}).map(([k, v]) => [`reconciliation_${k}`, v]), d.reject_rules.map((r) => ['held_because', r.rule, r.field || '', '', `${r.rows} rows in ${r.households} households`]),
          d.history.slice().reverse().map((a) => [T.auditAction(a.action), new Date(a.at).toISOString(), a.actor, a.role ? roleName(a.role) : '', a.detail]));
      return { name: `batch_${d.id}_audit.csv`, text: toCsv(rows) };
    }
    async function download(url, file) {
      const res = await fetch(`/api/v1/console${url}`, { headers: { Authorization: `Bearer ${h.token()}` } });
      if (!res.ok) { const e = await res.json().catch(() => null); throw new Error((e && e.error && e.error.message) || `Request failed (${res.status}).`); }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob()); a.download = file;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }

    // ---------------------------------------------------------------------------
    // Pipeline Settings (Platform Admin)
    // ---------------------------------------------------------------------------
    const asText = (v) => (v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v));
    function pageSystem() {
      const c = get('settings', '/settings');
      const top = head('Pipeline Settings');
      if (!c.data) return html`${top}${waiting(c)}`;
      const draft = UI.sysDraft, changed = Object.keys(draft).filter((k) => draft[k] !== asText(c.data.business.find((x) => x.key === k).value));
      const input = (s) => {
        const v = draft[s.key] !== undefined ? draft[s.key] : asText(s.value), bind = raw(`id="set-${s.key}" data-live data-bind="sysDraft.${s.key}" aria-label="${s.key}"`);
        const options = s.type === 'bool' ? [['true', 'Yes'], ['false', 'No']] : s.values ? s.values.map((x) => [x, T.sentence(x)]) : null;
        if (options) return html`<select ${bind}>${options.map(([k, l]) => html`<option value="${k}" ${raw(v === k ? 'selected' : '')}>${l}</option>`)}</select>`;
        return html`<input ${bind} ${raw(s.type === 'int' ? `type="number" min="${s.min}" max="${s.max}"` : 'type="text"')} value="${v}">`;
      };
      return html`${top}
        <section class="panel"><header><div><h3>Business settings</h3><div class="sub">Changes apply at once and are audited.</div></div></header>
          ${table({ key: 'set-business', items: c.data.business, cols: [['Setting', ''], ['Value', 280], ['Default', 220], ['Changed', 250], ['', 130]], row: (s) => html`<tr><td class="wrap">${s.label}<div class="small muted mono">${s.key}</div></td><td>${input(s)}</td><td class="small">${asText(s.default) || '—'}</td><td class="small">${s.overridden ? `${s.updated_by}, ${when(s.updated_at)}` : 'Default'}</td><td>${s.overridden ? html`<button class="btn sm" data-act="set-reset" data-arg="${s.key}">Use Default</button>` : ''}</td></tr>` })}
          <div class="body"><div class="btns"><button class="btn primary" data-act="set-save" ${raw(changed.length ? '' : 'disabled')}>Save Changes${changed.length ? ` (${changed.length})` : ''}</button>${changed.length ? html`<button class="btn" data-act="set-cancel">Cancel</button>` : ''}</div></div></section>
        <section class="panel"><header><div><h3>Server settings</h3><div class="sub">Read only. They come from the server's environment and change with a restart.</div></div></header>
          ${table({ key: 'set-server', items: c.data.server.concat(c.data.nsr || []), cols: [['Name', 330], ['What it does', ''], ['Value', 330]], row: (s) => html`<tr><td class="mono small">${s.key}</td><td class="small wrap">${s.label}</td><td class="small wrap">${asText(s.value) || '—'}</td></tr>` })}</section>`;
    }
    function saveSettings(changes) {
      srv('PUT', '/settings', { changes }, 'Saving…').then((d) => { cache.settings = { data: d, url: '/settings', error: null }; UI.sysDraft = {}; toast('Settings saved.'); render(); }).catch(h.notSaved);
    }

    // ---------------------------------------------------------------------------
    // Actions that differ from the demo in app.js
    // ---------------------------------------------------------------------------
    const wizard = (patch) => Object.assign(UI.wiz, { up: null }, patch);
    const actions = {
      'wiz-mode': (m) => wizard({ mode: m }),
      'wiz-step': () => wizard({ step: 1, mode: '' }),
      'wiz-cancel': () => { if (request) request.abort(); },
      'wiz-sample': (k) => { const f = E.sampleFile(k, UI.wiz.sourceId); upload(new window.Blob([f.headBytes && !/\.csv$/i.test(f.name) ? new Uint8Array(f.headBytes) : f.text], { type: f.mime || 'text/csv' }), f.name); },
      'wiz-receive': () => { srv('POST', '/pulls', { source_id: UI.wiz.sourceId }, 'Receiving records…').then((b) => { opened(); openBatch(b.id); render(); }).catch(h.notSaved); },
      batch: (id) => openBatch(id),
      'batch-correct': (id) => { const d = UI.sb.d; UI.wiz = { ...h.newWizard(), step: 2, sourceId: d.source_id, mode: 'IMPORT', parent: id }; go('ingest'); },
      'batch-approve': () => change('/decision', { decision: 'APPROVE' }, 'Approving…', 'Batch approved.'),
      'batch-return': () => change('/decision', { decision: 'REJECT', route: UI.batchRoute, reason: UI.batchReason }, 'Returning…', 'Batch returned to the operator.'),
      'batch-confirm': () => change('/confirm', { note: UI.batchNote }, 'Saving…', 'Sent back for approval.'),
      'batch-transfer': () => change('/transfer', {}, 'Starting the transfer…', 'Transfer started.'),
      dup: (arg) => { const [row, r] = arg.split('|'); change('/duplicates', { row_no: Number(row), resolution: r }, 'Saving…', r === 'DUPLICATE' ? 'Household held.' : 'Marked as a new person.'); },
      ret: (arg) => { const [s, k] = arg.split('|'); UI.decisions[s] = k; },
      'ret-all': (k) => { for (const x of UI.sb.d.load.returned) UI.decisions[x.household_serial] = k; },
      'ret-save': () => change('/review', { decisions: UI.sb.d.load.returned.map((x) => ({ household_serial: x.household_serial, decision: UI.decisions[x.household_serial] })), reason: UI.batchReason }, 'Saving…', 'Decisions saved.'),
      'dlv-retry': (id) => change(`/deliveries/${id}/retry`, {}, 'Sending again…', 'Sent again. See the new status.'),
      'dlv-settle': (arg) => { const [id, outcome] = arg.split('|'); change(`/deliveries/${id}/reconcile`, { outcome, note: UI.notes[id] }, 'Saving…', 'Saved.'); },
      'batch-report': () => { const r = report(UI.sb.d); h.offerFile(r.name, r.text, 'Audit trail of this batch. Formula cells neutralised.'); },
      'batch-rejects': (id) => { download(`/batches/${id}/rejects`, `${id}-rejects.csv`).then(() => toast('Downloaded. It holds personal data: keep it safe. Correct it and upload it as the corrected file.')).catch((e) => toast(e.message, true)).then(render); },
      'all-rows': () => { UI.allRows = !UI.allRows; },
      'unmask-on': () => { UI.unmask.on = true; },
      'unmask-off': () => { UI.unmask.on = false; UI.unmask.reason = ''; },
      'set-save': () => {
        const data = cache.settings.data.business, out = {};
        for (const [k, v] of Object.entries(UI.sysDraft)) { const s = data.find((x) => x.key === k); if (v !== asText(s.value)) out[k] = v.trim() === '' ? null : s.type === 'int' ? Number(v) : s.type === 'bool' ? v === 'true' : s.type === 'list' ? v.split(',').map((x) => x.trim()).filter(Boolean) : v; }
        saveSettings(out);
      },
      'set-reset': (k) => saveSettings({ [k]: null }),
      'set-cancel': () => { UI.sysDraft = {}; },
    };
    // The demo engine's own actions have no meaning for data on the server.
    for (const a of ['scenario', 'retry-run', 'retry-rec', 'retry-all', 'reconcile', 'grp-retry', 'grp-check', 'grp-ack-confirm', 'review-decide', 'ack', 'raw-confirm', 'wiz-start', 'wiz-done', 'wiz-issues', 'wiz-report']) actions[a] = () => toast('Example data: this action is off.', true);

    // ---------------------------------------------------------------------------
    // Live updates: the open batch while something moves, and the lists on Home and Transfers
    // ---------------------------------------------------------------------------
    const MOVING = ['RECEIVED', 'LANDED', 'TRANSFORMED', 'PENDING_APPROVAL', 'APPROVED', 'LOADING', 'RETURNED_FOR_REVIEW', 'ACKNOWLEDGED', 'LOADED', 'PARTIALLY_LOADED'];
    let timer = null, asking = false;
    function tick() {
      if (document.hidden || asking || !h.token()) return;
      if (UI.page === 'batch' && UI.sb && UI.sb.d && MOVING.includes(UI.sb.d.status)) { asking = true; load(UI.sb.id).then(() => { asking = false; }); }
      else if (UI.page === 'home' || (UI.page === 'runs' && !UI.modal)) { refresh(); pages[UI.page](); } // drawing asks for what is old; a new answer is shown when it differs
    }
    const pages = { home: pageHome, runs: pageRuns, ingest: pageIngest, batch: pageBatch, system: pageSystem };
    function start(ui) { Object.assign(cfg, ui || {}); cache = {}; clearInterval(timer); timer = setInterval(tick, cfg.poll_ms); }
    function stop() { clearInterval(timer); cache = {}; if (request) request.abort(); UI.sb = null; UI.sysDraft = {}; }
    const attention = () => { const s = cache.summary && cache.summary.data; return s ? s.attention : 0; };

    return { pages, actions, upload, refresh, start, stop, attention };
  };
})();
