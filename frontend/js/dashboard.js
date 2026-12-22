// ── Dashboard ──
// ── Role gating ──────────────────────────────────────────────────────────────
//
// `tenant.role` is "user" | "admin". A "user" is helpdesk: look things up, read
// job history, manage signature content. They cannot change who has access to a
// mailbox, cannot impersonate anyone, and cannot touch the domain's keys.
//
// The API is the enforcement point — every admin route re-checks server-side via
// requireAdmin(). This only stops the UI *offering* buttons that would 403,
// which is its own bug (see the Register tab, which used to do exactly that).
const ADMIN_ONLY_SECTIONS = ['sig-bulk', 'schedules', 'settings', 'drive-exposure', 'groups-exposure', 'offboarding', 'onboarding', 'policies'];
const ADMIN_ONLY_TABS = ['delegation', 'forwarding', 'filters', 'vacation', 'sendas', 'calendar'];

function isAdmin() { return !!(window.tenant && window.tenant.isAdmin); }

function applyRoleGating() {
  const admin = isAdmin();

  ADMIN_ONLY_SECTIONS.forEach(function (s) {
    const el = $('sidebar-' + s);
    if (el) el.classList.toggle('hidden', !admin);
  });
  // the Settings heading has nothing left under it for a user
  const head = $('nav-head-settings');
  if (head) head.classList.toggle('hidden', !admin);
  const secHead = $('nav-head-security');
  if (secHead) secHead.classList.toggle('hidden', !admin);

  // user-detail tabs: a user keeps Signatures only
  document.querySelectorAll('#section-user-detail [data-utab]').forEach(function (t) {
    const allowed = admin || ADMIN_ONLY_TABS.indexOf(t.dataset.utab) === -1;
    t.classList.toggle('hidden', !allowed);
  });

  // If a user is somehow sitting in an admin section (deep link, console), move
  // them somewhere real rather than showing an empty page.
  const active = document.querySelector('.sidebar-item.active');
  if (!admin && active && ADMIN_ONLY_SECTIONS.some(function (x) { return active.id === 'sidebar-' + x; })) {
    navTo('gws-users');
  }
}

// ── Hash Routing ──────────────────────────────────────────────────────────────
const VALID_SECTIONS = ['gws-users', 'sig-bulk', 'bulk-jobs', 'schedules', 'settings'];
const VALID_USER_TABS = ['delegation', 'forwarding', 'filters', 'vacation', 'sendas', 'signatures', 'calendar'];

function setRouteHash(path) {
  const target = '#' + String(path || '/users').replace(/^#/, '');
  if (window.location.hash === target) return;
  window._expectedRouteHash = target;
  window.location.hash = target;
}

function parseRouteHash() {
  const raw = (window.location.hash || '').replace(/^#\/?/, '');
  if (!raw) return { section: 'gws-users' };
  const parts = raw.split('/').map(p => {
    try { return decodeURIComponent(p); } catch (_) { return p; }
  });
  const head = parts[0];
  if (head === 'users' || head === 'gws-users') {
    if (parts[1]) {
      const tab = VALID_USER_TABS.indexOf(parts[2]) !== -1 ? parts[2] : null;
      return { section: 'user-detail', email: parts[1], tab };
    }
    return { section: 'gws-users' };
  }
  if (VALID_SECTIONS.indexOf(head) !== -1) {
    return { section: head };
  }
  return { section: 'gws-users' };
}

function whenDashboardReady(cb) {
  let tries = 0;
  const check = () => {
    if ($('section-gws-users') && $('section-user-detail')) {
      cb();
    } else if (tries++ < 150) {
      setTimeout(check, 30);
    }
  };
  check();
}

async function applyRouteFromHash(opts) {
  const route = parseRouteHash();
  if (route.section === 'user-detail' && route.email) {
    if (!window.domainUsers || !window.domainUsers.length) {
      await loadUsers();
    }
    openUserDetail(route.email, route.tab, opts);
  } else {
    navTo(route.section || 'gws-users', opts);
  }
}

window.addEventListener('hashchange', () => {
  if (window._expectedRouteHash === window.location.hash) {
    window._expectedRouteHash = null;
    return;
  }
  window._expectedRouteHash = null;
  if (window.token && window.tenant?.domain && !$('page-dashboard')?.classList.contains('hidden')) {
    applyRouteFromHash({ skipHash: true });
  }
});

function showDashboard() {
  hideAll();
  $('page-dashboard').classList.remove('hidden');
  $('nav-domain').textContent = window.tenant?.domain || '';
  $('sidebar-domain').textContent = window.tenant?.domain || '';
  $('nav-user').textContent = window.user?.email || '';
  $('nav-role') && ($('nav-role').textContent = window.tenant?.isAdmin ? 'admin' : 'helpdesk');
  // hide what this role's API calls would refuse
  applyRoleGating();
  whenDashboardReady(async () => {
    const route = parseRouteHash();
    if (route.section === 'user-detail' && route.email) {
      navTo('gws-users', { skipHash: true });
      await loadUsers();
      openUserDetail(route.email, route.tab, { skipHash: true });
    } else {
      navTo(route.section || 'gws-users', { skipHash: true });
      if (!window.location.hash) setRouteHash('/users');
      loadUsers();
    }
    const status = document.getElementById('users-sync-status');
    if (status) status.textContent = 'auto-sync pending...';
    setTimeout(() => syncUsers(), 500);
  });
}

function navTo(section, opts) {
  // Same gate as the hidden buttons — a section that would 403 should not
  // be reachable at all.
  if (!isAdmin() && ADMIN_ONLY_SECTIONS.indexOf(section) !== -1) {
    if (typeof notify === 'function') notify('Administrator access required.', 'error');
    section = 'gws-users';
  }
  if (section !== 'user-detail' && typeof killSig === 'function') killSig();
  ['gws-users','settings','user-detail', 'sig-bulk','bulk-jobs','schedules','drive-exposure','groups-exposure','offboarding','onboarding','policies'].forEach(s => $('section-'+s)?.classList.add('hidden'));
  $('section-'+section)?.classList.remove('hidden');
  document.querySelectorAll('.sidebar-item').forEach(a => a.classList.remove('active'));
  $('sidebar-'+section)?.classList.add('active');
  if (!opts || !opts.skipHash) {
    setRouteHash(section === 'gws-users' ? '/users' : '/' + section);
  }
  if (section === 'sig-bulk') {
    loadBulkSection();
    if (typeof loadTemplatesList === 'function') loadTemplatesList();
  }
  if (section === 'bulk-jobs' && typeof onBulkJobsSectionShown === 'function') onBulkJobsSectionShown();
  if (section === 'schedules' && typeof onSchedulesSectionShown === 'function') onSchedulesSectionShown();
  if (section === 'drive-exposure' && typeof onDriveExposureShown === 'function') onDriveExposureShown();
  if (section === 'groups-exposure' && typeof onGroupsExposureShown === 'function') onGroupsExposureShown();
  if (section === 'offboarding' && typeof onOffboardingShown === 'function') onOffboardingShown();
  if (section === 'onboarding' && typeof onOnboardingShown === 'function') onOnboardingShown();
  if (section === 'policies' && typeof onPoliciesShown === 'function') onPoliciesShown();
  // The settings section is loaded via htmx, so #app-version may not exist yet
  // when this runs. Retry briefly rather than doing nothing silently.
  if (section === 'settings') {
    let tries = 0;
    const wait = () => {
      if ($('app-version')) {
        if (typeof loadSettings === 'function') loadSettings();
        if (typeof loadVersion === 'function') loadVersion();
      } else if (tries++ < 20) setTimeout(wait, 50);
    };
    wait();
  }
}
