// ── Onboarding (admin only) ──────────────────────────────────────────────────
//
// Names, addresses and template text all come from people, so everything goes
// through esc()/onAttr() before it touches innerHTML.

const ON = { tab: 'hires', settings: null, templates: [], case: null, caseId: '', timer: null, caseTab: 'steps' };

const ON_STEPS = [
  { key: 'create', title: 'Create the account', desc: 'Creates the Google account from the template with a random password nobody knows.' },
  { key: 'aliases', title: 'Aliases', desc: 'Extra addresses from the template. Ones already taken are skipped.' },
  { key: 'groups', title: 'Groups', desc: 'Adds the person to the template’s groups.' },
  { key: 'drives', title: 'Shared Drives', desc: 'Adds the person to the template’s Shared Drives.' },
  { key: 'calendars', title: 'Calendars', desc: 'Adds shared calendars. Waits while Google sets the mailbox up.' },
  { key: 'signature', title: 'Signature', desc: 'Applies the signature from the template. Waits while Google sets the mailbox up.' },
  { key: 'sendas', title: 'Send-as', desc: 'Adds send-as addresses. Waits while Google sets the mailbox up.' },
  { key: 'activate', title: 'Activate', desc: 'Sets a one-time password the person must change at first sign-in, and sends the welcome.' },
];

const ON_STATUS = {
  pending: ['Waiting', 'badge-ghost'], creating: ['Creating…', 'badge-info'], created: ['Created', 'badge-warning'], activating: ['Activating…', 'badge-info'],
  active: ['Active', 'badge-success'], failed: ['Needs attention', 'badge-error'], cancelled: ['Cancelled', 'badge-ghost'],
};
const ON_STEP_STATUS = { pending: ['Not started', 'badge-ghost'], running: ['Running', 'badge-info'], waiting: ['Waiting for Google', 'badge-warning'],
  done: ['Done', 'badge-success'], failed: ['Needs attention', 'badge-error'] };

function onEl(id) { return document.getElementById(id); }
function onAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function onDialog(html) { onEl('on-dialog-body').innerHTML = html; const d = onEl('on-dialog'); if (!d.open) d.showModal(); }
function onCloseDialog() { const d = onEl('on-dialog'); if (d.open) d.close(); }

// the org's fixed UTC offset (like the bulk schedules: no named time zones, see the DST note)
function onOff() { return (ON.settings && ON.settings.tzOffsetMinutes) || 0; }
function onToLocalInput(iso) { return iso ? new Date(new Date(iso).getTime() + onOff() * 60000).toISOString().slice(0, 16) : ''; }
function onFromLocalInput(v) { return v ? new Date(new Date(v + ':00Z').getTime() - onOff() * 60000).toISOString() : ''; }
function onWhen(iso) { return iso ? onToLocalInput(iso).replace('T', ' ') : 'manual'; }

function onRuleInstant(rule, startDate) {
  if (!rule || rule.mode !== 'scheduled' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate || '')) return '';
  const [hh, mm] = (rule.time || '09:00').split(':').map(Number);
  const d = new Date(startDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - (rule.daysBeforeStart || 0));
  return new Date(d.getTime() + (hh * 60 + mm) * 60000 - onOff() * 60000).toISOString();
}

async function onOnboardingShown() {
  try { ON.settings = await api('GET', '/gws/onboarding/settings'); } catch (_) { ON.settings = ON.settings || {}; }
  if (ON.caseId) await onOpen(ON.caseId); else onTab(ON.tab);
}

function onTab(t) {
  ON.tab = t;
  ['hires', 'templates', 'settings'].forEach(x => onEl('on-tab-' + x).classList.toggle('tab-active', x === t));
  onEl('on-case-view').classList.add('hidden'); onEl('on-main').classList.remove('hidden');
  ON.caseId = ''; clearTimeout(ON.timer);
  if (t === 'hires') onLoadHires(); else if (t === 'templates') onLoadTemplates(); else onLoadSettings();
}

// ── Hires ────────────────────────────────────────────────────────────────────

async function onLoadHires() {
  const p = onEl('on-panel');
  p.innerHTML = '<div class="opacity-60 text-sm py-4">Loading…</div>';
  try {
    const r = await api('GET', '/gws/onboarding/cases');
    if (!r.cases.length) { p.innerHTML = '<div class="gws-callout">No hires yet. Add a template under <b>Templates</b>, then press <b>New hire</b>.</div>'; return; }
    p.innerHTML = '<div class="overflow-x-auto bg-base-100 border border-base-300 rounded-2xl"><table class="table table-sm"><thead><tr><th>Person</th><th>Address</th><th>Template</th><th>Start</th><th>Create</th><th>Activate</th><th>Status</th></tr></thead><tbody>' +
      r.cases.map(c => { const s = ON_STATUS[c.status] || [c.status, 'badge-ghost'];
        return '<tr class="hover cursor-pointer" data-v="' + onAttr(c.id) + '" onclick="onOpen(this.dataset.v)"><td class="font-medium">' + esc(c.firstName + ' ' + c.lastName) + '</td><td>' + esc(c.email) +
          '</td><td>' + esc(c.templateName) + '</td><td>' + esc(c.startDate || '—') + '</td><td class="text-xs whitespace-nowrap">' + esc(onWhen(c.createAt)) +
          '</td><td class="text-xs whitespace-nowrap">' + esc(onWhen(c.activateAt)) + '</td><td><span class="badge badge-sm ' + s[1] + '">' + esc(s[0]) + '</span></td></tr>'; }).join('') +
      '</tbody></table></div>';
  } catch (e) { p.innerHTML = '<div class="text-error text-sm">' + esc(e.message) + '</div>'; }
}

async function onLoadTemplatesList() {
  try { ON.templates = (await api('GET', '/gws/onboarding/templates')).templates; } catch (_) { ON.templates = []; }
  return ON.templates;
}

async function onNewHire() {
  const tpls = (await onLoadTemplatesList()).filter(t => t.active);
  if (!tpls.length) { notify('Create a template first (Templates tab).', 'warning'); onTab('templates'); return; }
  const s = ON.settings || {};
  onDialog('<h3 class="font-bold text-lg">New hire</h3>' +
    '<p class="text-xs opacity-60 mt-1">Nothing happens in Google until the create time.</p><div class="mt-3 on-grid">' +
    '<div class="on-grid two"><div><label class="gws-label">First name</label><input id="on-f-first" class="input input-bordered input-sm w-full" oninput="onPreviewAddr()"></div>' +
    '<div><label class="gws-label">Last name</label><input id="on-f-last" class="input input-bordered input-sm w-full" oninput="onPreviewAddr()"></div></div>' +
    '<div><label class="gws-label">Template</label><select id="on-f-tpl" class="select select-bordered select-sm w-full" onchange="onTplChange()">' +
      tpls.map(t => '<option value="' + onAttr(t.id) + '">' + esc(t.name) + '</option>').join('') + '</select><div id="on-f-tpl-sum" class="text-xs opacity-70 mt-1"></div></div>' +
    '<div><label class="gws-label">Address</label><input id="on-f-email" class="input input-bordered input-sm w-full" placeholder="(from the template pattern)" oninput="onPreviewAddr()"><div id="on-f-addr" class="on-addr mt-1">Type the name to see the address.</div></div>' +
    '<div class="on-grid two"><div><label class="gws-label">Personal email (outside the company)</label><input id="on-f-personal" class="input input-bordered input-sm w-full"></div>' +
    '<div><label class="gws-label">Manager</label><input id="on-f-mgr" list="on-users-dl" class="input input-bordered input-sm w-full" oninput="onSearchUsers(this.value)" autocomplete="off"><datalist id="on-users-dl"></datalist></div></div>' +
    '<div class="on-grid two"><div><label class="gws-label">Title</label><input id="on-f-title" class="input input-bordered input-sm w-full"></div>' +
    '<div><label class="gws-label">Department</label><input id="on-f-dept" class="input input-bordered input-sm w-full"></div></div>' +
    '<div class="on-grid two"><div><label class="gws-label">Phone</label><input id="on-f-phone" class="input input-bordered input-sm w-full"></div>' +
    '<div><label class="gws-label">Start date</label><input id="on-f-start" type="date" class="input input-bordered input-sm w-full" onchange="onFillTimes()"></div></div>' +
    '<div class="gws-note text-xs"><b>When</b> <span class="opacity-60">(' + esc(onTzLabel()) + ')</span><div class="on-grid two mt-2">' +
    '<div><label class="gws-label">Create</label><select id="on-f-cmode" class="select select-bordered select-xs w-full" onchange="onFillTimes()"><option value="scheduled">Scheduled</option><option value="manual">Manual (an admin clicks)</option></select>' +
      '<input id="on-f-cat" type="datetime-local" class="input input-bordered input-xs w-full mt-1"></div>' +
    '<div><label class="gws-label">Activate</label><select id="on-f-amode" class="select select-bordered select-xs w-full" onchange="onFillTimes()"><option value="scheduled">Scheduled</option><option value="manual">Manual (an admin clicks)</option></select>' +
      '<input id="on-f-aat" type="datetime-local" class="input input-bordered input-xs w-full mt-1"></div></div></div>' +
    '<div><label class="gws-label">Send the welcome to</label><select id="on-f-deliver" class="select select-bordered select-sm w-full"><option value="">As the template says</option>' +
      '<option value="personal">The personal email</option><option value="manager">The manager</option><option value="show_once">Show it to me once (manual activation only)</option></select></div>' +
    '<div id="on-f-err" class="alert alert-error text-sm hidden"></div></div>' +
    '<div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="onCloseDialog()">Cancel</button><button class="btn btn-sm btn-primary" onclick="onCreateHire()">Add hire</button></div>');
  onEl('on-f-cmode').value = (s.createDefault || {}).mode || 'scheduled';
  onEl('on-f-amode').value = (s.activateDefault || {}).mode || 'scheduled';
  onTplChange(); onFillTimes();
}

function onTzLabel() { const o = onOff(); const sign = o >= 0 ? '+' : '-'; const a = Math.abs(o); return 'UTC' + sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0'); }

function onTplChange() {
  const t = ON.templates.find(x => x.id === onEl('on-f-tpl').value);
  if (!t) return;
  onEl('on-f-tpl-sum').textContent = [t.orgUnitPath, t.groups.length + ' group(s)', t.sharedDrives.length + ' Shared Drive(s)', t.calendars.length + ' calendar(s)', t.signatureTemplateId ? 'signature' : 'no signature'].join(' · ');
  onPreviewAddr();
}

function onFillTimes() {
  const s = ON.settings || {}, start = onEl('on-f-start').value;
  [['cmode', 'cat', s.createDefault], ['amode', 'aat', s.activateDefault]].forEach(([m, a, rule]) => {
    const manual = onEl('on-f-' + m).value === 'manual';
    onEl('on-f-' + a).disabled = manual;
    if (manual) { onEl('on-f-' + a).value = ''; return; }
    const iso = onRuleInstant(rule && rule.mode === 'scheduled' ? rule : { mode: 'scheduled', daysBeforeStart: 0, time: '09:00' }, start);
    if (iso && !onEl('on-f-' + a).dataset.touched) onEl('on-f-' + a).value = onToLocalInput(iso);
  });
}

let onPrevT = null;
function onPreviewAddr() {
  clearTimeout(onPrevT);
  onPrevT = setTimeout(async () => {
    const box = onEl('on-f-addr'); if (!box) return;
    const first = onEl('on-f-first').value.trim(), last = onEl('on-f-last').value.trim(), typed = onEl('on-f-email').value.trim();
    if (typed) { box.className = 'on-addr mt-1'; box.textContent = 'Using the address you typed.'; return; }
    if (!first || !last) { box.className = 'on-addr mt-1'; box.textContent = 'Type the name to see the address.'; return; }
    try {
      const r = await api('POST', '/gws/onboarding/resolve-address', { firstName: first, lastName: last, templateId: onEl('on-f-tpl').value });
      if (r.error) { box.className = 'on-addr bad mt-1'; box.textContent = r.error; }
      else { box.className = 'on-addr mt-1'; box.innerHTML = '<b>' + esc(r.email) + '</b>' + (r.taken.length ? ' <span class="opacity-60">(' + esc(r.taken.join(', ')) + ' taken)</span>' : ''); }
    } catch (e) { box.className = 'on-addr bad mt-1'; box.textContent = e.message; }
  }, 350);
}

let onSearchT = null;
function onSearchUsers(q) {
  clearTimeout(onSearchT);
  if (!q || q.length < 2) return;
  onSearchT = setTimeout(async () => {
    try {
      const r = await api('GET', '/gws/list-users?' + new URLSearchParams({ userEmail: tenant?.adminEmail || user?.email, query: q, limit: 15 }));
      onEl('on-users-dl').innerHTML = (r.users || []).map(u => '<option value="' + onAttr(u.email) + '">' + esc(u.name || '') + '</option>').join('');
    } catch (_) {}
  }, 250);
}

async function onCreateHire() {
  const v = id => (onEl(id).value || '').trim();
  const body = { firstName: v('on-f-first'), lastName: v('on-f-last'), templateId: v('on-f-tpl'), email: v('on-f-email'), personalEmail: v('on-f-personal'),
    managerEmail: v('on-f-mgr'), title: v('on-f-title'), department: v('on-f-dept'), phone: v('on-f-phone'), startDate: v('on-f-start'),
    createMode: v('on-f-cmode'), activateMode: v('on-f-amode'), deliverTo: v('on-f-deliver') };
  if (body.createMode === 'scheduled') body.createAt = onFromLocalInput(v('on-f-cat'));
  if (body.activateMode === 'scheduled') body.activateAt = onFromLocalInput(v('on-f-aat'));
  const err = onEl('on-f-err');
  try {
    const c = await api('POST', '/gws/onboarding/cases', body);
    onCloseDialog(); notify('Hire added. Nothing has happened in Google yet.', 'success');
    if (c.warnings && c.warnings.length) notify(c.warnings[0], 'info');
    await onOpen(c.id);
  } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
}

// ── CSV import ───────────────────────────────────────────────────────────────

function onParseCsv(text) {
  const rows = []; let cur = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { cur.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; cur.push(cell); cell = ''; if (cur.some(x => x.trim() !== '')) rows.push(cur); cur = []; }
    else cell += c;
  }
  cur.push(cell); if (cur.some(x => x.trim() !== '')) rows.push(cur);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => { const o = {}; head.forEach((h, i) => { o[h] = (r[i] || '').trim(); }); return o; });
}

function onImport() {
  ON.importRows = null;
  onDialog('<h3 class="font-bold text-lg">Import hires from CSV</h3>' +
    '<p class="text-xs opacity-60 mt-1">Columns: firstName, lastName, templateName, personalEmail, managerEmail, title, department, phone, startDate (YYYY-MM-DD), and optionally email, createAt, activateAt, externalRef. Nothing is created in Google: each valid row becomes a waiting hire.</p>' +
    '<input id="on-csv" type="file" accept=".csv,text/csv" class="file-input file-input-bordered file-input-sm w-full mt-3" onchange="onCsvChosen(this.files[0])">' +
    '<div id="on-csv-report" class="mt-3 max-h-80 overflow-y-auto text-xs"></div>' +
    '<div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="onCloseDialog()">Close</button><button id="on-csv-go" class="btn btn-sm btn-primary hidden" onclick="onCsvCreate()">Create waiting hires</button></div>');
}

async function onCsvChosen(file) {
  if (!file) return;
  const rep = onEl('on-csv-report');
  try {
    ON.importRows = onParseCsv(await file.text());
    if (!ON.importRows.length) { rep.textContent = 'No rows found.'; return; }
    rep.textContent = 'Checking…';
    const r = await api('POST', '/gws/onboarding/import', { rows: ON.importRows, dryRun: true });
    rep.innerHTML = '<div class="mb-2"><b>' + r.valid + '</b> valid, <b class="' + (r.invalid ? 'text-error' : '') + '">' + r.invalid + '</b> with problems.</div>' +
      '<table class="table table-xs"><thead><tr><th>#</th><th>Address</th><th>Result</th></tr></thead><tbody>' +
      r.rows.map(x => '<tr><td>' + x.row + '</td><td>' + esc(x.email || '—') + '</td><td>' + (x.ok ? '<span class="text-success">ok</span>' + (x.warnings.length ? ' <span class="opacity-60">' + esc(x.warnings[0]) + '</span>' : '')
        : '<span class="text-error">' + esc(x.errors.map(e => e.message).join(' ')) + '</span>') + '</td></tr>').join('') + '</tbody></table>';
    onEl('on-csv-go').classList.toggle('hidden', !r.valid);
  } catch (e) { rep.innerHTML = '<span class="text-error">' + esc(e.message) + '</span>'; }
}

async function onCsvCreate() {
  try {
    const r = await api('POST', '/gws/onboarding/import', { rows: ON.importRows, dryRun: false });
    onCloseDialog(); notify(r.created + ' waiting hire(s) created.', 'success'); onTab('hires');
  } catch (e) { notify(e.message, 'error'); }
}

// ── Case page ────────────────────────────────────────────────────────────────

async function onOpen(id) {
  ON.caseId = id; ON.caseTab = 'steps';
  onEl('on-main').classList.add('hidden'); onEl('on-case-view').classList.remove('hidden');
  await onRefresh();
}

async function onRefresh() {
  try {
    ON.case = await api('GET', '/gws/onboarding/case?id=' + encodeURIComponent(ON.caseId));
    onRender();
    clearTimeout(ON.timer);
    const c = ON.case, busy = Object.values(c.steps).some(s => s.status === 'waiting' || s.status === 'running') || c.status === 'pending' && c.createAt || c.status === 'created' && c.activateAt;
    if (busy && !onEl('section-onboarding').classList.contains('hidden')) ON.timer = setTimeout(onRefresh, 6000);
  } catch (e) { notify(e.message, 'error'); onTab('hires'); }
}

function onCountdown(iso, now) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - (now || Date.now());
  if (ms <= 0) return 'due now';
  const m = Math.round(ms / 60000);
  if (m < 60) return 'in ' + m + ' min';
  if (m < 2880) return 'in ' + Math.round(m / 60) + ' h';
  return 'in ' + Math.round(m / 1440) + ' days';
}

function onRender() {
  const c = ON.case, s = ON_STATUS[c.status] || [c.status, 'badge-ghost'];
  const tabs = '<div class="tabs tabs-boxed mb-3 w-fit"><a class="tab whitespace-nowrap ' + (ON.caseTab === 'steps' ? 'tab-active' : '') + '" onclick="ON.caseTab=\'steps\';onRender()">Steps</a>' +
    '<a class="tab whitespace-nowrap ' + (ON.caseTab === 'log' ? 'tab-active' : '') + '" onclick="ON.caseTab=\'log\';onRender()">Log</a></div>';
  let html = '<div class="mb-2"><a class="link text-sm" onclick="onTab(\'hires\')">← All hires</a></div>' +
    '<div class="gws-page-head"><div><h2 class="gws-h2">' + esc(c.firstName + ' ' + c.lastName) + '</h2><p class="gws-sub">' + esc(c.email) + ' · ' + esc(c.templateName) +
    ' · start ' + esc(c.startDate || '—') + ' · <span class="badge badge-xs ' + s[1] + '">' + esc(s[0]) + '</span></p></div><div class="flex gap-2">' +
    (c.status === 'pending' ? '<button class="btn btn-outline btn-sm" onclick="onRefreshTpl()">Refresh from template</button>' : '') +
    (['pending', 'created', 'failed'].indexOf(c.status) > -1 ? '<button class="btn btn-outline btn-sm" onclick="onCancel()">Cancel hire</button>' : '') + '</div></div>' + tabs;
  if (ON.caseTab === 'log') { onEl('on-case-view').innerHTML = html + '<div id="on-log" class="gws-panel text-xs">Loading…</div>'; onLoadLog(); return; }

  // the two moments
  const cm = c.createMode === 'scheduled' && c.createAt, am = c.activateMode === 'scheduled' && c.activateAt;
  html += '<div class="gws-panel mb-3"><div class="on-grid two text-sm">' +
    '<div><div class="gws-label">Create</div>' + (c.status === 'pending' ? (cm ? '<b>' + esc(onWhen(c.createAt)) + '</b> <span class="opacity-60">(' + esc(onCountdown(c.createAt, c.now)) + ')</span>' : 'Manual: when an admin clicks') : '<span class="opacity-70">' + esc(c.steps.create.status === 'done' ? 'Done' : onWhen(c.createAt)) + '</span>') + '</div>' +
    '<div><div class="gws-label">Activate</div>' + (c.status === 'active' ? '<span class="opacity-70">Done</span>' : (am ? '<b>' + esc(onWhen(c.activateAt)) + '</b> <span class="opacity-60">(' + esc(onCountdown(c.activateAt, c.now)) + ')</span>' : 'Manual: when an admin clicks')) +
      (c.status === 'pending' || c.status === 'created' ? ' <a class="link text-xs ml-1" onclick="onEditTimes()">change</a>' : '') + '</div></div>' +
    (c.lastError ? '<div class="text-xs text-error mt-2">' + esc(c.lastError) + '</div>' : '') + '</div>';
  const closed = c.status === 'cancelled';
  html += '<div id="on-steps">' + ON_STEPS.map((st, i) => onStepCard(st, i + 1, c, closed)).join('') + '</div>';
  onEl('on-case-view').innerHTML = html;
}

function onStepCard(def, n, c, closed) {
  const st = c.steps[def.key] || { status: 'pending' };
  const cls = { done: 'is-done', failed: 'is-failed', running: 'is-running', waiting: 'is-running' }[st.status] || '';
  const badge = ON_STEP_STATUS[st.status] || [st.status, 'badge-ghost'];
  const lock = (c.locks || {})[def.key] || '';
  let actions = '';
  if (!closed) {
    const pv = '<button class="btn btn-xs btn-outline" data-s="' + def.key + '" onclick="onRun(this.dataset.s,true)">Preview</button>';
    if (def.key === 'create') actions = pv + '<button class="btn btn-xs btn-primary" ' + (lock ? 'disabled' : '') + ' data-s="create" onclick="onRun(this.dataset.s,false)">Create now</button>';
    else if (def.key === 'activate') actions = pv + '<button class="btn btn-xs btn-primary" ' + (lock ? 'disabled' : '') + ' data-s="activate" onclick="onRun(this.dataset.s,false)">Activate now</button>';
    else actions = pv + '<button class="btn btn-xs btn-ghost" ' + (lock ? 'disabled' : '') + ' data-s="' + def.key + '" onclick="onRun(this.dataset.s,false)">Run again</button>';
  }
  let extra = '';
  if (st.status === 'waiting') extra += '<div class="text-xs opacity-70 mt-1">' + esc(st.note || 'Google is still setting up the mailbox; retrying.') + (st.nextAt ? ' Next try ' + esc(onCountdown(new Date(st.nextAt).toISOString(), c.now)) + '.' : '') + '</div>';
  if (st.status === 'failed' && st.error) extra += '<div class="text-xs text-error mt-1">' + esc(st.error) + '</div>';
  if (st.status === 'done' && st.result && st.result.results) {
    const bad = st.result.results.filter(r => !r.ok).length, skip = st.result.results.filter(r => r.skipped).length;
    extra += '<div class="text-xs opacity-60 mt-1">' + st.result.results.length + ' item(s)' + (skip ? ', ' + skip + ' skipped' : '') + (bad ? ', ' + bad + ' failed' : '') + '</div>';
  }
  if (st.status === 'done' && def.key === 'activate' && st.result) extra += '<div class="text-xs opacity-60 mt-1">' + (st.result.shown ? 'The password was shown once.' : 'Welcome sent to ' + esc(st.result.delivered || '')) + '</div>';
  if (lock && st.status === 'pending' && !closed) extra += '<div class="ob-lock">🔒 ' + esc(lock) + '</div>';
  return '<div class="ob-step ' + cls + '"><div class="ob-num">' + (st.status === 'done' ? '✓' : n) + '</div><div><div class="flex items-center gap-2 flex-wrap"><h4>' + esc(def.title) +
    '</h4><span class="badge badge-xs ' + badge[1] + '">' + esc(badge[0]) + '</span></div><div class="ob-desc">' + esc(def.desc) + '</div>' + extra + '</div><div class="ob-actions">' + actions + '</div></div>';
}

async function onRun(step, dryRun) {
  if (!dryRun && (step === 'create' || step === 'activate')) {
    const msg = step === 'create' ? 'Create ' + ON.case.email + ' in Google now?' : 'Activate ' + ON.case.email + ' now? A one-time password is set and the welcome is sent.';
    if (!confirm(msg)) return;
  }
  try {
    const r = await api('POST', '/gws/onboarding/step', { id: ON.caseId, step, dryRun, confirm: !dryRun });
    if (dryRun) {
      onDialog('<h3 class="font-bold text-lg">Preview: ' + esc((ON_STEPS.find(x => x.key === step) || {}).title) + '</h3><p class="text-xs opacity-60 mt-1">Nothing has been changed.</p>' +
        '<pre class="text-xs bg-base-200 rounded-lg p-3 mt-3 overflow-x-auto max-h-80">' + esc(JSON.stringify(r.result, null, 2)) + '</pre><div class="modal-action"><button class="btn btn-sm btn-primary" onclick="onCloseDialog()">Close</button></div>');
      return;
    }
    if (r.oneTimePassword) {
      onDialog('<h3 class="font-bold text-lg">One-time password</h3><p class="text-sm mt-1">Give this to <b>' + esc(ON.case.firstName) + '</b>. They must change it at first sign-in.</p>' +
        '<div class="on-pw mt-3" id="on-pw">' + esc(r.oneTimePassword) + '</div><p class="text-xs text-warning mt-2">It will not be shown again. Closing this window loses it.</p>' +
        '<div class="modal-action"><button class="btn btn-sm btn-outline" data-v="' + onAttr(r.oneTimePassword) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy</button>' +
        '<button class="btn btn-sm btn-primary" onclick="document.getElementById(\'on-pw\').textContent=\'(closed)\';onCloseDialog()">Done</button></div>');
    } else notify(step === 'create' ? 'Account created.' : step === 'activate' ? 'Activated.' : 'Done.', 'success');
    await onRefresh();
  } catch (e) {
    const scope = (e.message.match(/https:\/\/[^\s]+/) || [''])[0].replace(/[.,]$/, '');
    if (scope) onDialog('<h3 class="font-bold text-lg">A Google scope is missing</h3><p class="text-sm mt-2">' + esc(e.message) + '</p><code class="text-xs break-all block mt-2">' + esc(scope) + '</code>' +
      '<div class="modal-action"><button class="btn btn-sm btn-outline" data-v="' + onAttr(scope) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy scope</button><button class="btn btn-sm btn-primary" onclick="onCloseDialog()">Close</button></div>');
    else notify(e.message, 'error');
    onRefresh();
  }
}

function onEditTimes() {
  const c = ON.case, pending = c.status === 'pending';
  onDialog('<h3 class="font-bold text-lg">When</h3><p class="text-xs opacity-60 mt-1">' + esc(onTzLabel()) + '. ' + (pending ? '' : 'The account exists, so only the activation can change.') + '</p><div class="on-grid two mt-3">' +
    (pending ? '<div><label class="gws-label">Create</label><select id="on-t-cmode" class="select select-bordered select-xs w-full"><option value="scheduled">Scheduled</option><option value="manual">Manual</option></select><input id="on-t-cat" type="datetime-local" class="input input-bordered input-xs w-full mt-1" value="' + onAttr(onToLocalInput(c.createAt)) + '"></div>' : '<div></div>') +
    '<div><label class="gws-label">Activate</label><select id="on-t-amode" class="select select-bordered select-xs w-full"><option value="scheduled">Scheduled</option><option value="manual">Manual</option></select><input id="on-t-aat" type="datetime-local" class="input input-bordered input-xs w-full mt-1" value="' + onAttr(onToLocalInput(c.activateAt)) + '"></div></div>' +
    '<div id="on-t-err" class="alert alert-error text-sm hidden mt-3"></div><div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="onCloseDialog()">Cancel</button><button class="btn btn-sm btn-primary" onclick="onSaveTimes()">Save</button></div>');
  if (pending) onEl('on-t-cmode').value = c.createMode; onEl('on-t-amode').value = c.activateMode;
}

async function onSaveTimes() {
  const c = ON.case, body = { id: ON.caseId };
  const am = onEl('on-t-amode').value; body.activateMode = am; if (am === 'scheduled') body.activateAt = onFromLocalInput(onEl('on-t-aat').value);
  if (c.status === 'pending') { const cm = onEl('on-t-cmode').value; body.createMode = cm; if (cm === 'scheduled') body.createAt = onFromLocalInput(onEl('on-t-cat').value); }
  try { await api('POST', '/gws/onboarding/case/update', body); onCloseDialog(); notify('Times saved.', 'success'); await onRefresh(); }
  catch (e) { const er = onEl('on-t-err'); er.textContent = e.message; er.classList.remove('hidden'); }
}

async function onRefreshTpl() {
  if (!confirm('Replace this hire’s set-up with the template as it is now? Changes you made for this person are lost.')) return;
  try { await api('POST', '/gws/onboarding/refresh-from-template', { id: ON.caseId }); notify('Refreshed from the template.', 'success'); await onRefresh(); }
  catch (e) { notify(e.message, 'error'); }
}

async function onCancel() {
  const c = ON.case;
  if (!confirm(c.userId ? 'Cancel this hire? The Google account already exists and will NOT be deleted.' : 'Cancel this hire? Nothing has been created in Google.')) return;
  try { const r = await api('POST', '/gws/onboarding/cancel', { id: ON.caseId }); if (r.notice) notify(r.notice, 'warning'); await onRefresh(); }
  catch (e) { notify(e.message, 'error'); }
}

async function onLoadLog() {
  try {
    const r = await api('GET', '/gws/onboarding/log?id=' + encodeURIComponent(ON.caseId));
    onEl('on-log').innerHTML = '<table class="table table-xs"><thead><tr><th>When</th><th>Step</th><th>Action</th><th>By</th></tr></thead><tbody>' +
      (r.log.map(x => '<tr><td class="whitespace-nowrap">' + esc(x.at ? new Date(x.at).toLocaleString() : '') + '</td><td>' + esc(x.step) + '</td><td>' + esc(x.action) + (x.dryRun ? ' <span class="badge badge-ghost badge-xs">preview</span>' : '') + '</td><td>' + esc(x.actor) + '</td></tr>').join('') || '<tr><td colspan="4" class="opacity-50">Nothing yet.</td></tr>') + '</tbody></table>';
  } catch (e) { onEl('on-log').textContent = e.message; }
}

// ── Templates ────────────────────────────────────────────────────────────────

async function onLoadTemplates() {
  const p = onEl('on-panel');
  const tpls = await onLoadTemplatesList();
  p.innerHTML = '<div class="flex justify-end mb-2"><button class="btn btn-primary btn-xs" onclick="onEditTemplate(\'\')">New template</button></div>' +
    (tpls.length ? '<div class="overflow-x-auto bg-base-100 border border-base-300 rounded-2xl"><table class="table table-sm"><thead><tr><th>Name</th><th>OU</th><th>Sets up</th><th>Waiting hires</th><th></th></tr></thead><tbody>' +
      tpls.map(t => '<tr><td class="font-medium">' + esc(t.name) + (t.active ? '' : ' <span class="badge badge-ghost badge-xs">inactive</span>') + '</td><td>' + esc(t.orgUnitPath) + '</td><td class="text-xs">' +
        esc([t.groups.length + ' groups', t.sharedDrives.length + ' drives', t.calendars.length + ' calendars'].join(' · ')) + '</td><td>' + t.pendingHires + '</td><td class="text-right"><button class="btn btn-xs btn-outline" data-v="' + onAttr(t.id) + '" onclick="onEditTemplate(this.dataset.v)">Edit</button></td></tr>').join('') +
      '</tbody></table></div>' : '<div class="gws-callout">No templates yet. A template says which OU, groups, Shared Drives, calendars, signature and send-as a role gets.</div>');
}

const onLines = a => (a || []).join('\n');

// Pickers load once per editor: groups (existing /gws/groups route), Shared Drives and
// calendars (read-only lists from Google). If a list can't be loaded (for example a scope
// is missing) the editor says why and still accepts a typed id.
async function onLoadPickers() {
  const P = { groups: [], drives: [], calendars: [], domains: [], orgUnits: [], err: {} };
  try { P.domains = (await api('GET', '/gws/onboarding/domains')).domains || []; } catch (e) { P.err.domains = e.message; }
  try {
    let tok = '';
    do {
      const r = await api('GET', '/gws/groups?maxResults=200' + (tok ? '&pageToken=' + encodeURIComponent(tok) : ''));
      P.groups = P.groups.concat(r.groups || []); tok = r.nextPageToken || '';
    } while (tok && P.groups.length < 2000);
  } catch (e) { P.err.groups = e.message; }
  try { P.orgUnits = (await api('GET', '/gws/onboarding/orgunits')).orgUnits || []; } catch (e) { P.err.orgUnits = e.message; }
  try { P.drives = (await api('GET', '/gws/onboarding/drives')).drives; } catch (e) { P.err.drives = e.message; }
  try { P.calendars = (await api('GET', '/gws/onboarding/calendars')).calendars; } catch (e) { P.err.calendars = e.message; }
  return P;
}

function onPickNote(P, k, what) { return P.err[k] ? '<div class="text-xs text-warning mt-1">Could not load ' + what + ': ' + esc(P.err[k]) + ' You can still type one.</div>' : ''; }

function onRenderPickers() {
  const t = ON.tpl, P = ON.pick;
  const row = (inner, onrm) => '<div class="flex items-center gap-2 text-xs py-1 border-b border-base-300/60">' + inner + '<button class="btn btn-ghost btn-xs ml-auto" data-i="' + onrm + '" onclick="' + '__RM__' + '">✕</button></div>';
  const mk = (list, kind, label) => list.map((x, i) => row(label(x), i).replace('__RM__', "onPickRemove('" + kind + "',this.dataset.i)")).join('') || '<div class="text-xs opacity-50 py-1">None.</div>';
  onEl('on-p-groups').innerHTML = mk(t.groups, 'groups', g => '<span class="font-medium">' + esc(g.email) + '</span><span class="opacity-60">' + esc(g.role) + '</span>');
  onEl('on-p-drives').innerHTML = mk(t.sharedDrives, 'sharedDrives', d => '<span class="font-medium">' + esc(d.name || d.driveId) + '</span><span class="opacity-60">' + esc(d.role) + '</span>');
  onEl('on-p-cals').innerHTML = mk(t.calendars, 'calendars', c => '<span class="font-medium">' + esc((P.calendars.find(x => x.id === c) || {}).name || c) + '</span>');
  onEl('on-p-sendas').innerHTML = mk(t.sendAs, 'sendAs', s => '<span class="font-medium">' + esc(s.address) + '</span><span class="opacity-60">' + esc(s.kind) + (s.displayName ? ' · ' + esc(s.displayName) : '') + (s.makeDefault ? ' · default' : '') + '</span>');
}

function onPickRemove(kind, i) { ON.tpl[kind].splice(parseInt(i, 10), 1); onRenderPickers(); }

function onPickAdd(kind) {
  const t = ON.tpl, v = id => (onEl(id).value || '').trim();
  if (kind === 'groups') {
    const email = v('on-a-group').toLowerCase(); if (!email) return;
    if (!t.groups.some(g => g.email === email)) t.groups.push({ email, role: onEl('on-a-grole').value });
    onEl('on-a-group').value = '';
  } else if (kind === 'sharedDrives') {
    let id = v('on-a-drive'), name = '';
    const hit = ON.pick.drives.find(d => d.name === id || d.id === id);
    if (hit) { id = hit.id; name = hit.name; }
    if (!id) return;
    if (!t.sharedDrives.some(d => d.driveId === id)) t.sharedDrives.push({ driveId: id, name: name || id, role: onEl('on-a-drole').value });
    onEl('on-a-drive').value = '';
  } else if (kind === 'calendars') {
    let id = v('on-a-cal');
    const hit = ON.pick.calendars.find(c => c.name === id || c.id === id);
    if (hit) id = hit.id;
    if (id && t.calendars.indexOf(id) === -1) t.calendars.push(id);
    onEl('on-a-cal').value = '';
  } else if (kind === 'sendAs') {
    const address = v('on-a-sa').toLowerCase(); if (!address) return;
    if (!t.sendAs.some(s => s.address === address)) t.sendAs.push({ address, kind: onEl('on-a-sakind').value, displayName: v('on-a-sadn'), makeDefault: onEl('on-a-sadef').checked });
    onEl('on-a-sa').value = ''; onEl('on-a-sadn').value = ''; onEl('on-a-sadef').checked = false;
  }
  onRenderPickers();
}

async function onEditTemplate(id) {
  const base = ON.templates.find(x => x.id === id) || { name: '', description: '', active: true, orgUnitPath: '/', domain: (tenant && tenant.domain) || '', addressPattern: '{first}.{last}', aliases: [], groups: [], sharedDrives: [], calendars: [], signatureTemplateId: '', sendAs: [], welcome: {} };
  ON.tpl = JSON.parse(JSON.stringify(base));
  let sigs = [];
  try { sigs = (await api('GET', '/gws/signature-templates')).templates || []; } catch (_) {}
  onDialog('<h3 class="font-bold text-lg">' + (id ? 'Edit' : 'New') + ' template</h3><div class="text-xs opacity-60 mt-2">Loading groups, Shared Drives and calendars…</div>');
  ON.pick = await onLoadPickers();
  const t = ON.tpl, P = ON.pick, w = t.welcome || {};
  const opts = (list, f) => list.map(f).join('');
  onDialog('<h3 class="font-bold text-lg">' + (id ? 'Edit' : 'New') + ' template</h3><div class="on-grid mt-3">' +
    '<div class="on-grid two"><div><label class="gws-label">Name</label><input id="on-t-name" class="input input-bordered input-sm w-full" value="' + onAttr(t.name) + '"></div>' +
    '<div><label class="gws-label">Org unit path</label><input id="on-t-ou" list="on-dl-ous" class="input input-bordered input-sm w-full" autocomplete="off" value="' + onAttr(t.orgUnitPath) + '" placeholder="/Sales">' +
      '<datalist id="on-dl-ous">' + opts(P.orgUnits, o => '<option value="' + onAttr(o.path) + '"></option>') + '</datalist>' + onPickNote(P, 'orgUnits', 'org units') + '</div></div>' +
    '<div class="on-grid two"><div><label class="gws-label">Domain for the address</label><input id="on-t-domain" list="on-dl-domains" class="input input-bordered input-sm w-full" autocomplete="off" value="' + onAttr(t.domain) + '" placeholder="Pick a domain or type one">' +
      '<datalist id="on-dl-domains">' + opts(P.domains, d => '<option value="' + onAttr(d) + '"></option>') + '</datalist>' + onPickNote(P, 'domains', 'domains') + '</div>' +
    '<div><label class="gws-label">Address pattern</label><input id="on-t-pat" class="input input-bordered input-sm w-full" value="' + onAttr(t.addressPattern) + '"><div class="text-xs opacity-60">{first} {last} {f} {l}</div></div></div>' +
    '<div><label class="gws-label">Extra aliases (patterns, one per line, e.g. {first})</label><textarea id="on-t-alias" class="textarea textarea-bordered textarea-sm w-full h-12">' + esc(onLines(t.aliases)) + '</textarea></div>' +
    // groups
    '<div><label class="gws-label">Groups</label><div id="on-p-groups"></div><div class="flex gap-1 mt-1"><input id="on-a-group" list="on-dl-groups" class="input input-bordered input-xs flex-1" placeholder="Search or type a group address" autocomplete="off">' +
      '<select id="on-a-grole" class="select select-bordered select-xs"><option>MEMBER</option><option>MANAGER</option></select><button class="btn btn-xs btn-outline" onclick="onPickAdd(\'groups\')">Add</button></div>' +
      '<datalist id="on-dl-groups">' + opts(P.groups, g => '<option value="' + onAttr(g.email) + '">' + esc(g.name || '') + '</option>') + '</datalist>' + onPickNote(P, 'groups', 'groups') + '</div>' +
    // drives
    '<div><label class="gws-label">Shared Drives</label><div id="on-p-drives"></div><div class="flex gap-1 mt-1"><input id="on-a-drive" list="on-dl-drives" class="input input-bordered input-xs flex-1" placeholder="Search a Shared Drive by name (or type its id)" autocomplete="off">' +
      '<select id="on-a-drole" class="select select-bordered select-xs"><option>reader</option><option>commenter</option><option selected>writer</option><option>fileOrganizer</option><option>organizer</option></select><button class="btn btn-xs btn-outline" onclick="onPickAdd(\'sharedDrives\')">Add</button></div>' +
      '<datalist id="on-dl-drives">' + opts(P.drives, d => '<option value="' + onAttr(d.name) + '"></option>') + '</datalist>' + onPickNote(P, 'drives', 'Shared Drives') + '</div>' +
    // calendars
    '<div><label class="gws-label">Calendars</label><div id="on-p-cals"></div><div class="flex gap-1 mt-1"><input id="on-a-cal" list="on-dl-cals" class="input input-bordered input-xs flex-1" placeholder="Pick one of your calendars (or type a calendar id)" autocomplete="off"><button class="btn btn-xs btn-outline" onclick="onPickAdd(\'calendars\')">Add</button></div>' +
      '<datalist id="on-dl-cals">' + opts(P.calendars, c => '<option value="' + onAttr(c.name) + '"></option>') + '</datalist>' + onPickNote(P, 'calendars', 'calendars') + '</div>' +
    // send-as
    '<div><label class="gws-label">Send-as addresses</label><div id="on-p-sendas"></div><div class="flex flex-wrap gap-1 mt-1"><select id="on-a-sakind" class="select select-bordered select-xs"><option value="group">Group</option><option value="alias">Alias</option></select>' +
      '<input id="on-a-sa" list="on-dl-groups" class="input input-bordered input-xs flex-1 min-w-32" placeholder="sales@company.com" autocomplete="off"><input id="on-a-sadn" class="input input-bordered input-xs w-32" placeholder="Display name">' +
      '<label class="gws-checkline mb-0"><input id="on-a-sadef" type="checkbox" class="checkbox checkbox-xs"> default</label><button class="btn btn-xs btn-outline" onclick="onPickAdd(\'sendAs\')">Add</button></div></div>' +
    '<div><label class="gws-label">Signature</label><select id="on-t-sig" class="select select-bordered select-sm w-full"><option value="">None</option>' + sigs.map(x => '<option value="' + onAttr(x.id) + '"' + (x.id === t.signatureTemplateId ? ' selected' : '') + '>' + esc(x.name || x.id) + '</option>').join('') + '</select></div>' +
    '<div class="gws-note text-xs"><b>Welcome message</b> <span class="opacity-60">placeholders: {{firstName}} {{lastName}} {{email}} {{startDate}} {{manager}} {{company}} {{password}}</span><div class="grid gap-2 mt-2">' +
      '<select id="on-t-deliver" class="select select-bordered select-xs"><option value="personal">Send to the personal email</option><option value="manager">Send to the manager</option><option value="show_once">Show once to the admin (manual activation)</option></select>' +
      '<input id="on-t-subj" class="input input-bordered input-xs" placeholder="Subject" value="' + onAttr(w.subject || '') + '"><textarea id="on-t-body" class="textarea textarea-bordered textarea-xs h-24" placeholder="Leave empty for the default message (it must contain {{password}})">' + esc(w.body || '') + '</textarea>' +
      '<label class="gws-checkline"><input id="on-t-notify" type="checkbox" class="checkbox checkbox-xs" ' + (w.notifyManager ? 'checked' : '') + '> Also tell the manager the account is ready (without the password)</label></div></div>' +
    '<label class="gws-checkline"><input id="on-t-active" type="checkbox" class="checkbox checkbox-xs" ' + (t.active ? 'checked' : '') + '> Active (can be picked for new hires)</label>' +
    '<div id="on-t-err" class="alert alert-error text-sm hidden"></div></div>' +
    '<div class="modal-action">' + (id ? '<button class="btn btn-sm btn-ghost text-error mr-auto" data-v="' + onAttr(id) + '" onclick="onDeleteTemplate(this.dataset.v)">Delete</button>' : '') +
    '<button class="btn btn-sm btn-ghost" onclick="onCloseDialog()">Cancel</button><button class="btn btn-sm btn-primary" data-v="' + onAttr(id) + '" onclick="onSaveTemplate(this.dataset.v)">Save</button></div>');
  onEl('on-t-deliver').value = w.deliverTo || 'personal';
  onRenderPickers();
}

function onSplitLines(id) { return (onEl(id).value || '').split('\n').map(x => x.trim()).filter(Boolean); }

async function onSaveTemplate(id) {
  const t = ON.tpl;
  const body = {
    name: onEl('on-t-name').value.trim(), orgUnitPath: onEl('on-t-ou').value.trim() || '/', domain: onEl('on-t-domain').value.trim().toLowerCase(), addressPattern: onEl('on-t-pat').value.trim() || '{first}.{last}',
    aliases: onSplitLines('on-t-alias'), calendars: t.calendars, signatureTemplateId: onEl('on-t-sig').value, active: onEl('on-t-active').checked,
    groups: t.groups, sharedDrives: t.sharedDrives, sendAs: t.sendAs,
    welcome: { deliverTo: onEl('on-t-deliver').value, subject: onEl('on-t-subj').value.trim(), body: onEl('on-t-body').value, notifyManager: onEl('on-t-notify').checked },
  };
  if (id) body.id = id;
  try { await api('POST', id ? '/gws/onboarding/templates/update' : '/gws/onboarding/templates', body); onCloseDialog(); notify(id ? 'Template saved. Hires already waiting keep their old copy: open a hire and press "Refresh from template" to update it.' : 'Template saved.', 'success'); onLoadTemplates(); }
  catch (e) { const er = onEl('on-t-err'); er.textContent = e.message; er.classList.remove('hidden'); }
}

async function onDeleteTemplate(id) {
  if (!confirm('Delete this template?')) return;
  try { const r = await api('POST', '/gws/onboarding/templates/delete', { id }); onCloseDialog(); notify(r.message || 'Deleted.', 'success'); onLoadTemplates(); }
  catch (e) { notify(e.message, 'error'); }
}

// ── Settings ─────────────────────────────────────────────────────────────────

async function onLoadSettings() {
  const p = onEl('on-panel');
  let tokens = [];
  try { ON.settings = await api('GET', '/gws/onboarding/settings'); tokens = (await api('GET', '/gws/onboarding/api-tokens')).tokens; } catch (e) { p.innerHTML = '<div class="text-error text-sm">' + esc(e.message) + '</div>'; return; }
  const s = ON.settings;
  const rule = (k, r) => '<div class="on-grid two"><div><select id="on-s-' + k + '-mode" class="select select-bordered select-xs w-full" onchange="onSettingsRuleUi(\'' + k + '\')"><option value="scheduled"' + (r.mode === 'scheduled' ? ' selected' : '') + '>Scheduled</option><option value="manual"' + (r.mode === 'manual' ? ' selected' : '') + '>Manual (an admin clicks)</option></select></div>' +
    '<div id="on-s-' + k + '-rule" class="flex items-center gap-1 text-xs ' + (r.mode === 'manual' ? 'hidden' : '') + '"><input id="on-s-' + k + '-days" type="number" min="0" max="60" class="input input-bordered input-xs w-16" value="' + (r.daysBeforeStart || 0) + '"> days before the start date at <input id="on-s-' + k + '-time" type="time" class="input input-bordered input-xs w-28" value="' + onAttr(r.time || '08:00') + '"></div></div>';
  p.innerHTML = '<div class="gws-panel mb-4"><h3 class="font-semibold text-sm mb-1">When accounts are created and activated</h3><p class="text-xs opacity-60 mb-3">These are the defaults for a new hire; you can change them per person.</p>' +
    '<div class="grid gap-3"><div><label class="gws-label">Create the account</label>' + rule('create', s.createDefault) + '</div><div><label class="gws-label">Activate (one-time password and welcome)</label>' + rule('activate', s.activateDefault) + '</div>' +
    '<div class="on-grid two"><div><label class="gws-label">Time zone offset from UTC (minutes)</label><input id="on-s-tz" type="number" class="input input-bordered input-sm w-full" value="' + s.tzOffsetMinutes + '"><div class="text-xs opacity-60 mt-1">A fixed offset (for example -360 for UTC-6): daylight-saving changes are not followed, so a schedule can be an hour out after the clocks change.</div></div>' +
    '<div><label class="gws-label">Welcome sender mailbox</label><input id="on-s-sender" class="input input-bordered input-sm w-full" placeholder="it@company.com" value="' + onAttr(s.senderEmail) + '"><div class="text-xs opacity-60 mt-1">A real mailbox in your domain. Welcome messages are sent from it.</div></div></div>' +
    '<div class="w-40"><label class="gws-label">Wait for the mailbox (hours)</label><input id="on-s-wait" type="number" min="1" max="168" class="input input-bordered input-sm w-full" value="' + s.mailboxWaitHours + '"></div>' +
    '<div><button class="btn btn-primary btn-sm" onclick="onSaveSettings()">Save</button></div></div></div>' +
    '<div class="gws-panel"><h3 class="font-semibold text-sm mb-1">API tokens</h3><p class="text-xs opacity-60 mb-3">Let an HR system or an automation add hires without signing in. A token can only add waiting hires; it can never create a Google account.</p>' +
    '<div class="flex gap-2 mb-3"><input id="on-s-tname" class="input input-bordered input-xs w-56" placeholder="Name, e.g. HR system"><button class="btn btn-xs btn-primary" onclick="onNewToken()">Create token</button></div>' +
    (tokens.length ? '<table class="table table-xs"><tbody>' + tokens.map(t => '<tr><td>' + esc(t.name) + (t.revoked ? ' <span class="badge badge-ghost badge-xs">revoked</span>' : '') + '</td><td class="text-xs opacity-60">' + (t.lastUsedAt ? 'used ' + esc(new Date(t.lastUsedAt).toLocaleString()) : 'never used') + '</td><td class="text-right">' +
      (t.revoked ? '' : '<button class="btn btn-xs btn-outline" data-v="' + onAttr(t.id) + '" onclick="onRevokeToken(this.dataset.v)">Revoke</button>') + '</td></tr>').join('') + '</tbody></table>' : '<div class="text-xs opacity-60">No tokens.</div>') +
    '<details class="mt-3 text-xs"><summary class="cursor-pointer">How to call it</summary><pre class="bg-base-200 rounded-lg p-3 mt-2 overflow-x-auto">POST ' + esc(location.origin) + '/gws/onboarding/api/hires\nAuthorization: Bearer &lt;token&gt;\nContent-Type: application/json\n\n{"firstName":"Ana","lastName":"López","templateName":"Sales","personalEmail":"ana@example.org",\n "managerEmail":"boss@company.com","startDate":"2026-12-14","externalRef":"hr-1042"}</pre></details></div>';
}

function onSettingsRuleUi(k) { onEl('on-s-' + k + '-rule').classList.toggle('hidden', onEl('on-s-' + k + '-mode').value === 'manual'); }

async function onSaveSettings() {
  const rule = k => onEl('on-s-' + k + '-mode').value === 'manual' ? { mode: 'manual' } : { mode: 'scheduled', daysBeforeStart: parseInt(onEl('on-s-' + k + '-days').value, 10) || 0, time: onEl('on-s-' + k + '-time').value || '08:00' };
  try {
    ON.settings = await api('POST', '/gws/onboarding/settings', { createDefault: rule('create'), activateDefault: rule('activate'), tzOffsetMinutes: parseInt(onEl('on-s-tz').value, 10) || 0,
      senderEmail: onEl('on-s-sender').value.trim(), mailboxWaitHours: parseInt(onEl('on-s-wait').value, 10) || 24 });
    notify('Settings saved.', 'success');
  } catch (e) { notify(e.message, 'error'); }
}

async function onNewToken() {
  const name = onEl('on-s-tname').value.trim();
  try {
    const r = await api('POST', '/gws/onboarding/api-tokens', { name });
    onDialog('<h3 class="font-bold text-lg">Token created</h3><p class="text-sm mt-1">Copy it now. It is shown once and cannot be recovered.</p><div class="on-pw mt-3">' + esc(r.token) + '</div>' +
      '<div class="modal-action"><button class="btn btn-sm btn-outline" data-v="' + onAttr(r.token) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy</button><button class="btn btn-sm btn-primary" onclick="onCloseDialog();onLoadSettings()">Done</button></div>');
  } catch (e) { notify(e.message, 'error'); }
}

async function onRevokeToken(id) {
  if (!confirm('Revoke this token? Anything using it stops working.')) return;
  try { await api('POST', '/gws/onboarding/api-tokens/revoke', { id }); onLoadSettings(); } catch (e) { notify(e.message, 'error'); }
}
