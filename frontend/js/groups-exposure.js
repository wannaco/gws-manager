// ── Groups exposure (admin only) ─────────────────────────────────────────────
//
// Reads /gws/groups/*. Everything that comes back from the API is untrusted
// text (group names and e-mail addresses are user input), so it goes through
// esc() before it touches innerHTML, same rule as drive-exposure.js.

const GX = {
  scanId: '',
  scan: null,
  tab: 'groups',
  poll: null,
  filters: { class: '', hiddenFromGal: false, orphaned: false, q: '' },
  page: 1,
  perPage: 25,
  total: 0,
  rows: { domains: [] },
  loaded: false,
};

const GX_CLASS_LABEL = {
  shadow: ['Shadow group', 'badge-error'],
  public_joinable: ['Anyone can join', 'badge-warning'],
  public_content: ['Anyone can view', 'badge-error'],
  publicly_discoverable: ['Publicly discoverable', 'badge-warning'],
  public_postable: ['Anyone can post', 'badge-warning'],
  external_members_present: ['External members', 'badge-info'],
};

function gxEl(id) { return document.getElementById(id); }
function gxAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function gxWhen(iso) { return iso ? new Date(iso).toLocaleString() : '—'; }

async function onGroupsExposureShown() {
  await gxRefreshScans();
}

// ── Scan control ─────────────────────────────────────────────────────────────

async function startGroupsScan() {
  try {
    const r = await api('POST', '/gws/groups/scan/start', {});
    GX.scanId = r.scanId;
    notify('Scan queued. It starts within a minute.', 'success');
    gxStartPolling();
  } catch (e) {
    notify(e.message === 'scan_in_progress' ? 'A scan is already running.' : e.message, 'error');
    gxRefreshScans();
  }
}

async function cancelGroupsScan() {
  if (!GX.scan) return;
  try {
    await api('POST', '/gws/groups/scan/cancel', { id: GX.scan.id });
    notify('Scan cancelled.', 'success');
  } catch (e) { notify(e.message, 'error'); }
  gxPollOnce();
}

function gxStartPolling() {
  gxStopPolling();
  gxPollOnce();
  GX.poll = setInterval(gxPollOnce, 4000);
}

function gxStopPolling() { if (GX.poll) { clearInterval(GX.poll); GX.poll = null; } }

async function gxPollOnce() {
  // leaving the page must not leave a timer hitting the API
  if (gxEl('section-groups-exposure').classList.contains('hidden')) { gxStopPolling(); return; }
  if (!GX.scanId) return;
  try {
    const s = await api('GET', '/gws/groups/scan/status?id=' + encodeURIComponent(GX.scanId));
    const wasActive = GX.scan && (GX.scan.status === 'queued' || GX.scan.status === 'running');
    GX.scan = s;
    gxRenderStatus();
    const active = s.status === 'queued' || s.status === 'running';
    if (!active) {
      gxStopPolling();
      if (wasActive || !GX.loaded) gxLoadReport();
    }
  } catch (e) { gxStopPolling(); }
}

async function gxRefreshScans() {
  try {
    const r = await api('GET', '/gws/groups/scans');
    const list = r.scans || [];
    if (!list.length) {
      GX.scan = null; GX.scanId = '';
      gxRenderStatus();
      gxEl('gx-empty').classList.remove('hidden');
      gxEl('gx-report').classList.add('hidden');
      gxEl('gx-cards').innerHTML = '';
      return;
    }
    gxEl('gx-empty').classList.add('hidden');
    const running = list.find(s => s.status === 'queued' || s.status === 'running');
    const latest = running || list[0];
    GX.scanId = latest.id;
    // list entries are the slim (full=false) view; fetch the full one so
    // GX.scan.failed is populated for gxRenderFailed() without a second trip.
    GX.scan = await api('GET', '/gws/groups/scan/status?id=' + encodeURIComponent(GX.scanId));
    gxRenderStatus();
    if (running) gxStartPolling();
    else gxLoadReport();
  } catch (e) { notify(e.message, 'error'); }
}

function gxRenderStatus() {
  const s = GX.scan;
  const box = gxEl('gx-status'), bar = gxEl('gx-progress');
  const active = s && (s.status === 'queued' || s.status === 'running');
  gxEl('gx-scan-btn').disabled = !!active;
  gxEl('gx-cancel-btn').classList.toggle('hidden', !active);
  bar.classList.toggle('hidden', !active);
  box.className = 'dx-status' + (s ? ' is-' + (active ? 'running' : s.status) : '');
  if (!s) { box.textContent = ''; return; }
  if (active) {
    bar.value = s.pct;
    const bits = [s.status === 'queued' ? 'Queued, starts within a minute' : 'Scanning… ' + s.pct + '%',
      s.groupsSeen.toLocaleString() + ' groups checked', s.exposedGroups.toLocaleString() + ' exposed'];
    if (s.rateLimited) bits.push('throttled by Google ' + s.rateLimited + '×');
    box.textContent = bits.join(' · ');
  } else {
    const label = { done: 'Last scan', failed: 'Scan failed', cancelled: 'Scan cancelled' }[s.status] || s.status;
    box.textContent = label + ': ' + gxWhen(s.finishedAt || s.startedAt) + ', ' +
      s.groupsSeen.toLocaleString() + ' groups, ' + s.exposedGroups.toLocaleString() + ' exposed' +
      (s.lastError && s.status === 'failed' ? ' — ' + s.lastError : '');
  }
  const al = gxEl('gx-scope-alert');
  if (s.needsScope && s.status === 'failed') {
    al.classList.remove('hidden');
    al.innerHTML = '<div><div class="font-semibold">The Groups scope is not authorised.</div>' +
      '<div class="text-xs mt-1">In the Admin console go to Security → API controls → Domain-wide delegation, edit this service account\'s client ID and add these scopes:</div>' +
      s.needsScope.split(',').map(x => '<code class="text-xs break-all block mt-1">' + esc(x) + '</code>').join('') +
      '<button class="btn btn-xs mt-2" data-v="' + gxAttr(s.needsScope) + '" onclick="navigator.clipboard.writeText(this.dataset.v).then(()=>notify(\'Copied\',\'success\'))">Copy scopes</button></div>';
  } else al.classList.add('hidden');
}

// ── Report ───────────────────────────────────────────────────────────────────

async function gxLoadReport() {
  if (!GX.scanId) return;
  GX.loaded = true;
  const q = '?scanId=' + encodeURIComponent(GX.scanId);
  try {
    const [sum, dm] = await Promise.all([
      api('GET', '/gws/groups/exposure/summary' + q),
      api('GET', '/gws/groups/exposure/domains' + q + '&limit=20'),
    ]);
    GX.rows.domains = dm.domains || [];
    gxRenderCards(sum);
    gxRenderFailed();
    gxEl('gx-report').classList.remove('hidden');
    gxTab(GX.tab);
    GX.page = 1;
    gxLoadGroups();
  } catch (e) { notify(e.message, 'error'); }
}

function gxRenderCards(s) {
  const card = (label, n, tone) =>
    '<div class="dx-card dx-tone-' + tone + (n > 0 ? '' : ' is-zero') + '">' +
    '<div class="dx-label"><span class="dx-dot"></span>' + esc(label) + '</div>' +
    '<div class="dx-value">' + Number(n || 0).toLocaleString() + '</div></div>';
  gxEl('gx-cards').innerHTML =
    card('Shadow groups', s.shadowGroups, 'error') +
    card('Anyone can join', s.publicJoinable, 'warning') +
    card('Anyone can view', s.publicContent, 'error') +
    card('External members present', s.externalMembersPresent, 'info') +
    card('Hidden from the directory', s.hiddenFromGal, 'warning') +
    card('No owner', s.orphaned, 'info');
}

function gxRenderFailed() {
  const box = gxEl('gx-failed');
  const f = (GX.scan && GX.scan.failed) || [];
  if (!f.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  box.innerHTML = '<details class="text-xs bg-base-100 border border-base-300 rounded-xl p-2"><summary class="cursor-pointer">' +
    f.length + ' group' + (f.length === 1 ? '' : 's') + ' could not be scanned</summary><ul class="mt-1 font-mono">' +
    f.map(x => '<li>' + esc(x.target) + ': ' + esc(x.error) + '</li>').join('') +
    '</ul></details>';
}

function gxTab(name) {
  GX.tab = name;
  ['groups', 'domains'].forEach(t => gxEl('gx-tab-' + t).classList.toggle('tab-active', t === name));
  const th = gxEl('gx-thead'), tb = gxEl('gx-tbody');
  if (name === 'domains') {
    th.innerHTML = '<tr><th>External domain</th><th>Groups</th></tr>';
    tb.innerHTML = GX.rows.domains.length ? GX.rows.domains.map(r =>
      '<tr class="hover cursor-pointer" onclick="gxPickDomain(this.dataset.v)" data-v="' + gxAttr(r.domain) + '"><td>' + esc(r.domain) + '</td><td>' + r.groups + '</td></tr>').join('')
      : '<tr><td colspan="2" class="opacity-50 text-center py-4">No external domains.</td></tr>';
  } else {
    th.innerHTML = '<tr><th>Metric</th><th>Count</th></tr>';
    tb.innerHTML = '<tr><td colspan="2" class="opacity-50 text-center py-3 text-xs">See the cards above, or the Flagged groups table below.</td></tr>';
  }
}

// ── Groups table ─────────────────────────────────────────────────────────────

function gxPickDomain(d) { GX.filters.domain = d; gxTab('groups'); gxFilterReload(); }
function gxClearFilter(k) { GX.filters[k] = ''; gxFilterReload(); }

function gxFilter() {
  GX.filters.class = gxEl('gx-class').value;
  GX.filters.hiddenFromGal = gxEl('gx-hidden').checked;
  GX.filters.orphaned = gxEl('gx-orphaned').checked;
  GX.filters.q = gxEl('gx-q').value.trim();
  gxFilterReload();
}

function gxFilterReload() { GX.page = 1; gxLoadGroups(); gxEl('gx-groups-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }

function gxQuery(extra) {
  const f = GX.filters;
  const p = new URLSearchParams({ scanId: GX.scanId });
  if (f.class) p.set('class', f.class);
  if (f.domain) p.set('domain', f.domain);
  if (f.hiddenFromGal) p.set('hiddenFromGal', '1');
  if (f.orphaned) p.set('orphaned', '1');
  if (f.q) p.set('q', f.q);
  Object.keys(extra || {}).forEach(k => p.set(k, extra[k]));
  return p.toString();
}

async function gxLoadGroups() {
  const body = gxEl('gx-groups-body');
  const f = GX.filters;
  const chips = [['domain', f.domain]].filter(c => c[1]);
  gxEl('gx-filter-chips').innerHTML = chips.map(c =>
    '<span class="badge badge-outline gap-1">' + esc(c[1]) + ' <a class="cursor-pointer" onclick="gxClearFilter(\'' + c[0] + '\')">✕</a></span>').join('');
  try {
    const r = await api('GET', '/gws/groups/exposure/groups?' + gxQuery({ page: GX.page, perPage: GX.perPage }));
    GX.total = r.total;
    body.innerHTML = r.groups.length ? r.groups.map(gxGroupRow).join('') :
      '<tr><td colspan="5" class="opacity-50 text-center py-4">No groups match.</td></tr>';
    const pages = Math.max(1, Math.ceil(r.total / r.perPage));
    gxEl('gx-page-info').textContent = r.total.toLocaleString() + ' groups · page ' + r.page + ' of ' + pages;
    gxEl('gx-prev').disabled = r.page <= 1;
    gxEl('gx-next').disabled = r.page >= pages;
  } catch (e) { body.innerHTML = '<tr><td colspan="5" class="text-error">' + esc(e.message) + '</td></tr>'; }
}

function gxPage(d) { GX.page = Math.max(1, GX.page + d); gxLoadGroups(); }

function gxGroupRow(r) {
  const badges = (r.isShadowGroup ? ['shadow'] : []).concat(r.classes).map(c => {
    const l = GX_CLASS_LABEL[c] || [c, 'badge-ghost'];
    return '<span class="badge badge-xs ' + l[1] + '">' + esc(l[0]) + '</span>';
  }).join(' ') +
    (r.hiddenFromGal ? ' <span class="badge badge-xs badge-ghost">hidden from GAL</span>' : '') +
    (r.externalMembersAllowed && !r.hasExternalMembers ? ' <span class="badge badge-xs badge-ghost">externals allowed</span>' : '') +
    (r.orphaned ? ' <span class="badge badge-xs badge-ghost">no owner</span>' : '');
  const ext = r.externalMembers.map(m => m.email);
  return '<tr><td class="max-w-xs truncate">' + esc(r.groupName || r.groupEmail) +
    '<div class="text-xs opacity-60">' + esc(r.groupEmail) + '</div></td><td>' + badges + '</td><td>' + r.memberCount +
    '</td><td class="max-w-xs truncate" title="' + gxAttr(r.owners.join(', ')) + '">' + (r.owners.length ? esc(r.owners.join(', ')) : '—') +
    '</td><td class="max-w-xs truncate" title="' + gxAttr(ext.join(', ')) + '">' +
    (ext.length ? esc(ext.slice(0, 3).join(', ')) + (ext.length > 3 ? ' +' + (ext.length - 3) : '') : '—') + '</td></tr>';
}

async function exportGroupsCsv() {
  try {
    const r = await fetch('/gws/groups/exposure/export.csv?' + gxQuery(), { headers: { Authorization: 'Bearer ' + window.token } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'groups-exposure.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { notify('Export failed: ' + e.message, 'error'); }
}
