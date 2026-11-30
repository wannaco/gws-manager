// Drive exposure: classification, scan engine, SQL helpers, CSV.
// See docs/DRIVE_EXPOSURE_PLAN.md.
//
// Lives in lib/ (not inline in hooks/) for the reason given in DEVELOPMENT.md:
// module-level bindings in a hooks file are invisible inside handlers, but code
// reached through require() is fine.
//
// NEVER reads file content. Only files.list / permissions.list metadata calls.

var h = require(__hooks + "/../lib/helpers.js");

var DRIVE = "https://www.googleapis.com/drive/v3";
var DRIVE_READ = "https://www.googleapis.com/auth/drive.metadata.readonly";
// drives.list (VERIFY-1, confirmed on a live domain) does NOT accept
// drive.metadata.readonly: Google answers 403 "insufficient authentication
// scopes". It needs drive.readonly. Used for that ONE admin call only; nothing
// else asks for it, and the app never reads file contents either way.
var DRIVE_LIST = "https://www.googleapis.com/auth/drive.readonly";
var DRIVE_WRITE = "https://www.googleapis.com/auth/drive";            // Phase 2
var FOLDER = "application/vnd.google-apps.folder";
var SHORTCUT = "application/vnd.google-apps.shortcut";
var MEMBERSHIP_NAME = "(Shared Drive membership)";
var DWD_MESSAGE = "Drive scope not authorised for domain-wide delegation. " +
    "Add it in Admin console → Security → API controls.";

var PERM_FIELDS = "id,type,role,emailAddress,domain,allowFileDiscovery,deleted,expirationTime";
var FILE_PERM_FIELDS = PERM_FIELDS + ",permissionDetails(inherited,permissionType)";

// ── Classification ───────────────────────────────────────────────────────────

function lower(s) { return String(s || "").trim().toLowerCase(); }

function domainOf(email) {
    var s = lower(email);
    var i = s.lastIndexOf("@");
    return i < 0 ? "" : s.slice(i + 1);
}

function domainSet(list) {
    var set = {};
    var arr = h.asArray(list);
    for (var i = 0; i < arr.length; i++) {
        var d = lower(arr[i]);
        if (d) set[d] = true;
    }
    return set;
}

// Classify one file's permissions. Skips deleted and owner entries.
// Returns { classes[], externalEmails[], externalDomains[], perms[] } where
// perms are the exposure-class permissions only.
function classify(perms, internal) {
    var classes = {}, emails = {}, domains = {}, kept = [];
    var arr = h.asArray(perms);
    for (var i = 0; i < arr.length; i++) {
        var p = arr[i];
        if (!p || p.deleted || p.role === "owner") continue;
        var cls = "";
        if (p.type === "anyone") {
            cls = p.allowFileDiscovery ? "public" : "anyone_with_link";
        } else if (p.type === "domain") {
            var dd = lower(p.domain);
            if (dd && !internal[dd]) { cls = "external_domain"; domains[dd] = true; }
        } else if (p.type === "user" || p.type === "group") {
            var em = lower(p.emailAddress);
            var d = domainOf(em);
            if (d && !internal[d]) { cls = "external_user"; emails[em] = true; domains[d] = true; }
        }
        if (!cls) continue;
        classes[cls] = true;
        kept.push({
            id: p.id, type: p.type, role: p.role,
            emailAddress: p.emailAddress || "", domain: p.domain || "",
            allowFileDiscovery: !!p.allowFileDiscovery,
            expirationTime: p.expirationTime || "",
            permissionDetails: p.permissionDetails || undefined,
            exposureClass: cls
        });
    }
    return {
        classes: Object.keys(classes),
        externalEmails: Object.keys(emails),
        externalDomains: Object.keys(domains),
        perms: kept
    };
}

// A Shared Drive item inherits permissions from the drive and its folders.
// Those cannot be changed at file level. A permission counts as direct if it
// has no permissionDetails (My Drive) or at least one non-inherited entry.
function isDirectPermission(p) {
    var det = h.asArray(p && p.permissionDetails);
    if (!det.length) return true;
    for (var i = 0; i < det.length; i++) if (!det[i].inherited) return true;
    return false;
}

function exposureFields(c) {
    return {
        classes: c.classes,
        externalEmails: c.externalEmails,
        externalDomains: c.externalDomains,
        permissions: c.perms,
        isPublic: c.classes.indexOf("public") > -1,
        hasLink: c.classes.indexOf("anyone_with_link") > -1,
        hasExternalUser: c.classes.indexOf("external_user") > -1,
        hasExternalDomain: c.classes.indexOf("external_domain") > -1
    };
}

// ── Internal domains ─────────────────────────────────────────────────────────

// Default = distinct domains of the cached directory + adminEmail + configured
// domain. The admin can override (aliases and secondary domains with no users
// yet would otherwise be treated as external).
function detectedInternalDomains(cfg) {
    var out = {};
    try {
        var rows = arrayOf(new DynamicModel({ d: "" }));
        $app.db().newQuery(
            "SELECT DISTINCT lower(substr(primaryEmail, instr(primaryEmail, '@') + 1)) AS d " +
            "FROM domainUsers WHERE instr(primaryEmail, '@') > 0").all(rows);
        for (var i = 0; i < rows.length; i++) if (rows[i].d) out[rows[i].d] = true;
    } catch (_) {}
    var a = domainOf(cfg.get("adminEmail"));
    if (a) out[a] = true;
    var d = lower(cfg.get("domain"));
    if (d) out[d] = true;
    return Object.keys(out).sort();
}

function internalDomainList(cfg) {
    var set = h.asArray(cfg.get("driveInternalDomains")).map(lower).filter(Boolean);
    return set.length ? set : detectedInternalDomains(cfg);
}

// ── CSV ──────────────────────────────────────────────────────────────────────

// RFC 4180 quoting + spreadsheet formula-injection guard. File names are user
// input: a file called =HYPERLINK(...) must not execute when opened in Excel.
function csvCell(v) {
    var s = (v === null || v === undefined) ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
}

function csvRow(cells) { return cells.map(csvCell).join(",") + "\r\n"; }

// ── SQL helpers ──────────────────────────────────────────────────────────────

function queryAll(sql, params, shape) {
    var out = arrayOf(new DynamicModel(shape));
    $app.db().newQuery(sql).bind(params || {}).all(out);
    var keys = Object.keys(shape), plain = [];
    for (var i = 0; i < out.length; i++) {
        var o = {};
        for (var k = 0; k < keys.length; k++) o[keys[k]] = out[i][keys[k]];
        plain.push(o);
    }
    return plain;
}

function likeEscape(s) { return String(s).replace(/[\\%_]/g, function (m) { return "\\" + m; }); }

var CLASS_COLUMN = { "public": "isPublic", "anyone_with_link": "hasLink",
    "external_user": "hasExternalUser", "external_domain": "hasExternalDomain" };

// WHERE clause + bound params for the files list and CSV export. Everything the
// caller controls goes through a bound parameter; only the class -> column
// mapping is interpolated, and it comes from a fixed whitelist.
function exposureWhere(q) {
    var where = ["scanId = {:scan}"], p = { scan: q.scanId };
    if (q.owner) { where.push("ownerEmail = {:owner}"); p.owner = lower(q.owner); }
    if (q.driveId) { where.push("driveId = {:drive}"); p.drive = q.driveId; }
    if (q["class"] && CLASS_COLUMN[q["class"]]) where.push(CLASS_COLUMN[q["class"]] + " = 1");
    if (q.domain) {
        where.push("EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(externalDomains) " +
            "THEN externalDomains ELSE '[]' END) WHERE value = {:dom})");
        p.dom = lower(q.domain);
    }
    if (q.q) {
        where.push("(name LIKE {:q} ESCAPE '\\' OR externalEmails LIKE {:q} ESCAPE '\\' OR ownerEmail LIKE {:q} ESCAPE '\\')");
        p.q = "%" + likeEscape(q.q) + "%";
    }
    return { sql: where.join(" AND "), params: p };
}

var FILE_SHAPE = { id: "", fileId: "", name: "", mimeType: "", webViewLink: "", modifiedTime: "",
    location: "", ownerEmail: "", driveId: "", driveName: "", classes: "", externalEmails: "",
    externalDomains: "", isFolder: 0, isMembership: 0, remediated: 0 };
var FILE_COLS = "id, fileId, name, mimeType, webViewLink, modifiedTime, location, ownerEmail, " +
    "driveId, driveName, classes, externalEmails, externalDomains, isFolder, isMembership, remediated";

function parseJsonCol(v) {
    try { var x = JSON.parse(String(v || "[]")); return Array.isArray(x) ? x : []; } catch (_) { return []; }
}

function shapeFileRow(r) {
    return {
        id: r.id, fileId: r.fileId, name: r.name, mimeType: r.mimeType,
        webViewLink: r.webViewLink, modifiedTime: r.modifiedTime, location: r.location,
        ownerEmail: r.ownerEmail, driveId: r.driveId, driveName: r.driveName,
        classes: parseJsonCol(r.classes), externalEmails: parseJsonCol(r.externalEmails),
        externalDomains: parseJsonCol(r.externalDomains),
        isFolder: !!r.isFolder, isMembership: !!r.isMembership, remediated: !!r.remediated
    };
}

// ── Retention ────────────────────────────────────────────────────────────────

function applyRetention(keep) {
    keep = parseInt(keep, 10);
    if (isNaN(keep) || keep < 1) keep = 5;
    $app.db().newQuery(
        "DELETE FROM driveExposures WHERE scanId NOT IN (" +
        "  SELECT id FROM driveScans WHERE kind = 'scan' AND status IN ('done','failed','cancelled') " +
        "  ORDER BY startedAt DESC LIMIT {:n}) " +
        "AND scanId NOT IN (SELECT id FROM driveScans WHERE status IN ('queued','running'))"
    ).bind({ n: keep }).execute();
}

// ── Error classification ─────────────────────────────────────────────────────

// "dwd"   : scope not delegated -> fail the whole scan
// "rate"  : still throttled after withRetry -> leave the cursor, end the tick
// "other" : anything else; the caller decides by context (user / drive / file)
function errKind(err) {
    var st = h.statusOf(err);
    var reason = lower(err && err.reason);
    if (reason === "unauthorized_client" || st === 401) return "dwd";
    if (h.isRateLimitError(err)) return "rate";
    return "other";
}

function errText(err) { return String((err && err.message) || err); }

// ── The scan engine ──────────────────────────────────────────────────────────

function Scanner(scan, sa, adminEmail) {
    this.scan = scan;
    this.sa = sa;
    this.adminEmail = adminEmail;
    this.internal = domainSet(scan.get("internalDomains"));
    this.tokens = {};
    this.knownUser = {};
    this.stats = {
        retries: scan.get("retries") || 0,
        rateLimited: scan.get("rateLimited") || 0,
        throttledMs: scan.get("throttledMs") || 0
    };
    this.exColl = $app.findCollectionByNameOrId("driveExposures");
    this.failed = h.asArray(scan.get("failed"));
    this.emails = h.asArray(scan.get("emails"));
    this.drives = h.asArray(scan.get("drives"));
}

Scanner.prototype.token = function (email, scope) {
    var key = email + "|" + scope;
    if (!this.tokens[key]) this.tokens[key] = h.googleAccessToken(this.sa, email, [scope]);
    return this.tokens[key];
};

Scanner.prototype.get = function (token, url) {
    return h.googleApiRequest(token, url, "GET", null, { stats: this.stats, retryOn5xx: true });
};

Scanner.prototype.isActiveUser = function (email) {
    var k = lower(email);
    if (this.knownUser[k] === undefined) {
        var rows = $app.findRecordsByFilter("domainUsers", "primaryEmail = {:e}", "", 1, 0, { e: k });
        this.knownUser[k] = !!(rows && rows.length);
    }
    return this.knownUser[k];
};

// Insert or update by (scanId, fileId). Returns true when a NEW row was created,
// so re-processing a page after a crash does not double count.
Scanner.prototype.upsert = function (fileId, data) {
    var scanId = this.scan.id;
    var found = $app.findRecordsByFilter("driveExposures", "scanId = {:s} && fileId = {:f}", "", 1, 0,
        { s: scanId, f: fileId });
    var rec = found && found.length ? found[0] : new Record(this.exColl);
    var isNew = !(found && found.length);
    rec.set("scanId", scanId);
    rec.set("fileId", fileId);
    var keys = Object.keys(data);
    for (var i = 0; i < keys.length; i++) rec.set(keys[i], data[keys[i]]);
    $app.save(rec);
    return isNew;
};

Scanner.prototype.fileRow = function (f, c, ctx) {
    var d = exposureFields(c);
    d.name = f.name || "";
    d.mimeType = f.mimeType || "";
    d.webViewLink = f.webViewLink || "";
    d.modifiedTime = f.modifiedTime || "";
    d.location = ctx.location;
    d.ownerEmail = ctx.ownerEmail || "";
    d.driveId = ctx.driveId || "";
    d.driveName = ctx.driveName || "";
    d.actingAs = ctx.actingAs;
    d.isFolder = f.mimeType === FOLDER;
    d.isMembership = false;
    return d;
};

// One page of one user's My Drive. Returns { files, exposed, skipped, next }.
Scanner.prototype.myDrivePage = function (email, pageToken) {
    var token = this.token(email, DRIVE_READ);
    var url = DRIVE + "/files?q=" + encodeURIComponent("'me' in owners and trashed = false") +
        "&pageSize=1000&fields=" + encodeURIComponent("nextPageToken,files(id,name,mimeType,webViewLink," +
        "modifiedTime,shared,permissions(" + PERM_FIELDS + "))");
    if (pageToken) url += "&pageToken=" + encodeURIComponent(pageToken);
    var resp = this.get(token, url);
    var files = h.asArray(resp && resp.files);
    var exposed = 0;
    for (var i = 0; i < files.length; i++) {
        var f = files[i];
        if (f.mimeType === SHORTCUT || f.shared === false) continue;
        var c = classify(f.permissions, this.internal);
        if (!c.classes.length) continue;
        var isNew = this.upsert(f.id, this.fileRow(f, c, {
            location: "my_drive", ownerEmail: lower(email), actingAs: email }));
        if (isNew) exposed++;
    }
    return { files: files.length, exposed: exposed, skipped: 0, next: (resp && resp.nextPageToken) || "" };
};

Scanner.prototype.listDrives = function () {
    var token = this.token(this.adminEmail, DRIVE_LIST);
    var all = [], pt = "";
    do {
        var url = DRIVE + "/drives?useDomainAdminAccess=true&pageSize=100&fields=" +
            encodeURIComponent("nextPageToken,drives(id,name,restrictions)");
        if (pt) url += "&pageToken=" + encodeURIComponent(pt);
        var resp = this.get(token, url);
        var arr = h.asArray(resp && resp.drives);
        for (var i = 0; i < arr.length; i++) all.push({ id: arr[i].id, name: arr[i].name || arr[i].id });
        pt = (resp && resp.nextPageToken) || "";
    } while (pt);
    return all;
};

Scanner.prototype.driveMembers = function (driveId) {
    var token = this.token(this.adminEmail, DRIVE_READ);
    var all = [], pt = "";
    do {
        var url = DRIVE + "/files/" + encodeURIComponent(driveId) +
            "/permissions?supportsAllDrives=true&useDomainAdminAccess=true&pageSize=100&fields=" +
            encodeURIComponent("nextPageToken,permissions(" + PERM_FIELDS + ")");
        if (pt) url += "&pageToken=" + encodeURIComponent(pt);
        var resp = this.get(token, url);
        all = all.concat(h.asArray(resp && resp.permissions));
        pt = (resp && resp.nextPageToken) || "";
    } while (pt);
    return all;
};

// Pick an internal organizer to impersonate. Deterministic (sorted) so a resumed
// scan keeps using the same one. The admin is NOT added to the drive in v1.
Scanner.prototype.pickOrganizer = function (members) {
    var cands = [];
    for (var i = 0; i < members.length; i++) {
        var m = members[i];
        if (m.deleted || m.role !== "organizer" || m.type !== "user") continue;
        var em = lower(m.emailAddress);
        if (!em || !this.internal[domainOf(em)]) continue;
        if (!this.isActiveUser(em)) continue;
        cands.push(em);
    }
    cands.sort();
    return cands.length ? cands[0] : "";
};

// One page of one Shared Drive. Returns { files, exposed, skipped, next, noOrganizer }.
Scanner.prototype.sharedDrivePage = function (drive, pageToken) {
    var members = this.driveMembers(drive.id);
    var memberIds = {};
    for (var i = 0; i < members.length; i++) memberIds[members[i].id] = true;

    var exposed = 0;
    // External MEMBERS of the drive are themselves an exposure.
    var mc = classify(members, this.internal);
    if (mc.classes.length) {
        var md = exposureFields(mc);
        md.name = MEMBERSHIP_NAME; md.mimeType = ""; md.webViewLink = ""; md.modifiedTime = "";
        md.location = "shared_drive"; md.ownerEmail = ""; md.driveId = drive.id;
        md.driveName = drive.name; md.actingAs = ""; md.isFolder = false; md.isMembership = true;
        // A membership row is reported with its drive, not counted as an exposed FILE.
        this.upsert(drive.id, md);
    }

    var organizer = this.pickOrganizer(members);
    if (!organizer) return { files: 0, exposed: exposed, skipped: 0, next: "", noOrganizer: true };

    var token = this.token(organizer, DRIVE_READ);
    var url = DRIVE + "/files?corpora=drive&driveId=" + encodeURIComponent(drive.id) +
        "&includeItemsFromAllDrives=true&supportsAllDrives=true&q=" + encodeURIComponent("trashed = false") +
        "&pageSize=1000&fields=" + encodeURIComponent(
            "nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime,permissionIds)");
    if (pageToken) url += "&pageToken=" + encodeURIComponent(pageToken);
    var resp = this.get(token, url);
    var files = h.asArray(resp && resp.files);
    var skipped = 0;

    for (var j = 0; j < files.length; j++) {
        var f = files[j];
        if (f.mimeType === SHORTCUT) continue;
        // Only fetch permissions when the file carries an id that is not a
        // drive-level member. If permissionIds is absent (VERIFY-3), fetch all.
        var ids = f.permissionIds;
        var needs = true;
        if (ids !== undefined && ids !== null) {
            needs = false;
            var idArr = h.asArray(ids);
            for (var k = 0; k < idArr.length; k++) if (!memberIds[idArr[k]]) { needs = true; break; }
        }
        if (!needs) continue;
        var perms;
        try {
            var presp = this.get(token, DRIVE + "/files/" + encodeURIComponent(f.id) +
                "/permissions?supportsAllDrives=true&fields=" +
                encodeURIComponent("permissions(" + FILE_PERM_FIELDS + ")"));
            perms = h.asArray(presp && presp.permissions).filter(isDirectPermission);
        } catch (perr) {
            var st = h.statusOf(perr);
            if ((st === 400 || st === 404) && errKind(perr) === "other") { skipped++; continue; }
            throw perr;
        }
        var c = classify(perms, this.internal);
        if (!c.classes.length) continue;
        if (this.upsert(f.id, this.fileRow(f, c, {
            location: "shared_drive", ownerEmail: "", driveId: drive.id,
            driveName: drive.name, actingAs: organizer }))) exposed++;
    }
    return { files: files.length, exposed: exposed, skipped: skipped,
        next: (resp && resp.nextPageToken) || "", organizer: organizer };
};

Scanner.prototype.save = function (state) {
    var s = this.scan;
    s.set("failed", this.failed);
    s.set("drives", this.drives);
    s.set("retries", this.stats.retries);
    s.set("rateLimited", this.stats.rateLimited);
    s.set("throttledMs", this.stats.throttledMs);
    if (state) {
        if (state.phase !== undefined) s.set("phase", state.phase);
        if (state.targetIdx !== undefined) s.set("targetIdx", state.targetIdx);
        if (state.pageToken !== undefined) s.set("pageToken", state.pageToken);
        if (state.actingAs !== undefined) s.set("actingAs", state.actingAs);
    }
    $app.save(s);
};

function isCancelled(scanId) {
    try { return $app.findRecordById("driveScans", scanId).get("status") === "cancelled"; }
    catch (_) { return true; }
}

// Run pages until the budget is spent. Saves the cursor after EVERY page, so a
// killed process resumes from the last saved page; re-processing one page is
// safe because rows are upserted by (scanId, fileId).
//
// Returns "done" | "failed" | "cancelled" | "progress" | "stalled".
function runScan(scan, sa, adminEmail, budgetMs, retention) {
    var sc = new Scanner(scan, sa, adminEmail);
    var t0 = Date.now();
    var pages = 0;
    var includeMy = !!scan.get("includeMyDrive");
    var includeShared = !!scan.get("includeSharedDrives");

    var phase = String(scan.get("phase") || "");
    if (!phase) phase = includeMy ? "my_drive" : (includeShared ? "drives_list" : "done");
    var idx = scan.get("targetIdx") || 0;
    var pageToken = String(scan.get("pageToken") || "");

    var finish = function (status, err) {
        scan.set("status", status);
        scan.set("phase", status === "done" ? "done" : phase);
        if (err) scan.set("lastError", err);
        scan.set("finishedAt", new Date());
        scan.set("lockedAt", null);
        sc.save();
        if (status === "done" || status === "failed") {
            try { applyRetention(retention); } catch (re) { console.log("drive retention: " + errText(re)); }
        }
        return status;
    };

    var fail = function (target, kind, msg, name) {
        var entry = { target: target, kind: kind, error: msg, at: new Date().toISOString() };
        if (name) entry.name = name;
        sc.failed.push(entry);
    };

    try {
        while (Date.now() - t0 < budgetMs) {
            if (isCancelled(scan.id)) return "cancelled";

            if (phase === "my_drive") {
                if (idx >= sc.emails.length) {
                    phase = includeShared ? "drives_list" : "done";
                    idx = 0; pageToken = "";
                    sc.save({ phase: phase, targetIdx: 0, pageToken: "" });
                    pages++;
                    continue;
                }
                var email = sc.emails[idx];
                var r = null;
                try {
                    r = sc.myDrivePage(email, pageToken);
                } catch (err) {
                    var k = errKind(err);
                    if (k === "dwd") return finish("failed", DWD_MESSAGE);
                    if (k === "rate") break;
                    fail(email, "user", errText(err));
                    idx++; pageToken = "";
                    sc.save({ targetIdx: idx, pageToken: "" });
                    pages++;
                    continue;
                }
                scan.set("filesSeen", (scan.get("filesSeen") || 0) + r.files);
                scan.set("exposedFiles", (scan.get("exposedFiles") || 0) + r.exposed);
                if (r.next) {
                    pageToken = r.next;
                } else {
                    idx++; pageToken = "";
                    scan.set("targetsDone", (scan.get("targetsDone") || 0) + 1);
                }
                if (isCancelled(scan.id)) return "cancelled";
                sc.save({ targetIdx: idx, pageToken: pageToken, actingAs: email });
                pages++;
                continue;
            }

            if (phase === "drives_list") {
                try {
                    sc.drives = sc.listDrives();
                } catch (err2) {
                    var k2 = errKind(err2);
                    if (k2 === "rate") break;
                    // Not fatal even when the scope is missing: My Drive results
                    // are already saved, so report only that the drives could not
                    // be listed, and say which scope fixes it.
                    fail("(shared drives)", "drive", k2 === "dwd"
                        ? "Shared Drives could not be listed. Add the scope " + DRIVE_LIST +
                          " to domain-wide delegation, then scan again."
                        : errText(err2));
                    sc.drives = [];
                }
                phase = "shared_drives"; idx = 0; pageToken = "";
                sc.save({ phase: phase, targetIdx: 0, pageToken: "" });
                pages++;
                continue;
            }

            if (phase === "shared_drives") {
                if (idx >= sc.drives.length) {
                    phase = "done";
                    break;
                }
                var drive = sc.drives[idx];
                var dr = null;
                try {
                    dr = sc.sharedDrivePage(drive, pageToken);
                } catch (err3) {
                    var k3 = errKind(err3);
                    if (k3 === "dwd") return finish("failed", DWD_MESSAGE);
                    if (k3 === "rate") break;
                    fail(drive.id, "drive", errText(err3), drive.name);
                    idx++; pageToken = "";
                    sc.save({ targetIdx: idx, pageToken: "" });
                    pages++;
                    continue;
                }
                if (dr.noOrganizer) {
                    fail(drive.id, "drive", "no internal organizer", drive.name);
                    scan.set("exposedFiles", (scan.get("exposedFiles") || 0) + dr.exposed);
                    idx++; pageToken = "";
                    sc.save({ targetIdx: idx, pageToken: "" });
                    pages++;
                    continue;
                }
                scan.set("filesSeen", (scan.get("filesSeen") || 0) + dr.files);
                scan.set("exposedFiles", (scan.get("exposedFiles") || 0) + dr.exposed);
                scan.set("skippedFiles", (scan.get("skippedFiles") || 0) + dr.skipped);
                if (dr.next) {
                    pageToken = dr.next;
                } else {
                    idx++; pageToken = "";
                    scan.set("targetsDone", (scan.get("targetsDone") || 0) + 1);
                }
                if (isCancelled(scan.id)) return "cancelled";
                sc.save({ targetIdx: idx, pageToken: pageToken, actingAs: dr.organizer || "" });
                pages++;
                continue;
            }

            phase = "done";
            break;
        }

        if (phase === "done") {
            var allFailed = sc.failed.length && !(scan.get("exposedFiles") || 0) && !(scan.get("targetsDone") || 0);
            return finish(allFailed ? "failed" : "done", allFailed ? "every target failed" : "");
        }
    } catch (fatal) {
        // Persist whatever stats we have; the worker records lastError.
        try { sc.save(); } catch (_) {}
        throw fatal;
    }

    sc.save();
    return pages > 0 ? "progress" : "stalled";
}


// ── Views ────────────────────────────────────────────────────────────────────

function isoOrNull(v) {
    var ms = h.dateMs(v);
    return ms ? new Date(ms).toISOString() : null;
}

function scanPct(rec) {
    var status = rec.get("status");
    if (status === "done") return 100;
    var my = !!rec.get("includeMyDrive"), sh = !!rec.get("includeSharedDrives");
    var nUsers = my ? h.asArray(rec.get("emails")).length : 0;
    var nDrives = h.asArray(rec.get("drives")).length;
    var phase = String(rec.get("phase") || "");
    var idx = rec.get("targetIdx") || 0;
    // The drive count is unknown until the drive list has been fetched, so count
    // the not-yet-known set as one unit of work rather than zero.
    var driveUnits = sh ? (phase === "my_drive" || phase === "drives_list" ? Math.max(1, nDrives) : nDrives) : 0;
    var total = nUsers + driveUnits;
    if (!total) return 0;
    var done = 0;
    if (my) done += phase === "my_drive" ? Math.min(idx, nUsers) : nUsers;
    if (sh) done += phase === "shared_drives" ? Math.min(idx, nDrives) : (phase === "done" ? nDrives : 0);
    return Math.max(0, Math.min(99, Math.round((done / total) * 100)));
}

function scanView(rec, full) {
    var failed = h.asArray(rec.get("failed"));
    var v = {
        id: rec.id,
        status: rec.get("status"),
        phase: rec.get("phase") || "",
        includeMyDrive: !!rec.get("includeMyDrive"),
        includeSharedDrives: !!rec.get("includeSharedDrives"),
        filesSeen: rec.get("filesSeen") || 0,
        exposedFiles: rec.get("exposedFiles") || 0,
        targetsDone: rec.get("targetsDone") || 0,
        users: h.asArray(rec.get("emails")).length,
        drives: h.asArray(rec.get("drives")).length,
        failedCount: failed.length,
        skippedFiles: rec.get("skippedFiles") || 0,
        retries: rec.get("retries") || 0,
        rateLimited: rec.get("rateLimited") || 0,
        throttledMs: rec.get("throttledMs") || 0,
        stallCount: rec.get("stallCount") || 0,
        lastError: rec.get("lastError") || "",
        // The UI shows the exact scope to add when a scan dies on delegation.
        needsScope: (rec.get("lastError") || "") === DWD_MESSAGE
            ? (rec.get("includeSharedDrives") ? DRIVE_READ + "," + DRIVE_LIST : DRIVE_READ) : "",
        startedAt: isoOrNull(rec.get("startedAt")),
        finishedAt: isoOrNull(rec.get("finishedAt")),
        pct: scanPct(rec)
    };
    if (full) {
        v.failed = failed;
        v.internalDomains = h.asArray(rec.get("internalDomains"));
    }
    return v;
}

// Scan to report on: the one asked for, else the newest that has started.
function resolveScanId(id) {
    if (id) {
        try { return $app.findRecordById("driveScans", String(id)).id; } catch (_) { return ""; }
    }
    var recs = $app.findRecordsByFilter("driveScans", 'kind = "scan" && status != "queued"', "-startedAt", 1, 0);
    return recs && recs.length ? recs[0].id : "";
}

function settingsView(cfg) {
    var custom = h.asArray(cfg.get("driveInternalDomains")).map(lower).filter(Boolean);
    var ret = parseInt(cfg.get("driveScanRetention"), 10);
    return {
        internalDomains: custom.length ? custom : detectedInternalDomains(cfg),
        custom: custom.length > 0,
        detected: detectedInternalDomains(cfg),
        retention: (isNaN(ret) || ret < 1) ? 5 : ret
    };
}

module.exports = {
    DRIVE_READ: DRIVE_READ, DRIVE_LIST: DRIVE_LIST, DRIVE_WRITE: DRIVE_WRITE, DWD_MESSAGE: DWD_MESSAGE,
    MEMBERSHIP_NAME: MEMBERSHIP_NAME,
    classify: classify, isDirectPermission: isDirectPermission, exposureFields: exposureFields,
    domainSet: domainSet, domainOf: domainOf, lower: lower,
    detectedInternalDomains: detectedInternalDomains, internalDomainList: internalDomainList,
    csvCell: csvCell, csvRow: csvRow,
    queryAll: queryAll, exposureWhere: exposureWhere, FILE_SHAPE: FILE_SHAPE, FILE_COLS: FILE_COLS,
    shapeFileRow: shapeFileRow, parseJsonCol: parseJsonCol,
    applyRetention: applyRetention, errKind: errKind,
    runScan: runScan, scanView: scanView, resolveScanId: resolveScanId, settingsView: settingsView
};
