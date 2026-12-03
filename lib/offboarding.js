// Offboarding: cases, inventory, cut access, handover, transfer, groups, suspend.
// See docs/OFFBOARDING_PLAN.md. Reached through require() from hooks/offboarding.pb.js
// (module-level code in a hooks file is invisible inside handlers).
//
// Rules this file enforces for every step:
//   * Preview (dryRun) never calls a write endpoint.
//   * A failure on one item does not stop the rest; it is recorded and reported.
//   * The reset password is never returned, logged or stored.
//   * A missing delegation scope becomes an error that names the exact scope.

var h = require(__hooks + "/../lib/helpers.js");

var DIR = "https://admin.googleapis.com/admin/directory/v1";
var DT = "https://admin.googleapis.com/admin/datatransfer/v1";
var GMAIL = "https://gmail.googleapis.com/gmail/v1";
var DRIVE = "https://www.googleapis.com/drive/v3";

var SC = {
    user: "https://www.googleapis.com/auth/admin.directory.user",
    userRO: "https://www.googleapis.com/auth/admin.directory.user.readonly",
    security: "https://www.googleapis.com/auth/admin.directory.user.security",
    groupRO: "https://www.googleapis.com/auth/admin.directory.group.readonly",
    groupMember: "https://www.googleapis.com/auth/admin.directory.group.member",
    group: "https://www.googleapis.com/auth/admin.directory.group",
    transfer: "https://www.googleapis.com/auth/admin.datatransfer",
    gmailBasic: "https://www.googleapis.com/auth/gmail.settings.basic",
    gmailSharing: "https://www.googleapis.com/auth/gmail.settings.sharing",
    gmailMeta: "https://www.googleapis.com/auth/gmail.metadata",
    driveMeta: "https://www.googleapis.com/auth/drive.metadata.readonly",
    gmailRead: "https://www.googleapis.com/auth/gmail.readonly",
    gmailInsert: "https://www.googleapis.com/auth/gmail.insert",
    gmailLabels: "https://www.googleapis.com/auth/gmail.labels"
};

var STEPS = ["inventory", "cut_access", "move_address", "handover", "archive_mail", "transfer", "groups", "suspend", "close"];
var SKIPPABLE = ["cut_access", "move_address", "handover", "archive_mail", "transfer", "groups"];
var OPEN = ["draft", "in_progress", "waiting_close"];

// Scopes whose presence on a connected app means it can reach mail/files/calendar
// or administer the domain. Matching is on substrings, as Google's scope URLs vary.
var RISKY = ["mail.google.com", "/auth/gmail", "/auth/drive", "/auth/calendar", "/auth/admin", "cloud-platform"];

function lower(s) { return String(s || "").trim().toLowerCase(); }
function errText(err) { return String((err && err.message) || err); }

// ── Google access ────────────────────────────────────────────────────────────

function Ctx(sa, adminEmail) {
    this.sa = sa;
    this.adminEmail = adminEmail;
    this.tokens = {};
    this.stats = { retries: 0, rateLimited: 0, throttledMs: 0 };
}

Ctx.prototype.token = function (sub, scope) {
    var k = sub + "|" + scope;
    if (!this.tokens[k]) this.tokens[k] = h.googleAccessToken(this.sa, sub, String(scope).split(" "));
    return this.tokens[k];
};

// Scope problems get a dedicated error so callers can show the scope to add.
function ScopeError(scope, cause) {
    var e = new Error("Scope not authorised for domain-wide delegation. Add " + String(scope).split(" ").join(" and ") +
        " in Admin console → Security → API controls.");
    e.isScopeError = true;
    e.needsScope = scope;
    e.cause = cause;
    return e;
}

function isScopeProblem(err) {
    var st = h.statusOf(err);
    var reason = lower(err && err.reason);
    if (reason === "unauthorized_client") return true;
    if (st === 401) return true;
    var msg = lower(err && err.message);
    return st === 403 && (msg.indexOf("insufficient authentication scopes") > -1 ||
        msg.indexOf("insufficient permission") > -1 && reason === "insufficientpermissions");
}

// One Google call. `sub` is who to impersonate, `scope` the single scope used.
Ctx.prototype.call = function (sub, scope, method, url, body) {
    try {
        var token = this.token(sub, scope);
        return h.googleApiRequest(token, url, method, body || null,
            { stats: this.stats, retryOn5xx: method === "GET" || method === "PUT" || method === "DELETE" });
    } catch (err) {
        if (isScopeProblem(err)) throw ScopeError(scope, err);
        throw err;
    }
};

Ctx.prototype.admin = function (scope, method, url, body) { return this.call(this.adminEmail, scope, method, url, body); };

// All pages of a Directory-style list. `key` is the array property.
Ctx.prototype.list = function (scope, baseUrl, key, maxPages) {
    var all = [], pt = "", pages = 0;
    do {
        var url = baseUrl + (baseUrl.indexOf("?") > -1 ? "&" : "?") + "maxResults=200" + (pt ? "&pageToken=" + encodeURIComponent(pt) : "");
        var r = this.admin(scope, "GET", url);
        all = all.concat(h.asArray(r && r[key]));
        pt = (r && r.nextPageToken) || "";
        pages++;
    } while (pt && pages < (maxPages || 50));
    return all;
};

function enc(s) { return encodeURIComponent(s); }

// The account's address NOW. After "Move the address" the account is renamed
// (e.g. former-jane@) and `userEmail` (jane@) belongs to the successor or a group,
// so every call that acts on the leaver's account must use this, not userEmail.
function curEmail(rec) { return lower(rec.get("currentEmail")) || lower(rec.get("userEmail")); }
// Directory user key: the immutable id survives the rename (and deletion).
function ukey(rec) { return rec.get("userId") || curEmail(rec); }

// ── Cases ────────────────────────────────────────────────────────────────────

function freshSteps() {
    var o = {};
    STEPS.forEach(function (s) { o[s] = { status: "pending" }; });
    return o;
}

function stepsOf(rec) {
    var s = h.asObject(rec.get("steps"));
    STEPS.forEach(function (n) { if (!s[n]) s[n] = { status: "pending" }; });
    return s;
}

function setStep(rec, name, patch) {
    var s = stepsOf(rec);
    var cur = s[name] || {};
    Object.keys(patch).forEach(function (k) { cur[k] = patch[k]; });
    s[name] = cur;
    rec.set("steps", s);
    $app.save(rec);
    return cur;
}

function caseView(rec, full) {
    var v = {
        id: rec.id, userEmail: rec.get("userEmail"), successorEmail: rec.get("successorEmail"),
        archiveEmail: rec.get("archiveEmail"), status: rec.get("status"), steps: stepsOf(rec),
        appsReviewed: !!rec.get("appsReviewed"), options: h.asObject(rec.get("options")),
        transfer: h.asObject(rec.get("transfer")), lastError: rec.get("lastError") || "",
        startedAt: iso(rec.get("startedAt")), finishedAt: iso(rec.get("finishedAt")),
        closeAt: iso(rec.get("closeAt")), closeAction: rec.get("closeAction") || "", aliasTarget: rec.get("aliasTarget") || "",
        currentEmail: curEmail(rec),
        createdBy: rec.get("createdBy") || ""
    };
    var a = h.asObject(rec.get("archive"));
    v.archive = { listed: a.listed || 0, copied: a.copied || 0, skipped: a.skipped || 0, failed: a.failed || 0, bytes: a.bytes || 0,
        deduped: a.deduped || 0, parentLabel: a.parentLabel || "", startedAt: a.startedAt || null,
        pausedUntil: a.pausedUntil && a.pausedUntil > Date.now() ? new Date(a.pausedUntil).toISOString() : null,
        errors: (a.errors || []).slice(0, 5), includeSpamTrash: !!a.includeSpamTrash };
    if (full) v.inventory = h.asObject(rec.get("inventory"));
    v.now = Date.now();
    return v;
}

function iso(v) { var ms = h.dateMs(v); return ms ? new Date(ms).toISOString() : null; }

// Append-only log + audit webhook (the webhook fires for real runs only).
function logAction(u, rec, step, action, dryRun, details) {
    try {
        var r = new Record($app.findCollectionByNameOrId("offboardingLog"));
        r.set("caseId", rec.id); r.set("step", step); r.set("action", action); r.set("dryRun", !!dryRun);
        r.set("details", details || {}); r.set("actor", (u && (u.email || u.id)) || "system"); r.set("at", new Date());
        $app.save(r);
    } catch (le) { console.log("offboarding log: " + errText(le)); }
    if (!dryRun && u && u.id) {
        var short = { user: rec.get("userEmail"), step: step };
        Object.keys(details || {}).forEach(function (k) {
            var v = details[k];
            if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") short[k] = v;
        });
        h.auditLog(u.id, "offboarding." + action, u.email || u.id, short);
    }
}

function settingsOf(cfg) {
    var s = h.asObject(cfg.get("offboardingSettings"));
    return { closeDelayDays: s.closeDelayDays || 30, archiveRetentionDays: s.archiveRetentionDays || 90,
        defaultArchiveEmail: s.defaultArchiveEmail || "", appIds: s.appIds || {},
        renamePrefix: s.renamePrefix || DEFAULT_PREFIX };
}

// ── Creating a case ──────────────────────────────────────────────────────────

function getDirUser(ctx, email) {
    return ctx.admin(SC.userRO, "GET", DIR + "/users/" + enc(email) +
        "?projection=basic&fields=" + enc("id,primaryEmail,name,isAdmin,isDelegatedAdmin,suspended,archived,orgUnitPath"));
}

// Returns { error, message } or { user, successor, archive }.
function validateNewCase(ctx, cfg, b) {
    var userEmail = lower(b.userEmail), succ = lower(b.successorEmail);
    var settings = settingsOf(cfg);
    var arch = lower(b.archiveEmail) || settings.defaultArchiveEmail || succ;
    var admin = lower(cfg.get("adminEmail"));
    if (!userEmail || userEmail.indexOf("@") < 0) return { error: "invalid_request", message: "userEmail required" };
    if (!succ || succ.indexOf("@") < 0) return { error: "invalid_request", message: "successorEmail required" };
    if (userEmail === admin) return { error: "refused", message: "That is the account this app signs in as. It cannot be offboarded." };
    if (userEmail === succ) return { error: "invalid_request", message: "The successor must be a different person." };
    if (userEmail === lower(arch)) return { error: "invalid_request", message: "The archive account must not be the person leaving." };

    var open = $app.findRecordsByFilter("offboardingCases", 'userEmail = {:u} && (status = "draft" || status = "in_progress" || status = "waiting_close")',
        "", 1, 0, { u: userEmail });
    if (open && open.length) return { error: "case_exists", message: "There is already an open offboarding case for this user.", caseId: open[0].id };

    var out = {};
    var look = function (email, what) {
        try { return getDirUser(ctx, email); }
        catch (err) {
            if (err && err.isScopeError) throw err;
            if (h.statusOf(err) === 404) return { __missing: what + " " + email + " does not exist in this domain" };
            throw err;
        }
    };
    var u = look(userEmail, "User"); if (u.__missing) return { error: "unknown_user", message: u.__missing };
    if (u.isAdmin) return { error: "refused", message: "Super admins cannot be offboarded here. Removing one by mistake can lock the domain." };
    out.user = u;
    var s = look(succ, "Successor"); if (s.__missing) return { error: "unknown_user", message: s.__missing };
    if (s.suspended) return { error: "invalid_request", message: "The successor is suspended." };
    out.successor = s;
    if (lower(arch) === succ) out.archive = s;
    else {
        var a = look(arch, "Archive account"); if (a.__missing) return { error: "unknown_user", message: a.__missing };
        if (a.suspended) return { error: "invalid_request", message: "The archive account is suspended." };
        out.archive = a;
    }
    out.archiveEmail = lower(out.archive.primaryEmail || arch);
    return out;
}

// ── Step 1: inventory (read-only) ────────────────────────────────────────────

function mb(n) { return Math.round((n / 1048576) * 10) / 10; }

function isRisky(scopes) {
    var hit = [];
    h.asArray(scopes).forEach(function (s) {
        var low = lower(s);
        for (var i = 0; i < RISKY.length; i++) if (low.indexOf(RISKY[i]) > -1) { hit.push(s); break; }
    });
    return hit;
}

function storageOf(ctx, email) {
    var r = ctx.call(email, SC.driveMeta, "GET", DRIVE + "/about?fields=" + enc("storageQuota"));
    var q = (r && r.storageQuota) || {};
    var n = function (x) { var v = parseInt(x, 10); return isNaN(v) ? 0 : v; };
    var usage = n(q.usage), inDrive = n(q.usageInDrive), inTrash = n(q.usageInDriveTrash);
    var limit = q.limit === undefined || q.limit === null ? null : n(q.limit);
    return { usage: usage, mailApprox: Math.max(0, usage - inDrive - inTrash), limit: limit,
        free: limit === null ? null : Math.max(0, limit - usage) };
}

// Gmail has no "mailbox size" call, and the account's storage figure also counts
// Photos and anything else, so it overstates mail badly (83 messages showed 5.3 GB).
// Measure the messages instead: read the sizeEstimate of up to 60 of them, and scale
// by the message count when there are more. Exact when the mailbox is that small.
var SIZE_SAMPLE = 60;

function mailSize(ctx, email, total) {
    var r = ctx.call(email, SC.gmailMeta, "GET", GMAIL + "/users/" + enc(email) + "/messages?maxResults=" + SIZE_SAMPLE);
    var ids = h.asArray(r && r.messages).map(function (m) { return m.id; });
    var sum = 0, n = 0;
    for (var i = 0; i < ids.length; i++) {
        try {
            var m = ctx.call(email, SC.gmailMeta, "GET", GMAIL + "/users/" + enc(email) + "/messages/" + enc(ids[i]) + "?format=minimal&fields=sizeEstimate");
            sum += parseInt(m && m.sizeEstimate, 10) || 0; n++;
        } catch (me) { if (me && me.isScopeError) throw me; }
    }
    if (!n) return { bytes: 0, exact: total === 0, sampled: 0, source: "sample" };
    var exact = total <= n;
    return { bytes: exact ? sum : Math.round((sum / n) * total), exact: exact, sampled: n, source: "sample" };
}

function countOwned(ctx, email, q, cap) {
    var n = 0, pt = "", pages = 0, capped = false;
    do {
        var url = DRIVE + "/files?q=" + enc(q) + "&pageSize=1000&fields=nextPageToken,files(id)" + (pt ? "&pageToken=" + enc(pt) : "");
        var r = ctx.call(email, SC.driveMeta, "GET", url);
        n += h.asArray(r && r.files).length;
        pt = (r && r.nextPageToken) || "";
        pages++;
        if (n >= cap) { capped = true; break; }
    } while (pt && pages < 60);
    return { count: Math.min(n, cap), capped: capped };
}

function groupsOfUser(ctx, email) {
    var groups = ctx.list(SC.groupRO, DIR + "/groups?userKey=" + enc(email), "groups", 20);
    var out = [];
    for (var i = 0; i < groups.length; i++) {
        var g = groups[i], owners = [], err = "";
        try {
            owners = ctx.list(SC.groupRO, DIR + "/groups/" + enc(g.id || g.email) + "/members?roles=OWNER", "members", 5)
                .map(function (m) { return lower(m.email); });
        } catch (ge) { if (ge && ge.isScopeError) throw ge; err = errText(ge); }
        out.push({ id: g.id, email: g.email, name: g.name || g.email, owners: owners,
            soleOwner: !err && owners.length === 1 && owners[0] === lower(email), error: err });
    }
    return out;
}

function runInventory(ctx, cfg, rec) {
    var email = curEmail(rec), archive = rec.get("archiveEmail");
    var inv = { takenAt: new Date().toISOString(), errors: [] };
    var guard = function (name, fn) {
        try { return fn(); }
        catch (err) {
            inv.errors.push({ item: name, error: errText(err), needsScope: (err && err.needsScope) || "" });
            return null;
        }
    };

    inv.apps = guard("connected apps", function () {
        var apps = ctx.admin(SC.security, "GET", DIR + "/users/" + enc(email) + "/tokens");
        return h.asArray(apps && apps.items).map(function (a) {
            var risky = isRisky(a.scopes);
            return { clientId: a.clientId, name: a.displayText || a.clientId, scopes: h.asArray(a.scopes),
                nativeApp: !!a.nativeApp, anonymous: !!a.anonymous, risky: risky.length > 0, riskyScopes: risky };
        });
    });
    inv.appPasswords = guard("app passwords", function () {
        var r = ctx.admin(SC.security, "GET", DIR + "/users/" + enc(email) + "/asps");
        return h.asArray(r && r.items).map(function (p) { return { codeId: p.codeId, name: p.name || "" }; });
    });
    inv.groups = guard("groups", function () { return groupsOfUser(ctx, email); });
    inv.drive = guard("Drive files", function () {
        return countOwned(ctx, email, "'me' in owners and trashed = false", 50000);
    });
    inv.scripts = guard("Apps Script projects", function () {
        var r = ctx.call(email, SC.driveMeta, "GET", DRIVE + "/files?q=" + enc("'me' in owners and mimeType = 'application/vnd.google-apps.script' and trashed = false") +
            "&pageSize=100&fields=" + enc("files(id,name,webViewLink)"));
        return h.asArray(r && r.files).map(function (f) { return { id: f.id, name: f.name, link: f.webViewLink || "" }; });
    });
    inv.exposure = guard("Drive exposure", function () {
        var d = require(__hooks + "/../lib/drive.js");
        var scans = $app.findRecordsByFilter("driveScans", 'kind = "scan" && status = "done"', "-startedAt", 1, 0);
        if (!scans || !scans.length) return { scanned: false };
        var rows = d.queryAll("SELECT COUNT(*) AS n, COALESCE(SUM(isPublic),0) AS pub, COALESCE(SUM(hasLink),0) AS lnk, " +
            "COALESCE(SUM(hasExternalUser),0) AS usr, COALESCE(SUM(hasExternalDomain),0) AS dom FROM driveExposures " +
            "WHERE scanId = {:s} AND ownerEmail = {:o} AND isMembership = 0 AND remediated = 0",
            { s: scans[0].id, o: lower(email) }, { n: 0, pub: 0, lnk: 0, usr: 0, dom: 0 })[0];
        return { scanned: true, scanId: scans[0].id, files: rows.n, public: rows.pub, anyoneWithLink: rows.lnk,
            externalPeople: rows.usr, externalDomain: rows.dom };
    });
    inv.storage = guard("storage", function () { return storageOf(ctx, email); });
    inv.mailCount = guard("mail count", function () {
        var r = ctx.call(email, SC.gmailMeta, "GET", GMAIL + "/users/" + enc(email) + "/profile");
        return { messages: r && r.messagesTotal || 0 };
    });
    inv.mailSize = guard("mail size", function () {
        var total = inv.mailCount ? inv.mailCount.messages : null;
        if (total === null) throw new Error("needs the message count (gmail.metadata)");
        return mailSize(ctx, email, total);
    });
    if (!inv.mailSize && inv.storage) {
        // Fallback when messages cannot be sampled: an UPPER BOUND, and labelled as such.
        inv.mailSize = { bytes: inv.storage.mailApprox, exact: false, sampled: 0, source: "storage", upperBound: true };
    }
    inv.mailSettings = guard("mail settings", function () {
        var out = {};
        try { out.autoForwarding = ctx.call(email, SC.gmailBasic, "GET", GMAIL + "/users/" + enc(email) + "/settings/autoForwarding"); } catch (e1) { out.autoForwarding = null; }
        try { out.delegates = h.asArray(ctx.call(email, SC.gmailSharing, "GET", GMAIL + "/users/" + enc(email) + "/settings/delegates").delegates); } catch (e2) { out.delegates = []; }
        try { out.vacation = ctx.call(email, SC.gmailBasic, "GET", GMAIL + "/users/" + enc(email) + "/settings/vacation"); } catch (e3) { out.vacation = null; }
        return out;
    });
    inv.archiveSpace = guard("archive account space", function () {
        var s = storageOf(ctx, archive);
        var need = inv.mailSize ? Math.round(inv.mailSize.bytes * 1.2) : 0;
        return { freeBytes: s.free, neededBytes: need, enough: s.free === null || s.free >= need };
    });

    // "Move these first"
    var first = [];
    (inv.apps || []).forEach(function (a) {
        if (a.risky) first.push({ kind: "app", title: a.name,
            why: "Connected with access to " + a.riskyScopes.map(function (s) { return s.replace("https://www.googleapis.com/auth/", ""); }).join(", ") +
                ". It will stop working when access is cut; move the integration to a role account first." });
    });
    (inv.scripts || []).forEach(function (s) {
        first.push({ kind: "script", title: s.name, link: s.link,
            why: "Apps Script triggers run as this user and stop when access is cut." });
    });
    (inv.groups || []).forEach(function (g) {
        if (g.soleOwner) first.push({ kind: "group", title: g.name,
            why: "This person is the only owner. The successor can be made owner in the Groups step." });
    });
    if (inv.exposure && inv.exposure.scanned && inv.exposure.files > 0) {
        first.push({ kind: "exposure", title: inv.exposure.files + " files shared outside the organisation",
            why: "They move to the successor with their sharing intact. Review them on the Drive exposure page." });
    }
    inv.moveFirst = first;
    inv.riskyApps = (inv.apps || []).filter(function (a) { return a.risky; }).length;
    return inv;
}

// ── Step 2: cut access ───────────────────────────────────────────────────────

function randomPassword() {
    // 32 random characters, with the classes Google's policy expects. Never logged.
    return $security.randomString(28) + "aA1!";
}

function runCutAccess(ctx, rec, dryRun) {
    var key = enc(ukey(rec)), results = [];
    var rec1 = function (action, target, ok, error) { results.push({ action: action, target: target || "", ok: ok, error: error || "" }); };
    var apps = [], asps = [];
    try { apps = h.asArray(ctx.admin(SC.security, "GET", DIR + "/users/" + key + "/tokens").items); }
    catch (e1) { if (e1.isScopeError) throw e1; rec1("list apps", "", false, errText(e1)); }
    try { asps = h.asArray(ctx.admin(SC.security, "GET", DIR + "/users/" + key + "/asps").items); }
    catch (e2) { if (e2.isScopeError) throw e2; rec1("list app passwords", "", false, errText(e2)); }

    var plan = { resetPassword: true, revokeApps: apps.map(function (a) { return a.displayText || a.clientId; }),
        deleteAppPasswords: asps.map(function (p) { return p.name || p.codeId; }), invalidateBackupCodes: true, signOut: true };
    if (dryRun) return { dryRun: true, plan: plan, results: results };

    var attempt = function (action, target, fn) {
        try { fn(); rec1(action, target, true); }
        catch (err) { if (err && err.isScopeError) { rec1(action, target, false, errText(err)); results.needsScope = err.needsScope; } else rec1(action, target, false, errText(err)); }
    };
    attempt("reset password", "", function () {
        ctx.admin(SC.user, "PUT", DIR + "/users/" + key, { password: randomPassword(), changePasswordAtNextLogin: false });
    });
    apps.forEach(function (a) {
        attempt("revoke app", a.displayText || a.clientId, function () {
            ctx.admin(SC.security, "DELETE", DIR + "/users/" + key + "/tokens/" + enc(a.clientId));
        });
    });
    asps.forEach(function (p) {
        attempt("delete app password", p.name || p.codeId, function () {
            ctx.admin(SC.security, "DELETE", DIR + "/users/" + key + "/asps/" + enc(p.codeId));
        });
    });
    attempt("invalidate backup codes", "", function () { ctx.admin(SC.security, "POST", DIR + "/users/" + key + "/verificationCodes/invalidate"); });
    attempt("sign out everywhere", "", function () { ctx.admin(SC.security, "POST", DIR + "/users/" + key + "/signOut"); });
    var failed = results.filter(function (r) { return !r.ok; });
    var needs = results.needsScope || "";
    var out = { dryRun: false, plan: plan, results: results.slice(), failed: failed.length };
    if (needs) out.needsScope = needs;
    return out;
}

// ── Step 3: mail handover ────────────────────────────────────────────────────

function defaultAutoReply(rec, cfg) {
    var company = cfg.get("domain") || "the company";
    return { enabled: true, subject: "I no longer work at " + company,
        message: "I no longer work at " + company + ". Please contact " + rec.get("successorEmail") + " for anything you sent me." };
}

function escHtml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

function runHandover(ctx, cfg, rec, dryRun) {
    var email = curEmail(rec), eu = enc(email);
    var o = (h.asObject(rec.get("options")).handover) || {};
    var plan = [];
    if (o.autoReply && o.autoReply.enabled) {
        var d = defaultAutoReply(rec, cfg);
        plan.push({ action: "auto-reply", subject: o.autoReply.subject || d.subject, message: o.autoReply.message || d.message });
    }
    if (o.forwardTo) plan.push({ action: "forward", to: lower(o.forwardTo) });
    if (o.delegateTo) plan.push({ action: "delegate", to: lower(o.delegateTo) });
    // Once the address has moved, new mail to it goes to the successor or group, so
    // an auto-reply or forwarding on the old mailbox would never be triggered.
    var moved = stepsOf(rec).move_address.status === "done";
    var notNeeded = [];
    if (moved) {
        var mr = h.asObject(stepsOf(rec).move_address.result);
        plan = plan.filter(function (p) {
            if (p.action === "delegate") return true;
            notNeeded.push({ action: p.action, reason: (mr.from || rec.get("userEmail")) + " already delivers to " + (mr.target || rec.get("successorEmail")) + "." });
            return false;
        });
    }
    if (!plan.length) return { dryRun: dryRun, plan: [], results: [], notNeeded: notNeeded, note: notNeeded.length ? "Nothing to do: the address has already moved." : "No handover options chosen." };
    if (dryRun) return { dryRun: true, plan: plan, results: [], notNeeded: notNeeded };

    var results = [];
    plan.forEach(function (p) {
        try {
            if (p.action === "auto-reply") {
                ctx.call(email, SC.gmailBasic, "PUT", GMAIL + "/users/" + eu + "/settings/vacation",
                    { enableAutoReply: true, responseSubject: p.subject, responseBodyHtml: escHtml(p.message).replace(/\n/g, "<br>") });
            } else if (p.action === "forward") {
                try {
                    ctx.call(email, SC.gmailSharing, "POST", GMAIL + "/users/" + eu + "/settings/forwardingAddresses", { forwardingEmail: p.to });
                } catch (fe) { if (h.statusOf(fe) !== 409) throw fe; }   // already exists is fine
                ctx.call(email, SC.gmailSharing, "PUT", GMAIL + "/users/" + eu + "/settings/autoForwarding",
                    { enabled: true, emailAddress: p.to, disposition: "leaveInInbox" });
            } else if (p.action === "delegate") {
                try {
                    ctx.call(email, SC.gmailSharing, "POST", GMAIL + "/users/" + eu + "/settings/delegates", { delegateEmail: p.to });
                } catch (de) { if (h.statusOf(de) !== 409) throw de; }
            }
            results.push({ action: p.action, ok: true });
        } catch (err) {
            results.push({ action: p.action, ok: false, error: errText(err), needsScope: (err && err.needsScope) || "" });
        }
    });
    return { dryRun: false, plan: plan, results: results, failed: results.filter(function (r) { return !r.ok; }).length };
}

// ── Step 5: transfer Drive & Calendar ────────────────────────────────────────

function transferApps(ctx, cfg) {
    var s = settingsOf(cfg);
    if (s.appIds && s.appIds.drive && s.appIds.calendar) return s.appIds;
    var r = ctx.admin(SC.transfer, "GET", DT + "/applications?customerId=my_customer");
    var ids = {};
    h.asArray(r && r.applications).forEach(function (a) {
        var n = lower(a.name);
        if (n.indexOf("drive") > -1) ids.drive = String(a.id);
        else if (n.indexOf("calendar") > -1) ids.calendar = String(a.id);
    });
    if (!ids.drive || !ids.calendar) throw new Error("Could not find the Drive and Calendar transfer applications in this domain.");
    try {
        var st = h.asObject(cfg.get("offboardingSettings")); st.appIds = ids;
        cfg.set("offboardingSettings", st); $app.save(cfg);
    } catch (_) {}
    return ids;
}

function transferBody(rec, ids) {
    return { oldOwnerUserId: rec.get("userId"), newOwnerUserId: rec.get("successorId"),
        applicationDataTransfers: [
            { applicationId: ids.drive, applicationTransferParams: [{ key: "PRIVACY_LEVEL", value: ["PRIVATE", "SHARED"] }] },
            { applicationId: ids.calendar, applicationTransferParams: [{ key: "RELEASE_RESOURCES", value: ["TRUE"] }] }
        ] };
}

function runTransfer(ctx, cfg, rec, dryRun) {
    var ids = transferApps(ctx, cfg);
    var body = transferBody(rec, ids);
    var inv = h.asObject(rec.get("inventory"));
    var note = "Files land in a folder named after " + curEmail(rec) + " in the successor's My Drive. Files in Shared Drives are not affected.";
    if (dryRun) return { dryRun: true, request: body, exposure: inv.exposure || null, note: note };
    var r = ctx.admin(SC.transfer, "POST", DT + "/transfers", body);
    var t = { transferId: r && r.id ? String(r.id) : "", status: (r && r.overallTransferStatusCode) || "new", requestedAt: new Date().toISOString() };
    rec.set("transfer", t); $app.save(rec);
    return { dryRun: false, transferId: t.transferId, status: t.status, note: note };
}

// Poll one pending transfer; returns "completed" | "failed" | "pending".
function pollTransfer(ctx, rec) {
    var t = h.asObject(rec.get("transfer"));
    if (!t.transferId) return "pending";
    var r = ctx.admin(SC.transfer, "GET", DT + "/transfers/" + enc(t.transferId));
    var code = lower(r && r.overallTransferStatusCode);
    t.status = code || t.status;
    rec.set("transfer", t); $app.save(rec);
    if (code === "completed") return "completed";
    if (code === "failed") return "failed";
    return "pending";
}

// ── Step 6: groups ───────────────────────────────────────────────────────────

function runGroups(ctx, rec, dryRun) {
    var email = curEmail(rec), succ = lower(rec.get("successorEmail"));
    var keep = !!((h.asObject(rec.get("options")).groups) || {}).keepMemberships;
    var groups = groupsOfUser(ctx, email);
    var plan = groups.map(function (g) {
        var makeOwner = g.soleOwner && g.owners.indexOf(succ) === -1;
        return { group: g.email, name: g.name, makeSuccessorOwner: makeOwner, remove: !keep };
    });
    if (dryRun) return { dryRun: true, plan: plan, results: [] };

    var results = [];
    groups.forEach(function (g, i) {
        var p = plan[i], ok = true, error = "";
        if (p.makeSuccessorOwner) {
            try {
                var existing = null;
                try { existing = ctx.admin(SC.groupRO, "GET", DIR + "/groups/" + enc(g.id) + "/members/" + enc(succ)); }
                catch (me) { if (h.statusOf(me) !== 404) throw me; }
                if (existing) ctx.admin(SC.groupMember, "PATCH", DIR + "/groups/" + enc(g.id) + "/members/" + enc(succ), { role: "OWNER" });
                else ctx.admin(SC.groupMember, "POST", DIR + "/groups/" + enc(g.id) + "/members", { email: succ, role: "OWNER" });
            } catch (oe) { ok = false; error = "could not make the successor owner: " + errText(oe); }
        }
        // Never leave a group ownerless: if the handover failed, keep the user in it.
        if (p.remove && ok) {
            try { ctx.admin(SC.groupMember, "DELETE", DIR + "/groups/" + enc(g.id) + "/members/" + enc(email)); }
            catch (re) { if (h.statusOf(re) !== 404) { ok = false; error = "could not remove: " + errText(re); } }
        } else if (p.remove && !ok) error += " (left in the group so it keeps an owner)";
        results.push({ group: g.email, ok: ok, error: error, madeOwner: p.makeSuccessorOwner && ok, removed: p.remove && ok });
    });
    return { dryRun: false, plan: plan, results: results, failed: results.filter(function (r) { return !r.ok; }).length };
}

// ── Step 7: suspend ──────────────────────────────────────────────────────────

function runSuspend(ctx, rec, dryRun) {
    var email = curEmail(rec);
    if (dryRun) return { dryRun: true, plan: [{ action: "suspend", user: email }] };
    ctx.admin(SC.user, "PUT", DIR + "/users/" + enc(ukey(rec)), { suspended: true });
    return { dryRun: false, suspended: true };
}

// ── Step 3: move the address ─────────────────────────────────────────────────
//
// Deleting a user and then adding their address as an alias elsewhere does not
// work quickly: Google holds a deleted user's address for 20 days (so the user
// can be restored), and mail to it bounces meanwhile. Instead, BEFORE anything
// is deleted:
//   1. rename the account:  jane@  ->  <prefix>jane@   (Google keeps jane@ on the
//      renamed account as an alias, so no mail is lost while this runs)
//   2. remove that jane@ alias from the renamed account
//   3. add jane@ as an alias on the successor or a group
// The renamed account then goes through the rest of the process (archive,
// transfer, suspend, optional deletion) under its new name.
//
// Each phase checks the current state first, so a phase can be repeated safely.
// The step runs once inline from the route; whatever is left is finished by the
// worker. Google says alias changes can take up to 24 hours to propagate, so
// transient failures are retried every minute for 30 minutes, then every 15
// minutes, and given up after 24 hours. Permanent errors fail at once.

var DEFAULT_PREFIX = "former-";
var MOVE_FAST_MS = 60000, MOVE_FAST_FOR_MS = 30 * 60000, MOVE_SLOW_MS = 15 * 60000, MOVE_GIVE_UP_MS = 24 * 3600000;
var ALIAS_APPEAR_MS = 3 * 60000;   // how long to wait for Google to add the old address as an alias

// Google allows letters, numbers, dashes, underscores, apostrophes and periods.
function prefixError(p) {
    if (!p) return "Enter a prefix for the renamed account, for example former- or fe.";
    if (!/^[a-z0-9][a-z0-9._'-]{0,29}$/.test(p)) return "The prefix may only contain letters, numbers, dashes, underscores, apostrophes and periods, and must start with a letter or number (up to 30 characters).";
    if (p.indexOf("..") > -1) return "The prefix may not contain two periods in a row.";
    return "";
}

function renamedAddress(email, prefix) {
    var at = email.lastIndexOf("@");
    return lower(prefix + email.slice(0, at) + email.slice(at));
}

function moveOptions(cfg, rec) {
    var o = (h.asObject(rec.get("options")).move) || {};
    return { prefix: lower(o.prefix) || settingsOf(cfg).renamePrefix, target: lower(o.target) || lower(rec.get("successorEmail")) };
}

// { kind: "user"|"group"|"", id }
function lookupAddress(ctx, addr) {
    try {
        var u = ctx.admin(SC.userRO, "GET", DIR + "/users/" + enc(addr) + "?fields=" + enc("id,primaryEmail"));
        return { kind: "user", id: u.id, primaryEmail: lower(u.primaryEmail) };
    } catch (e1) { if (e1 && e1.isScopeError) throw e1; if (h.statusOf(e1) !== 404) throw e1; }
    try {
        var g = ctx.admin(SC.groupRO, "GET", DIR + "/groups/" + enc(addr) + "?fields=" + enc("id,email"));
        return { kind: "group", id: g.id };
    } catch (e2) { if (e2 && e2.isScopeError) throw e2; if (h.statusOf(e2) !== 404) throw e2; }
    return { kind: "", id: "" };
}

// Preview: what will happen, and anything that would stop it.
function planMove(ctx, cfg, rec) {
    var mo = moveOptions(cfg, rec);
    var old = lower(rec.get("userEmail"));
    var problems = [];
    var pe = prefixError(mo.prefix);
    if (pe) problems.push(pe);
    var to = pe ? "" : renamedAddress(old, mo.prefix);
    if (to && to.split("@")[0].length > 64) problems.push("The renamed address would be longer than 64 characters before the @. Use a shorter prefix.");
    var already = curEmail(rec) !== old;   // renamed by an earlier run
    if (to && !already) {
        var taken = lookupAddress(ctx, to);
        if (taken.kind && taken.id !== rec.get("userId")) problems.push(to + " is already used by another " + taken.kind + ". Choose a different prefix.");
    }
    var target = lookupAddress(ctx, mo.target);
    if (!target.kind) problems.push(mo.target + " is neither a user nor a group in this domain.");
    else if (target.id === rec.get("userId")) problems.push("The address can't be given to the account that is leaving. Choose the successor or a group.");
    return { from: old, to: already ? curEmail(rec) : to, prefix: mo.prefix, target: mo.target, targetKind: target.kind,
        alreadyRenamed: already, problems: problems,
        steps: [
            "Rename " + old + " to " + (already ? curEmail(rec) : to) + ". The person's sign-in name changes; their sessions were already ended.",
            "Remove " + old + " from the renamed account.",
            "Add " + old + " as an alias on " + mo.target + (target.kind === "group" ? " (a group)" : "") + ". New mail to it arrives there from then on."
        ] };
}

function runMoveStart(ctx, cfg, rec, u, dryRun) {
    var plan = planMove(ctx, cfg, rec);
    if (dryRun) return { dryRun: true, plan: plan };
    if (plan.problems.length) { var e = new Error(plan.problems.join(" ")); e.userError = true; throw e; }
    var opts = h.asObject(rec.get("options"));
    opts.move = { prefix: plan.prefix, target: plan.target };
    rec.set("options", opts); $app.save(rec);
    // the prefix the admin used becomes the default for the next case
    try {
        var cfgRec = $app.findRecordById("users", rec.get("createdBy"));
        var cs = h.asObject(cfgRec.get("offboardingSettings"));
        if (cs.renamePrefix !== plan.prefix) { cs.renamePrefix = plan.prefix; cfgRec.set("offboardingSettings", cs); $app.save(cfgRec); }
    } catch (_) {}
    setStep(rec, "move_address", { status: "running", startedAt: new Date().toISOString(), error: "",
        result: { phase: "rename", from: plan.from, to: plan.to, target: plan.target, kind: plan.targetKind,
            startedAt: Date.now(), phaseSince: Date.now(), attempts: 0, nextAt: 0 } });
    logAction(u, rec, "move_address", "moveStart", false, { from: plan.from, to: plan.to, target: plan.target });
    var outcome = moveTick(ctx, $app.findRecordById("offboardingCases", rec.id), u);
    return { dryRun: false, plan: plan, outcome: outcome };
}

function aliasesOf(ctx, userKey) {
    var me = ctx.admin(SC.userRO, "GET", DIR + "/users/" + enc(userKey) + "?fields=" + enc("id,primaryEmail,aliases"));
    return { primaryEmail: lower(me.primaryEmail), aliases: h.asArray(me.aliases).map(lower) };
}

function aliasOnTarget(ctx, r) {
    try {
        if (r.kind === "group") {
            var g = ctx.admin(SC.groupRO, "GET", DIR + "/groups/" + enc(r.target) + "/aliases");
            return h.asArray(g.aliases).some(function (a) { return lower(a.alias) === r.from; });
        }
        return aliasesOf(ctx, r.target).aliases.indexOf(r.from) > -1;
    } catch (_) { return false; }
}

// Advances the move as far as it can now. Returns done | waiting | retry | failed | idle.
function moveTick(ctx, rec, u) {
    var st = stepsOf(rec).move_address;
    if (st.status !== "running") return "idle";
    var r = h.asObject(st.result);
    if (r.nextAt && r.nextAt > Date.now()) return "waiting";
    u = u || systemUser(rec);
    var key = rec.get("userId");

    var fail = function (msg) {
        setStep(rec, "move_address", { status: "failed", finishedAt: new Date().toISOString(), result: r, error: msg });
        logAction(u, rec, "move_address", "moveFailed", false, { phase: r.phase, error: msg });
        return "failed";
    };
    var later = function (err, what) {
        r.attempts = (r.attempts || 0) + 1;
        r.lastError = errText(err);
        var elapsed = Date.now() - (r.startedAt || Date.now());
        if (elapsed > MOVE_GIVE_UP_MS) {
            return fail("Gave up after 24 hours while " + what + ": " + r.lastError +
                (r.phase === "add_alias" ? " The account is renamed to " + r.to + "; add " + r.from + " as an alias on " + r.target + " in the Admin console." : ""));
        }
        r.nextAt = Date.now() + (elapsed < MOVE_FAST_FOR_MS ? MOVE_FAST_MS : MOVE_SLOW_MS);
        setStep(rec, "move_address", { result: r, error: "Waiting for Google while " + what + " (attempt " + r.attempts + "): " + r.lastError });
        if (r.attempts === 1 || r.attempts % 10 === 0) logAction(u, rec, "move_address", "moveRetry", false, { phase: r.phase, attempt: r.attempts, error: r.lastError });
        return "retry";
    };

    try {
        if (r.phase === "rename") {
            var me = aliasesOf(ctx, key);
            if (me.primaryEmail !== r.to) {
                try { ctx.admin(SC.user, "PUT", DIR + "/users/" + enc(key), { primaryEmail: r.to }); }
                catch (pe) {
                    if (pe && pe.isScopeError) throw pe;
                    var ps = h.statusOf(pe);
                    if (ps === 409 || ps === 400) return fail("Could not rename the account to " + r.to + ": " + errText(pe));
                    return later(pe, "renaming the account");
                }
                logAction(u, rec, "move_address", "rename", false, { from: r.from, to: r.to });
            }
            rec.set("currentEmail", r.to); $app.save(rec);
            r.phase = "remove_alias"; r.phaseSince = Date.now(); r.nextAt = 0;
        }
        if (r.phase === "remove_alias") {
            var cur1 = aliasesOf(ctx, key);
            if (cur1.aliases.indexOf(r.from) > -1) {
                ctx.admin(SC.user, "DELETE", DIR + "/users/" + enc(key) + "/aliases/" + enc(r.from));
                logAction(u, rec, "move_address", "removeAlias", false, { alias: r.from, from: r.to });
                r.phase = "add_alias"; r.phaseSince = Date.now();
            } else if (Date.now() - (r.phaseSince || 0) < ALIAS_APPEAR_MS) {
                // Google adds the old address to the renamed account shortly after the rename
                r.nextAt = Date.now() + MOVE_FAST_MS;
                setStep(rec, "move_address", { result: r, error: "" });
                return "waiting";
            } else {
                r.phase = "add_alias"; r.phaseSince = Date.now();   // it never appeared: nothing to remove
            }
        }
        if (r.phase === "add_alias") {
            try {
                if (r.kind === "group") ctx.admin(SC.group, "POST", DIR + "/groups/" + enc(r.target) + "/aliases", { alias: r.from });
                else ctx.admin(SC.user, "POST", DIR + "/users/" + enc(r.target) + "/aliases", { alias: r.from });
            } catch (ae) {
                if (ae && ae.isScopeError) throw ae;
                if (!(h.statusOf(ae) === 409 && aliasOnTarget(ctx, r))) {
                    // Google may have attached the old address to the renamed account after
                    // we looked: take it off again before the next attempt.
                    if (h.statusOf(ae) === 409) {
                        try {
                            if (aliasesOf(ctx, key).aliases.indexOf(r.from) > -1) {
                                ctx.admin(SC.user, "DELETE", DIR + "/users/" + enc(key) + "/aliases/" + enc(r.from));
                                logAction(u, rec, "move_address", "removeAlias", false, { alias: r.from, from: r.to, late: true });
                            }
                        } catch (_) {}
                    }
                    return later(ae, "adding " + r.from + " to " + r.target);
                }
            }
            logAction(u, rec, "move_address", "addAlias", false, { alias: r.from, to: r.target, kind: r.kind, attempts: r.attempts || 0 });
            r.phase = "done"; r.nextAt = 0;
            setStep(rec, "move_address", { status: "done", finishedAt: new Date().toISOString(), result: r, error: "" });
            return "done";
        }
        setStep(rec, "move_address", { result: r });
        return "waiting";
    } catch (err) {
        if (err && err.isScopeError) return fail(errText(err));
        return later(err, r.phase === "rename" ? "renaming the account" : r.phase === "remove_alias" ? "removing the old address from the renamed account" : "adding the alias");
    }
}

// ── Order rules ──────────────────────────────────────────────────────────────

function stepDone(s) { return s && (s.status === "done" || s.status === "skipped"); }

// Returns "" when the step may run, else the reason it is locked.
// A case is "done" once the account is suspended, but until it is deleted the
// address can still be moved (cases created before that step existed).
function movableAfterDone(rec, step) {
    var c = stepsOf(rec).close.status;
    return step === "move_address" && c !== "done" && c !== "running";
}

function gate(rec, step) {
    var s = stepsOf(rec);
    if (rec.get("status") === "cancelled") return "This case was cancelled.";
    if (rec.get("status") === "done" && !movableAfterDone(rec, step)) return "This case is finished.";
    if (step === "cut_access") {
        if (s.inventory.status !== "done") return "Run the inventory first.";
        if (!rec.get("appsReviewed")) return "Confirm that you have reviewed the connected apps.";
    }
    if (step === "move_address") {
        if (s.move_address.status === "done") return "The address has already been moved.";
        if (s.inventory.status !== "done") return "Run the inventory first.";
        if (!stepDone(s.cut_access)) return "Cut access, or skip that step, before moving the address: the person signs in with it.";
        if (s.close.status === "done" || s.close.status === "running") return "The account has already been deleted.";
    }
    if (step === "suspend") {
        if (!stepDone(s.move_address)) return "Move the address, or skip that step, before suspending.";
        if (!stepDone(s.archive_mail)) return "Archive the mailbox, or skip that step, before suspending: a suspended account may no longer be readable.";
        if (!stepDone(s.transfer)) return "Transfer Drive and Calendar, or skip that step, before suspending.";
    }
    if (step === "close") {
        if (s.suspend.status !== "done") return "Suspend the account first.";
    }
    if (s[step] && s[step].status === "running") return "This step is already running.";
    return "";
}



// ── Step 4: archive mail ─────────────────────────────────────────────────────
//
// Copies every message of the leaver into the archive account, byte for byte, via
// the Go sidecar (PocketBase's JS cannot send binary request bodies). Progress is
// on the case record (cursor per list page + position in the page) and in
// offboardingArchived (one row per copied message), so a restart or a rate limit
// resumes without copying anything twice.

function copyUrl() {
    var env = $os.getenv("GWS_COPY_URL");
    if (env) return env;
    var signer = $os.getenv("GWS_SIGNER_URL") || "http://localhost:9999/sign";
    return signer.replace(/\/sign\/?$/, "") + "/gmail/copy";
}

var SYSTEM_LABEL_NAMES = { INBOX: "Inbox", SENT: "Sent", DRAFT: "Drafts", IMPORTANT: "Important" };
var RATE_REASONS = ["ratelimitexceeded", "userratelimitexceeded", "quotaexceeded", "dailylimitexceeded"];

function archiveState(rec) {
    var a = h.asObject(rec.get("archive"));
    a.labelMap = a.labelMap || {};
    a.errors = a.errors || [];
    ["listed", "copied", "skipped", "failed", "bytes", "deduped", "pageIdx", "pausedUntil"].forEach(function (k) { a[k] = a[k] || 0; });
    a.pageToken = a.pageToken || "";
    return a;
}

// Reload before saving so a worker never overwrites an option or review tick the
// admin changed meanwhile, and so a cancel is noticed.
function saveArchive(rec, a) {
    var fresh = $app.findRecordById("offboardingCases", rec.id);
    if (fresh.get("status") === "cancelled") return false;
    fresh.set("archive", a);
    $app.save(fresh);
    return true;
}

function archiveParentLabel(rec) {
    var d = new Date();
    var ym = d.getUTCFullYear() + "-" + (d.getUTCMonth() < 9 ? "0" : "") + (d.getUTCMonth() + 1);
    return "Offboarded/" + rec.get("userEmail") + " (" + ym + ")";
}

function runArchiveStart(ctx, rec, dryRun) {
    var o = (h.asObject(rec.get("options")).archive) || {};
    var inv = h.asObject(rec.get("inventory"));
    var cur = archiveState(rec);
    var parent = cur.parentLabel || archiveParentLabel(rec);
    var plan = { from: curEmail(rec), to: rec.get("archiveEmail"), parentLabel: parent,
        includeSpamTrash: !!o.includeSpamTrash,
        labels: "Each label becomes a sublabel of the parent; Inbox, Sent and Drafts become sublabels too. The archive account's own Inbox and Sent are never used. Read and starred state is kept.",
        estimatedMessages: inv.mailCount ? inv.mailCount.messages : null,
        freeBytes: inv.archiveSpace ? inv.archiveSpace.freeBytes : null,
        neededBytes: inv.archiveSpace ? inv.archiveSpace.neededBytes : null,
        enoughSpace: inv.archiveSpace ? inv.archiveSpace.enough : null,
        resumes: cur.copied > 0 };
    if (dryRun) return { dryRun: true, plan: plan };
    // re-running after a failure keeps what was copied and starts the listing over
    var a = { parentLabel: parent, startedAt: cur.startedAt || new Date().toISOString(), includeSpamTrash: !!o.includeSpamTrash,
        pageToken: "", pageIdx: 0, labelMap: cur.labelMap || {}, labelsReady: !!cur.labelsReady,
        listed: 0, copied: cur.copied || 0, skipped: 0, failed: 0, bytes: cur.bytes || 0, deduped: 0, errors: [], pausedUntil: 0 };
    rec.set("archive", a); $app.save(rec);
    return { dryRun: false, started: true, plan: plan };
}

function ensureArchiveLabels(ctx, rec, a) {
    var user = curEmail(rec), dst = rec.get("archiveEmail");
    var SRC = SC.gmailRead, DST = SC.gmailLabels;
    var src = h.asArray(ctx.call(user, SRC, "GET", GMAIL + "/users/" + enc(user) + "/labels").labels);
    var existing = null;
    var create = function (name) {
        try {
            var r = ctx.call(dst, DST, "POST", GMAIL + "/users/" + enc(dst) + "/labels",
                { name: name, labelListVisibility: "labelShow", messageListVisibility: "show" });
            return r.id;
        } catch (err) {
            if (h.statusOf(err) !== 409) throw err;
            if (!existing) existing = h.asArray(ctx.call(dst, DST, "GET", GMAIL + "/users/" + enc(dst) + "/labels").labels);
            var hit = existing.filter(function (l) { return l.name === name; })[0];
            if (!hit) throw err;
            return hit.id;
        }
    };
    var map = a.labelMap || {};
    var parentId = create(a.parentLabel);
    map["*"] = parentId;                       // every message is filed under the parent
    map.UNREAD = "UNREAD"; map.STARRED = "STARRED";   // read state and stars survive
    src.forEach(function (l) {
        if (map[l.id]) return;
        var name = "";
        if (l.type === "user") name = l.name;
        else if (SYSTEM_LABEL_NAMES[l.id]) name = SYSTEM_LABEL_NAMES[l.id];
        else if (a.includeSpamTrash && l.id === "SPAM") name = "Spam";
        else if (a.includeSpamTrash && l.id === "TRASH") name = "Trash";
        if (name) map[l.id] = create(a.parentLabel + "/" + name);
    });
    a.labelMap = map; a.labelsReady = true;
}

// One message through the sidecar. Never throws for Google's answers: returns
// { ok, bytes, dstId } or { ok:false, status, reason, retryAfter, message }.
function copyMessage(srcToken, dstToken, user, dst, id, labelMap) {
    var resp;
    try {
        resp = $http.send({ url: copyUrl(), method: "POST", timeout: 130,
            body: JSON.stringify({ srcToken: srcToken, dstToken: dstToken, srcUser: user, dstUser: dst, messageId: id, labelMap: labelMap }),
            headers: { "Content-Type": "application/json" } });
    } catch (ne) { return { ok: false, status: 0, reason: "network", message: errText(ne) }; }
    var j = resp.json || {};
    if (resp.statusCode === 200 && j.ok) return { ok: true, bytes: j.bytes || 0, dstId: j.dstId || "" };
    return { ok: false, status: j.status || resp.statusCode, reason: lower(j.reason), retryAfter: j.retryAfter || 0, message: j.message || ("sidecar " + resp.statusCode) };
}

function alreadyCopied(caseId, ids) {
    if (!ids.length) return {};
    var d = require(__hooks + "/../lib/drive.js");
    var rows = d.queryAll("SELECT sourceId FROM offboardingArchived WHERE caseId = {:c} AND sourceId IN (SELECT value FROM json_each({:ids}))",
        { c: caseId, ids: JSON.stringify(ids) }, { sourceId: "" });
    var set = {};
    rows.forEach(function (r) { set[r.sourceId] = true; });
    return set;
}

function isRate(res) {
    return res.status === 429 || (res.status === 403 && RATE_REASONS.indexOf(res.reason) > -1) || res.reason === "ratelimitexceeded";
}

// Work on one archiving case until the budget is spent.
// Returns "progress" | "paused" | "stalled" | "done" | "failed" | "cancelled".
function archiveTick(ctx, rec, budgetMs) {
    var t0 = Date.now();
    var user = curEmail(rec), dst = rec.get("archiveEmail");
    var a = archiveState(rec);
    if (a.pausedUntil && a.pausedUntil > Date.now()) return "paused";
    a.pausedUntil = 0;

    var srcToken, dstToken;
    try {
        srcToken = ctx.token(user, SC.gmailRead);
        dstToken = ctx.token(dst, SC.gmailInsert + " " + SC.gmailLabels);
    } catch (te) {
        return failArchive(rec, a, isScopeProblem(te)
            ? "Scope not authorised for domain-wide delegation. Add " + SC.gmailRead + ", " + SC.gmailInsert + " and " + SC.gmailLabels + " in Admin console → Security → API controls."
            : errText(te));
    }
    var progressed = 0;
    try {
        if (!a.labelsReady) { ensureArchiveLabels(ctx, rec, a); if (!saveArchive(rec, a)) return "cancelled"; progressed++; }
        for (;;) {
            if (Date.now() - t0 > budgetMs) { saveArchive(rec, a); return progressed ? "progress" : "stalled"; }
            var url = GMAIL + "/users/" + enc(user) + "/messages?maxResults=500" + (a.includeSpamTrash ? "&includeSpamTrash=true" : "") +
                (a.pageToken ? "&pageToken=" + enc(a.pageToken) : "");
            var page = ctx.call(user, SC.gmailRead, "GET", url);
            var ids = h.asArray(page && page.messages).map(function (m) { return m.id; });
            var next = (page && page.nextPageToken) || "";
            // count a page's messages once, even if the page is re-listed after a restart
            var pageKey = a.pageToken || "first";
            if (a.listedKey !== pageKey) { a.listed += ids.length; a.listedKey = pageKey; if (!saveArchive(rec, a)) return "cancelled"; }
            var done = alreadyCopied(rec.id, ids);
            var lastSave = Date.now();
            for (var i = a.pageIdx; i < ids.length; i++) {
                if (Date.now() - t0 > budgetMs) { a.pageIdx = i; saveArchive(rec, a); return "progress"; }
                var id = ids[i];
                if (done[id]) { a.deduped++; a.pageIdx = i + 1; continue; }
                var res = copyMessage(srcToken, dstToken, user, dst, id, a.labelMap);
                if (res.ok) {
                    try {
                        var row = new Record($app.findCollectionByNameOrId("offboardingArchived"));
                        row.set("caseId", rec.id); row.set("sourceId", id); $app.save(row);
                    } catch (_) { /* unique index: already recorded, which is fine */ }
                    a.copied++; a.bytes += res.bytes; progressed++;
                } else if (res.status === 404) {
                    a.skipped++; progressed++;                     // deleted since it was listed
                } else if (isRate(res)) {
                    a.pageIdx = i;
                    a.pausedUntil = Date.now() + Math.max(res.retryAfter || 0, 30) * 1000;
                    saveArchive(rec, a);
                    return "paused";
                } else if (res.status === 401 || (res.status === 403 && /insufficient/i.test(res.message || ""))) {
                    a.pageIdx = i;
                    return failArchive(rec, a, "Scope not authorised for domain-wide delegation. Add " + SC.gmailRead + ", " + SC.gmailInsert +
                        " and " + SC.gmailLabels + " in Admin console → Security → API controls.");
                } else {
                    a.failed++; progressed++;
                    if (a.errors.length < 20) a.errors.push({ id: id, status: res.status, error: res.message });
                }
                a.pageIdx = i + 1;
                // save often enough that the page shows live progress (every 10 messages or 3 s)
                if ((i + 1) % 10 === 0 || Date.now() - lastSave > 3000) { if (!saveArchive(rec, a)) return "cancelled"; lastSave = Date.now(); }
            }
            // page finished: cursor moves to the next list page
            a.pageToken = next; a.pageIdx = 0;
            if (!saveArchive(rec, a)) return "cancelled";
            if (!next) return finishArchive(rec, a);
            progressed++;
        }
    } catch (err) {
        if (err && err.isScopeError) return failArchive(rec, a, errText(err));
        a.errors.push({ id: "", status: 0, error: errText(err) });
        saveArchive(rec, a);
        return progressed ? "progress" : "stalled";
    }
}

function archiveResult(a) {
    return { listed: a.listed, copied: a.copied, skipped: a.skipped, failed: a.failed, bytes: a.bytes, deduped: a.deduped, parentLabel: a.parentLabel };
}

function finishArchive(rec, a) {
    var fresh = $app.findRecordById("offboardingCases", rec.id);
    fresh.set("archive", a); $app.save(fresh);
    var failed = a.failed > 0;
    setStep(fresh, "archive_mail", { status: failed ? "failed" : "done", finishedAt: new Date().toISOString(), result: archiveResult(a),
        error: failed ? (a.failed + " message(s) could not be copied. Run the step again to retry them.") : "" });
    logAction({ id: fresh.get("createdBy"), email: "system" }, fresh, "archive_mail", "archive", false,
        { copied: a.copied, failed: a.failed, skipped: a.skipped, bytes: a.bytes });
    return failed ? "failed" : "done";
}

function failArchive(rec, a, msg) {
    var fresh = $app.findRecordById("offboardingCases", rec.id);
    fresh.set("archive", a); $app.save(fresh);
    setStep(fresh, "archive_mail", { status: "failed", finishedAt: new Date().toISOString(), result: archiveResult(a), error: msg });
    logAction({ id: fresh.get("createdBy"), email: "system" }, fresh, "archive_mail", "archive", false, { failed: a.failed, error: msg });
    return "failed";
}

// Archived-message rows are only dedupe bookkeeping: drop them once the case has
// been finished for longer than the retention setting.
function purgeArchived(retentionDays) {
    var cut = new Date(Date.now() - retentionDays * 86400000).toISOString().replace("T", " ");
    $app.db().newQuery("DELETE FROM offboardingArchived WHERE caseId IN (SELECT id FROM offboardingCases WHERE status = 'done' AND finishedAt < {:cut})")
        .bind({ cut: cut }).execute();
}


// ── Step 8: close (scheduled deletion + alias) ───────────────────────────────
//
// Deleting a user permanently deletes their data in Google, INCLUDING anything
// held in Vault. Mail survives only in the archive account and Drive only where it
// was transferred. So this is scheduled, needs the address typed to confirm, and
// can be cancelled any time before it runs.

var ALIAS_RETRY_DAYS = 7;

function scheduleClose(ctx, cfg, rec, u, b) {
    var st = rec.get("status");
    if (st === "cancelled") return { code: 409, body: { error: "locked", message: "This case was cancelled." } };
    var s = stepsOf(rec);
    if (s.suspend.status !== "done") return { code: 409, body: { error: "locked", message: "Suspend the account first." } };
    if (s.close.status === "done") return { code: 409, body: { error: "locked", message: "The account was already deleted." } };
    if (s.close.status === "running") return { code: 409, body: { error: "locked", message: "Deletion has already happened; only the alias is still being added." } };
    if (!lower(b.confirmEmail) || [lower(rec.get("userEmail")), curEmail(rec)].indexOf(lower(b.confirmEmail)) === -1) {
        return { code: 400, body: { error: "confirmation_mismatch", message: "Type the person's email address exactly to confirm." } };
    }
    // "delete" is the only choice now: the address is kept by the "Move the
    // address" step BEFORE deletion. "delete_only" is the old name for it;
    // "delete_and_alias" is still accepted from API callers and is carried out
    // by moving the address first, then deleting.
    var action = String(b.closeAction || "delete");
    if (action === "delete_only") action = "delete";
    if (["delete", "delete_and_alias"].indexOf(action) === -1) return { code: 400, body: { error: "invalid_request", message: "closeAction must be delete" } };
    var at = Date.parse(b.closeAt);
    if (b.closeAt === undefined || b.closeAt === null || b.closeAt === "") at = Date.now() + settingsOf(cfg).closeDelayDays * 86400000;
    if (isNaN(at) || at <= Date.now()) return { code: 400, body: { error: "invalid_request", message: "closeAt must be a date in the future." } };

    var target = lower(b.aliasTarget) || lower(rec.get("successorEmail"));
    var kind = "";
    if (action === "delete_and_alias") {
        try { ctx.admin(SC.userRO, "GET", DIR + "/users/" + enc(target) + "?fields=id"); kind = "user"; }
        catch (e1) {
            if (e1 && e1.isScopeError) return { code: 400, body: { error: "scope_not_authorised", message: e1.message, needsScope: e1.needsScope } };
            if (h.statusOf(e1) !== 404) return { code: 502, body: { error: "google_error", message: errText(e1) } };
            try { ctx.admin(SC.groupRO, "GET", DIR + "/groups/" + enc(target) + "?fields=id"); kind = "group"; }
            catch (e2) {
                if (e2 && e2.isScopeError) return { code: 400, body: { error: "scope_not_authorised", message: e2.message, needsScope: e2.needsScope } };
                return { code: 400, body: { error: "invalid_request", message: target + " is neither a user nor a group in this domain." } };
            }
        }
    }
    rec.set("closeAt", new Date(at)); rec.set("closeAction", action); rec.set("aliasTarget", action === "delete_and_alias" ? target : "");
    rec.set("closeConfirmedBy", (u && (u.email || u.id)) || ""); rec.set("status", "waiting_close"); rec.set("finishedAt", null);
    $app.save(rec);
    setStep(rec, "close", { status: "scheduled", scheduledFor: new Date(at).toISOString(), result: { aliasKind: kind }, error: "" });
    logAction(u, rec, "close", "scheduleClose", false, { closeAt: new Date(at).toISOString(), closeAction: action, aliasTarget: target });
    return { code: 200, body: { ok: true, case: caseView(rec) } };
}

function cancelClose(u, rec) {
    var s = stepsOf(rec);
    if (rec.get("status") !== "waiting_close" || s.close.status !== "scheduled") {
        return { code: 409, body: { error: "locked", message: "No deletion is scheduled for this case." } };
    }
    rec.set("status", "done"); rec.set("closeAt", null); rec.set("closeAction", ""); rec.set("aliasTarget", ""); rec.set("finishedAt", new Date());
    $app.save(rec);
    setStep(rec, "close", { status: "pending", scheduledFor: null, result: null, error: "" });
    logAction(u, rec, "close", "cancelClose", false, { cancelled: true });
    return { code: 200, body: { ok: true, case: caseView(rec) } };
}

function addAlias(ctx, rec) {
    var kind = (h.asObject(stepsOf(rec).close.result) || {}).aliasKind || "user";
    var target = rec.get("aliasTarget"), alias = rec.get("userEmail");
    if (kind === "group") ctx.admin(SC.group, "POST", DIR + "/groups/" + enc(target) + "/aliases", { alias: alias });
    else ctx.admin(SC.user, "POST", DIR + "/users/" + enc(target) + "/aliases", { alias: alias });
}

function systemUser(rec) { return { id: rec.get("createdBy"), email: "system" }; }

// Cases deleted under the old flow ("delete, then add the alias") wait for Google
// to release the address, which it holds for 20 days. Recovery: restore the
// account, keep it suspended, move the address the new way, then delete again.
// Deletion was already confirmed when it was scheduled.
function recoverAddress(ctx, cfg, rec, u, b) {
    var s = stepsOf(rec), close = s.close, res = h.asObject(close.result);
    if (!(close.status === "running" && res.aliasPending)) {
        return { code: 409, body: { error: "locked", message: "Only a case waiting to add the alias after deletion can be recovered." } };
    }
    var prefix = lower(b.prefix) || settingsOf(cfg).renamePrefix;
    var pe = prefixError(prefix);
    if (pe) return { code: 400, body: { error: "invalid_request", message: pe } };
    var key = rec.get("userId");
    if (!key) return { code: 409, body: { error: "locked", message: "This case has no Google user id, so the account cannot be restored automatically." } };
    try {
        ctx.admin(SC.user, "POST", DIR + "/users/" + enc(key) + "/undelete", { orgUnitPath: "/" });
    } catch (ue) {
        if (ue && ue.isScopeError) return { code: 400, body: { error: "scope_not_authorised", message: ue.message, needsScope: ue.needsScope } };
        return { code: 502, body: { error: "google_error", message: "Google could not restore the account (it may be more than 20 days since deletion): " + errText(ue) } };
    }
    logAction(u, rec, "close", "restore", false, { restored: true, reason: "move the address before deleting" });
    try { ctx.admin(SC.user, "PUT", DIR + "/users/" + enc(key), { suspended: true }); }
    catch (se) { logAction(u, rec, "close", "restore", false, { suspendError: errText(se) }); }

    var opts = h.asObject(rec.get("options"));
    opts.move = { prefix: prefix, target: lower(rec.get("aliasTarget")) || lower(rec.get("successorEmail")) };
    rec.set("options", opts);
    rec.set("closeAction", "delete"); rec.set("closeAt", new Date()); rec.set("status", "waiting_close"); rec.set("finishedAt", null);
    $app.save(rec);
    setStep(rec, "close", { status: "scheduled", scheduledFor: new Date().toISOString(), error: "", result: { aliasKind: res.aliasKind || "user", recovered: true } });

    var plan = planMove(ctx, cfg, rec);
    if (plan.problems.length) {
        setStep(rec, "move_address", { status: "failed", error: plan.problems.join(" ") });
        rec.set("status", "in_progress"); rec.set("closeAt", null); $app.save(rec);
        setStep(rec, "close", { status: "pending", scheduledFor: null, result: null, error: "The account was restored and is suspended. Fix the problem in Move the address, run it, then schedule deletion again." });
        return { code: 400, body: { error: "invalid_request", message: plan.problems.join(" "), case: caseView(rec) } };
    }
    setStep(rec, "move_address", { status: "running", startedAt: new Date().toISOString(), error: "",
        result: { phase: "rename", from: plan.from, to: plan.to, target: plan.target, kind: plan.targetKind,
            startedAt: Date.now(), phaseSince: Date.now(), attempts: 0, nextAt: 0 } });
    logAction(u, rec, "move_address", "moveStart", false, { from: plan.from, to: plan.to, target: plan.target, recovery: true });
    var outcome = moveTick(ctx, $app.findRecordById("offboardingCases", rec.id), u);
    return { code: 200, body: { ok: true, outcome: outcome, case: caseView($app.findRecordById("offboardingCases", rec.id)) } };
}

// Worker: run a due deletion, or retry a pending alias (cases deleted before the
// "Move the address" step existed). Returns a short outcome.
function closeTick(ctx, rec, cfg) {
    var s = stepsOf(rec), close = s.close;
    var u = systemUser(rec);
    var res = h.asObject(close.result);

    // 2nd phase: the account is gone, the alias is still to be added (retried daily)
    if (close.status === "running" && res.aliasPending) {
        if (res.nextAttemptAt && Date.parse(res.nextAttemptAt) > Date.now()) return "waiting";
        res.attempts = (res.attempts || 0) + 1;
        try {
            addAlias(ctx, rec);
            setStep(rec, "close", { status: "done", finishedAt: new Date().toISOString(), error: "", result: { deleted: true, aliasAdded: true, attempts: res.attempts, aliasKind: res.aliasKind } });
            rec.set("status", "done"); rec.set("finishedAt", new Date()); $app.save(rec);
            logAction(u, rec, "close", "close", false, { aliasAdded: true, attempts: res.attempts });
            return "done";
        } catch (ae) {
            logAction(u, rec, "close", "aliasRetry", false, { attempt: res.attempts, error: errText(ae) });
            if (res.attempts >= ALIAS_RETRY_DAYS) {
                setStep(rec, "close", { status: "failed", finishedAt: new Date().toISOString(),
                    error: "The account was deleted but " + rec.get("userEmail") + " could not be added as an alias after " + res.attempts + " attempts: " + errText(ae), result: res });
                rec.set("status", "done"); rec.set("finishedAt", new Date()); $app.save(rec);
                return "failed";
            }
            res.nextAttemptAt = new Date(Date.now() + 86400000).toISOString();
            setStep(rec, "close", { result: res, error: "Alias not added yet (attempt " + res.attempts + " of " + ALIAS_RETRY_DAYS + "): " + errText(ae) });
            return "retry";
        }
    }

    // An address move must finish before the account is deleted.
    if (s.move_address.status === "running") return "waiting";
    // Scheduled with "delete and alias" before the move step existed: move the
    // address now, delete after. (Deleting first would hold the address for 20 days.)
    if (rec.get("closeAction") === "delete_and_alias" && s.move_address.status !== "done") {
        var opts = h.asObject(rec.get("options"));
        opts.move = { prefix: (opts.move && opts.move.prefix) || (cfg ? settingsOf(cfg).renamePrefix : DEFAULT_PREFIX),
            target: lower(rec.get("aliasTarget")) || lower(rec.get("successorEmail")) };
        rec.set("options", opts); $app.save(rec);
        var plan = planMove(ctx, cfg || rec, rec);
        if (plan.problems.length) {
            rec.set("status", "in_progress"); rec.set("closeAt", null); $app.save(rec);
            setStep(rec, "close", { status: "failed", finishedAt: new Date().toISOString(), error: "Deletion was not carried out. The address could not be moved first: " + plan.problems.join(" ") });
            return "aborted";
        }
        setStep(rec, "move_address", { status: "running", startedAt: new Date().toISOString(), error: "",
            result: { phase: "rename", from: plan.from, to: plan.to, target: plan.target, kind: plan.targetKind,
                startedAt: Date.now(), phaseSince: Date.now(), attempts: 0, nextAt: 0 } });
        logAction(u, rec, "move_address", "moveStart", false, { from: plan.from, to: plan.to, target: plan.target, beforeDeletion: true });
        moveTick(ctx, $app.findRecordById("offboardingCases", rec.id), u);
        return "waiting";
    }

    // 1st phase: due. Re-check the prerequisites, because things may have changed.
    var missing = [];
    if (!stepDone(s.archive_mail)) missing.push("the mail archive");
    if (!stepDone(s.transfer)) missing.push("the Drive and Calendar transfer");
    if (s.suspend.status !== "done") missing.push("suspension");
    if (missing.length) {
        var why = "Deletion was not carried out: " + missing.join(", ") + " is no longer done or skipped.";
        rec.set("status", "in_progress"); rec.set("closeAt", null); $app.save(rec);
        setStep(rec, "close", { status: "failed", finishedAt: new Date().toISOString(), error: why });
        logAction(u, rec, "close", "close", false, { aborted: true, reason: why });
        return "aborted";
    }
    try {
        ctx.admin(SC.user, "DELETE", DIR + "/users/" + enc(ukey(rec)));
    } catch (de) {
        if (h.statusOf(de) !== 404) {
            rec.set("status", "in_progress"); rec.set("closeAt", null); $app.save(rec);
            setStep(rec, "close", { status: "failed", finishedAt: new Date().toISOString(), error: "Could not delete the account: " + errText(de) });
            logAction(u, rec, "close", "close", false, { aborted: true, error: errText(de) });
            return "failed";
        }
    }
    logAction(u, rec, "close", "close", false, { deleted: true, account: curEmail(rec) });
    // The address was moved before deletion (or the admin chose not to keep it).
    if (rec.get("closeAction") !== "delete_and_alias" || stepsOf(rec).move_address.status === "done") {
        setStep(rec, "close", { status: "done", finishedAt: new Date().toISOString(), error: "", result: { deleted: true } });
        rec.set("status", "done"); rec.set("finishedAt", new Date()); $app.save(rec);
        return "done";
    }
    var kind = res.aliasKind || "user";
    setStep(rec, "close", { status: "running", result: { deleted: true, aliasPending: true, attempts: 0, aliasKind: kind } });
    return closeTick(ctx, $app.findRecordById("offboardingCases", rec.id));   // first alias attempt now
}

// ── Running one step ─────────────────────────────────────────────────────────

// Returns { code, body }. `dryRun` defaults to TRUE at the route; only an explicit
// false changes anything.
function execStep(ctx, cfg, rec, u, step, dryRun) {
    if (STEPS.indexOf(step) === -1) return { code: 400, body: { error: "invalid_request", message: "unknown step" } };
    if (step === "close") return { code: 400, body: { error: "invalid_request", message: "Use schedule-close for the final step." } };
    var st = rec.get("status");
    var reason = "";
    if (st === "cancelled") reason = "This case was cancelled.";
    else if (st === "done" && !movableAfterDone(rec, step)) reason = "This case is finished.";
    else if (!dryRun) reason = gate(rec, step);
    if (reason) return { code: 409, body: { error: "locked", message: reason } };

    var real = !dryRun && step !== "inventory";
    if (real) setStep(rec, step, { status: "running", startedAt: new Date().toISOString(), error: "" });
    try {
        var res, status = "done", needs = "";
        if (step === "inventory") {
            res = runInventory(ctx, cfg, rec);
            rec.set("inventory", res); $app.save(rec);
            setStep(rec, "inventory", { status: "done", finishedAt: new Date().toISOString(), result: { risky: res.riskyApps, moveFirst: res.moveFirst.length, errors: res.errors.length }, error: "" });
            logAction(u, rec, step, "inventory", true, { readOnly: true, riskyApps: res.riskyApps, moveFirst: res.moveFirst.length, errors: res.errors.length });
            res = { inventory: res };
        } else {
            if (step === "cut_access") res = runCutAccess(ctx, rec, dryRun);
            else if (step === "handover") res = runHandover(ctx, cfg, rec, dryRun);
            else if (step === "transfer") res = runTransfer(ctx, cfg, rec, dryRun);
            else if (step === "groups") res = runGroups(ctx, rec, dryRun);
            else if (step === "suspend") res = runSuspend(ctx, rec, dryRun);
            else if (step === "archive_mail") res = runArchiveStart(ctx, rec, dryRun);
            else if (step === "move_address") res = runMoveStart(ctx, cfg, rec, u, dryRun);
            var action = { move_address: dryRun ? "movePreview" : "moveRun", archive_mail: "archiveStart", cut_access: "cutAccess", handover: "handover", transfer: "transfer", groups: "groups", suspend: "suspend" }[step];
            var failed = res && res.failed ? res.failed : 0;
            needs = (res && res.needsScope) || "";
            logAction(u, rec, step, action, dryRun, { failed: failed, items: res && res.results ? res.results.length : 0,
                transferId: res && res.transferId || "" });
            if (real) {
                if (step === "transfer") {
                    setStep(rec, "transfer", { status: "running", result: { transferId: res.transferId }, error: "" });
                } else if (step === "archive_mail") {
                    setStep(rec, "archive_mail", { status: "running", error: "", result: null });
                } else if (step === "move_address") {
                    rec = $app.findRecordById("offboardingCases", rec.id);   // moveTick set the status itself
                } else {
                    status = failed > 0 ? "failed" : "done";
                    var firstErr = res && res.results ? (res.results.filter(function (r) { return !r.ok; })[0] || {}).error || "" : "";
                    setStep(rec, step, { status: status, finishedAt: new Date().toISOString(), result: res, error: failed ? (failed + " item(s) failed. " + firstErr) : "" });
                }
                if (rec.get("status") === "draft") { rec.set("status", "in_progress"); rec.set("startedAt", new Date()); $app.save(rec); }
                if (step === "move_address" && rec.get("status") === "done" && stepsOf(rec).move_address.status === "running") {
                    rec.set("status", "in_progress"); rec.set("finishedAt", null); $app.save(rec);   // the worker finishes it
                }
                if (step === "suspend" && status === "done") { rec.set("status", "done"); rec.set("finishedAt", new Date()); $app.save(rec); }
            }
        }
        if (step === "inventory" && rec.get("status") === "draft") { rec.set("status", "in_progress"); rec.set("startedAt", new Date()); $app.save(rec); }
        var body = { ok: true, step: step, dryRun: !!dryRun, result: res, case: caseView(rec, step === "inventory") };
        if (needs) { body.needsScope = needs; }
        return { code: 200, body: body };
    } catch (err) {
        var msg = errText(err);
        if (real) setStep(rec, step, { status: err && err.userError ? "pending" : "failed", finishedAt: new Date().toISOString(), error: msg });
        if (err && err.userError) return { code: 400, body: { error: "invalid_request", message: msg } };
        if (err && err.isScopeError) return { code: 400, body: { error: "scope_not_authorised", message: msg, needsScope: err.needsScope } };
        return { code: 502, body: { error: "google_error", message: msg } };
    }
}

function skipStep(u, rec, step) {
    if (SKIPPABLE.indexOf(step) === -1) return { code: 400, body: { error: "invalid_request", message: "This step cannot be skipped." } };
    var cur = stepsOf(rec)[step];
    if (cur.status === "running") return { code: 409, body: { error: "locked", message: "This step is running." } };
    if (cur.status === "done") return { code: 409, body: { error: "locked", message: "This step is already done." } };
    setStep(rec, step, { status: "skipped", finishedAt: new Date().toISOString() });
    logAction(u, rec, step, "skip", false, { skipped: step });
    return { code: 200, body: { ok: true, case: caseView(rec) } };
}

module.exports = {
    SC: SC, STEPS: STEPS, SKIPPABLE: SKIPPABLE, OPEN: OPEN, DIR: DIR, DT: DT, GMAIL: GMAIL,
    Ctx: Ctx, lower: lower, errText: errText, enc: enc,
    freshSteps: freshSteps, stepsOf: stepsOf, setStep: setStep, caseView: caseView, logAction: logAction,
    settingsOf: settingsOf, validateNewCase: validateNewCase, runInventory: runInventory, runCutAccess: runCutAccess,
    runHandover: runHandover, runTransfer: runTransfer, pollTransfer: pollTransfer, runGroups: runGroups,
    runArchiveStart: runArchiveStart, archiveTick: archiveTick, archiveState: archiveState, purgeArchived: purgeArchived, copyUrl: copyUrl,
    scheduleClose: scheduleClose, cancelClose: cancelClose, closeTick: closeTick, recoverAddress: recoverAddress,
    lookupAddress: lookupAddress, moveTick: moveTick, planMove: planMove, prefixError: prefixError, renamedAddress: renamedAddress, curEmail: curEmail, DEFAULT_PREFIX: DEFAULT_PREFIX,
    runSuspend: runSuspend, execStep: execStep, skipStep: skipStep, gate: gate, stepDone: stepDone, iso: iso, defaultAutoReply: defaultAutoReply, isRisky: isRisky
};
