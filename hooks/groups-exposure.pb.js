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
        var recs = $app.findRecordsByFilter("groupScans", "", "-startedAt", 20, 0);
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

// ── Worker ───────────────────────────────────────────────────────────────────
//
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

        var result = g.runScan(scan, sa, adminEmail, BUDGET_MS);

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
