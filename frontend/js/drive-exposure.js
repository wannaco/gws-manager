// ── Drive exposure (admin only) ──────────────────────────────────────────────
//
// Reads /gws/drive/*. Everything that comes back from the API is untrusted text
// (file names and e-mail addresses are user input), so it goes through esc()
// before it touches innerHTML, and links are only emitted for https URLs.

const DX = {
  scanId: '',
  scan: null,
  tab: 'users',
  poll: null,
  filters: { owner: '', driveId: '', domain: '', class: '', q: '', onlyNew: false },
  page: 1,
  perPage: 25,
  total: 0,
  sel: new Set(),
  selAll: false,
  sort: { users: ['total', -1], drives: ['total', -1] },
  rows: { users: [], drives: [], domains: [] },
  domains: [],
};

const DX_CLASS_LABEL = {
  public: ['Public', 'badge-error'],
  anyone_with_link: ['Link', 'badge-warning'],
  external_user: ['External person', 'badge-info'],
  external_domain: ['External domain', 'badge-info'],
};

// esc() leaves quotes alone, which is wrong inside an attribute value.
function dxAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

function dxEl(id) { return document.getElementById(id); }

function dxSafeUrl(u) { return /^https:\/\//i.test(u || '') ? u : ''; }

function dxWhen(iso) { return iso ? new Date(iso).toLocaleString() : '—'; }

async function onDriveExposureShown() {
  dxLoadSettings();
  dxLoadSchedule();
  await dxRefreshScans();
}

// ── Scan control ─────────────────────────────────────────────────────────────

async function startDriveScan() {
  const my = dxEl('dx-my').checked, shared = dxEl('dx-shared').checked;
  if (!my && !shared) { notify('Pick My Drive, Shared Drives, or both.', 'warning'); return; }
  try {
    const r = await api('POST', '/gws/drive/scan/start', { includeMyDrive: my, includeSharedDrives: shared });
    DX.scanId = r.scanId;
    notify('Scan queued. It starts within a minute.', 'success');
    dxStartPolling();
  } catch (e) {
    notify(e.message === 'scan_in_progress' ? 'A scan is already running.' : e.message, 'error');
    dxRefreshScans();
  }
}

async function cancelDriveScan() {
  if (!DX.scan) return;
  try {
    await api('POST', '/gws/drive/scan/cancel', { id: DX.scan.id });
    notify('Scan cancelled.', 'success');
  } catch (e) { notify(e.message, 'error'); }
  dxPollOnce();
}

function dxStartPolling() {
  dxStopPolling();
  dxPollOnce();
  DX.poll = setInterval(dxPollOnce, 4000);
}

function dxStopPolling() { if (DX.poll) { clearInterval(DX.poll); DX.poll = null; } }

async function dxPollOnce() {
  // leaving the page must not leave a timer hitting the API
  if (dxEl('section-drive-exposure').classList.contains('hidden')) { dxStopPolling(); return; }
  if (!DX.scanId) return;
  try {
    const s = await api('GET', '/gws/drive/scan/status?id=' + encodeURIComponent(DX.scanId));
    const wasActive = DX.scan && (DX.scan.status === 'queued' || DX.scan.status === 'running');
    DX.scan = s;
    dxRenderStatus();
    const active = s.status === 'queued' || s.status === 'running';
    if (!active) {
      dxStopPolling();
      if (wasActive || !DX.loaded) dxLoadReport();
    }
  } catch (e) { dxStopPolling(); }
}

async function dxRefreshScans() {
  try {
    const r = await api('GET', '/gws/drive/scans');
    const list = r.scans || [];
    if (!list.length) {
      DX.scan = null; DX.scanId = '';
      dxRenderStatus();
      dxEl('dx-empty').classList.remove('hidden');
      dxEl('dx-report').classList.add('hidden');
      dxEl('dx-cards').innerHTML = '';
      return;
    }
    dxEl('dx-empty').classList.add('hidden');
    const running = list.find(s => s.status === 'queued' || s.status === 'running');
    const latest = running || list[0];
    DX.scanId = latest.id;
    DX.scan = latest;
    dxRenderStatus();
    if (running) dxStartPolling();
    else dxLoadReport();
  } catch (e) { notify(e.message, 'error'); }
}

function dxRenderStatus() {
  const s = DX.scan;
  const box = dxEl('dx-status'), bar = dxEl('dx-progress');
  const active = s && (s.status === 'queued' || s.status === 'running');
  dxEl('dx-scan-btn').disabled = !!active;
  dxEl('dx-cancel-btn').classList.toggle('hidden', !active);
  bar.classList.toggle('hidden', !active);
  box.className = 'dx-status' + (s ? ' is-' + (active ? 'running' : s.status) : '');
  if (!s) { box.textContent = ''; return; }
  if (active) {
    bar.value = s.pct;
    const bits = [s.status === 'queued' ? 'Queued, starts within a minute' : 'Scanning… ' + s.pct + '%',
      s.filesSeen.toLocaleString() + ' files checked', s.exposedFiles.toLocaleString() + ' exposed'];
    if (s.rateLimited) bits.push('throttled by Google ' + s.rateLimited + '×');
    box.textContent = bits.join(' · ');
  } else {
    const label = { done: 'Last scan', failed: 'Scan failed', cancelled: 'Scan cancelled' }[s.status] || s.status;
    box.textContent = label + ': ' + dxWhen(s.finishedAt || s.startedAt) + ', ' +
      s.filesSeen.toLocaleString() + ' files, ' + s.exposedFiles.toLocaleString() + ' exposed' +
      (s.lastError && s.status === 'failed' ? ' — ' + s.lastError : '');
  }
  // delegation problem: show exactly what to add
  const al = dxEl('dx-scope-alert');
  if (s.needsScope && s.status === 'failed') {
    al.classList.remove('hidden');
    al.innerHTML = '<div><div class="font-semibold">The Drive scope is not authorised.</div>' +
      '<div class="text-xs mt-1">In the Admin console go to Security → API controls → Domain-wide delegation, edit this service account\'s client ID and add this scope:</div>' +
      s.needsScope.split(',').map(x => '<code class="text-xs break-all block mt-1">' + esc(x) + '</code>').join('') +
      '<button class="btn btn-xs mt-2" data-v="' + dxAttr(s.needsScope) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy scope</button></div>';
  } else al.classList.add('hidden');
}

// ── Report ───────────────────────────────────────────────────────────────────

async function dxLoadReport() {
  if (!DX.scanId) return;
  DX.loaded = true;
  const q = '?scanId=' + encodeURIComponent(DX.scanId);
  try {
    const [sum, us, dr, dm] = await Promise.all([
      api('GET', '/gws/drive/exposure/summary' + q),
      api('GET', '/gws/drive/exposure/users' + q),
      api('GET', '/gws/drive/exposure/drives' + q),
      api('GET', '/gws/drive/exposure/domains' + q + '&limit=20'),
    ]);
    DX.rows.users = us.users || [];
    DX.rows.drives = dr.drives || [];
    DX.rows.domains = dm.domains || [];
    dxRenderCards(sum);
    dxRenderNew(sum);
    dxRenderFailed();
    dxEl('dx-report').classList.remove('hidden');
    dxTab(DX.tab);
    DX.page = 1;
    dxLoadFiles();
  } catch (e) { notify(e.message, 'error'); }
}

function dxRenderCards(s) {
  const card = (label, n, tone) =>
    '<div class="dx-card dx-tone-' + tone + (n > 0 ? '' : ' is-zero') + '">' +
    '<div class="dx-label"><span class="dx-dot"></span>' + esc(label) + '</div>' +
    '<div class="dx-value">' + Number(n || 0).toLocaleString() + '</div></div>';
  dxEl('dx-cards').innerHTML =
    card('Public on the web', s.public, 'error') +
    card('Anyone with the link', s.anyoneWithLink, 'warning') +
    card('Shared with external people', s.externalPeople, 'info') +
    card('External domains', s.externalDomains, 'info') +
    card('Shared Drives with external members', s.drivesWithExternalMembers, 'warning');
}

function dxRenderFailed() {
  const box = dxEl('dx-failed');
  const f = (DX.scan && DX.scan.failed) || [];
  // status poll only carries failedCount on the list; fetch the full record once
  if (DX.scan && DX.scan.failedCount && !DX.scan.failed) {
    api('GET', '/gws/drive/scan/status?id=' + encodeURIComponent(DX.scanId)).then(s => { DX.scan = s; dxRenderFailed(); });
    return;
  }
  if (!f.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  box.innerHTML = '<details class="text-xs bg-base-100 border border-base-300 rounded-xl p-2"><summary class="cursor-pointer">' +
    f.length + ' target' + (f.length === 1 ? '' : 's') + ' could not be scanned</summary><ul class="mt-1 font-mono">' +
    f.map(x => '<li>' + esc(x.kind) + ' ' + esc(x.name || x.target) + ': ' + esc(x.error) + '</li>').join('') +
    '</ul></details>';
}

function dxTab(name) {
  DX.tab = name;
  ['users', 'drives', 'domains', 'history'].forEach(t => dxEl('dx-tab-' + t).classList.toggle('tab-active', t === name));
  if (name === 'history') { dxLoadHistory(); return; }
  const th = dxEl('dx-thead'), tb = dxEl('dx-tbody');
  const sortable = (key, label, tab) => '<th class="cursor-pointer select-none" onclick="dxSort(\'' + tab + '\',\'' + key + '\')">' + label + '</th>';
  if (name === 'users') {
    th.innerHTML = '<tr>' + sortable('owner', 'User', 'users') + sortable('public', 'Public', 'users') + sortable('anyoneWithLink', 'Link', 'users') +
      sortable('externalPeople', 'External people', 'users') + sortable('total', 'Total', 'users') + '</tr>';
    const rows = dxSorted('users');
    tb.innerHTML = rows.length ? rows.map(r =>
      '<tr class="hover cursor-pointer" onclick="dxPickOwner(this.dataset.v)" data-v="' + dxAttr(r.owner) + '"><td>' + esc(r.owner) + '</td><td>' + r.public + '</td><td>' + r.anyoneWithLink +
      '</td><td>' + r.externalPeople + '</td><td class="font-semibold">' + r.total + '</td></tr>').join('')
      : '<tr><td colspan="5" class="opacity-50 text-center py-4">No exposed files found.</td></tr>';
  } else if (name === 'drives') {
    th.innerHTML = '<tr>' + sortable('driveName', 'Shared Drive', 'drives') + sortable('public', 'Public', 'drives') + sortable('anyoneWithLink', 'Link', 'drives') +
      sortable('externalPeople', 'External people', 'drives') + '<th>External members</th>' + sortable('total', 'Total', 'drives') + '</tr>';
    const rows = dxSorted('drives');
    tb.innerHTML = rows.length ? rows.map(r =>
      '<tr class="hover cursor-pointer" onclick="dxPickDrive(this.dataset.v)" data-v="' + dxAttr(r.driveId) + '"><td>' + esc(r.driveName) +
      (r.skipped ? ' <span class="badge badge-warning badge-xs" title="Files in this drive were not scanned">skipped: ' + esc(r.skipped) + '</span>' : '') +
      '</td><td>' + r.public + '</td><td>' + r.anyoneWithLink + '</td><td>' + r.externalPeople + '</td><td class="max-w-xs truncate" title="' +
      dxAttr(r.externalMembers.join(', ')) + '">' + (r.externalMembers.length ? esc(r.externalMembers.join(', ')) : '—') +
      '</td><td class="font-semibold">' + r.total + '</td></tr>').join('')
      : '<tr><td colspan="6" class="opacity-50 text-center py-4">No Shared Drives with exposure.</td></tr>';
  } else {
    th.innerHTML = '<tr><th>External domain</th><th>Files</th></tr>';
    tb.innerHTML = DX.rows.domains.length ? DX.rows.domains.map(r =>
      '<tr class="hover cursor-pointer" onclick="dxPickDomain(this.dataset.v)" data-v="' + dxAttr(r.domain) + '"><td>' + esc(r.domain) + '</td><td>' + r.files + '</td></tr>').join('')
      : '<tr><td colspan="2" class="opacity-50 text-center py-4">No external domains.</td></tr>';
  }
}

function dxSorted(tab) {
  const [key, dir] = DX.sort[tab];
  return DX.rows[tab].slice().sort((a, b) => {
    const x = a[key], y = b[key];
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
  });
}

function dxSort(tab, key) {
  const cur = DX.sort[tab];
  DX.sort[tab] = [key, cur[0] === key ? -cur[1] : (typeof DX.rows[tab][0]?.[key] === 'string' ? 1 : -1)];
  dxTab(tab);
}

// ── Files ────────────────────────────────────────────────────────────────────

function dxPickOwner(o) { DX.filters.owner = o; DX.filters.driveId = ''; dxFilterReload(); }
function dxPickDrive(d) { DX.filters.driveId = d; DX.filters.owner = ''; dxFilterReload(); }
function dxPickDomain(d) { DX.filters.domain = d; dxFilterReload(); }
function dxClearFilter(k) { DX.filters[k] = ''; dxFilterReload(); }

function dxFilter() {
  DX.filters.class = dxEl('dx-class').value;
  DX.filters.q = dxEl('dx-q').value.trim();
  DX.filters.onlyNew = dxEl('dx-only-new').checked;
  dxFilterReload();
}

function dxFilterReload() { DX.page = 1; dxLoadFiles(); dxEl('dx-files-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }

function dxQuery(extra) {
  const f = DX.filters;
  const p = new URLSearchParams({ scanId: DX.scanId });
  if (f.owner) p.set('owner', f.owner);
  if (f.driveId) p.set('driveId', f.driveId);
  if (f.domain) p.set('domain', f.domain);
  if (f.class) p.set('class', f.class);
  if (f.q) p.set('q', f.q);
  if (f.onlyNew) p.set('onlyNew', '1');
  Object.keys(extra || {}).forEach(k => p.set(k, extra[k]));
  return p.toString();
}

async function dxLoadFiles() {
  const body = dxEl('dx-files-body');
  const f = DX.filters;
  const chips = [['owner', f.owner], ['driveId', f.driveId && (DX.rows.drives.find(d => d.driveId === f.driveId) || {}).driveName || f.driveId], ['domain', f.domain]]
    .filter(c => c[1] && DX.filters[c[0]]);
  dxEl('dx-filter-chips').innerHTML = chips.map(c =>
    '<span class="badge badge-outline gap-1">' + esc(c[1]) + ' <a class="cursor-pointer" onclick="dxClearFilter(\'' + c[0] + '\')">✕</a></span>').join('');
  try {
    const r = await api('GET', '/gws/drive/exposure/files?' + dxQuery({ page: DX.page, perPage: DX.perPage }));
    DX.total = r.total;
    body.innerHTML = r.files.length ? r.files.map(dxFileRow).join('') :
      '<tr><td colspan="6" class="opacity-50 text-center py-4">No files match.</td></tr>';
    const pages = Math.max(1, Math.ceil(r.total / r.perPage));
    dxEl('dx-page-info').textContent = r.total.toLocaleString() + ' files · page ' + r.page + ' of ' + pages;
    dxEl('dx-prev').disabled = r.page <= 1;
    dxEl('dx-next').disabled = r.page >= pages;
    DX.pageIds = r.files.filter(x => !x.isMembership && !x.remediated).map(x => x.id);
    dxSelUi();
    const hasFolder = r.files.some(x => x.isFolder);
    dxEl('dx-files-note').textContent = hasFolder
      ? 'Folders are listed too. Fixing a folder\'s sharing does not change files inside it that were shared directly.' : '';
  } catch (e) { body.innerHTML = '<tr><td colspan="6" class="text-error">' + esc(e.message) + '</td></tr>'; }
}

function dxPage(d) { DX.page = Math.max(1, DX.page + d); dxLoadFiles(); }

function dxFileRow(f) {
  const badges = f.classes.map(c => {
    const l = DX_CLASS_LABEL[c] || [c, 'badge-ghost'];
    return '<span class="badge badge-xs ' + l[1] + '">' + esc(l[0]) + '</span>';
  }).join(' ');
  const url = dxSafeUrl(f.webViewLink);
  const name = f.isMembership
    ? '<span class="italic">Shared Drive membership</span>'
    : (f.isFolder ? '📁 ' : '') + (url ? '<a class="link" target="_blank" rel="noopener noreferrer" href="' + dxAttr(url) + '">' + esc(f.name || f.fileId) + '</a>' : esc(f.name || f.fileId));
  const where = f.location === 'shared_drive' ? esc(f.driveName || 'Shared Drive') : esc(f.ownerEmail);
  const ext = f.externalEmails.concat(f.externalDomains.filter(d => !f.externalEmails.some(e => e.endsWith('@' + d))).map(d => '@' + d));
  const pick = f.isMembership ? '<td></td>' :
    '<td><input type="checkbox" class="checkbox checkbox-xs dx-pick" data-id="' + dxAttr(f.id) + '"' +
    (DX.sel.has(f.id) || DX.selAll ? ' checked' : '') + (f.remediated ? ' disabled' : '') + ' onchange="dxToggle(this.dataset.id, this.checked)"></td>';
  return '<tr class="' + (f.remediated ? 'dx-row-fixed' : '') + '">' + pick + '<td class="max-w-xs truncate">' + name + (f.remediated ? ' <span class="badge badge-success badge-xs">fixed</span>' : '') + '</td><td>' + where + '</td><td>' + badges + '</td><td class="max-w-xs truncate" title="' +
    dxAttr(ext.join(', ')) + '">' + esc(ext.slice(0, 3).join(', ')) + (ext.length > 3 ? ' +' + (ext.length - 3) : '') + '</td><td>' +
    (f.modifiedTime ? esc(String(f.modifiedTime).slice(0, 10)) : '—') + '</td></tr>';
}

async function exportDriveCsv() {
  try {
    const r = await fetch('/gws/drive/exposure/export.csv?' + dxQuery(), { headers: { Authorization: 'Bearer ' + window.token } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'drive-exposure.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { notify('Export failed: ' + e.message, 'error'); }
}

// ── Settings ─────────────────────────────────────────────────────────────────

async function dxLoadSettings() {
  try {
    const s = await api('GET', '/gws/drive/settings');
    DX.domains = s.internalDomains.slice();
    DX.detected = s.detected;
    dxEl('dx-retention').value = s.retention;
    dxRenderDomains();
  } catch (e) { /* settings card just stays empty */ }
}

function dxRenderDomains() {
  dxEl('dx-domain-chips').innerHTML = DX.domains.map((d, i) =>
    '<span class="badge badge-outline gap-1">' + esc(d) + ' <a class="cursor-pointer" onclick="dxRemoveDomain(' + i + ')">✕</a></span>').join('');
}

function dxAddDomain() {
  const v = dxEl('dx-domain-input').value.trim().toLowerCase();
  if (!v) return;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(v)) { notify('Not a domain: ' + v, 'warning'); return; }
  if (DX.domains.indexOf(v) === -1) DX.domains.push(v);
  dxEl('dx-domain-input').value = '';
  dxRenderDomains();
}

function dxRemoveDomain(i) { DX.domains.splice(i, 1); dxRenderDomains(); }
function dxResetDomains() { DX.domains = (DX.detected || []).slice(); dxRenderDomains(); }

async function dxSaveSettings() {
  try {
    // an empty list tells the server to fall back to the detected domains
    const detected = (DX.detected || []).slice().sort().join(',');
    const same = DX.domains.slice().sort().join(',') === detected;
    const s = await api('POST', '/gws/drive/settings', {
      internalDomains: same ? [] : DX.domains, retention: parseInt(dxEl('dx-retention').value, 10) || 5 });
    DX.domains = s.internalDomains.slice();
    dxRenderDomains();
    notify('Saved. The next scan uses these domains.', 'success');
  } catch (e) { notify(e.message, 'error'); }
}


// ── Phase 2: fix sharing (preview first, then apply; every change can be undone) ──

function dxToggle(id, on) {
  DX.selAll = false;
  if (on) DX.sel.add(id); else DX.sel.delete(id);
  dxSelUi();
}

function dxTogglePage(on) {
  DX.selAll = false;
  (DX.pageIds || []).forEach(id => on ? DX.sel.add(id) : DX.sel.delete(id));
  document.querySelectorAll('.dx-pick:not(:disabled)').forEach(c => { c.checked = on; });
  dxSelUi();
}

function dxSelectAllMatching() { DX.selAll = true; document.querySelectorAll('.dx-pick:not(:disabled)').forEach(c => { c.checked = true; }); dxSelUi(); }
function dxClearSel() { DX.sel.clear(); DX.selAll = false; document.querySelectorAll('.dx-pick').forEach(c => { c.checked = false; }); dxEl('dx-pick-page').checked = false; dxSelUi(); }

function dxSelCount() { return DX.selAll ? DX.total : DX.sel.size; }

function dxSelUi() {
  const n = dxSelCount();
  dxEl('dx-actionbar').classList.toggle('hidden', n === 0);
  dxEl('dx-sel-count').textContent = n.toLocaleString() + ' selected';
  const link = dxEl('dx-sel-all');
  const pageAll = (DX.pageIds || []).length > 0 && DX.pageIds.every(id => DX.sel.has(id));
  dxEl('dx-pick-page').checked = DX.selAll || pageAll;
  if (pageAll && !DX.selAll && DX.total > (DX.pageIds || []).length) {
    link.classList.remove('hidden'); link.textContent = 'Select all ' + DX.total.toLocaleString() + ' matching';
  } else link.classList.add('hidden');
}

function dxActChange() { dxEl('dx-act-domain').classList.toggle('hidden', dxEl('dx-act').value !== 'remove_external_domain'); }

function dxActionSpec() {
  const [action, linkTo] = dxEl('dx-act').value.split(':');
  const options = {};
  if (action === 'remove_external_domain') {
    options.domain = dxEl('dx-act-domain').value.trim().toLowerCase();
    if (!options.domain) { notify('Enter the domain to remove.', 'warning'); return null; }
  }
  if (action === 'restrict_link') options.linkTo = linkTo;
  return { action, options };
}

const DX_ACTION_LABEL = {
  remove_external_users: 'Remove external people', remove_external_domain: 'Remove a domain',
  restrict_link: 'Restrict link', remove_all_external: 'Remove all external access',
};

function dxTargetBody(extra) {
  const spec = dxActionSpec();
  if (!spec) return null;
  const body = Object.assign({ action: spec.action, options: spec.options }, extra || {});
  if (DX.selAll) body.filter = { scanId: DX.scanId, owner: DX.filters.owner, driveId: DX.filters.driveId, class: DX.filters.class, domain: DX.filters.domain, q: DX.filters.q };
  else body.exposureIds = Array.from(DX.sel);
  return body;
}

function dxOpenDialog(html) { dxEl('dx-dialog-body').innerHTML = html; const d = dxEl('dx-dialog'); if (!d.open) d.showModal(); }
function dxCloseDialog() { const d = dxEl('dx-dialog'); if (d.open) d.close(); }

async function dxPreview() {
  const body = dxTargetBody({ dryRun: true });
  if (!body) return;
  try {
    const r = await api('POST', '/gws/drive/remediate', body);
    if (r.job) { dxJobStarted(r); return; }
    DX.preview = { body, r };
    const files = r.results || [];
    const perms = files.reduce((n, x) => n + (x.removed || 0), 0);
    const changed = files.filter(x => x.status === 'done').length;
    const big = r.files > 25;
    const list = files.slice(0, 50).map(x => '<li><b>' + esc(x.name || x.fileId) + '</b> — ' +
      (x.status === 'done' ? 'remove ' + esc((x.removedWho || []).join(', ') || '—') + (x.added ? ' and add a domain-only link' : '')
        : '<span class="opacity-60">' + esc(x.error || x.status) + '</span>') +
      ((x.skipped || []).length ? ' <span class="badge badge-ghost badge-xs">inherited kept</span>' : '') + '</li>').join('');
    dxOpenDialog(
      '<h3 class="font-bold text-lg">Preview: ' + esc(DX_ACTION_LABEL[body.action]) + '</h3>' +
      '<p class="text-sm mt-1"><b>' + perms + '</b> permission' + (perms === 1 ? '' : 's') + ' on <b>' + changed + '</b> of ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' will be removed. Nothing has been changed yet.</p>' +
      (r.sampled ? '<div class="alert alert-info text-sm mt-2">Preview of the first ' + r.previewed + ' of ' + r.files.toLocaleString() + ' files. Applying runs on all of them in the background, using each file\'s sharing at that moment.</div>' : '') +
      '<p class="text-xs opacity-60 mt-1">Based on each file\'s current sharing. Permissions that come from a Shared Drive or parent folder are kept. Every change can be undone from History.</p>' +
      '<ul class="dx-plan mt-3 max-h-72 overflow-y-auto">' + (list || '<li class="opacity-60">Nothing to change.</li>') + (files.length > 50 ? '<li class="opacity-60">…and ' + (files.length - 50) + ' more</li>' : '') + '</ul>' +
      (big ? '<div class="mt-3"><label class="gws-label">Type <b>' + r.files + '</b> to confirm</label><input id="dx-confirm" type="text" class="input input-bordered input-sm w-40" autocomplete="off"></div>' : '') +
      '<div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="dxCloseDialog()">Cancel</button>' +
      '<button class="btn btn-sm btn-error" ' + (changed === 0 && !r.sampled ? 'disabled' : '') + ' onclick="dxApply()">Apply to ' + r.files.toLocaleString() + ' file' + (r.files === 1 ? '' : 's') + '</button></div>');
  } catch (e) { notify(e.message, 'error'); }
}

async function dxApply() {
  const p = DX.preview;
  if (!p) return;
  const body = Object.assign({}, p.body, { dryRun: false });
  if (p.r.files > 25) {
    const v = (dxEl('dx-confirm') || {}).value;
    if (parseInt(v, 10) !== p.r.files) { notify('Type ' + p.r.files + ' to confirm.', 'warning'); return; }
    body.confirmCount = p.r.files;
  }
  try {
    const r = await api('POST', '/gws/drive/remediate', body);
    if (r.job) { dxJobStarted(r); return; }
    const failed = (r.results || []).filter(x => x.status === 'failed');
    dxOpenDialog(
      '<h3 class="font-bold text-lg">Done</h3>' +
      '<p class="text-sm mt-1">Changed <b>' + r.filesChanged + '</b> file' + (r.filesChanged === 1 ? '' : 's') + ', removed <b>' + r.permissionsRemoved + '</b> permission' + (r.permissionsRemoved === 1 ? '' : 's') + '.</p>' +
      (failed.length ? '<div class="alert alert-warning text-sm mt-2">' + failed.length + ' file(s) failed: ' + esc(failed.map(x => (x.name || x.fileId) + ': ' + x.error).join('; ')) + '</div>' : '') +
      '<div class="modal-action"><button class="btn btn-sm btn-outline" data-v="' + dxAttr(r.batchId) + '" onclick="dxUndoBatch(this.dataset.v)">Undo all</button>' +
      '<button class="btn btn-sm btn-primary" onclick="dxCloseDialog()">Close</button></div>');
    dxClearSel(); dxLoadReport();
  } catch (e) {
    if (e.message && e.message.indexOf('domain-wide delegation') > -1) {
      dxOpenDialog('<h3 class="font-bold text-lg">Write access is not authorised</h3><p class="text-sm mt-2">' + esc(e.message) + '</p>' +
        '<code class="text-xs break-all block mt-2">https://www.googleapis.com/auth/drive</code>' +
        '<div class="modal-action"><button class="btn btn-sm btn-primary" onclick="dxCloseDialog()">Close</button></div>');
    } else notify(e.message, 'error');
  }
}

function dxJobStarted(r) {
  dxClearSel();
  dxOpenDialog('<h3 class="font-bold text-lg">Queued</h3><p class="text-sm mt-1">' + r.files + ' files are being ' + (r.dryRun ? 'previewed' : 'changed') +
    ' in the background. You can leave this page; progress is under History.</p>' +
    '<div class="modal-action"><button class="btn btn-sm btn-primary" onclick="dxCloseDialog();dxTab(\'history\')">Open History</button></div>');
  DX.jobId = r.jobId;
}

async function dxUndoBatch(batchId) {
  if (!confirm('Put back everything this batch removed?')) return;
  try {
    let left = 1, undone = 0;
    while (left > 0) {
      const r = await api('POST', '/gws/drive/remediations/undo', { batchId });
      undone += r.undone; left = r.remaining;
      if (!r.results.length) break;
    }
    notify('Restored ' + undone + ' file(s).', 'success');
    dxCloseDialog(); dxLoadReport(); if (DX.tab === 'history') dxLoadHistory();
  } catch (e) { notify(e.message, 'error'); }
}

async function dxUndoRow(id) {
  try {
    const r = await api('POST', '/gws/drive/remediations/undo', { ids: [id] });
    const x = r.results[0];
    notify(x.status === 'undone' ? 'Restored.' : (x.error || x.note || x.status), x.status === 'undone' ? 'success' : 'warning');
    dxLoadHistory(); dxLoadReport();
  } catch (e) { notify(e.message, 'error'); }
}

DX.histBatch = '';
DX.hideDry = true;

async function dxLoadHistory() {
  const th = dxEl('dx-thead'), tb = dxEl('dx-tbody');
  th.innerHTML = '<tr><th>When</th><th>File</th><th>Action</th><th>Removed</th><th>Status</th><th></th></tr>';
  tb.innerHTML = '<tr><td colspan="6" class="opacity-50 py-4 text-center">Loading…</td></tr>';
  try {
    let jobNote = '';
    if (DX.jobId) {
      const j = await api('GET', '/gws/drive/scan/status?id=' + encodeURIComponent(DX.jobId));
      if (j.status === 'queued' || j.status === 'running') {
        jobNote = '<tr><td colspan="6"><div class="text-xs">Background job: ' + j.done + ' of ' + j.total + ' files (' + j.pct + '%)</div><progress class="progress progress-primary w-full mt-1" value="' + j.pct + '" max="100"></progress></td></tr>';
        clearTimeout(DX.histTimer); DX.histTimer = setTimeout(() => { if (DX.tab === 'history') dxLoadHistory(); }, 5000);
      } else if (j.status === 'failed') {
        jobNote = '<tr><td colspan="6" class="text-error text-xs">Background job failed: ' + esc(j.lastError) + '</td></tr>';
      }
    }
    const q = new URLSearchParams({ perPage: 50 });
    if (DX.histBatch) q.set('batchId', DX.histBatch);
    if (DX.hideDry) q.set('hideDryRun', '1');
    const r = await api('GET', '/gws/drive/remediations?' + q);
    const badge = x => '<span class="badge badge-xs ' + ({ done: 'badge-success', undone: 'badge-ghost', failed: 'badge-error', undo_failed: 'badge-error', skipped: 'badge-ghost' }[x.status] || 'badge-ghost') + '">' + esc(x.status.replace('_', ' ')) + (x.dryRun ? ' (preview)' : '') + '</span>';
    const rows = r.remediations.map(x =>
      '<tr><td class="whitespace-nowrap text-xs">' + esc(x.createdAt ? new Date(x.createdAt.replace(' ', 'T')).toLocaleString() : '') + '</td>' +
      '<td class="max-w-xs truncate" title="' + dxAttr(x.fileName) + '">' + esc(x.fileName || x.fileId) + '</td>' +
      '<td>' + esc(DX_ACTION_LABEL[x.action] || x.action) + '</td>' +
      '<td class="max-w-xs truncate" title="' + dxAttr(x.removedWho.join(', ')) + '">' + (x.removed ? esc(x.removedWho.slice(0, 2).join(', ')) + (x.removed > 2 ? ' +' + (x.removed - 2) : '') : '—') + '</td>' +
      '<td>' + badge(x) + (x.error ? ' <span class="text-xs opacity-60" title="' + dxAttr(x.error) + '">ⓘ</span>' : '') + '</td>' +
      '<td class="text-right whitespace-nowrap">' + (x.canUndo ? '<button class="btn btn-xs btn-outline" data-v="' + dxAttr(x.id) + '" onclick="dxUndoRow(this.dataset.v)">Undo</button> ' : '') +
      '<a class="link text-xs" data-v="' + dxAttr(x.batchId) + '" onclick="DX.histBatch=this.dataset.v;dxLoadHistory()">batch</a></td></tr>').join('');
    const bar = '<tr><td colspan="6"><div class="flex flex-wrap items-center gap-3 text-xs">' +
      '<label class="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" class="checkbox checkbox-xs" ' + (DX.hideDry ? 'checked' : '') + ' onchange="DX.hideDry=this.checked;dxLoadHistory()"> Hide previews</label>' +
      (DX.histBatch ? '<span class="badge badge-outline gap-1">batch ' + esc(DX.histBatch) + ' <a class="cursor-pointer" onclick="DX.histBatch=\'\';dxLoadHistory()">✕</a></span> <button class="btn btn-xs btn-outline" data-v="' + dxAttr(DX.histBatch) + '" onclick="dxUndoBatch(this.dataset.v)">Undo whole batch</button>' : '') +
      '<span class="opacity-60 ml-auto">' + r.total + ' change' + (r.total === 1 ? '' : 's') + '</span></div></td></tr>';
    tb.innerHTML = bar + jobNote + (rows || '<tr><td colspan="6" class="opacity-50 text-center py-4">No changes yet.</td></tr>');
  } catch (e) { tb.innerHTML = '<tr><td colspan="6" class="text-error">' + esc(e.message) + '</td></tr>'; }
}


// ── Phase 3: newly exposed + scheduled scans ─────────────────────────────────

function dxRenderNew(sum) {
  const box = dxEl('dx-new-note'), n = sum.newSincePrevious;
  if (!n) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const total = n.files + n.members;
  box.classList.toggle('is-clear', total === 0);
  box.innerHTML = total === 0
    ? 'Nothing newly shared since the previous scan.'
    : '<b>' + n.files.toLocaleString() + '</b> file' + (n.files === 1 ? '' : 's') + (n.members ? ' and <b>' + n.members + '</b> Shared Drive member' + (n.members === 1 ? '' : 's') : '') +
      ' newly shared outside since the previous scan. <a class="link" onclick="dxShowNew()">Show them</a>';
}

function dxShowNew() { dxEl('dx-only-new').checked = true; dxFilter(); }

const DX_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

async function dxLoadSchedule() {
  try {
    const s = await api('GET', '/gws/drive/schedule');
    DX.sched = s;
    dxEl('dx-sch-on').checked = s.enabled;
    dxEl('dx-sch-freq').value = s.freq;
    dxEl('dx-sch-time').value = s.time;
    dxEl('dx-sch-dom').value = s.dayOfMonth;
    dxEl('dx-sch-my').checked = s.includeMyDrive;
    dxEl('dx-sch-shared').checked = s.includeSharedDrives;
    dxEl('dx-sch-days').innerHTML = DX_DAYS.map((d, i) =>
      '<label class="gws-daychip"><input type="checkbox" class="dx-sch-day" value="' + i + '"' + (s.weekdays.map(Number).indexOf(i) > -1 ? ' checked' : '') + '>' + d + '</label>').join('');
    dxSchedFreq();
    const bits = [];
    if (s.enabled && s.nextRunAt) bits.push('Next scan ' + new Date(s.nextRunAt).toLocaleString());
    if (s.lastRunAt) bits.push('Last run ' + new Date(s.lastRunAt).toLocaleString() + ' (' + s.lastStatus + (s.lastError ? ': ' + s.lastError : '') + ')');
    if (s.lastStatus === 'done') bits.push(s.lastNewlyExposed < 0 ? 'first scan, nothing to compare yet' : s.lastNewlyExposed + ' newly exposed');
    dxEl('dx-sch-status').textContent = bits.join(' · ');
  } catch (e) { /* card stays at its defaults */ }
}

function dxSchedFreq() {
  const f = dxEl('dx-sch-freq').value;
  dxEl('dx-sch-days').classList.toggle('hidden', f !== 'weekly');
  dxEl('dx-sch-dom').classList.toggle('hidden', f !== 'monthly');
}

async function dxSchedSave(runNow) {
  try {
    const body = {
      enabled: dxEl('dx-sch-on').checked,
      freq: dxEl('dx-sch-freq').value,
      time: dxEl('dx-sch-time').value || '07:00',
      weekdays: Array.from(document.querySelectorAll('.dx-sch-day:checked')).map(c => parseInt(c.value, 10)),
      dayOfMonth: parseInt(dxEl('dx-sch-dom').value, 10) || 1,
      includeMyDrive: dxEl('dx-sch-my').checked,
      includeSharedDrives: dxEl('dx-sch-shared').checked,
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
      runNow: !!runNow,
    };
    await api('POST', '/gws/drive/schedule', body);
    notify(runNow ? 'Saved. The scan starts within a minute.' : 'Schedule saved.', 'success');
    await dxLoadSchedule();
    if (runNow) { dxRefreshScans(); }
  } catch (e) { notify(e.message, 'error'); }
}
