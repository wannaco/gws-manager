// Cloud Identity policy watch — read-only snapshots + field-level diff.
// See docs/POLICY_WATCH_PLAN.md.
//
// One GET to cloudidentity.googleapis.com/v1/policies, normalised into
// { settingType, scope, value } rows, stored per snapshot. Taking a second
// snapshot diffs it against the previous one and records what changed.
//
// NOTHING HERE WRITES TO GOOGLE. There is no create/patch/delete in this file
// on purpose: the point is to notice that someone changed a policy (or that a
// policy disappeared and the org fell back to Google's default), not to change
// one. The scope covers write as well, but nothing calls it.
//
// Lives in lib/ (not inline in hooks/) for the reason given in DEVELOPMENT.md:
// module-level bindings in a hooks file are invisible inside handlers, but code
// reached through require() is fine.

var h = require(__hooks + "/../lib/helpers.js");
var dr = require(__hooks + "/../lib/drive.js");

var CI = "https://cloudidentity.googleapis.com/v1";
var DIR = "https://admin.googleapis.com/admin/directory/v1";
var SCOPE = "https://www.googleapis.com/auth/cloud-identity.policies";
// Only used to turn an org-unit id into a readable path. Optional: if it fails
// the snapshot still works and the scope shows the raw id.
var ORGUNIT_READ = "https://www.googleapis.com/auth/admin.directory.orgunit.readonly";
var DWD_MESSAGE = "Cloud Identity policies scope not authorised for domain-wide delegation. " +
    "Add " + SCOPE + " in Admin console → Security → API controls → Domain-wide delegation, " +
    "and enable cloudidentity.googleapis.com on the project.";
var KEEP_SNAPSHOTS = 60;

function enc(s) { return encodeURIComponent(s); }
function lower(s) { return dr.lower(s); }
function errText(err) { return String((err && err.message) || err); }

// "dwd"   : scope not delegated -> fail the whole snapshot
// "rate"  : still throttled after withRetry
// "other" : anything else
function errKind(err) {
    var st = h.statusOf(err);
    var reason = lower(err && err.reason);
    if (reason === "unauthorized_client" || st === 401) return "dwd";
    if (h.isRateLimitError(err)) return "rate";
    return "other";
}

// Shape the JSON body + status for a Google error, so every route reports a
// missing DWD scope the same way (same pattern as groups exposure).
function scopeError(err) {
    var k = errKind(err);
    if (k === "dwd") return { status: 400, body: { error: "scope_not_authorised", message: DWD_MESSAGE, needsScope: SCOPE } };
    if (k === "rate") return { status: 429, body: { error: "rate_limited", message: "Google is throttling requests; try again in a minute." } };
    return { status: 500, body: { error: "google_error", message: errText(err) } };
}

// ── Normalisation ────────────────────────────────────────────────────────────

// JSON.stringify with object keys sorted, so two equal values always hash and
// compare the same regardless of the order Google returned them in.
function stableJson(v) {
    if (v === null || v === undefined) return "null";
    if (Array.isArray(v)) {
        var parts = [];
        for (var i = 0; i < v.length; i++) parts.push(stableJson(v[i]));
        return "[" + parts.join(",") + "]";
    }
    if (typeof v === "object") {
        var keys = Object.keys(v).sort();
        var out = [];
        for (var k = 0; k < keys.length; k++) out.push(JSON.stringify(keys[k]) + ":" + stableJson(v[keys[k]]));
        return "{" + out.join(",") + "}";
    }
    return JSON.stringify(v);
}

// PolicyQuery carries the scope as ids: `group` (a group id) and/or `orgUnit`
// (an org-unit id, defaulting to the root). A query with several clauses leaves
// the helper fields empty and only `query` (CEL) is set.
function scopeOf(policy, ouMap) {
    var q = (policy && policy.policyQuery) || {};
    if (q.group) return { kind: "group", id: String(q.group), label: "Group " + q.group };
    if (q.orgUnit) {
        var id = String(q.orgUnit);
        var path = ouMap && ouMap[id];
        return { kind: "ou", id: id, label: path ? ("OU " + path) : ("OU " + id) };
    }
    if (q.query) return { kind: "query", id: String(q.query), label: "Query: " + q.query };
    return { kind: "customer", id: "", label: "All users" };
}

function normalizePolicy(policy, ouMap) {
    var setting = (policy && policy.setting) || {};
    var settingType = String(setting.type || "");
    var sc = scopeOf(policy, ouMap);
    return {
        key: settingType + "|" + sc.kind + ":" + sc.id,
        name: String((policy && policy.name) || ""),
        settingType: settingType,
        // ADMIN = configured by the customer, SYSTEM = configured by Google
        policyType: String((policy && policy.type) || ""),
        scopeKind: sc.kind,
        scopeId: sc.id,
        scopeLabel: sc.label,
        value: (setting.value && typeof setting.value === "object") ? setting.value : {}
    };
}

// ── Google calls ─────────────────────────────────────────────────────────────

function listPolicies(sa, adminEmail) {
    var token = h.googleAccessToken(sa, adminEmail, [SCOPE]);
    var all = [], pt = "", pages = 0;
    do {
        var url = CI + "/policies?pageSize=100";
        if (pt) url += "&pageToken=" + enc(pt);
        var resp = h.googleApiRequest(token, url, "GET", null, { retryOn5xx: true });
        var arr = h.asArray(resp && resp.policies);
        for (var i = 0; i < arr.length; i++) all.push(arr[i]);
        pt = (resp && resp.nextPageToken) || "";
        pages++;
    } while (pt && pages < 50);
    return all;
}

// id -> path, for readable OU scopes. Never fatal.
function ouPaths(sa, adminEmail) {
    var map = {};
    try {
        var token = h.googleAccessToken(sa, adminEmail, [ORGUNIT_READ]);
        var resp = h.googleApiRequest(token, DIR + "/customer/my_customer/orgunits?type=all", "GET");
        var arr = h.asArray(resp && resp.organizationUnits);
        for (var i = 0; i < arr.length; i++) {
            if (arr[i] && arr[i].orgUnitId) map[String(arr[i].orgUnitId)] = String(arr[i].orgUnitPath || "");
        }
    } catch (_) { /* optional */ }
    return map;
}

// ── Diff ─────────────────────────────────────────────────────────────────────

function show(v) {
    if (v === undefined || v === null) return "";
    if (typeof v === "string") return v.length > 400 ? v.slice(0, 400) + "…" : v;
    var s = stableJson(v);
    return s.length > 400 ? s.slice(0, 400) + "…" : s;
}

// prev / next are arrays of normalised rows. Returns [{ key, settingType,
// policyType, scopeKind, scopeId, scopeLabel, kind, field, before, after }].
//
// added   : the policy did not exist before (Google's default applied then)
// removed : the policy is gone (back to default / inherited)
// changed : same policy, same scope, one or more setting.value fields differ
function diffPolicies(prevRows, nextRows) {
    var before = {}, after = {};
    (prevRows || []).forEach(function (r) { if (r && r.key) before[r.key] = r; });
    (nextRows || []).forEach(function (r) { if (r && r.key) after[r.key] = r; });

    var keys = {};
    Object.keys(before).forEach(function (k) { keys[k] = true; });
    Object.keys(after).forEach(function (k) { keys[k] = true; });
    var sorted = Object.keys(keys).sort();

    var out = [];
    for (var i = 0; i < sorted.length; i++) {
        var key = sorted[i], a = before[key], b = after[key];
        var ref = b || a;
        var base = { key: key, settingType: ref.settingType, policyType: ref.policyType,
            scopeKind: ref.scopeKind, scopeId: ref.scopeId, scopeLabel: ref.scopeLabel };
        if (!a) {
            out.push(merge(base, { kind: "added", field: "", before: "", after: show(b.value) }));
            continue;
        }
        if (!b) {
            out.push(merge(base, { kind: "removed", field: "", before: show(a.value), after: "" }));
            continue;
        }
        var va = a.value || {}, vb = b.value || {};
        var fields = {};
        Object.keys(va).forEach(function (f) { fields[f] = true; });
        Object.keys(vb).forEach(function (f) { fields[f] = true; });
        var flist = Object.keys(fields).sort();
        for (var j = 0; j < flist.length; j++) {
            var f = flist[j];
            if (stableJson(va[f]) !== stableJson(vb[f])) {
                out.push(merge(base, { kind: "changed", field: f, before: show(va[f]), after: show(vb[f]) }));
            }
        }
    }
    return out;
}

function merge(a, b) {
    var o = {};
    Object.keys(a).forEach(function (k) { o[k] = a[k]; });
    Object.keys(b).forEach(function (k) { o[k] = b[k]; });
    return o;
}

// Short "settings/gmail.auto_forwarding → enableAutoForwarding: false → true"
// line for the audit webhook.
function changeLine(c) {
    var what = c.kind === "changed"
        ? (c.field + ": " + c.before + " → " + c.after)
        : (c.kind === "added" ? "added" : "removed");
    return c.settingType.replace("settings/", "") + " (" + c.scopeLabel + ") — " + what;
}

// ── Snapshots ────────────────────────────────────────────────────────────────

function latestSnapshot() {
    var recs = $app.findRecordsByFilter("policySnapshots", "", "-takenAt", 1, 0);
    return (recs && recs.length) ? recs[0] : null;
}

function snapshotRows(rec) {
    if (!rec) return [];
    return h.asArray(rec.get("policies"));
}

function snapshotView(rec) {
    if (!rec) return null;
    return {
        id: rec.id,
        takenAt: rec.get("takenAt") || null,
        kind: rec.get("kind") || "",
        actor: rec.get("actor") || "",
        count: rec.get("count") || 0,
        hash: rec.get("hash") || "",
        prevId: rec.get("prevId") || "",
        changesCount: rec.get("changesCount") || 0,
        lastError: rec.get("lastError") || ""
    };
}

function changeView(r) {
    return {
        id: r.id,
        snapshotId: r.get("snapshotId"),
        key: r.get("key"),
        settingType: r.get("settingType"),
        policyType: r.get("policyType"),
        scopeKind: r.get("scopeKind"),
        scopeId: r.get("scopeId"),
        scopeLabel: r.get("scopeLabel"),
        kind: r.get("kind"),
        field: r.get("field"),
        before: r.get("before"),
        after: r.get("after"),
        detectedAt: r.get("detectedAt") || null
    };
}

function pruneSnapshots() {
    var recs = $app.findRecordsByFilter("policySnapshots", "", "-takenAt", 500, 0);
    if (!recs || recs.length <= KEEP_SNAPSHOTS) return;
    for (var i = KEEP_SNAPSHOTS; i < recs.length; i++) {
        var id = recs[i].id;
        try {
            var ch = $app.findRecordsByFilter("policyChanges", "snapshotId = {:s}", "", 1000, 0, { s: id });
            for (var j = 0; j < ch.length; j++) $app.delete(ch[j]);
        } catch (_) {}
        try { $app.delete(recs[i]); } catch (_) {}
    }
}

// Fetch the policies and store a snapshot. Diffs against the previous snapshot
// and records the changes. opts = { kind: "manual"|"cron", actor, userId }.
// Returns { ok, snapshotId, count, changesCount, changes, baseline }.
// Throws on a Google error (caller decides how to report it).
function takeSnapshot(sa, adminEmail, opts) {
    opts = opts || {};
    var raw = listPolicies(sa, adminEmail);
    var ouMap = ouPaths(sa, adminEmail);
    var rows = [];
    for (var i = 0; i < raw.length; i++) rows.push(normalizePolicy(raw[i], ouMap));
    rows.sort(function (a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; });

    var prev = latestSnapshot();
    var prevRows = snapshotRows(prev);
    var changes = prev ? diffPolicies(prevRows, rows) : [];

    var hsh = "";
    try { hsh = String($security.sha256(stableJson(rows.map(function (r) { return [r.key, r.value]; })))); } catch (_) {}

    var coll = $app.findCollectionByNameOrId("policySnapshots");
    var rec = new Record(coll);
    rec.set("takenAt", new Date());
    rec.set("kind", opts.kind || "manual");
    rec.set("actor", opts.actor || "");
    rec.set("count", rows.length);
    rec.set("hash", hsh);
    rec.set("policies", rows);
    rec.set("prevId", prev ? prev.id : "");
    rec.set("changesCount", changes.length);
    $app.save(rec);

    if (changes.length) {
        var ccoll = $app.findCollectionByNameOrId("policyChanges");
        for (var c = 0; c < changes.length; c++) {
            var ch = changes[c];
            var cre = new Record(ccoll);
            cre.set("snapshotId", rec.id);
            cre.set("key", ch.key);
            cre.set("settingType", ch.settingType);
            cre.set("policyType", ch.policyType);
            cre.set("scopeKind", ch.scopeKind);
            cre.set("scopeId", ch.scopeId);
            cre.set("scopeLabel", ch.scopeLabel);
            cre.set("kind", ch.kind);
            cre.set("field", ch.field);
            cre.set("before", ch.before);
            cre.set("after", ch.after);
            cre.set("detectedAt", new Date());
            $app.save(cre);
        }
    }

    pruneSnapshots();

    // Only alert on a real change against a previous snapshot: the first
    // snapshot is a baseline and must not fire a webhook for every policy.
    if (changes.length && opts.userId) {
        var lines = [];
        for (var l = 0; l < changes.length && l < 5; l++) lines.push("• " + changeLine(changes[l]));
        if (changes.length > 5) lines.push("…and " + (changes.length - 5) + " more");
        h.auditLog(opts.userId, "policies.changed", opts.actor || "watch",
            { changes: changes.length, detail: lines.join("\n") });
    }

    return { ok: true, snapshotId: rec.id, count: rows.length, changesCount: changes.length,
        changes: changes, baseline: !prev };
}

function changesQuery(opts) {
    opts = opts || {};
    var where = [], p = {};
    if (opts.snapshotId) { where.push("snapshotId = {:s}"); p.s = String(opts.snapshotId); }
    if (opts.kind) { where.push("kind = {:k}"); p.k = String(opts.kind); }
    if (opts.settingType) { where.push("settingType = {:t}"); p.t = String(opts.settingType); }
    if (opts.since) { where.push("detectedAt >= {:d}"); p.d = new Date(opts.since); }
    return { sql: where.length ? where.join(" AND ") : "", params: p };
}

function recentChanges(opts) {
    opts = opts || {};
    var lim = parseInt(opts.limit, 10); if (isNaN(lim) || lim < 1) lim = 50; if (lim > 500) lim = 500;
    var w = changesQuery(opts);
    var recs = $app.findRecordsByFilter("policyChanges", w.sql, "-detectedAt", lim, 0, w.params);
    var out = [];
    for (var i = 0; i < recs.length; i++) out.push(changeView(recs[i]));
    return out;
}

// ── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
    SCOPE: SCOPE,
    DWD_MESSAGE: DWD_MESSAGE,
    KEEP_SNAPSHOTS: KEEP_SNAPSHOTS,
    errKind: errKind,
    errText: errText,
    scopeError: scopeError,
    stableJson: stableJson,
    normalizePolicy: normalizePolicy,
    diffPolicies: diffPolicies,
    changeLine: changeLine,
    listPolicies: listPolicies,
    ouPaths: ouPaths,
    takeSnapshot: takeSnapshot,
    latestSnapshot: latestSnapshot,
    snapshotRows: snapshotRows,
    snapshotView: snapshotView,
    changeView: changeView,
    recentChanges: recentChanges,
    pruneSnapshots: pruneSnapshots,
    csvRow: dr.csvRow
};
