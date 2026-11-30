// ── Offboarding (admin only) ─────────────────────────────────────────────────
//
// Everything from the API is untrusted text (names, app titles, group names), so
// it goes through esc()/obAttr() before touching innerHTML.

const OB = { case: null, caseId: '', tab: 'steps', timer: null };

const OB_STEPS = [
  { key: 'inventory', title: 'Inventory', desc: 'See what is connected and what would break. Changes nothing.', preview: false },
  { key: 'cut_access', title: 'Cut access', desc: 'Reset the password, revoke every connected app and app password, invalidate backup codes, sign out everywhere.' },
  { key: 'handover', title: 'Mail handover', desc: 'Auto-reply, forwarding and/or delegated access for the successor. Ends if the account is later deleted.' },
  { key: 'archive_mail', title: 'Archive mail', desc: 'Copy the mailbox to the archive account. Not available yet: skip it to continue.', noRun: true, skippable: true },
  { key: 'transfer', title: 'Transfer Drive & Calendar', desc: 'Google moves the files and events to the successor. Gmail is not included.' },
  { key: 'groups', title: 'Groups', desc: 'The successor becomes owner where this person is the only owner, then the person leaves every group.' },
  { key: 'suspend', title: 'Suspend', desc: 'Suspend the account. Offered last, after the mail archive and transfer are done or skipped.' },
  { key: 'close', title: 'Close', desc: 'Scheduled deletion with an alias. Coming in a later phase.', noRun: true, later: true },
];

const OB_STATUS = { pending: ['Not started', 'badge-ghost'], running: ['Running', 'badge-info'], done: ['Done', 'badge-success'],
  skipped: ['Skipped', 'badge-ghost'], failed: ['Needs attention', 'badge-error'] };

function obEl(id) { return document.getElementById(id); }
function obAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

async function onOffboardingShown() {
  if (OB.caseId) await obOpen(OB.caseId); else await obLoadList();
}

// ── List ─────────────────────────────────────────────────────────────────────

function obShowList() {
  OB.caseId = ''; OB.case = null; clearTimeout(OB.timer);
  obEl('ob-case-view').classList.add('hidden');
  obEl('ob-list-view').classList.remove('hidden');
  obLoadList();
}

async function obLoadList() {
  const body = obEl('ob-cases-body');
  try {
    const r = await api('GET', '/gws/offboarding/cases');
    if (!r.cases.length) { body.innerHTML = '<tr><td colspan="5" class="opacity-50 py-6 text-center">No offboarding cases yet.</td></tr>'; return; }
    body.innerHTML = r.cases.map(c => {
      const done = Object.values(c.steps).filter(s => s.status === 'done' || s.status === 'skipped').length;
      const label = { draft: ['Draft', 'badge-ghost'], in_progress: ['In progress', 'badge-info'], waiting_close: ['Waiting to close', 'badge-warning'],
        done: ['Finished', 'badge-success'], cancelled: ['Cancelled', 'badge-ghost'] }[c.status] || [c.status, 'badge-ghost'];
      return '<tr class="hover cursor-pointer" data-v="' + obAttr(c.id) + '" onclick="obOpen(this.dataset.v)"><td class="font-medium">' + esc(c.userEmail) + '</td><td>' + esc(c.successorEmail) +
        '</td><td><span class="badge badge-sm ' + label[1] + '">' + esc(label[0]) + '</span></td><td>' + done + ' of 8 steps</td><td class="text-xs">' +
        (c.startedAt ? esc(new Date(c.startedAt).toLocaleDateString()) : '—') + '</td></tr>';
    }).join('');
  } catch (e) { body.innerHTML = '<tr><td colspan="5" class="text-error">' + esc(e.message) + '</td></tr>'; }
}

// ── Start dialog ─────────────────────────────────────────────────────────────

function obDialog(html) { obEl('ob-dialog-body').innerHTML = html; const d = obEl('ob-dialog'); if (!d.open) d.showModal(); }
function obCloseDialog() { const d = obEl('ob-dialog'); if (d.open) d.close(); }

async function obStart() {
  let defArchive = '';
  try { defArchive = (await api('GET', '/gws/offboarding/settings')).defaultArchiveEmail || ''; } catch (_) {}
  obDialog('<h3 class="font-bold text-lg">Start offboarding</h3>' +
    '<p class="text-xs opacity-60 mt-1">Nothing changes until you run a step, and every step can be previewed first.</p>' +
    '<div class="mt-3 grid gap-3">' +
    '<div><label class="gws-label">Person leaving</label><input id="ob-user" list="ob-users-dl" class="input input-bordered input-sm w-full" placeholder="jane@company.com" oninput="obSearchUsers(this.value)" autocomplete="off"></div>' +
    '<div><label class="gws-label">Successor (gets Drive, Calendar and mail access)</label><input id="ob-succ" list="ob-users-dl" class="input input-bordered input-sm w-full" placeholder="sam@company.com" oninput="obSearchUsers(this.value)" autocomplete="off"></div>' +
    '<div><label class="gws-label">Archive account (receives the mail copy; defaults to the successor)</label><input id="ob-arch" list="ob-users-dl" class="input input-bordered input-sm w-full" value="' + obAttr(defArchive) + '" oninput="obSearchUsers(this.value)" autocomplete="off"></div>' +
    '<datalist id="ob-users-dl"></datalist>' +
    '<div class="gws-note text-xs"><b>Mail handover</b> (optional, you can change this later)<div class="mt-2 grid gap-1">' +
    '<label class="gws-checkline"><input id="ob-h-reply" type="checkbox" class="checkbox checkbox-xs" checked> Auto-reply that the person has left</label>' +
    '<label class="gws-checkline"><input id="ob-h-fwd" type="checkbox" class="checkbox checkbox-xs"> Forward new mail to the successor</label>' +
    '<label class="gws-checkline"><input id="ob-h-del" type="checkbox" class="checkbox checkbox-xs"> Give the successor access to the mailbox</label></div></div>' +
    '<div id="ob-start-err" class="alert alert-error text-sm hidden"></div></div>' +
    '<div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="obCloseDialog()">Cancel</button><button class="btn btn-sm btn-primary" onclick="obCreate()">Create case</button></div>');
}

let obSearchT = null;
function obSearchUsers(q) {
  clearTimeout(obSearchT);
  if (!q || q.length < 2) return;
  obSearchT = setTimeout(async () => {
    try {
      const r = await api('GET', '/gws/list-users?' + new URLSearchParams({ userEmail: tenant?.adminEmail || user?.email, query: q, limit: 15 }));
      obEl('ob-users-dl').innerHTML = (r.users || []).map(u => '<option value="' + obAttr(u.email) + '">' + esc(u.name || '') + '</option>').join('');
    } catch (_) {}
  }, 250);
}

async function obCreate() {
  const v = id => (obEl(id).value || '').trim();
  const succ = v('ob-succ');
  const body = { userEmail: v('ob-user'), successorEmail: succ, archiveEmail: v('ob-arch') || succ, options: { handover: {
    autoReply: { enabled: obEl('ob-h-reply').checked }, forwardTo: obEl('ob-h-fwd').checked ? succ : '', delegateTo: obEl('ob-h-del').checked ? succ : '' } } };
  const err = obEl('ob-start-err');
  try {
    const c = await api('POST', '/gws/offboarding/cases', body);
    obCloseDialog();
    if (c.warning) notify(c.warning, 'warning');
    await obOpen(c.id);
  } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
}

// ── Case page ────────────────────────────────────────────────────────────────

async function obOpen(id) {
  OB.caseId = id;
  obEl('ob-list-view').classList.add('hidden');
  obEl('ob-case-view').classList.remove('hidden');
  await obRefresh();
}

async function obRefresh() {
  try {
    OB.case = await api('GET', '/gws/offboarding/case?id=' + encodeURIComponent(OB.caseId));
    obRender();
    clearTimeout(OB.timer);
    if (Object.values(OB.case.steps).some(s => s.status === 'running') && !obEl('section-offboarding').classList.contains('hidden')) {
      OB.timer = setTimeout(obRefresh, 8000);
    }
  } catch (e) { notify(e.message, 'error'); obShowList(); }
}

function obRender() {
  const c = OB.case;
  const closed = c.status === 'cancelled' || c.status === 'done';
  const statusLabel = { draft: 'Draft', in_progress: 'In progress', waiting_close: 'Waiting to close', done: 'Finished', cancelled: 'Cancelled' }[c.status] || c.status;
  let html = '<div class="mb-2"><a class="link text-sm" onclick="obShowList()">← All cases</a></div>' +
    '<div class="gws-page-head"><div><h2 class="gws-h2">' + esc(c.userEmail) + '</h2>' +
    '<p class="gws-sub">Successor <b>' + esc(c.successorEmail) + '</b> · Archive <b>' + esc(c.archiveEmail) + '</b> · ' + esc(statusLabel) + '</p></div>' +
    (closed ? '' : '<button class="btn btn-outline btn-sm" onclick="obCancel()">Cancel case</button>') + '</div>' +
    '<div class="tabs tabs-boxed mb-3 w-fit"><a class="tab whitespace-nowrap ' + (OB.tab === 'steps' ? 'tab-active' : '') + '" onclick="obTab(\'steps\')">Steps</a>' +
    '<a class="tab whitespace-nowrap ' + (OB.tab === 'log' ? 'tab-active' : '') + '" onclick="obTab(\'log\')">Log</a></div>';
  if (OB.tab === 'log') { obEl('ob-case-view').innerHTML = html + '<div id="ob-log" class="gws-panel text-xs">Loading…</div>'; obLoadLog(); return; }

  if (c.steps.cut_access.status === 'pending' && c.steps.inventory.status === 'done') {
    const risky = (c.inventory.riskyApps || 0);
    html += '<label class="gws-checkline gws-panel mb-3"><input type="checkbox" class="checkbox checkbox-sm checkbox-primary" ' + (c.appsReviewed ? 'checked' : '') + ' ' + (closed ? 'disabled' : '') +
      ' onchange="obReviewed(this.checked)"><span><b>I have reviewed the connected apps.</b> ' +
      (risky ? risky + ' app' + (risky === 1 ? ' has' : 's have') + ' access to mail, Drive or Calendar and will stop working when access is cut.' : 'None of them has data access.') + ' Required before cutting access.</span></label>';
  }
  html += '<div id="ob-steps">' + OB_STEPS.map((s, i) => obStepCard(s, i + 1, c, closed)).join('') + '</div>';
  if (c.inventory && c.inventory.takenAt) html += obInventoryPanel(c.inventory);
  html += obOptionsPanel(c, closed);
  obEl('ob-case-view').innerHTML = html;
}

function obTab(t) { OB.tab = t; obRender(); }

function obStepCard(s, n, c, closed) {
  const st = c.steps[s.key] || { status: 'pending' };
  const cls = { done: 'is-done', skipped: 'is-done', failed: 'is-failed', running: 'is-running' }[st.status] || '';
  const lock = (c.locks && c.locks[s.key]) || '';
  const badge = OB_STATUS[st.status] || [st.status, 'badge-ghost'];
  let actions = '';
  if (!closed && !s.later) {
    if (s.key === 'inventory') {
      actions = '<button class="btn btn-xs btn-primary" data-s="inventory" onclick="obRun(this.dataset.s,false)">' + (st.status === 'done' ? 'Run again' : 'Run inventory') + '</button>';
    } else if (!s.noRun) {
      const can = st.status !== 'running' && !(st.status === 'done' && s.key !== 'groups' && s.key !== 'handover');
      actions = '<button class="btn btn-xs btn-outline" data-s="' + s.key + '" onclick="obRun(this.dataset.s,true)">Preview</button>' +
        '<button class="btn btn-xs ' + (s.key === 'suspend' || s.key === 'cut_access' ? 'btn-error' : 'btn-primary') + '" data-s="' + s.key + '" ' + ((lock || !can) ? 'disabled' : '') + ' onclick="obRun(this.dataset.s,false)">' +
        (st.status === 'done' || st.status === 'failed' ? 'Run again' : 'Run') + '</button>';
    }
    if (s.skippable || (['cut_access', 'handover', 'transfer', 'groups'].indexOf(s.key) > -1)) {
      if (st.status === 'pending' || st.status === 'failed') actions += '<button class="btn btn-xs btn-ghost" data-s="' + s.key + '" onclick="obSkip(this.dataset.s)">Skip</button>';
    }
  }
  let extra = '';
  if (st.status === 'failed' && st.error) extra += '<div class="text-xs text-error mt-1">' + esc(st.error) + '</div>';
  if (st.status === 'running' && s.key === 'transfer') extra += '<div class="text-xs opacity-70 mt-1">Google is moving the files. This usually takes a few minutes; this page updates by itself.</div>';
  if (lock && st.status !== 'done' && st.status !== 'skipped' && !closed && !s.later) extra += '<div class="ob-lock">🔒 ' + esc(lock) + '</div>';
  return '<div class="ob-step ' + cls + '"><div class="ob-num">' + (st.status === 'done' ? '✓' : n) + '</div><div><div class="flex items-center gap-2 flex-wrap"><h4>' + esc(s.title) +
    '</h4><span class="badge badge-xs ' + badge[1] + '">' + esc(badge[0]) + '</span></div><div class="ob-desc">' + esc(s.desc) + '</div>' + extra + '</div><div class="ob-actions">' + actions + '</div></div>';
}

function obInventoryPanel(inv) {
  const gb = n => n == null ? '—' : (n / 1073741824).toFixed(1) + ' GB';
  let h = '<div class="gws-panel mt-4"><h3 class="font-semibold text-sm mb-2">Inventory <span class="opacity-50 font-normal">· ' + esc(new Date(inv.takenAt).toLocaleString()) + '</span></h3>';
  if ((inv.moveFirst || []).length) {
    h += '<div class="mb-3"><div class="text-xs font-semibold uppercase opacity-60 mb-1">Move these first</div><ul class="ob-first">' + inv.moveFirst.map(m =>
      '<li><span class="badge badge-xs ' + (m.kind === 'app' ? 'badge-error' : 'badge-warning') + '">' + esc(m.kind) + '</span><div><b>' + esc(m.title) + '</b> — <span class="opacity-70">' + esc(m.why) + '</span></div></li>').join('') + '</ul></div>';
  } else h += '<p class="text-sm opacity-70 mb-3">Nothing needs moving first.</p>';
  const rows = [];
  if (inv.apps) rows.push(['Connected apps', inv.apps.length + ' (' + (inv.riskyApps || 0) + ' with data access)']);
  if (inv.appPasswords) rows.push(['App passwords', inv.appPasswords.length]);
  if (inv.groups) rows.push(['Groups', inv.groups.length + ' (' + inv.groups.filter(g => g.soleOwner).length + ' where the only owner)']);
  if (inv.drive) rows.push(['Drive files owned', inv.drive.count.toLocaleString() + (inv.drive.capped ? '+' : '')]);
  if (inv.scripts) rows.push(['Apps Script projects', inv.scripts.length]);
  if (inv.exposure) rows.push(['Shared outside', inv.exposure.scanned ? inv.exposure.files + ' file(s)' : 'No Drive exposure scan yet']);
  if (inv.storage) rows.push(['Mail size (approx.)', gb(inv.storage.mailApprox)]);
  if (inv.mailCount) rows.push(['Messages', inv.mailCount.messages.toLocaleString()]);
  h += '<table class="table table-xs"><tbody>' + rows.map(r => '<tr><td class="opacity-60 w-48">' + esc(r[0]) + '</td><td>' + esc(String(r[1])) + '</td></tr>').join('') + '</tbody></table>';
  if (inv.archiveSpace && !inv.archiveSpace.enough) h += '<div class="alert alert-warning text-sm mt-2">The archive account may not have enough free space (' + gb(inv.archiveSpace.freeBytes) + ' free, about ' + gb(inv.archiveSpace.neededBytes) + ' needed).</div>';
  (inv.errors || []).forEach(e => {
    h += '<div class="text-xs text-error mt-1">Could not read ' + esc(e.item) + ': ' + esc(e.error) + (e.needsScope ? ' <button class="btn btn-xs ml-1" data-v="' + obAttr(e.needsScope) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy scope</button>' : '') + '</div>';
  });
  return h + '</div>';
}

function obOptionsPanel(c, closed) {
  const h = (c.options && c.options.handover) || {};
  const g = (c.options && c.options.groups) || {};
  const locked = closed || c.steps.handover.status !== 'pending';
  return '<div class="gws-panel mt-4"><h3 class="font-semibold text-sm mb-2">Options</h3><div class="grid gap-1 text-sm">' +
    '<label class="gws-checkline"><input type="checkbox" class="checkbox checkbox-xs" id="ob-o-reply" ' + ((h.autoReply && h.autoReply.enabled) ? 'checked' : '') + ' ' + (locked ? 'disabled' : '') + ' onchange="obSaveOptions()"> Auto-reply that the person has left</label>' +
    '<label class="gws-checkline"><input type="checkbox" class="checkbox checkbox-xs" id="ob-o-fwd" ' + (h.forwardTo ? 'checked' : '') + ' ' + (locked ? 'disabled' : '') + ' onchange="obSaveOptions()"> Forward new mail to ' + esc(c.successorEmail) + '</label>' +
    '<label class="gws-checkline"><input type="checkbox" class="checkbox checkbox-xs" id="ob-o-del" ' + (h.delegateTo ? 'checked' : '') + ' ' + (locked ? 'disabled' : '') + ' onchange="obSaveOptions()"> Give ' + esc(c.successorEmail) + ' access to the mailbox</label>' +
    '<label class="gws-checkline"><input type="checkbox" class="checkbox checkbox-xs" id="ob-o-keep" ' + (g.keepMemberships ? 'checked' : '') + ' ' + ((closed || c.steps.groups.status !== 'pending') ? 'disabled' : '') + ' onchange="obSaveOptions()"> Keep the person in their groups (only hand over ownership)</label>' +
    '</div></div>';
}

async function obSaveOptions() {
  const succ = OB.case.successorEmail;
  try {
    await api('POST', '/gws/offboarding/case/update', { id: OB.caseId, options: {
      handover: { autoReply: { enabled: obEl('ob-o-reply').checked }, forwardTo: obEl('ob-o-fwd').checked ? succ : '', delegateTo: obEl('ob-o-del').checked ? succ : '' },
      groups: { keepMemberships: obEl('ob-o-keep').checked } } });
  } catch (e) { notify(e.message, 'error'); obRefresh(); }
}

async function obReviewed(on) {
  try { await api('POST', '/gws/offboarding/case/update', { id: OB.caseId, appsReviewed: on }); await obRefresh(); }
  catch (e) { notify(e.message, 'error'); obRefresh(); }
}

// ── Running steps ────────────────────────────────────────────────────────────

const OB_DANGER = {
  cut_access: 'This resets the password, revokes every connected app and signs the person out everywhere. Apps that depend on this account stop working.',
  suspend: 'This suspends the account. Mail and Drive access through this app may stop working for a suspended user.',
  transfer: 'This starts the Google transfer of Drive and Calendar to the successor.',
  handover: 'This changes the mailbox: auto-reply, forwarding and delegation.',
  groups: 'This changes group ownership and removes the person from their groups.',
};

async function obRun(step, dryRun) {
  if (!dryRun && OB_DANGER[step] && !confirm(OB_DANGER[step] + '\n\nContinue?')) return;
  try {
    const r = await api('POST', '/gws/offboarding/step', { id: OB.caseId, step, dryRun });
    if (step === 'inventory') { notify('Inventory done.', 'success'); await obRefresh(); return; }
    if (dryRun) { obDialog('<h3 class="font-bold text-lg">Preview: ' + esc(obTitle(step)) + '</h3>' +
      '<p class="text-xs opacity-60 mt-1">Nothing has been changed.</p><div class="mt-3 text-sm">' + obResult(step, r.result) + '</div>' +
      '<div class="modal-action"><button class="btn btn-sm btn-primary" onclick="obCloseDialog()">Close</button></div>'); return; }
    const failed = r.result && r.result.failed;
    notify(failed ? failed + ' item(s) need attention.' : obTitle(step) + (step === 'transfer' ? ' started.' : ' done.'), failed ? 'warning' : 'success');
    await obRefresh();
  } catch (e) {
    if (e.needsScope || /Add https:/.test(e.message)) {
      const scope = (e.message.match(/https:\/\/[^\s]+/) || [''])[0].replace(/[.,]$/, '');
      obDialog('<h3 class="font-bold text-lg">A Google scope is missing</h3><p class="text-sm mt-2">' + esc(e.message) + '</p>' +
        (scope ? '<code class="text-xs break-all block mt-2">' + esc(scope) + '</code>' : '') +
        '<div class="modal-action">' + (scope ? '<button class="btn btn-sm btn-outline" data-v="' + obAttr(scope) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy scope</button>' : '') +
        '<button class="btn btn-sm btn-primary" onclick="obCloseDialog()">Close</button></div>');
    } else notify(e.message, 'error');
    obRefresh();
  }
}

function obTitle(step) { return (OB_STEPS.find(s => s.key === step) || {}).title || step; }

function obResult(step, r) {
  const li = a => '<ul class="dx-plan">' + a.map(x => '<li>' + x + '</li>').join('') + '</ul>';
  if (step === 'cut_access') {
    const p = r.plan;
    return li(['Reset the password to a random value (never shown)',
      p.revokeApps.length ? 'Revoke ' + p.revokeApps.length + ' connected app(s): ' + esc(p.revokeApps.join(', ')) : 'No connected apps to revoke',
      p.deleteAppPasswords.length ? 'Delete ' + p.deleteAppPasswords.length + ' app password(s): ' + esc(p.deleteAppPasswords.join(', ')) : 'No app passwords',
      'Invalidate backup codes', 'Sign out of all sessions']);
  }
  if (step === 'handover') {
    if (!r.plan.length) return '<p class="opacity-70">No handover options are chosen.</p>';
    return li(r.plan.map(p => p.action === 'auto-reply' ? 'Auto-reply: “' + esc(p.subject) + '”<br><span class="opacity-70">' + esc(p.message) + '</span>' :
      p.action === 'forward' ? 'Forward new mail to ' + esc(p.to) : 'Give ' + esc(p.to) + ' access to the mailbox'));
  }
  if (step === 'transfer') {
    const ex = r.exposure && r.exposure.scanned && r.exposure.files ? '<div class="alert alert-warning text-sm mt-2">' + r.exposure.files + ' of these files are shared outside the organisation. They move with their sharing intact.</div>' : '';
    return '<p>Drive and Calendar move to the successor.</p><p class="opacity-70 mt-1">' + esc(r.note) + '</p>' + ex;
  }
  if (step === 'groups') {
    if (!r.plan.length) return '<p class="opacity-70">Not a member of any group.</p>';
    return li(r.plan.map(p => '<b>' + esc(p.name) + '</b>: ' + (p.makeSuccessorOwner ? 'successor becomes owner; ' : '') + (p.remove ? 'person is removed' : 'person stays')));
  }
  if (step === 'suspend') return '<p>The account will be suspended.</p>';
  return '';
}

async function obSkip(step) {
  if (!confirm('Skip “' + obTitle(step) + '”? You can still run it later unless the case moves past it.')) return;
  try { await api('POST', '/gws/offboarding/step', { id: OB.caseId, step, skip: true }); await obRefresh(); }
  catch (e) { notify(e.message, 'error'); }
}

async function obCancel() {
  if (!confirm('Cancel this offboarding case? Steps that already ran are not undone.')) return;
  try { await api('POST', '/gws/offboarding/cancel', { id: OB.caseId }); await obRefresh(); }
  catch (e) { notify(e.message, 'error'); }
}

async function obLoadLog() {
  try {
    const r = await api('GET', '/gws/offboarding/log?id=' + encodeURIComponent(OB.caseId));
    const rows = r.log.map(x => '<tr><td class="whitespace-nowrap">' + esc(x.at ? new Date(x.at).toLocaleString() : '') + '</td><td>' + esc(x.step) + '</td><td>' + esc(x.action) +
      (x.dryRun ? ' <span class="badge badge-ghost badge-xs">preview</span>' : '') + '</td><td>' + esc(x.actor) + '</td></tr>').join('');
    obEl('ob-log').innerHTML = '<table class="table table-xs"><thead><tr><th>When</th><th>Step</th><th>Action</th><th>By</th></tr></thead><tbody>' + (rows || '<tr><td colspan="4" class="opacity-50">Nothing logged yet.</td></tr>') + '</tbody></table>';
  } catch (e) { obEl('ob-log').textContent = e.message; }
}
