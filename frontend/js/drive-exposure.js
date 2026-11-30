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
  filters: { owner: '', driveId: '', domain: '', class: '', q: '' },
  page: 1,
  perPage: 25,
  total: 0,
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
    dxRenderFailed();
    dxEl('dx-report').classList.remove('hidden');
    dxTab(DX.tab);
    DX.page = 1;
    dxLoadFiles();
  } catch (e) { notify(e.message, 'error'); }
}

function dxRenderCards(s) {
  const card = (label, n, tone) =>
    '<div class="stat bg-base-100 border border-base-300 rounded-xl shadow-sm p-3 overflow-hidden min-w-0">' +
    '<div class="stat-title text-xs whitespace-normal leading-tight">' + esc(label) + '</div>' +
    '<div class="stat-value text-2xl ' + (n > 0 ? tone : '') + '">' + Number(n || 0).toLocaleString() + '</div></div>';
  dxEl('dx-cards').innerHTML =
    card('Public on the web', s.public, 'text-error') +
    card('Anyone with the link', s.anyoneWithLink, 'text-warning') +
    card('Shared with external people', s.externalPeople, 'text-info') +
    card('External domains', s.externalDomains, 'text-info') +
    card('Shared Drives with external members', s.drivesWithExternalMembers, 'text-warning');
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
  ['users', 'drives', 'domains'].forEach(t => dxEl('dx-tab-' + t).classList.toggle('tab-active', t === name));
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
      '<tr><td colspan="5" class="opacity-50 text-center py-4">No files match.</td></tr>';
    const pages = Math.max(1, Math.ceil(r.total / r.perPage));
    dxEl('dx-page-info').textContent = r.total.toLocaleString() + ' files · page ' + r.page + ' of ' + pages;
    dxEl('dx-prev').disabled = r.page <= 1;
    dxEl('dx-next').disabled = r.page >= pages;
    const hasFolder = r.files.some(x => x.isFolder);
    dxEl('dx-files-note').textContent = hasFolder
      ? 'Folders are listed too. Fixing a folder\'s sharing does not change files inside it that were shared directly.' : '';
  } catch (e) { body.innerHTML = '<tr><td colspan="5" class="text-error">' + esc(e.message) + '</td></tr>'; }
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
  return '<tr><td class="max-w-xs truncate">' + name + '</td><td>' + where + '</td><td>' + badges + '</td><td class="max-w-xs truncate" title="' +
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
