// Groups exposure: classification, scan engine, SQL helpers, CSV.
// See docs/GROUPS_EXPOSURE_PLAN.md.
//
// Lives in lib/ (not inline in hooks/) for the reason given in DEVELOPMENT.md:
// module-level bindings in a hooks file are invisible inside handlers, but code
// reached through require() is fine.
//
// NEVER reads group message content. Only Directory API group/member metadata
// and Groups Settings API settings.

var h = require(__hooks + "/../lib/helpers.js");
var dr = require(__hooks + "/../lib/drive.js");   // reuse internal-domain detection, SQL/CSV helpers

var DIR = "https://admin.googleapis.com/admin/directory/v1";
var GSET = "https://www.googleapis.com/groups/v1/groups";
var GROUPS_READ = "https://www.googleapis.com/auth/admin.directory.group.readonly";
// The Groups Settings API has exactly one scope, and it covers read AND write
// (VERIFY-1: no read-only variant is documented). Requesting it for this
// read-only Phase 1 does not itself grant write behaviour -- nothing here
// calls PUT -- but say so in the UI/README so it isn't mistaken for an
// oversight.
var GROUPS_SETTINGS = "https://www.googleapis.com/auth/apps.groups.settings";
var DWD_MESSAGE = "Groups scope not authorised for domain-wide delegation. " +
    "Add it in Admin console → Security → API controls.";

function lower(s) { return dr.lower(s); }
function domainOf(e) { return dr.domainOf(e); }
function enc(s) { return encodeURIComponent(s); }

// ── Classification ───────────────────────────────────────────────────────────

// The Groups Settings API returns these as the STRING "true"/"false", not a
// JSON boolean (VERIFY-1 in the plan). Accept either so a future API version
// that switches to real booleans does not silently misclassify every group.
function boolish(v) { return v === true || String(v) === "true"; }

// Classify one group's settings + member list. Returns the fields to store,
// or null when the group is clean (not stored -- see "Only groups that are
// exposed, at-risk, hidden, or orphaned are stored" in the plan).
function classifyGroup(settings, members, internal) {
    settings = settings || {};
    var classes = [];
    if (settings.whoCanJoin === "ANYONE_CAN_JOIN") classes.push("public_joinable");
    if (settings.whoCanViewGroup === "ANYONE_CAN_VIEW") classes.push("public_content");
    if (settings.whoCanDiscoverGroup === "ANYONE_CAN_DISCOVER") classes.push("publicly_discoverable");
    if (settings.whoCanPostMessage === "ANYONE_CAN_POST") classes.push("public_postable");

    var externalMembers = [], externalDomains = {}, owners = [], hasOwner = false;
    var arr = h.asArray(members);
    for (var i = 0; i < arr.length; i++) {
        var m = arr[i];
        if (!m || m.type !== "USER" || !m.email) continue;
        var em = lower(m.email);
        if (String(m.role || "").toUpperCase() === "OWNER") { owners.push(em); hasOwner = true; }
        var dom = domainOf(em);
        if (dom && !internal[dom]) {
            externalMembers.push({ email: em, domain: dom, role: m.role || "MEMBER" });
            externalDomains[dom] = true;
        }
    }
    var hasExternalMembers = externalMembers.length > 0;
    if (hasExternalMembers) classes.push("external_members_present");

    // Independent of actual membership: the SETTING allows externals to join,
    // whether or not any have yet. Reported separately ("at risk", not
    // "exposed") -- see Definitions in the plan.
    var externalMembersAllowed = boolish(settings.allowExternalMembers);
    var hiddenFromGal = String(settings.includeInGlobalAddressList) === "false";
    var orphaned = !hasOwner;

    var exposed = classes.length > 0;
    // The headline case: invisible in the directory AND already risky in some
    // other way. A hidden group with locked-down settings and no external
    // members is not a shadow group -- it is just a quiet internal alias.
    var isShadowGroup = hiddenFromGal && (exposed || externalMembersAllowed);

    var interesting = exposed || externalMembersAllowed || hiddenFromGal || orphaned;
    if (!interesting) return null;

    return {
        settings: {
            whoCanJoin: settings.whoCanJoin || "",
            whoCanViewGroup: settings.whoCanViewGroup || "",
            whoCanDiscoverGroup: settings.whoCanDiscoverGroup || "",
            whoCanPostMessage: settings.whoCanPostMessage || "",
            allowExternalMembers: String(settings.allowExternalMembers || "false"),
            includeInGlobalAddressList: String(settings.includeInGlobalAddressList || "true"),
            isArchived: String(settings.isArchived || settings.archiveOnly || "false")
        },
        classes: classes,
        isShadowGroup: isShadowGroup,
        isPublicJoinable: classes.indexOf("public_joinable") > -1,
        isPublicContent: classes.indexOf("public_content") > -1,
        isPubliclyDiscoverable: classes.indexOf("publicly_discoverable") > -1,
        isPublicPostable: classes.indexOf("public_postable") > -1,
        hasExternalMembers: hasExternalMembers,
        externalMembersAllowed: externalMembersAllowed,
        hiddenFromGal: hiddenFromGal,
        orphaned: orphaned,
        externalMembers: externalMembers,
        externalDomains: Object.keys(externalDomains),
        owners: owners,
        memberCount: arr.length
    };
}

// ── Error classification ─────────────────────────────────────────────────────
//
// "dwd"   : scope not delegated -> fail the whole scan
// "rate"  : still throttled after withRetry -> leave the cursor, end the tick
// "other" : anything else; recorded per group, the scan continues

function errText(err) { return String((err && err.message) || err); }

function errKind(err) {
    var st = h.statusOf(err);
    var reason = lower(err && err.reason);
    if (reason === "unauthorized_client" || st === 401) return "dwd";
    if (h.isRateLimitError(err)) return "rate";
    return "other";
}

// ── The scan engine ──────────────────────────────────────────────────────────

function Scanner(scan, sa, adminEmail) {
    this.scan = scan;
    this.sa = sa;
    this.adminEmail = adminEmail;
    this.internal = dr.domainSet(scan.get("internalDomains"));
    this.tokens = {};
    this.stats = {
        retries: scan.get("retries") || 0,
        rateLimited: scan.get("rateLimited") || 0,
        throttledMs: scan.get("throttledMs") || 0
    };
    this.exColl = $app.findCollectionByNameOrId("groupExposures");
    this.failed = h.asArray(scan.get("failed"));
    this.groups = h.asArray(scan.get("groups"));
}

Scanner.prototype.token = function (scope) {
    var key = this.adminEmail + "|" + scope;
    if (!this.tokens[key]) this.tokens[key] = h.googleAccessToken(this.sa, this.adminEmail, [scope]);
    return this.tokens[key];
};

Scanner.prototype.get = function (token, url) {
    return h.googleApiRequest(token, url, "GET", null, { stats: this.stats, retryOn5xx: true });
};

Scanner.prototype.listGroups = function () {
    var token = this.token(GROUPS_READ);
    var all = [], pt = "";
    do {
        var url = DIR + "/groups?customer=my_customer&maxResults=200&orderBy=email";
        if (pt) url += "&pageToken=" + enc(pt);
        var resp = this.get(token, url);
        var arr = h.asArray(resp && resp.groups);
        for (var i = 0; i < arr.length; i++) all.push({ id: arr[i].id, email: arr[i].email, name: arr[i].name || arr[i].email });
        pt = (resp && resp.nextPageToken) || "";
    } while (pt);
    return all;
};

Scanner.prototype.groupSettings = function (groupEmail) {
    var token = this.token(GROUPS_SETTINGS);
    return this.get(token, GSET + "/" + enc(groupEmail) + "?alt=json") || {};
};

// Capped at 100 pages (20,000 members), same cap as the existing
// /gws/group-members route. Fetched in full within one tick rather than
// resumed page-by-page like the Drive file crawl: a single group's member
// list is bounded and fast, and spreading it across ticks would add a lot of
// cursor state for very little benefit. A group so large that this blows the
// tick budget just leaves fewer groups processed that minute -- not a
// correctness problem, only a slower scan. See "As built" in the plan.
Scanner.prototype.groupMembers = function (groupEmail) {
    var token = this.token(GROUPS_READ);
    var all = [], pt = "", pages = 0;
    do {
        var url = DIR + "/groups/" + enc(groupEmail) + "/members?maxResults=200";
        if (pt) url += "&pageToken=" + enc(pt);
        var resp = this.get(token, url);
        all = all.concat(h.asArray(resp && resp.members));
        pt = (resp && resp.nextPageToken) || "";
        pages++;
    } while (pt && pages < 100);
    return all;
};

// Insert or update by (scanId, groupEmail). Returns true when a NEW row was
// created, so re-processing a group after a crash does not double count.
Scanner.prototype.upsert = function (groupEmail, data) {
    var scanId = this.scan.id;
    var found = $app.findRecordsByFilter("groupExposures", "scanId = {:s} && groupEmail = {:g}", "", 1, 0,
        { s: scanId, g: groupEmail });
    var rec = found && found.length ? found[0] : new Record(this.exColl);
    var isNew = !(found && found.length);
    rec.set("scanId", scanId);
    rec.set("groupEmail", groupEmail);
    var keys = Object.keys(data);
    for (var i = 0; i < keys.length; i++) rec.set(keys[i], data[keys[i]]);
    $app.save(rec);
    return isNew;
};

// Process one group: fetch settings + members, classify, upsert if flagged.
// Returns "shadow" | "exposed" | "at_risk" | "hidden" | "orphaned" | "clean"
// for counting. Throws for errors that should stop the whole scan/tick.
Scanner.prototype.processGroup = function (g) {
    var settings = this.groupSettings(g.email);
    var members = this.groupMembers(g.email);
    var c = classifyGroup(settings, members, this.internal);
    if (!c) return "clean";
    c.groupId = g.id;
    c.groupName = g.name || g.email;
    this.upsert(lower(g.email), c);
    if (c.isShadowGroup) return "shadow";
    if (c.classes.length) return "exposed";
    if (c.externalMembersAllowed) return "at_risk";
    if (c.hiddenFromGal) return "hidden";
    return "orphaned";
};

Scanner.prototype.save = function (state) {
    var s = this.scan;
    s.set("failed", this.failed);
    s.set("groups", this.groups);
    s.set("retries", this.stats.retries);
    s.set("rateLimited", this.stats.rateLimited);
    s.set("throttledMs", this.stats.throttledMs);
    if (state) {
        if (state.phase !== undefined) s.set("phase", state.phase);
        if (state.targetIdx !== undefined) s.set("targetIdx", state.targetIdx);
    }
    $app.save(s);
};

function isCancelled(scanId) {
    try { return $app.findRecordById("groupScans", scanId).get("status") === "cancelled"; }
    catch (_) { return true; }
}

// One group per tick. Saves progress after EVERY group, so a killed process
// resumes from the last saved index; re-processing one group after a crash is
// safe because rows are upserted by (scanId, groupEmail).
//
// Returns "done" | "failed" | "cancelled" | "progress" | "stalled".
function runScan(scan, sa, adminEmail, budgetMs) {
    var sc = new Scanner(scan, sa, adminEmail);
    var t0 = Date.now();
    var ticks = 0;
    var phase = String(scan.get("phase") || "groups_list");
    var idx = scan.get("targetIdx") || 0;

    var finish = function (status, err) {
        scan.set("status", status);
        scan.set("phase", status === "done" ? "done" : phase);
        if (err) scan.set("lastError", err);
        scan.set("finishedAt", new Date());
        scan.set("lockedAt", null);
        sc.save();
        return status;
    };

    try {
        while (Date.now() - t0 < budgetMs) {
            if (isCancelled(scan.id)) return "cancelled";

            if (phase === "groups_list") {
                try {
                    sc.groups = sc.listGroups();
                } catch (err) {
                    var k0 = errKind(err);
                    if (k0 === "rate") break;
                    // Unlike Drive's optional Shared Drives phase, listing
                    // groups IS the scan: without it there is nothing to
                    // report, so any other failure here is fatal.
                    return finish("failed", k0 === "dwd" ? DWD_MESSAGE : errText(err));
                }
                phase = "groups"; idx = 0;
                sc.save({ phase: phase, targetIdx: 0 });
                ticks++;
                continue;
            }

            if (phase === "groups") {
                if (idx >= sc.groups.length) { phase = "done"; break; }
                var g = sc.groups[idx];
                var outcome = null;
                try {
                    outcome = sc.processGroup(g);
                } catch (err2) {
                    var k = errKind(err2);
                    if (k === "dwd") return finish("failed", DWD_MESSAGE);
                    if (k === "rate") break;
                    sc.failed.push({ target: g.email, error: errText(err2), at: new Date().toISOString() });
                    idx++;
                    sc.save({ targetIdx: idx });
                    ticks++;
                    continue;
                }
                scan.set("groupsSeen", (scan.get("groupsSeen") || 0) + 1);
                if (outcome === "shadow" || outcome === "exposed") scan.set("exposedGroups", (scan.get("exposedGroups") || 0) + 1);
                if (outcome === "at_risk") scan.set("atRiskGroups", (scan.get("atRiskGroups") || 0) + 1);
                if (outcome === "hidden" || outcome === "shadow") scan.set("hiddenGroups", (scan.get("hiddenGroups") || 0) + 1);
                if (outcome === "orphaned") scan.set("orphanedGroups", (scan.get("orphanedGroups") || 0) + 1);
                idx++;
                if (isCancelled(scan.id)) return "cancelled";
                sc.save({ targetIdx: idx });
                ticks++;
                continue;
            }

            phase = "done";
            break;
        }

        if (phase === "done") {
            var allFailed = sc.failed.length > 0 && !(scan.get("groupsSeen") || 0);
            return finish(allFailed ? "failed" : "done", allFailed ? "every group failed" : "");
        }
    } catch (fatal) {
        try { sc.save(); } catch (_) {}
        throw fatal;
    }

    sc.save();
    return ticks > 0 ? "progress" : "stalled";
}

// ── SQL helpers (report queries) ─────────────────────────────────────────────

function likeEscape(s) { return String(s).replace(/[\\%_]/g, function (m) { return "\\" + m; }); }

var CLASS_COLUMN = {
    public_joinable: "isPublicJoinable", public_content: "isPublicContent",
    publicly_discoverable: "isPubliclyDiscoverable", public_postable: "isPublicPostable",
    external_members_present: "hasExternalMembers"
};

// WHERE clause + bound params for the group list, summary and CSV export.
// Everything the caller controls goes through a bound parameter; only the
// class -> column mapping is interpolated, and it comes from a fixed whitelist.
function exposureWhere(q) {
    var where = ["scanId = {:scan}"], p = { scan: q.scanId };
    if (q["class"] === "external_members_allowed") where.push("externalMembersAllowed = 1");
    else if (q["class"] === "shadow") where.push("isShadowGroup = 1");
    else if (q["class"] && CLASS_COLUMN[q["class"]]) where.push(CLASS_COLUMN[q["class"]] + " = 1");
    if (q.hiddenFromGal) where.push("hiddenFromGal = 1");
    if (q.orphaned) where.push("orphaned = 1");
    if (q.domain) {
        where.push("EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(externalDomains) " +
            "THEN externalDomains ELSE '[]' END) WHERE value = {:dom})");
        p.dom = lower(q.domain);
    }
    if (q.q) {
        where.push("(groupEmail LIKE {:q} ESCAPE '\\' OR groupName LIKE {:q} ESCAPE '\\')");
        p.q = "%" + likeEscape(q.q) + "%";
    }
    return { sql: where.join(" AND "), params: p };
}

var ROW_SHAPE = { id: "", groupId: "", groupEmail: "", groupName: "", classes: "", isShadowGroup: 0,
    externalMembersAllowed: 0, hiddenFromGal: 0, orphaned: 0, hasExternalMembers: 0,
    externalMembers: "", externalDomains: "", owners: "", memberCount: 0 };
var ROW_COLS = "id, groupId, groupEmail, groupName, classes, isShadowGroup, externalMembersAllowed, " +
    "hiddenFromGal, orphaned, hasExternalMembers, externalMembers, externalDomains, owners, memberCount";

function parseJsonCol(v) {
    try { var x = JSON.parse(String(v || "[]")); return Array.isArray(x) ? x : []; } catch (_) { return []; }
}

function shapeRow(r) {
    return {
        id: r.id, groupId: r.groupId, groupEmail: r.groupEmail, groupName: r.groupName,
        classes: parseJsonCol(r.classes), isShadowGroup: !!r.isShadowGroup,
        hasExternalMembers: !!r.hasExternalMembers, externalMembersAllowed: !!r.externalMembersAllowed,
        hiddenFromGal: !!r.hiddenFromGal, orphaned: !!r.orphaned,
        externalMembers: parseJsonCol(r.externalMembers), externalDomains: parseJsonCol(r.externalDomains),
        owners: parseJsonCol(r.owners), memberCount: r.memberCount
    };
}

// ── Views ────────────────────────────────────────────────────────────────────

function isoOrNull(v) {
    var ms = h.dateMs(v);
    return ms ? new Date(ms).toISOString() : null;
}

function scanPct(rec) {
    var status = rec.get("status");
    if (status === "done") return 100;
    var phase = String(rec.get("phase") || "");
    if (phase === "groups_list" || phase === "") return 0;
    var total = h.asArray(rec.get("groups")).length;
    if (!total) return 1;
    var idx = rec.get("targetIdx") || 0;
    return Math.max(0, Math.min(99, Math.round((idx / total) * 100)));
}

function scanView(rec, full) {
    var failed = h.asArray(rec.get("failed"));
    var v = {
        id: rec.id,
        status: rec.get("status"),
        phase: rec.get("phase") || "",
        groupsSeen: rec.get("groupsSeen") || 0,
        exposedGroups: rec.get("exposedGroups") || 0,
        atRiskGroups: rec.get("atRiskGroups") || 0,
        hiddenGroups: rec.get("hiddenGroups") || 0,
        orphanedGroups: rec.get("orphanedGroups") || 0,
        totalGroups: h.asArray(rec.get("groups")).length,
        failedCount: failed.length,
        retries: rec.get("retries") || 0,
        rateLimited: rec.get("rateLimited") || 0,
        throttledMs: rec.get("throttledMs") || 0,
        stallCount: rec.get("stallCount") || 0,
        lastError: rec.get("lastError") || "",
        // The UI shows the exact scope(s) to add when a scan dies on delegation.
        needsScope: (rec.get("lastError") || "") === DWD_MESSAGE ? (GROUPS_READ + "," + GROUPS_SETTINGS) : "",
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
        try { return $app.findRecordById("groupScans", String(id)).id; } catch (_) { return ""; }
    }
    var recs = $app.findRecordsByFilter("groupScans", 'status != "queued"', "-startedAt", 1, 0);
    return recs && recs.length ? recs[0].id : "";
}

// Create a scan record. Shared by the Scan now route (Phase 3's scheduler
// will call this too).
function createScan(cfg, userId) {
    if (!cfg.get("adminEmail")) return { status: 400, error: "no_admin_email" };
    var busy = $app.findRecordsByFilter("groupScans", '(status = "queued" || status = "running")', "-startedAt", 1, 0);
    if (busy && busy.length) return { status: 409, error: "scan_in_progress", scanId: busy[0].id };

    var rec = new Record($app.findCollectionByNameOrId("groupScans"));
    rec.set("status", "queued"); rec.set("createdBy", userId);
    rec.set("groups", []); rec.set("internalDomains", dr.internalDomainList(cfg));
    rec.set("phase", "groups_list"); rec.set("targetIdx", 0);
    rec.set("groupsSeen", 0); rec.set("exposedGroups", 0); rec.set("atRiskGroups", 0);
    rec.set("hiddenGroups", 0); rec.set("orphanedGroups", 0);
    rec.set("failed", []); rec.set("stallCount", 0);
    rec.set("startedAt", new Date());
    $app.save(rec);
    return { scanId: rec.id };
}

module.exports = {
    GROUPS_READ: GROUPS_READ, GROUPS_SETTINGS: GROUPS_SETTINGS, DWD_MESSAGE: DWD_MESSAGE,
    classifyGroup: classifyGroup, boolish: boolish,
    errKind: errKind,
    runScan: runScan, scanView: scanView, resolveScanId: resolveScanId, createScan: createScan,
    exposureWhere: exposureWhere, ROW_SHAPE: ROW_SHAPE, ROW_COLS: ROW_COLS, shapeRow: shapeRow, parseJsonCol: parseJsonCol,
    queryAll: dr.queryAll, csvCell: dr.csvCell, csvRow: dr.csvRow,
    lower: lower, domainOf: domainOf
};
