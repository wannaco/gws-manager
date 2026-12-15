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
// (VERIFY-1: no read-only variant is documented). Scans only GET with it;
// Phase 2 fixes PATCH with it, always started by an admin.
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
    var c = classifyAll(settings, members, internal);
    var interesting = c.classes.length > 0 || c.externalMembersAllowed || c.hiddenFromGal || c.orphaned;
    return interesting ? c : null;
}

// Same as classifyGroup but never null: Phase 2 re-classifies a stored row
// after a fix, and a fully fixed group still needs its fields written.
function classifyAll(settings, members, internal) {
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

// ── Phase 2: remediation ─────────────────────────────────────────────────────
//
// Every fix re-reads the group's CURRENT state from Google first (it may have
// changed since the scan) and only changes what is still risky. Settings fixes
// PATCH one field (the Groups Settings API supports PATCH, so a concurrent
// change to another field in the Admin console is never overwritten).
// Membership fixes record exactly the changes Google accepted, so undo
// reverses those and nothing else. Nothing is changed unless dryRun is
// explicitly false.

var GROUPS_MEMBER = "https://www.googleapis.com/auth/admin.directory.group.member";

// risky: the value that gets a group flagged; a settings fix only touches a
// group whose CURRENT value is still the risky one, so a bulk fix never
// "tightens" a group that was already restricted some other way.
var SETTING_ACTIONS = {
    restrict_join: { field: "whoCanJoin", risky: "ANYONE_CAN_JOIN", def: "INVITED_CAN_JOIN",
        allowed: ["ALL_IN_DOMAIN_CAN_JOIN", "INVITED_CAN_JOIN", "CAN_REQUEST_TO_JOIN"] },
    restrict_view: { field: "whoCanViewGroup", risky: "ANYONE_CAN_VIEW", def: "ALL_MEMBERS_CAN_VIEW",
        allowed: ["ALL_IN_DOMAIN_CAN_VIEW", "ALL_MEMBERS_CAN_VIEW", "ALL_MANAGERS_CAN_VIEW"] },
    restrict_discover: { field: "whoCanDiscoverGroup", risky: "ANYONE_CAN_DISCOVER", def: "ALL_MEMBERS_CAN_DISCOVER",
        allowed: ["ALL_IN_DOMAIN_CAN_DISCOVER", "ALL_MEMBERS_CAN_DISCOVER"] },
    // NONE_CAN_POST is deliberately not offered: Google rejects it unless the
    // group is also archived.
    restrict_post: { field: "whoCanPostMessage", risky: "ANYONE_CAN_POST", def: "ALL_MEMBERS_CAN_POST",
        allowed: ["ALL_IN_DOMAIN_CAN_POST", "ALL_MEMBERS_CAN_POST", "ALL_MANAGERS_CAN_POST", "ALL_OWNERS_CAN_POST"] },
    block_external_members: { field: "allowExternalMembers", risky: "true", def: "false", allowed: ["false"] },
    show_in_gal: { field: "includeInGlobalAddressList", risky: "false", def: "true", allowed: ["true"] }
};
var ACTIONS = Object.keys(SETTING_ACTIONS).concat(["remove_external_members", "assign_owner"]);
var EMAIL_RE = /^[^\s@]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// The scope a write action needs -- shown to the admin when delegation is missing.
function scopeFor(action) { return SETTING_ACTIONS[action] ? GROUPS_SETTINGS : GROUPS_MEMBER; }
function dwdWriteMessage(action) {
    return "Groups write scope not authorised for domain-wide delegation. Add " + scopeFor(action) +
        " in Admin console → Security → API controls.";
}

// Returns "" when valid, else a message. Normalises options in place.
function validateAction(action, options, internal) {
    if (ACTIONS.indexOf(action) === -1) return "unknown action";
    var spec = SETTING_ACTIONS[action];
    if (spec) {
        if (options.value === undefined || options.value === null || options.value === "") options.value = spec.def;
        options.value = String(options.value);
        if (spec.allowed.indexOf(options.value) === -1) return "options.value must be one of " + spec.allowed.join(", ");
        return "";
    }
    if (action === "remove_external_members") {
        if (options.emails === undefined || options.emails === null) return "";
        if (!Array.isArray(options.emails) || !options.emails.length) return "options.emails must be a non-empty list";
        options.emails = options.emails.map(lower);
        for (var i = 0; i < options.emails.length; i++) {
            if (internal[domainOf(options.emails[i])]) return options.emails[i] + " is in one of your domains; only external members can be removed here";
        }
        return "";
    }
    // assign_owner
    var em = lower(options.email);
    if (!em || !EMAIL_RE.test(em)) return "options.email must be an e-mail address";
    if (!internal[domainOf(em)]) return "the new owner must be in one of your domains";
    options.email = em;
    return "";
}

Scanner.prototype.send = function (token, url, method, body) {
    return h.googleApiRequest(token, url, method, body, { stats: this.stats, retryOn5xx: method !== "POST" });
};

// Current membership of one person, or null when not a member.
Scanner.prototype.memberOf = function (groupEmail, email) {
    try {
        return this.get(this.token(GROUPS_READ), DIR + "/groups/" + enc(groupEmail) + "/members/" + enc(email));
    } catch (err) {
        if (h.statusOf(err) === 404) return null;
        throw err;
    }
};

Scanner.prototype.saveRemediation = function (f) {
    var rec = new Record($app.findCollectionByNameOrId("groupRemediations"));
    var keys = Object.keys(f);
    for (var i = 0; i < keys.length; i++) rec.set(keys[i], f[keys[i]]);
    rec.set("createdAt", new Date());
    $app.save(rec);
    return rec;
};

// Re-classify a stored exposure row after a change Google accepted (or after
// an undo). The row only holds owners and external members, which is exactly
// what classification needs, so no extra API call is made.
//   change = { settings: {field: value}, add: [{email, role}], remove: [email], roles: [{email, role}] }
Scanner.prototype.applyToRow = function (exp, change) {
    var s = h.asObject(exp.get("settings"));
    var keys = Object.keys(change.settings || {});
    for (var i = 0; i < keys.length; i++) s[keys[i]] = String(change.settings[keys[i]]);

    var map = {}, order = [];
    var put = function (email, role) { if (!map[email]) order.push(email); map[email] = { email: email, role: role, type: "USER" }; };
    h.asArray(exp.get("owners")).forEach(function (e) { put(lower(e), "OWNER"); });
    h.asArray(exp.get("externalMembers")).forEach(function (m) {
        var e = lower(m.email);
        if (!map[e]) put(e, m.role || "MEMBER");
    });
    var delta = 0;
    (change.remove || []).forEach(function (e) { e = lower(e); if (map[e]) { delete map[e]; delta--; } });
    (change.add || []).forEach(function (m) { var e = lower(m.email); if (!map[e]) delta++; put(e, m.role || "MEMBER"); });
    (change.roles || []).forEach(function (m) {
        var e = lower(m.email);
        if (map[e]) map[e].role = m.role; else put(e, m.role);
    });
    var members = order.filter(function (e) { return !!map[e]; }).map(function (e) { return map[e]; });

    var c = classifyAll(s, members, this.internal);
    var fields = ["classes", "isShadowGroup", "isPublicJoinable", "isPublicContent", "isPubliclyDiscoverable",
        "isPublicPostable", "hasExternalMembers", "externalMembersAllowed", "hiddenFromGal", "orphaned",
        "externalMembers", "externalDomains", "owners"];
    for (var j = 0; j < fields.length; j++) exp.set(fields[j], c[fields[j]]);
    // keep every setting the scan stored, with the changed ones overwritten
    exp.set("settings", s);
    exp.set("memberCount", Math.max(0, (exp.get("memberCount") || 0) + delta));
    exp.set("remediated", !(c.classes.length || c.isShadowGroup || c.externalMembersAllowed || c.orphaned));
    $app.save(exp);
};

// Fix one flagged group. THROWS for errors that stop the whole run (missing
// scope, throttling); a per-member failure is recorded on the row instead.
Scanner.prototype.remediate = function (exp, ctx) {
    var groupEmail = exp.get("groupEmail");
    var base = {
        scanId: exp.get("scanId"), exposureId: exp.id, groupEmail: groupEmail, groupName: exp.get("groupName") || "",
        batchId: ctx.batchId, action: ctx.action, options: ctx.options || {}, dryRun: !!ctx.dryRun,
        actor: ctx.actor || "", settingsChanged: {}, membersChanged: [], error: ""
    };
    var self = this;
    var out = function (status, extra) {
        base.status = status;
        if (extra) Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
        var row = self.saveRemediation(base);
        return { id: row.id, exposureId: exp.id, groupEmail: groupEmail, name: base.groupName, status: status,
            settingsChanged: base.settingsChanged, membersChanged: base.membersChanged,
            error: base.error, dryRun: base.dryRun };
    };
    var spec = SETTING_ACTIONS[ctx.action];
    var opts = ctx.options || {};

    if (spec) {
        var cur = this.groupSettings(groupEmail);
        var from = String(cur[spec.field] === undefined ? "" : cur[spec.field]);
        if (from !== spec.risky) {
            // already fixed (here or in the Admin console): bring the row up to date
            var sync = {}; sync[spec.field] = from;
            if (!ctx.dryRun) this.applyToRow(exp, { settings: sync });
            return out("skipped", { error: "not flagged any more: " + spec.field + " is " + (from || "unset") });
        }
        var changed = {}; changed[spec.field] = { from: from, to: opts.value };
        if (ctx.dryRun) return out("done", { settingsChanged: changed });
        var body = {}; body[spec.field] = opts.value;
        try {
            this.send(this.token(GROUPS_SETTINGS), GSET + "/" + enc(groupEmail) + "?alt=json", "PATCH", body);
        } catch (pe) {
            if (errKind(pe) !== "other") throw pe;
            return out("failed", { error: "Google refused the change: " + errText(pe) });
        }
        this.applyToRow(exp, { settings: body });
        return out("done", { settingsChanged: changed });
    }

    if (ctx.action === "remove_external_members") {
        var members = this.groupMembers(groupEmail);
        var want = opts.emails ? opts.emails.reduce(function (o, e) { o[lower(e)] = 1; return o; }, {}) : null;
        var targets = [];
        for (var i = 0; i < members.length; i++) {
            var m = members[i];
            if (!m || m.type !== "USER" || !m.email) continue;
            var em = lower(m.email);
            if (this.internal[domainOf(em)]) continue;
            if (want && !want[em]) continue;
            targets.push({ email: em, role: m.role || "MEMBER", op: "removed" });
        }
        if (!targets.length) {
            if (!ctx.dryRun && !want) {
                // no external member left at all: the row's list is stale
                this.applyToRow(exp, { remove: h.asArray(exp.get("externalMembers")).map(function (x) { return x.email; }) });
            }
            return out("skipped", { error: "no matching external members" });
        }
        if (ctx.dryRun) return out("done", { membersChanged: targets });
        var token = this.token(GROUPS_MEMBER), done = [], err = "";
        for (var t = 0; t < targets.length && !err; t++) {
            try {
                this.send(token, DIR + "/groups/" + enc(groupEmail) + "/members/" + enc(targets[t].email), "DELETE", null);
                done.push(targets[t]);
            } catch (de) {
                var k = errKind(de);
                if (k === "dwd" || (k === "rate" && !done.length)) throw de;
                if (h.statusOf(de) === 404) { done.push(targets[t]); continue; }   // already gone
                err = "could not remove " + targets[t].email + ": " + errText(de);
            }
        }
        if (done.length) this.applyToRow(exp, { remove: done.map(function (x) { return x.email; }) });
        return out(err ? "failed" : "done", { membersChanged: done, error: err });
    }

    // assign_owner
    var who = opts.email;
    var existing = this.memberOf(groupEmail, who);
    if (existing && String(existing.role || "").toUpperCase() === "OWNER") {
        if (!ctx.dryRun) this.applyToRow(exp, { roles: [{ email: who, role: "OWNER" }] });
        return out("skipped", { error: who + " is already an owner" });
    }
    var change = existing ? { email: who, role: "OWNER", op: "role", prevRole: existing.role || "MEMBER" }
        : { email: who, role: "OWNER", op: "added" };
    if (ctx.dryRun) return out("done", { membersChanged: [change] });
    var mt = this.token(GROUPS_MEMBER);
    try {
        if (existing) this.send(mt, DIR + "/groups/" + enc(groupEmail) + "/members/" + enc(who), "PATCH", { role: "OWNER" });
        else this.send(mt, DIR + "/groups/" + enc(groupEmail) + "/members", "POST", { email: who, role: "OWNER" });
    } catch (oe) {
        if (errKind(oe) !== "other") throw oe;
        return out("failed", { error: "Google refused the change: " + errText(oe) });
    }
    this.applyToRow(exp, existing ? { roles: [{ email: who, role: "OWNER" }] } : { add: [{ email: who, role: "OWNER" }] });
    return out("done", { membersChanged: [change] });
};

function canUndo(dryRun, status, settingsChanged, membersChanged) {
    if (dryRun) return false;
    if (status !== "done" && status !== "failed" && status !== "undo_failed") return false;
    return Object.keys(h.asObject(settingsChanged)).length + h.asArray(membersChanged).length > 0;
}

// Reverse what one remediation changed. Google may refuse (e.g. external
// members are now blocked domain-wide): that row becomes undo_failed, the
// rest of the batch carries on.
Scanner.prototype.undo = function (row) {
    var status = row.get("status");
    var res = { id: row.id, groupEmail: row.get("groupEmail"), name: row.get("groupName") };
    var sc = h.asObject(row.get("settingsChanged")), mc = h.asArray(row.get("membersChanged"));
    if (row.get("dryRun")) { res.status = status; res.note = "preview, nothing to undo"; return res; }
    if (status === "undone") { res.status = status; res.note = "already undone"; return res; }
    if (!canUndo(false, status, sc, mc)) { res.status = status; res.note = "nothing to undo"; return res; }

    var g = row.get("groupEmail"), errors = [], back = { settings: {}, add: [], remove: [], roles: [] };
    var fields = Object.keys(sc);
    if (fields.length) {
        var body = {};
        fields.forEach(function (f) { body[f] = sc[f].from; });
        try {
            this.send(this.token(GROUPS_SETTINGS), GSET + "/" + enc(g) + "?alt=json", "PATCH", body);
            back.settings = body;
        } catch (e1) {
            if (errKind(e1) === "dwd") throw e1;
            errors.push("settings: " + errText(e1));
        }
    }
    var mt = mc.length ? this.token(GROUPS_MEMBER) : "";
    for (var i = 0; i < mc.length; i++) {
        var m = mc[i];
        try {
            if (m.op === "removed") {
                try { this.send(mt, DIR + "/groups/" + enc(g) + "/members", "POST", { email: m.email, role: m.role || "MEMBER" }); }
                catch (dup) { if (h.statusOf(dup) !== 409) throw dup; }   // already back
                back.add.push({ email: m.email, role: m.role || "MEMBER" });
            } else if (m.op === "added") {
                try { this.send(mt, DIR + "/groups/" + enc(g) + "/members/" + enc(m.email), "DELETE", null); }
                catch (gone) { if (h.statusOf(gone) !== 404) throw gone; }
                back.remove.push(m.email);
            } else if (m.op === "role") {
                this.send(mt, DIR + "/groups/" + enc(g) + "/members/" + enc(m.email), "PATCH", { role: m.prevRole || "MEMBER" });
                back.roles.push({ email: m.email, role: m.prevRole || "MEMBER" });
            }
        } catch (e2) {
            if (errKind(e2) === "dwd") throw e2;
            errors.push(m.email + ": " + errText(e2));
        }
    }
    row.set("status", errors.length ? "undo_failed" : "undone");
    row.set("error", errors.join("; "));
    row.set("undoneAt", new Date());
    $app.save(row);
    // bring the report row back in line with whatever was actually reversed
    try { this.applyToRow($app.findRecordById("groupExposures", row.get("exposureId")), back); } catch (_) {}
    res.status = row.get("status"); res.error = row.get("error");
    return res;
};

// Context for work that is not a scan (inline remediation / undo): a stand-in
// for the scan record the Scanner normally reads its settings from.
function standaloneScanner(sa, adminEmail, internalDomains) {
    var vals = { internalDomains: internalDomains, groups: [], failed: [] };
    var fake = { id: "", get: function (k) { return vals[k]; } };
    return new Scanner(fake, sa, adminEmail);
}

// Bulk remediation job (groupScans.kind = "remediate"): same locking, budget
// and resume rules as a scan. Progress is saved after EVERY group.
function runRemediation(job, sa, adminEmail, budgetMs) {
    var sc = new Scanner(job, sa, adminEmail);
    var ids = h.asArray(job.get("exposureIds"));
    var idx = job.get("targetIdx") || 0;
    var ctx = { batchId: job.id, action: job.get("action"), options: h.asObject(job.get("options")),
        dryRun: !!job.get("dryRun"), actor: job.get("actor") || "" };
    var t0 = Date.now(), n = 0;

    var finish = function (status, msg) {
        job.set("status", status);
        if (msg) job.set("lastError", msg);
        job.set("finishedAt", new Date());
        job.set("lockedAt", null);
        sc.save();
        return status;
    };

    while (idx < ids.length && Date.now() - t0 < budgetMs) {
        if (isCancelled(job.id)) return "cancelled";
        var exp = null;
        try { exp = $app.findRecordById("groupExposures", ids[idx]); } catch (_) {}
        if (!exp) {
            sc.failed.push({ target: ids[idx], error: "exposure row no longer exists", at: new Date().toISOString() });
        } else {
            try {
                var r = sc.remediate(exp, ctx);
                if (r.status === "done") job.set("targetsDone", (job.get("targetsDone") || 0) + 1);
                else if (r.status === "failed") sc.failed.push({ target: r.groupEmail, error: r.error, at: new Date().toISOString() });
            } catch (err) {
                var k = errKind(err);
                if (k === "dwd") return finish("failed", dwdWriteMessage(ctx.action));
                if (k === "rate") break;
                sc.failed.push({ target: exp.get("groupEmail"), error: errText(err), at: new Date().toISOString() });
            }
        }
        idx++; n++;
        job.set("targetIdx", idx);
        if (isCancelled(job.id)) return "cancelled";
        sc.save();
    }
    if (idx >= ids.length) return finish("done", "");
    sc.save();
    return n > 0 ? "progress" : "stalled";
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
    if (q.unfixed) where.push("remediated = 0");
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
    externalMembers: "", externalDomains: "", owners: "", memberCount: 0, remediated: 0 };
var ROW_COLS = "id, groupId, groupEmail, groupName, classes, isShadowGroup, externalMembersAllowed, " +
    "hiddenFromGal, orphaned, hasExternalMembers, externalMembers, externalDomains, owners, memberCount, remediated";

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
        owners: parseJsonCol(r.owners), memberCount: r.memberCount, remediated: !!r.remediated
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
    if (rec.get("kind") === "remediate") {
        var total = h.asArray(rec.get("exposureIds")).length;
        v.kind = "remediate"; v.total = total; v.done = rec.get("targetIdx") || 0;
        v.action = rec.get("action") || ""; v.dryRun = !!rec.get("dryRun");
        v.pct = rec.get("status") === "done" ? 100 : (total ? Math.min(99, Math.round((v.done / total) * 100)) : 0);
        v.needsScope = (rec.get("lastError") || "") === dwdWriteMessage(v.action) ? scopeFor(v.action) : "";
    }
    if (full) {
        v.failed = failed;
        v.internalDomains = h.asArray(rec.get("internalDomains"));
    }
    return v;
}

// Bulk remediation jobs share groupScans (kind = "remediate"); every query
// about SCANS must leave them out. Phase 1 records have kind "".
var SCAN_ONLY = 'kind != "remediate"';

// Scan to report on: the one asked for, else the newest that has started.
function resolveScanId(id) {
    if (id) {
        try { return $app.findRecordById("groupScans", String(id)).id; } catch (_) { return ""; }
    }
    var recs = $app.findRecordsByFilter("groupScans", SCAN_ONLY + ' && status != "queued"', "-startedAt", 1, 0);
    return recs && recs.length ? recs[0].id : "";
}

// Create a scan record. Shared by the Scan now route (Phase 3's scheduler
// will call this too).
function createScan(cfg, userId) {
    if (!cfg.get("adminEmail")) return { status: 400, error: "no_admin_email" };
    var busy = $app.findRecordsByFilter("groupScans", SCAN_ONLY + ' && (status = "queued" || status = "running")', "-startedAt", 1, 0);
    if (busy && busy.length) return { status: 409, error: "scan_in_progress", scanId: busy[0].id };

    var rec = new Record($app.findCollectionByNameOrId("groupScans"));
    rec.set("kind", "scan"); rec.set("status", "queued"); rec.set("createdBy", userId);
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
    classifyGroup: classifyGroup, classifyAll: classifyAll, boolish: boolish,
    GROUPS_MEMBER: GROUPS_MEMBER, ACTIONS: ACTIONS, SETTING_ACTIONS: SETTING_ACTIONS, SCAN_ONLY: SCAN_ONLY,
    validateAction: validateAction, scopeFor: scopeFor, dwdWriteMessage: dwdWriteMessage, canUndo: canUndo,
    standaloneScanner: standaloneScanner, runRemediation: runRemediation,
    errKind: errKind,
    runScan: runScan, scanView: scanView, resolveScanId: resolveScanId, createScan: createScan,
    exposureWhere: exposureWhere, ROW_SHAPE: ROW_SHAPE, ROW_COLS: ROW_COLS, shapeRow: shapeRow, parseJsonCol: parseJsonCol,
    queryAll: dr.queryAll, csvCell: dr.csvCell, csvRow: dr.csvRow,
    internalDomainList: dr.internalDomainList, domainSet: dr.domainSet,
    lower: lower, domainOf: domainOf
};
