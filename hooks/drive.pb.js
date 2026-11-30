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
        var r = d.createScan(t, u.id, {
            includeMyDrive: b.includeMyDrive === undefined ? true : !!b.includeMyDrive,
            includeSharedDrives: b.includeSharedDrives === undefined ? true : !!b.includeSharedDrives,
            emails: b.emails });
        if (r.error) { e.json(r.status, r); return; }
        e.json(200, { ok: true, scanId: r.scanId, users: r.users });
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
            drivesWithExternalMembers: tot.members,
            // null when there is no earlier scan to compare with
            newSincePrevious: d.countNew(scanId)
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
        var nb = q.get("onlyNew") === "1" ? d.newBaseline(scanId) : { prev: "", locations: [] };
        var w = d.exposureWhere({ scanId: scanId, owner: q.get("owner"), driveId: q.get("driveId"),
            "class": q.get("class"), domain: q.get("domain"), q: q.get("q"),
            newVs: q.get("onlyNew") === "1" ? (nb.prev || "none") : "", newLocations: nb.locations });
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
        var nb = q.get("onlyNew") === "1" ? d.newBaseline(scanId) : { prev: "", locations: [] };
        var w = d.exposureWhere({ scanId: scanId, owner: q.get("owner"), driveId: q.get("driveId"),
            "class": q.get("class"), domain: q.get("domain"), q: q.get("q"),
            newVs: q.get("onlyNew") === "1" ? (nb.prev || "none") : "", newLocations: nb.locations });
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


// ── Phase 2: fix sharing, with dry run and undo ──────────────────────────────

routerAdd("POST", "/gws/drive/remediate", (e) => {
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
        // DRY RUN IS THE DEFAULT. Only an explicit false changes anything.
        var dryRun = b.dryRun === false ? false : true;
        var domains = d.internalDomainList(t);
        var internal = d.domainSet(domains);
        var options = (b.options && typeof b.options === "object") ? b.options : {};
        var dom0 = d.lower(t.get("domain"));
        options.primaryDomain = internal[dom0] ? dom0 : domains[0];
        var bad = d.validateAction(String(b.action || ""), options, internal);
        if (bad) { e.json(400, { error: "invalid_request", message: bad }); return; }

        // ids: explicit, or "everything matching this filter"
        var ids = [];
        if (Array.isArray(b.exposureIds) && b.exposureIds.length) {
            var seen = {};
            b.exposureIds.forEach(function (x) { x = String(x); if (!seen[x]) { seen[x] = 1; ids.push(x); } });
        } else if (b.filter && b.filter.scanId) {
            var f = b.filter;
            var w = d.exposureWhere({ scanId: String(f.scanId), owner: f.owner, driveId: f.driveId,
                "class": f["class"], domain: f.domain, q: f.q });
            ids = d.queryAll("SELECT id FROM driveExposures WHERE " + w.sql + " AND isMembership = 0 AND remediated = 0 LIMIT 5001",
                w.params, { id: "" }).map(function (r) { return r.id; });
        }
        if (!ids.length) { e.json(400, { error: "invalid_request", message: "no files selected" }); return; }
        if (ids.length > 5000) { e.json(400, { error: "too_many", message: "At most 5,000 files per request. Narrow the filter." }); return; }
        if (!dryRun && ids.length > 25 && parseInt(b.confirmCount, 10) !== ids.length) {
            e.json(400, { error: "confirm_required", count: ids.length,
                message: "Type the number of files (" + ids.length + ") to confirm." }); return;
        }

        var batchId = $security.randomString(12);
        // Only a REAL change of more than 25 files runs as a background job. A
        // preview of a large selection checks the first 25 files right away
        // (it is read-only), so the admin still sees what will happen.
        if (ids.length > 25 && !dryRun) {
            var active = $app.findRecordsByFilter("driveScans",
                'kind = "remediate" && (status = "queued" || status = "running")', "", 1, 0);
            if (active && active.length) { e.json(409, { error: "job_in_progress", jobId: active[0].id }); return; }
            var rec = new Record($app.findCollectionByNameOrId("driveScans"));
            rec.set("kind", "remediate"); rec.set("status", "queued"); rec.set("createdBy", u.id);
            rec.set("actor", u.email || u.id);
            rec.set("exposureIds", ids); rec.set("action", String(b.action));
            rec.set("options", options); rec.set("dryRun", dryRun);
            rec.set("internalDomains", domains); rec.set("emails", []); rec.set("drives", []); rec.set("failed", []);
            rec.set("targetIdx", 0); rec.set("filesSeen", 0); rec.set("targetsDone", 0); rec.set("stallCount", 0);
            rec.set("startedAt", new Date());
            $app.save(rec);
            h.auditLog(u.id, "drive.remediate", u.email || u.id, { action: b.action, files: ids.length, dryRun: dryRun });
            e.json(200, { ok: true, job: true, jobId: rec.id, batchId: rec.id, files: ids.length, dryRun: dryRun });
            return;
        }

        var sc = d.standaloneScanner(sa, t.get("adminEmail") || "", domains);
        var total = ids.length, sampled = total > 25;
        if (sampled) ids = ids.slice(0, 25);
        var results = [], fatal = "";
        for (var i = 0; i < ids.length && !fatal; i++) {
            var exp = null;
            try { exp = $app.findRecordById("driveExposures", ids[i]); } catch (_) {}
            if (!exp) { results.push({ exposureId: ids[i], status: "skipped", error: "not found" }); continue; }
            try {
                results.push(sc.remediate(exp, { batchId: batchId, action: String(b.action), options: options,
                    dryRun: dryRun, actor: u.email || u.id }));
            } catch (err) {
                var k = d.errKind(err);
                if (k === "dwd") fatal = d.DWD_WRITE_MESSAGE;
                else results.push({ exposureId: ids[i], fileId: exp.get("fileId"), name: exp.get("name"), status: "failed",
                    error: k === "rate" ? "Google is throttling requests; try again in a minute" : String((err && err.message) || err) });
            }
        }
        var perms = 0, changed = 0;
        results.forEach(function (r) { if (r.status === "done") { changed++; perms += (r.removed || 0); } });
        h.auditLog(u.id, "drive.remediate", u.email || u.id, { action: b.action, files: total, dryRun: dryRun });
        if (fatal) {
            e.json(400, { error: "scope_not_authorised", message: fatal, needsScope: d.DRIVE_WRITE, results: results }); return;
        }
        e.json(200, { ok: true, job: false, batchId: batchId, dryRun: dryRun, files: total, sampled: sampled,
            previewed: ids.length, filesChanged: changed, permissionsRemoved: perms, results: results });
    } catch (err2) { e.json(500, { error: "internal_error", message: String((err2 && err2.message) || err2) }); }
});

routerAdd("GET", "/gws/drive/remediations", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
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
        if (q.get("hideDryRun") === "1") where.push("dryRun = 0");
        var w = where.join(" AND ");
        var total = d.queryAll("SELECT COUNT(*) AS n FROM driveRemediations WHERE " + w, p, { n: 0 })[0].n;
        var p2 = {}; Object.keys(p).forEach(function (k) { p2[k] = p[k]; });
        p2.lim = per; p2.off = (page - 1) * per;
        var rows = d.queryAll("SELECT id, fileId, fileName, batchId, action, actingAs, dryRun, status, permissionsRemoved, " +
            "permissionsAdded, skipped, error, actor, createdAt, undoneAt FROM driveRemediations WHERE " + w +
            " ORDER BY createdAt DESC, id LIMIT {:lim} OFFSET {:off}", p2,
            { id: "", fileId: "", fileName: "", batchId: "", action: "", actingAs: "", dryRun: 0, status: "",
              permissionsRemoved: "", permissionsAdded: "", skipped: "", error: "", actor: "", createdAt: "", undoneAt: "" });
        e.json(200, { total: total, page: page, perPage: per, remediations: rows.map(function (r) {
            var removed = d.parseJsonCol(r.permissionsRemoved);
            return { id: r.id, fileId: r.fileId, fileName: r.fileName, batchId: r.batchId, action: r.action,
                dryRun: !!r.dryRun, status: r.status, removed: removed.length,
                removedWho: removed.map(function (x) { return x.emailAddress || x.domain || (x.type === "anyone" ? "anyone with the link" : x.type); }),
                added: d.parseJsonCol(r.permissionsAdded).length, skipped: d.parseJsonCol(r.skipped),
                error: r.error, actor: r.actor, createdAt: r.createdAt, undoneAt: r.undoneAt || null,
                canUndo: !r.dryRun && (r.status === "done" || r.status === "failed" || r.status === "undo_failed") && removed.length + d.parseJsonCol(r.permissionsAdded).length > 0 };
        }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/drive/remediations/undo", (e) => {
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
        var ids = [];
        if (Array.isArray(b.ids) && b.ids.length) ids = b.ids.map(String);
        else if (b.batchId) {
            ids = d.queryAll("SELECT id FROM driveRemediations WHERE batchId = {:b} AND dryRun = 0 AND status IN ('done','failed','undo_failed') ORDER BY createdAt",
                { b: String(b.batchId) }, { id: "" }).map(function (r) { return r.id; });
        }
        if (!ids.length) { e.json(400, { error: "invalid_request", message: "nothing to undo" }); return; }
        var CAP = 50, todo = ids.slice(0, CAP);
        var sc = d.standaloneScanner(sa, t.get("adminEmail") || "", d.internalDomainList(t));
        var results = [], fatal = "";
        for (var i = 0; i < todo.length && !fatal; i++) {
            var row = null;
            try { row = $app.findRecordById("driveRemediations", todo[i]); } catch (_) {}
            if (!row) { results.push({ id: todo[i], status: "skipped", error: "not found" }); continue; }
            try { results.push(sc.undo(row)); }
            catch (err) {
                if (d.errKind(err) === "dwd") fatal = d.DWD_WRITE_MESSAGE;
                else results.push({ id: row.id, status: "undo_failed", error: String((err && err.message) || err) });
            }
        }
        var okN = results.filter(function (r) { return r.status === "undone"; }).length;
        h.auditLog(u.id, "drive.undo", u.email || u.id, { rows: todo.length, undone: okN });
        if (fatal) { e.json(400, { error: "scope_not_authorised", message: fatal, needsScope: d.DRIVE_WRITE, results: results }); return; }
        e.json(200, { ok: true, results: results, undone: okN, remaining: Math.max(0, ids.length - todo.length) });
    } catch (err2) { e.json(500, { error: "internal_error", message: String((err2 && err2.message) || err2) }); }
});


// ── Phase 3: scheduled scans ─────────────────────────────────────────────────

routerAdd("GET", "/gws/drive/schedule", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var rows = $app.findRecordsByFilter("driveScanSchedules", "", "+id", 1, 0);
        e.json(200, d.scheduleView(rows && rows.length ? rows[0] : null));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/drive/schedule", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var freq = String(b.freq || "weekly");
        if (["daily", "weekly", "monthly"].indexOf(freq) === -1) { e.json(400, { error: "invalid_request", message: "freq must be daily, weekly or monthly" }); return; }
        var time = String(b.time || "07:00");
        if (h.parseHHMM(time) === null) { e.json(400, { error: "invalid_request", message: "time must be HH:MM" }); return; }
        var weekdays = h.asArray(b.weekdays).map(function (x) { return parseInt(x, 10); })
            .filter(function (x) { return x >= 0 && x <= 6; });
        if (freq === "weekly" && !weekdays.length) { e.json(400, { error: "invalid_request", message: "pick at least one weekday" }); return; }
        var dom = parseInt(b.dayOfMonth, 10); if (isNaN(dom) || dom < 1 || dom > 31) dom = 1;
        var my = b.includeMyDrive === undefined ? true : !!b.includeMyDrive;
        var sh = b.includeSharedDrives === undefined ? true : !!b.includeSharedDrives;
        if (!my && !sh) { e.json(400, { error: "invalid_request", message: "scan My Drive, Shared Drives or both" }); return; }
        var off = parseInt(b.tzOffsetMinutes, 10); if (isNaN(off) || off < -840 || off > 840) off = 0;
        var enabled = !!b.enabled;

        var rows = $app.findRecordsByFilter("driveScanSchedules", "", "+id", 1, 0);
        var rec = rows && rows.length ? rows[0] : new Record($app.findCollectionByNameOrId("driveScanSchedules"));
        rec.set("enabled", enabled); rec.set("freq", freq); rec.set("time", time);
        rec.set("weekdays", weekdays); rec.set("dayOfMonth", dom);
        rec.set("includeMyDrive", my); rec.set("includeSharedDrives", sh);
        rec.set("tzOffsetMinutes", off); rec.set("createdBy", u.id);
        var now = Date.now();
        var nxt = enabled ? h.nextRunAfter({ freq: freq, time: time, weekdays: weekdays, dayOfMonth: dom, tzOffsetMinutes: off }, now) : 0;
        rec.set("nextRunAt", nxt ? new Date(nxt) : null);
        $app.save(rec);
        var out = d.scheduleView(rec);
        // "Run now" starts one scan immediately (still tracked by this schedule, so
        // the new-since-last-scan alert applies). It does not turn the schedule on.
        if (b.runNow) {
            if (!h.decryptSAKey(t)) { e.json(400, { error: "no_service_account" }); return; }
            var r = d.createScan(t, u.id, { includeMyDrive: my, includeSharedDrives: sh, scheduleId: rec.id });
            if (r.error) { e.json(r.status || 400, r); return; }
            rec.set("lastStatus", "queued"); rec.set("lastError", ""); rec.set("lastScanId", r.scanId);
            rec.set("lastRunAt", new Date()); rec.set("runCount", (rec.get("runCount") || 0) + 1);
            $app.save(rec);
            out = d.scheduleView(rec); out.startedScanId = r.scanId;
        }
        e.json(200, out);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// Turns a due schedule into an ordinary scan; the gws-drive-worker does the rest.
cronAdd("gws-drive-scheduler", "* * * * *", () => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    var now = Date.now();
    try {
        var due = $app.findRecordsByFilter("driveScanSchedules",
            'enabled = true && nextRunAt != null && nextRunAt <= {:now}', "+nextRunAt", 3, 0, { now: new Date(now) });
        for (var i = 0; i < due.length; i++) {
            var s = due[i];
            // advance the clock FIRST so a failure cannot leave it firing every tick
            var nxt = h.nextRunAfter({ freq: s.get("freq"), time: s.get("time"), weekdays: h.asArray(s.get("weekdays")),
                dayOfMonth: s.get("dayOfMonth"), tzOffsetMinutes: s.get("tzOffsetMinutes") }, now);
            s.set("nextRunAt", nxt ? new Date(nxt) : null);
            s.set("lastRunAt", new Date(now));
            s.set("runCount", (s.get("runCount") || 0) + 1);
            try {
                var owner = null;
                try { owner = $app.findRecordById("users", s.get("createdBy")); } catch (_) {}
                if (!owner) { s.set("lastStatus", "error"); s.set("lastError", "owner user no longer exists"); s.set("enabled", false); $app.save(s); continue; }
                var sa = null;
                try { sa = h.decryptSAKey(owner); } catch (_) {}
                if (!sa) { s.set("lastStatus", "error"); s.set("lastError", "service account unavailable"); $app.save(s); continue; }
                var r = d.createScan(owner, s.get("createdBy"), {
                    includeMyDrive: !!s.get("includeMyDrive"), includeSharedDrives: !!s.get("includeSharedDrives"), scheduleId: s.id });
                if (r.error === "scan_in_progress") { s.set("lastStatus", "skipped"); s.set("lastError", "a scan was already running"); }
                else if (r.error) { s.set("lastStatus", "error"); s.set("lastError", r.message || r.error); }
                else { s.set("lastStatus", "queued"); s.set("lastError", ""); s.set("lastScanId", r.scanId); }
                $app.save(s);
            } catch (perr) {
                s.set("lastStatus", "error"); s.set("lastError", String((perr && perr.message) || perr)); $app.save(s);
            }
        }
    } catch (err) { console.log("gws-drive-scheduler error: " + ((err && err.message) || err)); }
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
            '(kind = "scan" || kind = "remediate") && (status = "queued" || status = "running")', "+startedAt", 50, 0);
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

        var result = scan.get("kind") === "remediate"
            ? d.runRemediation(scan, sa, adminEmail, BUDGET_MS)
            : d.runScan(scan, sa, adminEmail, BUDGET_MS, retention);

        if (result === "done" || result === "failed") { if (scan.get("kind") !== "remediate") d.afterScan(scan); return; }
        if (result === "cancelled") return;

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
        if (scan.get("status") === "failed" && scan.get("kind") !== "remediate") d.afterScan(scan);   // stalled out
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
