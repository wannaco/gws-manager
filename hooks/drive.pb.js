// Drive exposure: scan, report, export. See docs/DRIVE_EXPOSURE_PLAN.md.
//
// Kept in its own hooks file so main.pb.js does not grow another 600 lines. The
// logic lives in lib/drive.js (module-level code in a hooks file is invisible
// inside handlers, see DEVELOPMENT.md). Every handler repeats the same preamble
// on purpose -- `requireAdmin` must be greppable at each route:
//
//   addCorsHeaders -> authUser -> requireAdmin -> getUserConfig
//
// The data holds file names and external e-mail addresses, so the helpdesk
// `user` role must not read it either.

// ── Scan lifecycle ───────────────────────────────────────────────────────────

routerAdd("POST", "/gws/drive/scan/start", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var myDrive = b.includeMyDrive === undefined ? true : !!b.includeMyDrive;
        var shared = b.includeSharedDrives === undefined ? true : !!b.includeSharedDrives;
        if (!myDrive && !shared) { e.json(400, { error: "nothing_to_scan" }); return; }
        if (!t.get("adminEmail")) { e.json(400, { error: "no_admin_email" }); return; }

        var busy = $app.findRecordsByFilter("driveScans",
            'kind = "scan" && (status = "queued" || status = "running")', "-startedAt", 1, 0);
        if (busy && busy.length) {
            e.json(409, { error: "scan_in_progress", scanId: busy[0].id }); return;
        }

        var emails = [];
        if (myDrive) {
            var all = [];
            try {
                all = d.queryAll("SELECT lower(primaryEmail) AS e FROM domainUsers ORDER BY primaryEmail", {}, { e: "" })
                    .map(function (r) { return r.e; });
            } catch (_) { all = []; }   // collection is created by the first Users sync
            if (Array.isArray(b.emails) && b.emails.length) {
                var known = {};
                all.forEach(function (x) { known[x] = true; });
                emails = b.emails.map(d.lower).filter(function (x) { return known[x]; });
            } else {
                emails = all;
            }
            if (!emails.length) { e.json(400, { error: "no_users", message: "Sync users first." }); return; }
        }

        var coll = $app.findCollectionByNameOrId("driveScans");
        var rec = new Record(coll);
        rec.set("kind", "scan");
        rec.set("status", "queued");
        rec.set("createdBy", u.id);
        rec.set("includeMyDrive", myDrive);
        rec.set("includeSharedDrives", shared);
        rec.set("emails", emails);
        rec.set("drives", []);
        rec.set("internalDomains", d.internalDomainList(t));
        rec.set("phase", myDrive ? "my_drive" : "drives_list");
        rec.set("targetIdx", 0);
        rec.set("pageToken", "");
        rec.set("filesSeen", 0);
        rec.set("exposedFiles", 0);
        rec.set("targetsDone", 0);
        rec.set("skippedFiles", 0);
        rec.set("failed", []);
        rec.set("stallCount", 0);
        rec.set("startedAt", new Date());
        $app.save(rec);
        e.json(200, { ok: true, scanId: rec.id, users: emails.length });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/drive/scan/cancel", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = JSON.parse(toString(e.request.body) || "{}");
        var rec = $app.findRecordById("driveScans", String(b.id || ""));
        var st = rec.get("status");
        if (st !== "queued" && st !== "running") { e.json(409, { error: "not_running", status: st }); return; }
        rec.set("status", "cancelled");
        rec.set("finishedAt", new Date());
        rec.set("lockedAt", null);
        $app.save(rec);
        e.json(200, { ok: true });
    } catch (err) { e.json(404, { error: "scan_not_found" }); }
});

routerAdd("GET", "/gws/drive/scan/status", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var id = e.request.url.query().get("id");
        var rec = $app.findRecordById("driveScans", id);
        e.json(200, d.scanView(rec, true));
    } catch (err) { e.json(404, { error: "scan_not_found" }); }
});

routerAdd("GET", "/gws/drive/scans", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var recs = $app.findRecordsByFilter("driveScans", 'kind = "scan"', "-startedAt", 20, 0);
        var out = [];
        for (var i = 0; i < recs.length; i++) out.push(d.scanView(recs[i], false));
        e.json(200, { scans: out });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Reports ──────────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/drive/exposure/summary", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var scanId = d.resolveScanId(e.request.url.query().get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", empty: true }); return; }
        var p = { s: scanId };
        var tot = d.queryAll(
            "SELECT COALESCE(SUM(CASE WHEN isMembership = 0 THEN 1 ELSE 0 END),0) AS files, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN isPublic ELSE 0 END),0) AS pub, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN hasLink ELSE 0 END),0) AS lnk, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN hasExternalUser ELSE 0 END),0) AS usr, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN hasExternalDomain ELSE 0 END),0) AS dom, " +
            "COUNT(DISTINCT CASE WHEN ownerEmail != '' THEN ownerEmail END) AS users, " +
            "COUNT(DISTINCT CASE WHEN driveId != '' THEN driveId END) AS drives, " +
            "COALESCE(SUM(isMembership),0) AS members " +
            "FROM driveExposures WHERE scanId = {:s}", p,
            { files: 0, pub: 0, lnk: 0, usr: 0, dom: 0, users: 0, drives: 0, members: 0 })[0];
        var doms = d.queryAll(
            "SELECT COUNT(DISTINCT j.value) AS n FROM driveExposures e, " +
            "json_each(CASE WHEN json_valid(e.externalDomains) THEN e.externalDomains ELSE '[]' END) j " +
            "WHERE e.scanId = {:s} AND e.isMembership = 0", p, { n: 0 })[0];
        e.json(200, {
            scanId: scanId,
            files: tot.files,
            public: tot.pub,
            anyoneWithLink: tot.lnk,
            externalPeople: tot.usr,
            externalDomainShares: tot.dom,
            externalDomains: doms.n,
            usersAffected: tot.users,
            drivesAffected: tot.drives,
            drivesWithExternalMembers: tot.members
        });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/drive/exposure/users", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var scanId = d.resolveScanId(e.request.url.query().get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", users: [] }); return; }
        var rows = d.queryAll(
            "SELECT ownerEmail AS owner, COUNT(*) AS total, COALESCE(SUM(isPublic),0) AS pub, " +
            "COALESCE(SUM(hasLink),0) AS lnk, COALESCE(SUM(hasExternalUser),0) AS usr, " +
            "COALESCE(SUM(hasExternalDomain),0) AS dom FROM driveExposures " +
            "WHERE scanId = {:s} AND ownerEmail != '' GROUP BY ownerEmail ORDER BY total DESC, ownerEmail",
            { s: scanId }, { owner: "", total: 0, pub: 0, lnk: 0, usr: 0, dom: 0 });
        e.json(200, { scanId: scanId, users: rows.map(function (r) {
            return { owner: r.owner, total: r.total, public: r.pub, anyoneWithLink: r.lnk,
                externalPeople: r.usr, externalDomain: r.dom };
        }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/drive/exposure/drives", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var scanId = d.resolveScanId(e.request.url.query().get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", drives: [] }); return; }
        var rows = d.queryAll(
            "SELECT driveId, MAX(driveName) AS driveName, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN 1 ELSE 0 END),0) AS total, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN isPublic ELSE 0 END),0) AS pub, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN hasLink ELSE 0 END),0) AS lnk, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN hasExternalUser ELSE 0 END),0) AS usr, " +
            "COALESCE(SUM(CASE WHEN isMembership = 0 THEN hasExternalDomain ELSE 0 END),0) AS dom, " +
            "COALESCE(MAX(CASE WHEN isMembership = 1 THEN externalEmails END),'[]') AS members " +
            "FROM driveExposures WHERE scanId = {:s} AND driveId != '' GROUP BY driveId " +
            "ORDER BY total DESC, driveName",
            { s: scanId }, { driveId: "", driveName: "", total: 0, pub: 0, lnk: 0, usr: 0, dom: 0, members: "" });
        var out = rows.map(function (r) {
            return { driveId: r.driveId, driveName: r.driveName, total: r.total, public: r.pub,
                anyoneWithLink: r.lnk, externalPeople: r.usr, externalDomain: r.dom,
                externalMembers: d.parseJsonCol(r.members), skipped: "" };
        });
        // Drives that could not be scanned (no internal organizer etc.) may have
        // no rows at all, so merge them in from the scan's failure list.
        var rec = $app.findRecordById("driveScans", scanId);
        var failed = h.asArray(rec.get("failed"));
        var byId = {};
        out.forEach(function (r) { byId[r.driveId] = r; });
        failed.forEach(function (f) {
            if (f.kind !== "drive") return;
            var row = byId[f.target];
            if (!row) {
                row = { driveId: f.target, driveName: f.name || f.target, total: 0, public: 0,
                    anyoneWithLink: 0, externalPeople: 0, externalDomain: 0, externalMembers: [], skipped: "" };
                out.push(row); byId[f.target] = row;
            }
            row.skipped = f.error;
        });
        e.json(200, { scanId: scanId, drives: out });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/drive/exposure/domains", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var scanId = d.resolveScanId(q.get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", domains: [] }); return; }
        var limit = parseInt(q.get("limit") || "20", 10);
        if (isNaN(limit) || limit < 1) limit = 20;
        if (limit > 200) limit = 200;
        var rows = d.queryAll(
            "SELECT j.value AS domain, COUNT(*) AS files FROM driveExposures e, " +
            "json_each(CASE WHEN json_valid(e.externalDomains) THEN e.externalDomains ELSE '[]' END) j " +
            "WHERE e.scanId = {:s} AND e.isMembership = 0 GROUP BY j.value ORDER BY files DESC, domain LIMIT {:l}",
            { s: scanId, l: limit }, { domain: "", files: 0 });
        e.json(200, { scanId: scanId, domains: rows });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/drive/exposure/files", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var scanId = d.resolveScanId(q.get("scanId"));
        if (!scanId) { e.json(200, { scanId: "", total: 0, page: 1, perPage: 50, files: [] }); return; }
        var page = parseInt(q.get("page") || "1", 10); if (isNaN(page) || page < 1) page = 1;
        var per = parseInt(q.get("perPage") || "50", 10); if (isNaN(per) || per < 1) per = 50;
        if (per > 200) per = 200;
        var w = d.exposureWhere({ scanId: scanId, owner: q.get("owner"), driveId: q.get("driveId"),
            "class": q.get("class"), domain: q.get("domain"), q: q.get("q") });
        var total = d.queryAll("SELECT COUNT(*) AS n FROM driveExposures WHERE " + w.sql, w.params, { n: 0 })[0].n;
        var p = {}; Object.keys(w.params).forEach(function (k) { p[k] = w.params[k]; });
        p.lim = per; p.off = (page - 1) * per;
        var rows = d.queryAll("SELECT " + d.FILE_COLS + " FROM driveExposures WHERE " + w.sql +
            " ORDER BY isMembership DESC, modifiedTime DESC, name LIMIT {:lim} OFFSET {:off}", p, d.FILE_SHAPE);
        e.json(200, { scanId: scanId, total: total, page: page, perPage: per,
            files: rows.map(d.shapeFileRow) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/drive/exposure/export.csv", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var scanId = d.resolveScanId(q.get("scanId"));
        if (!scanId) { e.json(404, { error: "no_scan" }); return; }
        var w = d.exposureWhere({ scanId: scanId, owner: q.get("owner"), driveId: q.get("driveId"),
            "class": q.get("class"), domain: q.get("domain"), q: q.get("q") });
        var p = {}; Object.keys(w.params).forEach(function (k) { p[k] = w.params[k]; });
        p.lim = 200000;
        var rows = d.queryAll("SELECT " + d.FILE_COLS + " FROM driveExposures WHERE " + w.sql +
            " ORDER BY ownerEmail, driveName, name LIMIT {:lim}", p, d.FILE_SHAPE).map(d.shapeFileRow);
        var out = d.csvRow(["name", "location", "owner_or_drive", "classes", "external_emails",
            "external_domains", "modified", "link"]);
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            out += d.csvRow([r.name, r.location, r.location === "shared_drive" ? r.driveName : r.ownerEmail,
                r.classes.join(" "), r.externalEmails.join(" "), r.externalDomains.join(" "),
                r.modifiedTime, r.webViewLink]);
        }
        e.response.header().set("Content-Disposition", 'attachment; filename="drive-exposure-' + scanId + '.csv"');
        e.response.header().set("Cache-Control", "no-store");
        e.blob(200, "text/csv; charset=utf-8", toBytes("﻿" + out));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Settings ─────────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/drive/settings", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try { e.json(200, d.settingsView(t)); }
    catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/drive/settings", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = JSON.parse(toString(e.request.body) || "{}");
        if (b.internalDomains !== undefined) {
            var list = h.asArray(b.internalDomains).map(d.lower).filter(Boolean);
            for (var i = 0; i < list.length; i++) {
                if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(list[i])) {
                    e.json(400, { error: "invalid_domain", message: "Not a domain: " + list[i] }); return;
                }
            }
            // [] means "reset to detected"
            t.set("driveInternalDomains", list);
        }
        if (b.retention !== undefined) {
            var n = parseInt(b.retention, 10);
            if (isNaN(n) || n < 1 || n > 50) { e.json(400, { error: "invalid_retention", message: "1 to 50" }); return; }
            t.set("driveScanRetention", n);
        }
        $app.save(t);
        e.json(200, d.settingsView(t));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Worker ───────────────────────────────────────────────────────────────────
//
// Separate from gws-bulk-worker on purpose (that one is signature-specific and
// works). Same shape: oldest free job, productive first; lock for the tick;
// progress saved per page; consecutive no-progress ticks fail the scan.
// The Drive quota is separate from Gmail's, so running alongside a signature
// job is fine.
cronAdd("gws-drive-worker", "* * * * *", () => {
    var BUDGET_MS = 50000;
    var LOCK_MS = 240000;
    var STALL_LIMIT = 3;
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    var scan = null;
    try {
        var running = $app.findRecordsByFilter("driveScans",
            'kind = "scan" && (status = "queued" || status = "running")', "+startedAt", 50, 0);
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
        var retention = cfg.get("driveScanRetention") || 5;

        var result = d.runScan(scan, sa, adminEmail, BUDGET_MS, retention);

        if (result === "done" || result === "failed" || result === "cancelled") return;

        // Do not resurrect a scan the admin cancelled while this tick ran.
        var cur = $app.findRecordById("driveScans", scan.id);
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
        console.log("gws-drive-worker error: " + (err && err.message ? err.message : err));
        try {
            if (scan) {
                // never leave the scan locked, and a thrown tick counts as a stall
                var cur2 = $app.findRecordById("driveScans", scan.id);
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
