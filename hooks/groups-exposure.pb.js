// Groups exposure: scan, report, export. See docs/GROUPS_EXPOSURE_PLAN.md.
//
// Kept in its own hooks file, same reasoning as hooks/drive.pb.js: the logic
// lives in lib/groups-exposure.js (module-level code in a hooks file is
// invisible inside handlers, see DEVELOPMENT.md). Every handler repeats the
// same preamble on purpose -- `requireAdmin` must be greppable at each route:
//
//   addCorsHeaders -> authUser -> requireAdmin -> getUserConfig
//
// The data holds group member e-mail addresses, so the helpdesk `user` role
// must not read it either.

// ── Scan lifecycle ───────────────────────────────────────────────────────────

routerAdd("POST", "/gws/groups/scan/start", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var r = g.createScan(t, u.id);
        if (r.error) { e.json(r.status, r); return; }
        e.json(200, { ok: true, scanId: r.scanId });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/groups/scan/cancel", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = JSON.parse(toString(e.request.body) || "{}");
        var rec = $app.findRecordById("groupScans", String(b.id || ""));
        var st = rec.get("status");
        if (st !== "queued" && st !== "running") { e.json(409, { error: "not_running", status: st }); return; }
        rec.set("status", "cancelled");
        rec.set("finishedAt", new Date());
        rec.set("lockedAt", null);
        $app.save(rec);
        e.json(200, { ok: true });
    } catch (err) { e.json(404, { error: "scan_not_found" }); }
});

routerAdd("GET", "/gws/groups/scan/status", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var id = e.request.url.query().get("id");
        var rec = $app.findRecordById("groupScans", id);
        e.json(200, g.scanView(rec, true));
    } catch (err) { e.json(404, { error: "scan_not_found" }); }
});

routerAdd("GET", "/gws/groups/scans", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var recs = $app.findRecordsByFilter("groupScans", g.SCAN_ONLY, "-startedAt", 20, 0);
        var out = [];
        for (var i = 0; i < recs.length; i++) out.push(g.scanView(recs[i], false));
        e.json(200, { scans: out });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Reports ──────────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/groups/exposure/summary", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var scanId = g.resolveScanId(e.request.url.query().get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", empty: true }); return; }
        var scan = $app.findRecordById("groupScans", scanId);
        var tot = g.queryAll(
            "SELECT COUNT(*) AS total, " +
            "COALESCE(SUM(isShadowGroup),0) AS shadow, " +
            "COALESCE(SUM(isPublicJoinable),0) AS joinable, " +
            "COALESCE(SUM(isPublicContent),0) AS content, " +
            "COALESCE(SUM(isPubliclyDiscoverable),0) AS discoverable, " +
            "COALESCE(SUM(isPublicPostable),0) AS postable, " +
            "COALESCE(SUM(hasExternalMembers),0) AS extmembers, " +
            "COALESCE(SUM(externalMembersAllowed),0) AS extallowed, " +
            "COALESCE(SUM(hiddenFromGal),0) AS hidden, " +
            "COALESCE(SUM(orphaned),0) AS orphaned " +
            "FROM groupExposures WHERE scanId = {:s}", { s: scanId },
            { total: 0, shadow: 0, joinable: 0, content: 0, discoverable: 0, postable: 0,
              extmembers: 0, extallowed: 0, hidden: 0, orphaned: 0 })[0];
        var doms = g.queryAll(
            "SELECT COUNT(DISTINCT j.value) AS n FROM groupExposures e, " +
            "json_each(CASE WHEN json_valid(e.externalDomains) THEN e.externalDomains ELSE '[]' END) j " +
            "WHERE e.scanId = {:s}", { s: scanId }, { n: 0 })[0];
        e.json(200, {
            scanId: scanId,
            groupsSeen: scan.get("groupsSeen") || 0,
            totalFlagged: tot.total,
            shadowGroups: tot.shadow,
            publicJoinable: tot.joinable,
            publicContent: tot.content,
            publiclyDiscoverable: tot.discoverable,
            publicPostable: tot.postable,
            externalMembersPresent: tot.extmembers,
            externalMembersAllowed: tot.extallowed,
            hiddenFromGal: tot.hidden,
            orphaned: tot.orphaned,
            externalDomains: doms.n
        });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/groups/exposure/groups", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var scanId = g.resolveScanId(q.get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", total: 0, page: 1, perPage: 50, groups: [] }); return; }
        var page = parseInt(q.get("page") || "1", 10); if (isNaN(page) || page < 1) page = 1;
        var per = parseInt(q.get("perPage") || "50", 10); if (isNaN(per) || per < 1) per = 50;
        if (per > 200) per = 200;
        var w = g.exposureWhere({ scanId: scanId, "class": q.get("class"), domain: q.get("domain"),
            hiddenFromGal: q.get("hiddenFromGal") === "1", orphaned: q.get("orphaned") === "1", q: q.get("q") });
        var total = g.queryAll("SELECT COUNT(*) AS n FROM groupExposures WHERE " + w.sql, w.params, { n: 0 })[0].n;
        var p = {}; Object.keys(w.params).forEach(function (k) { p[k] = w.params[k]; });
        p.lim = per; p.off = (page - 1) * per;
        var rows = g.queryAll("SELECT " + g.ROW_COLS + " FROM groupExposures WHERE " + w.sql +
            " ORDER BY isShadowGroup DESC, groupEmail LIMIT {:lim} OFFSET {:off}", p, g.ROW_SHAPE);
        e.json(200, { scanId: scanId, total: total, page: page, perPage: per, groups: rows.map(g.shapeRow) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/groups/exposure/domains", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var scanId = g.resolveScanId(q.get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", domains: [] }); return; }
        var limit = parseInt(q.get("limit") || "20", 10);
        if (isNaN(limit) || limit < 1) limit = 20;
        if (limit > 200) limit = 200;
        var rows = g.queryAll(
            "SELECT j.value AS domain, COUNT(*) AS groups FROM groupExposures e, " +
            "json_each(CASE WHEN json_valid(e.externalDomains) THEN e.externalDomains ELSE '[]' END) j " +
            "WHERE e.scanId = {:s} GROUP BY j.value ORDER BY groups DESC, domain LIMIT {:l}",
            { s: scanId, l: limit }, { domain: "", groups: 0 });
        e.json(200, { scanId: scanId, domains: rows });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/groups/exposure/export.csv", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var scanId = g.resolveScanId(q.get("scanId"));
        if (!scanId) { e.json(404, { error: "no_scan" }); return; }
        var w = g.exposureWhere({ scanId: scanId, "class": q.get("class"), domain: q.get("domain"),
            hiddenFromGal: q.get("hiddenFromGal") === "1", orphaned: q.get("orphaned") === "1", q: q.get("q") });
        var p = {}; Object.keys(w.params).forEach(function (k) { p[k] = w.params[k]; });
        p.lim = 200000;
        var rows = g.queryAll("SELECT " + g.ROW_COLS + " FROM groupExposures WHERE " + w.sql +
            " ORDER BY groupEmail LIMIT {:lim}", p, g.ROW_SHAPE).map(g.shapeRow);
        var out = g.csvRow(["group_email", "group_name", "classes", "shadow_group", "hidden_from_gal",
            "external_members_allowed", "orphaned", "external_members", "external_domains", "owners", "member_count"]);
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            out += g.csvRow([r.groupEmail, r.groupName, r.classes.join(" "), r.isShadowGroup ? "yes" : "",
                r.hiddenFromGal ? "yes" : "", r.externalMembersAllowed ? "yes" : "", r.orphaned ? "yes" : "",
                r.externalMembers.map(function (x) { return x.email; }).join(" "), r.externalDomains.join(" "),
                r.owners.join(" "), r.memberCount]);
        }
        e.response.header().set("Content-Disposition", 'attachment; filename="groups-exposure-' + scanId + '.csv"');
        e.response.header().set("Cache-Control", "no-store");
        e.blob(200, "text/csv; charset=utf-8", toBytes("﻿" + out));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Phase 2: fix settings and membership, with preview and undo ─────────────

routerAdd("POST", "/gws/groups/remediate", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        // PREVIEW IS THE DEFAULT. Only an explicit false changes anything.
        var dryRun = b.dryRun === false ? false : true;
        var action = String(b.action || "");
        var domains = g.internalDomainList(t);
        var internal = g.domainSet(domains);
        var options = (b.options && typeof b.options === "object") ? b.options : {};
        var bad = g.validateAction(action, options, internal);
        if (bad) { e.json(400, { error: "invalid_request", message: bad }); return; }

        // ids: explicit, or "every unfixed group matching this filter"
        var ids = [];
        if (Array.isArray(b.exposureIds) && b.exposureIds.length) {
            var seen = {};
            b.exposureIds.forEach(function (x) { x = String(x); if (!seen[x]) { seen[x] = 1; ids.push(x); } });
        } else if (b.filter && b.filter.scanId) {
            var f = b.filter;
            var w = g.exposureWhere({ scanId: String(f.scanId), "class": f["class"], domain: f.domain,
                hiddenFromGal: !!f.hiddenFromGal, orphaned: !!f.orphaned, q: f.q, unfixed: true });
            ids = g.queryAll("SELECT id FROM groupExposures WHERE " + w.sql + " LIMIT 5001", w.params, { id: "" })
                .map(function (r) { return r.id; });
        }
        if (!ids.length) { e.json(400, { error: "invalid_request", message: "no groups selected" }); return; }
        if (ids.length > 5000) { e.json(400, { error: "too_many", message: "At most 5,000 groups per request. Narrow the filter." }); return; }
        // Picking specific members only makes sense for one group.
        if (action === "remove_external_members" && options.emails && ids.length > 1) {
            e.json(400, { error: "invalid_request", message: "options.emails can only be used with one group" }); return;
        }
        if (!dryRun && ids.length > 25 && parseInt(b.confirmCount, 10) !== ids.length) {
            e.json(400, { error: "confirm_required", count: ids.length,
                message: "Type the number of groups (" + ids.length + ") to confirm." }); return;
        }

        // Only a REAL change of more than 25 groups runs as a background job.
        // A preview of a large selection checks the first 25 right away (it is
        // read-only), so the admin still sees what will happen.
        if (ids.length > 25 && !dryRun) {
            var active = $app.findRecordsByFilter("groupScans",
                'kind = "remediate" && (status = "queued" || status = "running")', "", 1, 0);
            if (active && active.length) { e.json(409, { error: "job_in_progress", jobId: active[0].id }); return; }
            var rec = new Record($app.findCollectionByNameOrId("groupScans"));
            rec.set("kind", "remediate"); rec.set("status", "queued"); rec.set("createdBy", u.id);
            rec.set("actor", u.email || u.id);
            rec.set("exposureIds", ids); rec.set("action", action);
            rec.set("options", options); rec.set("dryRun", false);
            rec.set("internalDomains", domains); rec.set("groups", []); rec.set("failed", []);
            rec.set("targetIdx", 0); rec.set("targetsDone", 0); rec.set("stallCount", 0);
            rec.set("startedAt", new Date());
            $app.save(rec);
            h.auditLog(u.id, "groups.remediate", u.email || u.id, { action: action, groups: ids.length, dryRun: false });
            e.json(200, { ok: true, job: true, jobId: rec.id, batchId: rec.id, groups: ids.length, dryRun: false });
            return;
        }

        var sc = g.standaloneScanner(sa, t.get("adminEmail") || "", domains);
        var total = ids.length, sampled = total > 25;
        if (sampled) ids = ids.slice(0, 25);
        var batchId = $security.randomString(12);
        var results = [], fatal = "";
        for (var i = 0; i < ids.length && !fatal; i++) {
            var exp = null;
            try { exp = $app.findRecordById("groupExposures", ids[i]); } catch (_) {}
            if (!exp) { results.push({ exposureId: ids[i], status: "skipped", error: "not found" }); continue; }
            try {
                results.push(sc.remediate(exp, { batchId: batchId, action: action, options: options,
                    dryRun: dryRun, actor: u.email || u.id }));
            } catch (err) {
                var k = g.errKind(err);
                if (k === "dwd") fatal = g.dwdWriteMessage(action);
                else results.push({ exposureId: ids[i], groupEmail: exp.get("groupEmail"), name: exp.get("groupName"),
                    status: "failed", error: k === "rate" ? "Google is throttling requests; try again in a minute"
                        : String((err && err.message) || err) });
            }
        }
        var changed = results.filter(function (r) { return r.status === "done"; }).length;
        h.auditLog(u.id, "groups.remediate", u.email || u.id, { action: action, groups: total, dryRun: dryRun });
        if (fatal) {
            e.json(400, { error: "scope_not_authorised", message: fatal, needsScope: g.scopeFor(action), results: results }); return;
        }
        e.json(200, { ok: true, job: false, batchId: batchId, dryRun: dryRun, groups: total, sampled: sampled,
            previewed: ids.length, groupsChanged: changed, results: results });
    } catch (err2) { e.json(500, { error: "internal_error", message: String((err2 && err2.message) || err2) }); }
});

routerAdd("GET", "/gws/groups/remediations", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var page = parseInt(q.get("page") || "1", 10); if (isNaN(page) || page < 1) page = 1;
        var per = parseInt(q.get("perPage") || "25", 10); if (isNaN(per) || per < 1) per = 25; if (per > 100) per = 100;
        var where = ["1 = 1"], p = {};
        if (q.get("scanId")) { where.push("scanId = {:scan}"); p.scan = q.get("scanId"); }
        if (q.get("batchId")) { where.push("batchId = {:batch}"); p.batch = q.get("batchId"); }
        if (q.get("exposureId")) { where.push("exposureId = {:exp}"); p.exp = q.get("exposureId"); }
        if (q.get("hideDryRun") === "1") where.push("dryRun = 0");
        var w = where.join(" AND ");
        var total = g.queryAll("SELECT COUNT(*) AS n FROM groupRemediations WHERE " + w, p, { n: 0 })[0].n;
        var p2 = {}; Object.keys(p).forEach(function (k) { p2[k] = p[k]; });
        p2.lim = per; p2.off = (page - 1) * per;
        var rows = g.queryAll("SELECT id, exposureId, groupEmail, groupName, batchId, action, options, dryRun, status, " +
            "settingsChanged, membersChanged, error, actor, createdAt, undoneAt FROM groupRemediations WHERE " + w +
            " ORDER BY createdAt DESC, id LIMIT {:lim} OFFSET {:off}", p2,
            { id: "", exposureId: "", groupEmail: "", groupName: "", batchId: "", action: "", options: "", dryRun: 0,
              status: "", settingsChanged: "", membersChanged: "", error: "", actor: "", createdAt: "", undoneAt: "" });
        e.json(200, { total: total, page: page, perPage: per, remediations: rows.map(function (r) {
            var sc = {}; try { sc = JSON.parse(String(r.settingsChanged || "{}")) || {}; } catch (_) {}
            var mc = g.parseJsonCol(r.membersChanged);
            return { id: r.id, exposureId: r.exposureId, groupEmail: r.groupEmail, groupName: r.groupName,
                batchId: r.batchId, action: r.action, dryRun: !!r.dryRun, status: r.status,
                settingsChanged: sc, membersChanged: mc, error: r.error, actor: r.actor,
                createdAt: r.createdAt, undoneAt: r.undoneAt || null,
                canUndo: g.canUndo(!!r.dryRun, r.status, sc, mc) };
        }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/groups/remediations/undo", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var ids = [];
        if (Array.isArray(b.ids) && b.ids.length) ids = b.ids.map(String);
        else if (b.batchId) {
            // newest first, so several fixes to the same group unwind in reverse order
            ids = g.queryAll("SELECT id FROM groupRemediations WHERE batchId = {:b} AND dryRun = 0 AND " +
                "status IN ('done','failed','undo_failed') ORDER BY createdAt DESC",
                { b: String(b.batchId) }, { id: "" }).map(function (r) { return r.id; });
        }
        if (!ids.length) { e.json(400, { error: "invalid_request", message: "nothing to undo" }); return; }
        var CAP = 50, todo = ids.slice(0, CAP);
        var sc = g.standaloneScanner(sa, t.get("adminEmail") || "", g.internalDomainList(t));
        var results = [], fatal = "", fatalScope = "";
        for (var i = 0; i < todo.length && !fatal; i++) {
            var row = null;
            try { row = $app.findRecordById("groupRemediations", todo[i]); } catch (_) {}
            if (!row) { results.push({ id: todo[i], status: "skipped", error: "not found" }); continue; }
            try { results.push(sc.undo(row)); }
            catch (err) {
                if (g.errKind(err) === "dwd") { fatal = g.dwdWriteMessage(row.get("action")); fatalScope = g.scopeFor(row.get("action")); }
                else results.push({ id: row.id, status: "undo_failed", error: String((err && err.message) || err) });
            }
        }
        var okN = results.filter(function (r) { return r.status === "undone"; }).length;
        h.auditLog(u.id, "groups.undo", u.email || u.id, { rows: todo.length, undone: okN });
        if (fatal) { e.json(400, { error: "scope_not_authorised", message: fatal, needsScope: fatalScope, results: results }); return; }
        e.json(200, { ok: true, results: results, undone: okN, remaining: Math.max(0, ids.length - todo.length) });
    } catch (err2) { e.json(500, { error: "internal_error", message: String((err2 && err2.message) || err2) }); }
});

// ── Worker ───────────────────────────────────────────────────────────────────
//
// Runs both scans and bulk remediation jobs (kind = "remediate").
// Separate from gws-drive-worker on purpose -- Directory API and Groups
// Settings API quotas are independent of Drive's, and the resume state shape
// differs (per-group, not per-page). Same shape otherwise: oldest free job
// first, lock for the tick, progress saved per group, consecutive no-progress
// ticks fail the scan.
cronAdd("gws-groups-worker", "* * * * *", () => {
    var BUDGET_MS = 50000;
    var LOCK_MS = 240000;
    var STALL_LIMIT = 3;
    var h = require(__hooks + "/../lib/helpers.js");
    var g = require(__hooks + "/../lib/groups-exposure.js");
    var scan = null;
    try {
        var running = $app.findRecordsByFilter("groupScans",
            '(status = "queued" || status = "running")', "+startedAt", 50, 0);
        if (!running || !running.length) return;

        var isFree = function (c) {
            var held = h.dateMs(c.get("lockedAt"));
            if (!held) return true;
            var age = Date.now() - held;
            return age < 0 || age >= LOCK_MS;
        };
        for (var pass = 0; pass < 2 && !scan; pass++) {
            for (var i = 0; i < running.length; i++) {
                var c = running[i];
                if (!isFree(c)) continue;
                if (pass === 0 && (c.get("stallCount") || 0) > 0) continue;
                scan = c; break;
            }
        }
        if (!scan) return;

        scan.set("lockedAt", new Date());
        if (scan.get("status") === "queued") scan.set("status", "running");
        $app.save(scan);

        var failScan = function (msg) {
            scan.set("status", "failed");
            scan.set("lastError", msg);
            scan.set("finishedAt", new Date());
            scan.set("lockedAt", null);
            $app.save(scan);
        };

        var cfg = null;
        try { cfg = $app.findRecordById("users", scan.get("createdBy")); } catch (_) {}
        if (!cfg) { failScan("owner user no longer exists"); return; }
        var sa = null;
        try { sa = h.decryptSAKey(cfg); } catch (_) {}
        if (!sa) { failScan("service account unavailable"); return; }
        var adminEmail = cfg.get("adminEmail") || "";
        if (!adminEmail) { failScan("admin email not configured"); return; }

        var result = scan.get("kind") === "remediate"
            ? g.runRemediation(scan, sa, adminEmail, BUDGET_MS)
            : g.runScan(scan, sa, adminEmail, BUDGET_MS);

        if (result === "done" || result === "failed") return;
        if (result === "cancelled") return;

        // Do not resurrect a scan the admin cancelled while this tick ran.
        var cur = $app.findRecordById("groupScans", scan.id);
        if (cur.get("status") === "cancelled") return;

        if (result === "stalled") {
            var sc = (scan.get("stallCount") || 0) + 1;
            scan.set("stallCount", sc);
            scan.set("lastError", "no progress (throttled by Google?)");
            if (sc >= STALL_LIMIT) {
                scan.set("status", "failed");
                scan.set("finishedAt", new Date());
                scan.set("lastError", "stalled: no progress in " + sc + " consecutive ticks");
            }
        } else {
            scan.set("stallCount", 0);
            scan.set("lastError", "");
        }
        scan.set("lockedAt", null);
        $app.save(scan);
    } catch (err) {
        console.log("gws-groups-worker error: " + (err && err.message ? err.message : err));
        try {
            if (scan) {
                var cur2 = $app.findRecordById("groupScans", scan.id);
                if (cur2.get("status") !== "cancelled") {
                    var sc2 = (cur2.get("stallCount") || 0) + 1;
                    cur2.set("stallCount", sc2);
                    cur2.set("lockedAt", null);
                    cur2.set("lastError", String((err && err.message) || err));
                    if (sc2 >= STALL_LIMIT) {
                        cur2.set("status", "failed");
                        cur2.set("finishedAt", new Date());
                    }
                    $app.save(cur2);
                }
            }
        } catch (_) {}
    }
});
