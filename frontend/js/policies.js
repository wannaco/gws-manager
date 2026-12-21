// ── Cloud Identity policies (admin only, read-only) ─────────────────────────
//
// Reads /gws/policies*, which returns the admin-configured Cloud Identity
// policies (2-Step Verification, password, Drive/Gmail/Chat sharing…) per org
// unit or group, plus the field-level diff against the previous snapshot.
// Nothing on this page changes a policy. Everything from the API is untrusted
// text and goes through esc() before it touches innerHTML.

const PO = { snap: null, rows: [], changes: [], busy: false, ouNames: null };

function poEl(id) { return document.getElementById(id); }
function poAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function poWhen(iso) { return iso ? new Date(iso).toLocaleString() : '—'; }

// "settings/gmail.auto_forwarding" -> "auto_forwarding" (group header)
function poGroup(settingType) {
  const t = String(settingType || '');
  const i = t.indexOf('.');
  return i > -1 ? t.slice(0, i) : t;
}
function poShort(settingType) {
  const t = String(settingType || '');
  const i = t.indexOf('.');
  return i > -1 ? t.slice(i + 1) : t;
}

async function onPoliciesShown() {
  await poLoad();
}

async function poLoad() {
  try {
    const r = await api('GET', '/gws/policies');
    PO.snap = r.snapshot || null;
    PO.rows = r.policies || [];
    PO.changes = r.changes || [];
    PO.ouNames = r.ouNames || null;
    poRender();
  } catch (e) {
    notify(e.message, 'error');
    // A failed load must not look like "no scan yet".
    const st = poEl('po-status');
    const empty = poEl('po-empty');
    if (st) st.innerHTML = '<span class="text-error">Could not load the snapshot: ' + esc(e.message) +
      ' The last scan is still stored — reload to try again.</span>';
    if (empty) empty.classList.add('hidden');
  }
}

async function poScan() {
  if (PO.busy) return;
  PO.busy = true;
  const btn = poEl('po-scan-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Reading…'; }
  try {
    const r = await api('POST', '/gws/policies/scan', {});
    if (r.baseline) notify('Baseline taken (' + r.count + ' policies). Changes are reported from the next snapshot on.', 'success');
    else if (r.changesCount) notify(r.changesCount + ' change(s) since the last snapshot.', 'warning');
    else notify('No changes since the last snapshot.', 'success');
  } catch (e) {
    notify(e.message, 'error');
  }
  PO.busy = false;
  if (btn) { btn.disabled = false; btn.textContent = 'Scan now'; }
  await poLoad();
}

async function poExport() {
  try {
    const r = await fetch('/gws/policies/export.csv', { headers: { Authorization: 'Bearer ' + window.token } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'policies.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { notify('Could not export: ' + e.message, 'error'); }
}

// The server sends a readable description with every row: a title plus a list of
// { label, value } fields. Falls back to the raw identifiers if it is missing.
function poFieldsText(r) {
  const f = r.fields || [];
  if (!f.length) return '—';
  return f.map(x => x.label + ': ' + x.value).join(' · ');
}

function poRender() {
  const head = poEl('po-status');
  const body = poEl('po-body');
  const chg = poEl('po-changes');
  const empty = poEl('po-empty');
  const exp = poEl('po-export-btn');
  if (!head || !body || !chg) return;

  if (!PO.snap) {
    if (empty) empty.classList.remove('hidden');
    if (exp) exp.classList.add('hidden');
    head.textContent = '';
    body.innerHTML = '';
    chg.innerHTML = '<div class="opacity-60 text-sm">No snapshots yet.</div>';
    return;
  }
  if (empty) empty.classList.add('hidden');
  if (exp) exp.classList.remove('hidden');

  head.innerHTML = '<span>Last snapshot <b>' + esc(poWhen(PO.snap.takenAt)) + '</b>' +
    ' · ' + esc(PO.snap.count) + ' policies' +
    ' · ' + (PO.snap.kind === 'cron' ? 'daily watch' : 'taken by ' + esc(PO.snap.actor || 'admin')) +
    (PO.snap.changesCount ? ' · <span class="text-warning">' + esc(PO.snap.changesCount) + ' change(s)</span>' : '') +
    '</span>' +
    (PO.ouNames && PO.ouNames.ok === false
      ? '<div class="text-xs text-warning mt-1">Org unit names unavailable' +
        (PO.ouNames.error && PO.ouNames.error !== 'scope' ? ' (' + esc(PO.ouNames.error) + ')' : '') +
        '. Needs <code>admin.directory.orgunit.readonly</code> in the domain-wide delegation entry' +
        (PO.ouNames.error === 'scope' ? ' — Google refused the org unit list for that scope.' : '.') +
        '</div>'
      : '');

  if (!PO.rows.length) {
    body.innerHTML = '<div class="gws-callout">This domain has no admin-configured Cloud Identity policies — everything is on Google\'s defaults.</div>';
  } else {
    body.innerHTML = '<div class="overflow-x-auto"><table class="table table-sm">' +
      '<thead><tr><th>Setting</th><th>Scope</th><th>Type</th><th>Value</th></tr></thead><tbody>' +
      PO.rows.map(r => '<tr>' +
        '<td><span class="font-medium">' + esc(r.title || poShort(r.settingType)) + '</span>' +
        '<div class="text-xs opacity-50">' + esc(r.settingType) + '</div></td>' +
        '<td>' + esc(r.scopeLabel || r.scopeId || 'All users') + '</td>' +
        '<td>' + (r.policyType === 'SYSTEM'
          ? '<span class="badge badge-xs badge-ghost">Google</span>'
          : '<span class="badge badge-xs badge-neutral">Admin</span>') + '</td>' +
        '<td class="text-xs" title="' + poAttr(JSON.stringify(r.value || {})) + '">' + esc(poFieldsText(r)) + '</td>' +
        '</tr>').join('') +
      '</tbody></table></div>';
  }

  if (!PO.changes.length) {
    chg.innerHTML = '<div class="opacity-60 text-sm">Nothing changed in the last snapshot' +
      (PO.snap.prevId ? '' : ' (this is the baseline)') + '.</div>';
  } else {
    chg.innerHTML = '<div class="overflow-x-auto"><table class="table table-sm">' +
      '<thead><tr><th>When</th><th>Change</th><th>Policy</th><th>Scope</th><th>Before</th><th>After</th></tr></thead><tbody>' +
      PO.changes.map(c => {
        const badge = c.kind === 'added' ? '<span class="badge badge-xs badge-success">added</span>'
          : c.kind === 'removed' ? '<span class="badge badge-xs badge-error">removed</span>'
          : '<span class="badge badge-xs badge-warning">changed</span>';
        return '<tr>' +
          '<td class="text-xs whitespace-nowrap">' + esc(poWhen(c.detectedAt)) + '</td>' +
          '<td>' + badge + '</td>' +
          '<td><span class="font-medium">' + esc(c.title || poShort(c.settingType)) + '</span>' +
          ((c.fieldLabel || c.field) ? '<div class="text-xs opacity-60">' + esc(c.fieldLabel || c.field) + '</div>' : '') + '</td>' +
          '<td>' + esc(c.scopeLabel || c.scopeId || '') + '</td>' +
          '<td class="text-xs">' + esc(c.beforeText !== undefined ? (c.beforeText || '—') : (c.before || '—')) + '</td>' +
          '<td class="text-xs">' + esc(c.afterText !== undefined ? (c.afterText || '—') : (c.after || '—')) + '</td>' +
          '</tr>';
      }).join('') +
      '</tbody></table></div>';
  }
}
