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
  byId: {},          // current page's rows, for the Fix dialog
  pageIds: [],
  sel: new Set(),
  selAll: false,
  preview: null,
  jobId: '',
  histBatch: '',
  hideDry: true,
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
  ['groups', 'domains', 'history'].forEach(t => gxEl('gx-tab-' + t).classList.toggle('tab-active', t === name));
  const th = gxEl('gx-thead'), tb = gxEl('gx-tbody');
  if (name === 'history') { gxLoadHistory(); return; }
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

function gxFilterReload() { GX.page = 1; gxClearSel(); gxLoadGroups(); gxEl('gx-groups-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }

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
    GX.byId = {};
    r.groups.forEach(g => { GX.byId[g.id] = g; });
    GX.pageIds = r.groups.filter(g => !g.remediated).map(g => g.id);
    body.innerHTML = r.groups.length ? r.groups.map(gxGroupRow).join('') :
      '<tr><td colspan="7" class="opacity-50 text-center py-4">No groups match.</td></tr>';
    gxSelUi();
    const pages = Math.max(1, Math.ceil(r.total / r.perPage));
    gxEl('gx-page-info').textContent = r.total.toLocaleString() + ' groups · page ' + r.page + ' of ' + pages;
    gxEl('gx-prev').disabled = r.page <= 1;
    gxEl('gx-next').disabled = r.page >= pages;
  } catch (e) { body.innerHTML = '<tr><td colspan="7" class="text-error">' + esc(e.message) + '</td></tr>'; }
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
  const pick = '<td><input type="checkbox" class="checkbox checkbox-xs gx-pick" data-id="' + gxAttr(r.id) + '"' +
    (GX.sel.has(r.id) || GX.selAll ? ' checked' : '') + (r.remediated ? ' disabled' : '') + ' onchange="gxToggle(this.dataset.id, this.checked)"></td>';
  return '<tr class="' + (r.remediated ? 'dx-row-fixed' : '') + '">' + pick + '<td class="max-w-xs truncate">' + esc(r.groupName || r.groupEmail) +
    (r.remediated ? ' <span class="badge badge-success badge-xs">fixed</span>' : '') +
    '<div class="text-xs opacity-60">' + esc(r.groupEmail) + '</div></td><td>' + badges + '</td><td>' + r.memberCount +
    '</td><td class="max-w-xs truncate" title="' + gxAttr(r.owners.join(', ')) + '">' + (r.owners.length ? esc(r.owners.join(', ')) : '—') +
    '</td><td class="max-w-xs truncate" title="' + gxAttr(ext.join(', ')) + '">' +
    (ext.length ? esc(ext.slice(0, 3).join(', ')) + (ext.length > 3 ? ' +' + (ext.length - 3) : '') : '—') + '</td>' +
    '<td class="text-right"><button class="btn btn-xs btn-outline" data-id="' + gxAttr(r.id) + '" onclick="gxOpenFix(this.dataset.id)">Fix</button></td></tr>';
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

// ── Phase 2: fix settings and membership (preview first, every change can be undone) ──

const GX_ACTION_LABEL = {
  restrict_join: 'Only invited people can join',
  restrict_view: 'Only members can view messages',
  restrict_discover: 'Only members can find the group',
  restrict_post: 'Only members can post',
  block_external_members: "Don't allow external members",
  show_in_gal: 'Show in the directory',
  remove_external_members: 'Remove external members',
  assign_owner: 'Make someone the owner',
};

// readable labels for the raw Groups Settings values in previews and History
const GX_VALUE_LABEL = {
  ANYONE_CAN_JOIN: 'anyone on the internet', ALL_IN_DOMAIN_CAN_JOIN: 'anyone in your organisation',
  INVITED_CAN_JOIN: 'invited people only', CAN_REQUEST_TO_JOIN: 'people who ask to join',
  ANYONE_CAN_VIEW: 'anyone on the internet', ALL_IN_DOMAIN_CAN_VIEW: 'anyone in your organisation',
  ALL_MEMBERS_CAN_VIEW: 'members', ALL_MANAGERS_CAN_VIEW: 'managers',
  ANYONE_CAN_DISCOVER: 'anyone on the internet', ALL_IN_DOMAIN_CAN_DISCOVER: 'anyone in your organisation',
  ALL_MEMBERS_CAN_DISCOVER: 'members',
  ANYONE_CAN_POST: 'anyone on the internet', ALL_IN_DOMAIN_CAN_POST: 'anyone in your organisation',
  ALL_MEMBERS_CAN_POST: 'members', ALL_MANAGERS_CAN_POST: 'managers', ALL_OWNERS_CAN_POST: 'owners',
};
const GX_FIELD_LABEL = {
  whoCanJoin: 'Who can join', whoCanViewGroup: 'Who can view messages', whoCanDiscoverGroup: 'Who can find the group',
  whoCanPostMessage: 'Who can post', allowExternalMembers: 'External members allowed',
  includeInGlobalAddressList: 'Shown in the directory',
};
function gxVal(v) { return GX_VALUE_LABEL[v] || (v === 'true' ? 'yes' : v === 'false' ? 'no' : v); }

// What one remediation result changes, in words.
function gxDescribe(x) {
  const bits = [];
  Object.keys(x.settingsChanged || {}).forEach(f => {
    const c = x.settingsChanged[f];
    bits.push(esc(GX_FIELD_LABEL[f] || f) + ': ' + esc(gxVal(c.from)) + ' → <b>' + esc(gxVal(c.to)) + '</b>');
  });
  (x.membersChanged || []).forEach(m => {
    if (m.op === 'removed') bits.push('remove ' + esc(m.email));
    else if (m.op === 'added') bits.push('add <b>' + esc(m.email) + '</b> as owner');
    else if (m.op === 'role') bits.push('make <b>' + esc(m.email) + '</b> an owner (now ' + esc(String(m.prevRole || '').toLowerCase()) + ')');
  });
  return bits.join('; ');
}

function gxOpenDialog(html) { gxEl('gx-dialog-body').innerHTML = html; const d = gxEl('gx-dialog'); if (!d.open) d.showModal(); }
function gxCloseDialog() { const d = gxEl('gx-dialog'); if (d.open) d.close(); }

let gxSearchT = null;
function gxSearchUsers(q) {
  clearTimeout(gxSearchT);
  if (!q || q.length < 2) return;
  gxSearchT = setTimeout(async () => {
    try {
      const r = await api('GET', '/gws/list-users?' + new URLSearchParams({ userEmail: tenant?.adminEmail || user?.email, query: q, limit: 15 }));
      gxEl('gx-users').innerHTML = (r.users || []).map(u => '<option value="' + gxAttr(u.email) + '">' + esc(u.name || '') + '</option>').join('');
    } catch (_) {}
  }, 250);
}

// Selection (bulk)
function gxToggle(id, on) { GX.selAll = false; if (on) GX.sel.add(id); else GX.sel.delete(id); gxSelUi(); }
function gxTogglePage(on) {
  GX.selAll = false;
  GX.pageIds.forEach(id => on ? GX.sel.add(id) : GX.sel.delete(id));
  document.querySelectorAll('.gx-pick:not(:disabled)').forEach(c => { c.checked = on; });
  gxSelUi();
}
function gxSelectAllMatching() { GX.selAll = true; document.querySelectorAll('.gx-pick:not(:disabled)').forEach(c => { c.checked = true; }); gxSelUi(); }
function gxClearSel() {
  GX.sel.clear(); GX.selAll = false;
  document.querySelectorAll('.gx-pick').forEach(c => { c.checked = false; });
  const p = gxEl('gx-pick-page'); if (p) p.checked = false;
  gxSelUi();
}
function gxSelCount() { return GX.selAll ? GX.total : GX.sel.size; }
function gxSelUi() {
  const n = gxSelCount();
  gxEl('gx-actionbar').classList.toggle('hidden', n === 0);
  gxEl('gx-sel-count').textContent = n.toLocaleString() + ' selected';
  const link = gxEl('gx-sel-all');
  const pageAll = GX.pageIds.length > 0 && GX.pageIds.every(id => GX.sel.has(id));
  gxEl('gx-pick-page').checked = GX.selAll || pageAll;
  if (pageAll && !GX.selAll && GX.total > GX.pageIds.length) {
    link.classList.remove('hidden'); link.textContent = 'Select all ' + GX.total.toLocaleString() + ' matching';
  } else link.classList.add('hidden');
}
function gxActChange() { gxEl('gx-act-owner').classList.toggle('hidden', gxEl('gx-act').value !== 'assign_owner'); }

function gxBulkBody() {
  const action = gxEl('gx-act').value, options = {};
  if (action === 'assign_owner') {
    options.email = gxEl('gx-act-owner').value.trim().toLowerCase();
    if (!options.email) { notify('Enter the new owner\'s e-mail address.', 'warning'); return null; }
  }
  const body = { action, options };
  if (GX.selAll) {
    const f = GX.filters;
    body.filter = { scanId: GX.scanId, class: f.class, domain: f.domain, hiddenFromGal: f.hiddenFromGal, orphaned: f.orphaned, q: f.q };
  } else body.exposureIds = Array.from(GX.sel);
  return body;
}

function gxPreview() { const b = gxBulkBody(); if (b) gxRunPreview(b); }

// Fix dialog for one group: only the fixes that apply to it.
function gxOpenFix(id) {
  const r = GX.byId[id];
  if (!r) return;
  const has = c => r.classes.indexOf(c) > -1;
  const btn = (action, extra) => '<button class="btn btn-xs btn-outline" data-a="' + action + '" onclick="gxFixOne(\'' + gxAttr(id) + '\', this.dataset.a' + (extra || '') + ')">Preview</button>';
  const line = (title, why, control) => '<li class="flex items-center gap-3 py-2 border-b border-base-300"><div class="flex-1"><div class="font-medium text-sm">' + title + '</div><div class="text-xs opacity-60">' + why + '</div></div>' + control + '</li>';
  const items = [];
  if (has('public_joinable')) items.push(line('Only invited people can join', 'Anyone on the internet can join this group now.',
    '<select id="gx-v-restrict_join" class="select select-bordered select-xs"><option value="INVITED_CAN_JOIN">Invited only</option><option value="CAN_REQUEST_TO_JOIN">Ask to join</option><option value="ALL_IN_DOMAIN_CAN_JOIN">Anyone in your organisation</option></select>' + btn('restrict_join')));
  if (has('public_content')) items.push(line('Only members can view messages', 'Anyone on the internet can read this group\'s messages now.',
    '<select id="gx-v-restrict_view" class="select select-bordered select-xs"><option value="ALL_MEMBERS_CAN_VIEW">Members</option><option value="ALL_IN_DOMAIN_CAN_VIEW">Anyone in your organisation</option><option value="ALL_MANAGERS_CAN_VIEW">Managers</option></select>' + btn('restrict_view')));
  if (has('publicly_discoverable')) items.push(line('Only members can find the group', 'Anyone on the internet can find this group now.',
    '<select id="gx-v-restrict_discover" class="select select-bordered select-xs"><option value="ALL_MEMBERS_CAN_DISCOVER">Members</option><option value="ALL_IN_DOMAIN_CAN_DISCOVER">Anyone in your organisation</option></select>' + btn('restrict_discover')));
  if (has('public_postable')) items.push(line('Only members can post', 'Anyone on the internet can send mail to this group now.',
    '<select id="gx-v-restrict_post" class="select select-bordered select-xs"><option value="ALL_MEMBERS_CAN_POST">Members</option><option value="ALL_IN_DOMAIN_CAN_POST">Anyone in your organisation</option><option value="ALL_MANAGERS_CAN_POST">Managers</option></select>' + btn('restrict_post')));
  if (r.externalMembersAllowed) items.push(line('Don\'t allow external members', 'Owners can add people from outside your organisation. Existing external members stay until you remove them.', btn('block_external_members')));
  if (r.externalMembers.length) items.push(line('Remove external members', 'Untick anyone who should stay.',
    '<div class="flex flex-col gap-1 max-h-40 overflow-y-auto">' + r.externalMembers.map(m =>
      '<label class="inline-flex items-center gap-1 text-xs"><input type="checkbox" class="checkbox checkbox-xs gx-ext" value="' + gxAttr(m.email) + '" checked>' + esc(m.email) + '</label>').join('') + '</div>' +
    '<button class="btn btn-xs btn-outline" onclick="gxFixOne(\'' + gxAttr(id) + '\', \'remove_external_members\')">Preview</button>'));
  if (r.orphaned) items.push(line('Make someone the owner', 'Nobody owns this group, so nobody is responsible for who is in it.',
    '<input id="gx-v-owner" type="email" list="gx-users" class="input input-bordered input-xs w-48" placeholder="owner@yourdomain.com" oninput="gxSearchUsers(this.value)">' + btn('assign_owner')));
  if (r.hiddenFromGal) items.push(line('Show in the directory', r.isShadowGroup ? 'Hidden from the directory and risky in another way — that is what makes it a shadow group. Fixing the other items is usually enough; a hidden group can be fine on its own.' : 'Hidden groups are fine for automation addresses. Only show it if people should find it.', btn('show_in_gal')));
  gxOpenDialog('<h3 class="font-bold text-lg">' + esc(r.groupName || r.groupEmail) + '</h3><div class="text-xs opacity-60">' + esc(r.groupEmail) + ' · ' + r.memberCount + ' members' + (r.owners.length ? ' · owners: ' + esc(r.owners.join(', ')) : '') + '</div>' +
    '<p class="text-xs opacity-60 mt-2">Each fix shows a preview first. It is based on the group\'s current settings in Google, not the scan, and every change can be undone from History.</p>' +
    '<ul class="mt-2">' + (items.join('') || '<li class="opacity-60 py-2">Nothing to fix.</li>') + '</ul>' +
    '<div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="gxCloseDialog()">Close</button></div>');
}

function gxFixOne(id, action) {
  const options = {};
  const sel = gxEl('gx-v-' + action);
  if (sel) options.value = sel.value;
  if (action === 'assign_owner') {
    options.email = (gxEl('gx-v-owner').value || '').trim().toLowerCase();
    if (!options.email) { notify('Enter the new owner\'s e-mail address.', 'warning'); return; }
    delete options.value;
  }
  if (action === 'remove_external_members') {
    const all = document.querySelectorAll('.gx-ext'), picked = Array.from(document.querySelectorAll('.gx-ext:checked')).map(c => c.value);
    if (!picked.length) { notify('Tick at least one member to remove.', 'warning'); return; }
    if (picked.length < all.length) options.emails = picked;
  }
  gxRunPreview({ exposureIds: [id], action, options });
}

async function gxRunPreview(body) {
  try {
    const r = await api('POST', '/gws/groups/remediate', Object.assign({}, body, { dryRun: true }));
    GX.preview = { body, r };
    const res = r.results || [];
    const changed = res.filter(x => x.status === 'done').length;
    const list = res.slice(0, 50).map(x => '<li><b>' + esc(x.name || x.groupEmail) + '</b> — ' +
      (x.status === 'done' ? gxDescribe(x) : '<span class="opacity-60">' + esc(x.error || x.status) + '</span>') + '</li>').join('');
    const big = r.groups > 25;
    gxOpenDialog(
      '<h3 class="font-bold text-lg">Preview: ' + esc(GX_ACTION_LABEL[body.action]) + '</h3>' +
      '<p class="text-sm mt-1"><b>' + changed + '</b> of ' + res.length + ' group' + (res.length === 1 ? '' : 's') + ' will change. Nothing has been changed yet.</p>' +
      (r.sampled ? '<div class="alert alert-info text-sm mt-2">Preview of the first ' + r.previewed + ' of ' + r.groups.toLocaleString() + ' groups. Applying runs on all of them in the background, using each group\'s settings at that moment.</div>' : '') +
      '<ul class="dx-plan mt-3 max-h-72 overflow-y-auto">' + (list || '<li class="opacity-60">Nothing to change.</li>') + (res.length > 50 ? '<li class="opacity-60">…and ' + (res.length - 50) + ' more</li>' : '') + '</ul>' +
      (big ? '<div class="mt-3"><label class="gws-label">Type <b>' + r.groups + '</b> to confirm</label><input id="gx-confirm" type="text" class="input input-bordered input-sm w-40" autocomplete="off"></div>' : '') +
      '<div class="modal-action"><button class="btn btn-sm btn-ghost" onclick="gxCloseDialog()">Cancel</button>' +
      '<button class="btn btn-sm btn-error" ' + (changed === 0 && !r.sampled ? 'disabled' : '') + ' onclick="gxApply()">Apply to ' + r.groups.toLocaleString() + ' group' + (r.groups === 1 ? '' : 's') + '</button></div>');
  } catch (e) { gxShowError(e); }
}

function gxShowError(e) {
  if (e.message && e.message.indexOf('domain-wide delegation') > -1) {
    const scope = (e.message.match(/https:\/\/\S+/) || [''])[0];
    gxOpenDialog('<h3 class="font-bold text-lg">Write access is not authorised</h3><p class="text-sm mt-2">' + esc(e.message) + '</p>' +
      (scope ? '<code class="text-xs break-all block mt-2">' + esc(scope) + '</code>' : '') +
      '<div class="modal-action"><button class="btn btn-sm btn-primary" onclick="gxCloseDialog()">Close</button></div>');
  } else notify(e.message, 'error');
}

async function gxApply() {
  const p = GX.preview;
  if (!p) return;
  const body = Object.assign({}, p.body, { dryRun: false });
  if (p.r.groups > 25) {
    const v = (gxEl('gx-confirm') || {}).value;
    if (parseInt(v, 10) !== p.r.groups) { notify('Type ' + p.r.groups + ' to confirm.', 'warning'); return; }
    body.confirmCount = p.r.groups;
  }
  try {
    const r = await api('POST', '/gws/groups/remediate', body);
    gxClearSel();
    if (r.job) {
      GX.jobId = r.jobId;
      gxOpenDialog('<h3 class="font-bold text-lg">Queued</h3><p class="text-sm mt-1">' + r.groups + ' groups are being changed in the background. You can leave this page; progress is under History.</p>' +
        '<div class="modal-action"><button class="btn btn-sm btn-primary" onclick="gxCloseDialog();gxTab(\'history\')">Open History</button></div>');
      return;
    }
    const failed = (r.results || []).filter(x => x.status === 'failed');
    gxOpenDialog(
      '<h3 class="font-bold text-lg">Done</h3>' +
      '<p class="text-sm mt-1">Changed <b>' + r.groupsChanged + '</b> group' + (r.groupsChanged === 1 ? '' : 's') + '.</p>' +
      (failed.length ? '<div class="alert alert-warning text-sm mt-2">' + failed.length + ' group(s) failed: ' + esc(failed.map(x => (x.name || x.groupEmail) + ': ' + x.error).join('; ')) + '</div>' : '') +
      '<div class="modal-action">' + (r.groupsChanged ? '<button class="btn btn-sm btn-outline" data-v="' + gxAttr(r.batchId) + '" onclick="gxUndoBatch(this.dataset.v)">Undo</button>' : '') +
      '<button class="btn btn-sm btn-primary" onclick="gxCloseDialog()">Close</button></div>');
    gxReloadReport();
  } catch (e) { gxShowError(e); }
}

// Cards + table again, without resetting the page or the tab.
async function gxReloadReport() {
  try { gxRenderCards(await api('GET', '/gws/groups/exposure/summary?scanId=' + encodeURIComponent(GX.scanId))); } catch (_) {}
  gxLoadGroups();
}

async function gxUndoBatch(batchId) {
  if (!confirm('Undo every change in this batch?')) return;
  try {
    let left = 1, undone = 0;
    while (left > 0) {
      const r = await api('POST', '/gws/groups/remediations/undo', { batchId });
      undone += r.undone; left = r.remaining;
      if (!r.results.length) break;
    }
    notify('Undid ' + undone + ' change(s).', 'success');
    gxCloseDialog(); gxReloadReport(); if (GX.tab === 'history') gxLoadHistory();
  } catch (e) { gxShowError(e); }
}

async function gxUndoRow(id) {
  try {
    const r = await api('POST', '/gws/groups/remediations/undo', { ids: [id] });
    const x = r.results[0];
    notify(x.status === 'undone' ? 'Undone.' : (x.error || x.note || x.status), x.status === 'undone' ? 'success' : 'warning');
    gxLoadHistory(); gxReloadReport();
  } catch (e) { gxShowError(e); }
}

async function gxLoadHistory() {
  const th = gxEl('gx-thead'), tb = gxEl('gx-tbody');
  th.innerHTML = '<tr><th>When</th><th>Group</th><th>Fix</th><th>Change</th><th>Status</th><th></th></tr>';
  tb.innerHTML = '<tr><td colspan="6" class="opacity-50 py-4 text-center">Loading…</td></tr>';
  try {
    let jobNote = '';
    if (GX.jobId) {
      const j = await api('GET', '/gws/groups/scan/status?id=' + encodeURIComponent(GX.jobId));
      if (j.status === 'queued' || j.status === 'running') {
        jobNote = '<tr><td colspan="6"><div class="text-xs">Background job: ' + j.done + ' of ' + j.total + ' groups (' + j.pct + '%)</div><progress class="progress progress-primary w-full mt-1" value="' + j.pct + '" max="100"></progress></td></tr>';
        clearTimeout(GX.histTimer); GX.histTimer = setTimeout(() => { if (GX.tab === 'history') gxLoadHistory(); }, 5000);
      } else {
        if (j.status === 'failed') jobNote = '<tr><td colspan="6" class="text-error text-xs">Background job failed: ' + esc(j.lastError) + '</td></tr>';
        if (j.status === 'done') gxReloadReport();
        GX.jobId = j.status === 'failed' ? GX.jobId : '';
      }
    }
    const q = new URLSearchParams({ perPage: 50 });
    if (GX.histBatch) q.set('batchId', GX.histBatch);
    if (GX.hideDry) q.set('hideDryRun', '1');
    const r = await api('GET', '/gws/groups/remediations?' + q);
    const badge = x => '<span class="badge badge-xs ' + ({ done: 'badge-success', undone: 'badge-ghost', failed: 'badge-error', undo_failed: 'badge-error', skipped: 'badge-ghost' }[x.status] || 'badge-ghost') + '">' + esc(x.status.replace('_', ' ')) + (x.dryRun ? ' (preview)' : '') + '</span>';
    const rows = r.remediations.map(x =>
      '<tr><td class="whitespace-nowrap text-xs">' + esc(x.createdAt ? new Date(x.createdAt.replace(' ', 'T')).toLocaleString() : '') + '</td>' +
      '<td class="max-w-xs truncate" title="' + gxAttr(x.groupEmail) + '">' + esc(x.groupName || x.groupEmail) + '</td>' +
      '<td>' + esc(GX_ACTION_LABEL[x.action] || x.action) + '</td>' +
      '<td class="text-xs max-w-sm">' + (gxDescribe(x) || '—') + '</td>' +
      '<td>' + badge(x) + (x.error ? ' <span class="text-xs opacity-60" title="' + gxAttr(x.error) + '">ⓘ</span>' : '') + '</td>' +
      '<td class="text-right whitespace-nowrap">' + (x.canUndo ? '<button class="btn btn-xs btn-outline" data-v="' + gxAttr(x.id) + '" onclick="gxUndoRow(this.dataset.v)">Undo</button> ' : '') +
      '<a class="link text-xs" data-v="' + gxAttr(x.batchId) + '" onclick="GX.histBatch=this.dataset.v;gxLoadHistory()">batch</a></td></tr>').join('');
    const bar = '<tr><td colspan="6"><div class="flex flex-wrap items-center gap-3 text-xs">' +
      '<label class="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" class="checkbox checkbox-xs" ' + (GX.hideDry ? 'checked' : '') + ' onchange="GX.hideDry=this.checked;gxLoadHistory()"> Hide previews</label>' +
      (GX.histBatch ? '<span class="badge badge-outline gap-1">batch ' + esc(GX.histBatch) + ' <a class="cursor-pointer" onclick="GX.histBatch=\'\';gxLoadHistory()">✕</a></span> <button class="btn btn-xs btn-outline" data-v="' + gxAttr(GX.histBatch) + '" onclick="gxUndoBatch(this.dataset.v)">Undo whole batch</button>' : '') +
      '<span class="opacity-60 ml-auto">' + r.total + ' change' + (r.total === 1 ? '' : 's') + '</span></div></td></tr>';
    tb.innerHTML = bar + jobNote + (rows || '<tr><td colspan="6" class="opacity-50 text-center py-4">No changes yet.</td></tr>');
  } catch (e) { tb.innerHTML = '<tr><td colspan="6" class="text-error">' + esc(e.message) + '</td></tr>'; }
}
