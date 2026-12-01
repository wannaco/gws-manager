// Offboarding routes and worker. See docs/OFFBOARDING_PLAN.md.
//
// Logic lives in lib/offboarding.js (module-level code in a hooks file is
// invisible inside handlers). Every handler repeats the same preamble on
// purpose so `requireAdmin` is greppable at each route:
//
//   addCorsHeaders -> authUser -> requireAdmin -> getUserConfig [-> decryptSAKey]
//
// Offboarding touches other people's accounts: the helpdesk `user` role gets
// nothing from it, not even the list.

routerAdd("GET", "/gws/offboarding/cases", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var status = e.request.url.query().get("status");
        var recs = status
            ? $app.findRecordsByFilter("offboardingCases", "status = {:s}", "-startedAt", 100, 0, { s: status })
            : $app.findRecordsByFilter("offboardingCases", "", "-id", 100, 0);
        e.json(200, { cases: recs.map(function (r) { return o.caseView(r, false); }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/offboarding/cases", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        if (!t.get("adminEmail")) { e.json(400, { error: "no_admin_email" }); return; }
        var ctx = new o.Ctx(sa, t.get("adminEmail"));
        var v;
        try { v = o.validateNewCase(ctx, t, b); }
        catch (verr) {
            if (verr && verr.isScopeError) { e.json(400, { error: "scope_not_authorised", message: verr.message, needsScope: verr.needsScope }); return; }
            throw verr;
        }
        if (v.error) { e.json(v.error === "case_exists" ? 409 : 400, v); return; }

        var rec = new Record($app.findCollectionByNameOrId("offboardingCases"));
        rec.set("userEmail", o.lower(b.userEmail)); rec.set("userId", v.user.id);
        rec.set("successorEmail", o.lower(b.successorEmail)); rec.set("successorId", v.successor.id);
        rec.set("archiveEmail", v.archiveEmail);
        rec.set("status", "draft"); rec.set("steps", o.freshSteps());
        rec.set("options", (b.options && typeof b.options === "object") ? b.options : {});
        rec.set("appsReviewed", false); rec.set("createdBy", u.id); rec.set("stallCount", 0);
        $app.save(rec);
        o.logAction(u, rec, "case", "createCase", false, { successor: rec.get("successorEmail"), archive: v.archiveEmail,
            delegatedAdmin: !!v.user.isDelegatedAdmin });
        var out = o.caseView(rec, false);
        if (v.user.isDelegatedAdmin) out.warning = "This user is a delegated admin. Their admin role ends with the account.";
        if (v.user.suspended) out.note = "This account is already suspended.";
        e.json(200, out);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/offboarding/case", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var rec = $app.findRecordById("offboardingCases", e.request.url.query().get("id"));
        var v = o.caseView(rec, true);
        v.locks = {};
        o.STEPS.forEach(function (s) { v.locks[s] = s === "close" ? "" : o.gate(rec, s); });
        e.json(200, v);
    } catch (err) { e.json(404, { error: "case_not_found" }); }
});

routerAdd("POST", "/gws/offboarding/case/update", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("offboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        if (rec.get("status") === "cancelled" || rec.get("status") === "done") { e.json(409, { error: "locked", message: "This case is closed." }); return; }
        var steps = o.stepsOf(rec);
        var untouched = function (names) { return names.every(function (n) { return steps[n].status === "pending"; }); };
        var ctx = new o.Ctx(sa, t.get("adminEmail") || "");

        if (b.successorEmail !== undefined) {
            if (!untouched(["handover", "transfer", "groups"])) { e.json(409, { error: "locked", message: "The successor can't change after handover, transfer or groups have run." }); return; }
            var se = o.lower(b.successorEmail);
            if (se === o.lower(rec.get("userEmail"))) { e.json(400, { error: "invalid_request", message: "The successor must be a different person." }); return; }
            var su;
            try { su = ctx.admin(o.SC.userRO, "GET", o.DIR + "/users/" + o.enc(se) + "?fields=id,primaryEmail,suspended"); }
            catch (le) { e.json(le.isScopeError ? 400 : 404, { error: le.isScopeError ? "scope_not_authorised" : "unknown_user", message: o.errText(le), needsScope: le.needsScope || "" }); return; }
            if (su.suspended) { e.json(400, { error: "invalid_request", message: "The successor is suspended." }); return; }
            rec.set("successorEmail", se); rec.set("successorId", su.id);
        }
        if (b.archiveEmail !== undefined) {
            if (!untouched(["archive_mail"])) { e.json(409, { error: "locked", message: "The archive account can't change once archiving has started." }); return; }
            rec.set("archiveEmail", o.lower(b.archiveEmail));
        }
        if (b.options !== undefined && typeof b.options === "object") {
            var cur = h.asObject(rec.get("options")), opts = b.options;
            var locked = { handover: ["handover"], groups: ["groups"], archive: ["archive_mail"], move: ["move_address"] };
            for (var k in opts) {
                if (locked[k] && !untouched(locked[k])) { e.json(409, { error: "locked", message: "Options for a step that has run can't change." }); return; }
                cur[k] = opts[k];
            }
            rec.set("options", cur);
        }
        if (b.appsReviewed !== undefined) {
            if (steps.cut_access.status === "done") { e.json(409, { error: "locked", message: "Access has already been cut." }); return; }
            rec.set("appsReviewed", !!b.appsReviewed);
        }
        $app.save(rec);
        e.json(200, o.caseView(rec, false));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/offboarding/step", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("offboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        var step = String(b.step || "");
        if (b.skip) { var sk = o.skipStep(u, rec, step); e.json(sk.code, sk.body); return; }
        // PREVIEW IS THE DEFAULT. Only an explicit dryRun:false changes anything.
        var dryRun = b.dryRun === false ? false : true;
        var ctx = new o.Ctx(sa, t.get("adminEmail") || "");
        var r = o.execStep(ctx, t, rec, u, step, dryRun);
        e.json(r.code, r.body);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/offboarding/cancel", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("offboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        if (rec.get("status") === "cancelled" || rec.get("status") === "done") { e.json(409, { error: "locked", message: "This case is already closed." }); return; }
        rec.set("status", "cancelled"); rec.set("finishedAt", new Date()); rec.set("lockedAt", null);
        $app.save(rec);
        o.logAction(u, rec, "case", "cancel", false, { note: "Completed steps are not undone." });
        e.json(200, o.caseView(rec, false));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/offboarding/log", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var id = e.request.url.query().get("id");
        var recs = $app.findRecordsByFilter("offboardingLog", "caseId = {:c}", "-at", 300, 0, { c: id });
        e.json(200, { log: recs.map(function (r) {
            return { id: r.id, step: r.get("step"), action: r.get("action"), dryRun: !!r.get("dryRun"),
                details: h.asObject(r.get("details")), actor: r.get("actor"),
                at: h.dateMs(r.get("at")) ? new Date(h.dateMs(r.get("at"))).toISOString() : null };
        }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/offboarding/settings", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var s = o.settingsOf(t);
    e.json(200, { closeDelayDays: s.closeDelayDays, archiveRetentionDays: s.archiveRetentionDays, defaultArchiveEmail: s.defaultArchiveEmail,
        renamePrefix: s.renamePrefix });
});

routerAdd("POST", "/gws/offboarding/settings", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var cur = h.asObject(t.get("offboardingSettings"));
        if (b.closeDelayDays !== undefined) {
            var n = parseInt(b.closeDelayDays, 10);
            if (isNaN(n) || n < 1 || n > 365) { e.json(400, { error: "invalid_request", message: "closeDelayDays: 1 to 365" }); return; }
            cur.closeDelayDays = n;
        }
        if (b.archiveRetentionDays !== undefined) {
            var m = parseInt(b.archiveRetentionDays, 10);
            if (isNaN(m) || m < 1 || m > 3650) { e.json(400, { error: "invalid_request", message: "archiveRetentionDays: 1 to 3650" }); return; }
            cur.archiveRetentionDays = m;
        }
        if (b.defaultArchiveEmail !== undefined) {
            var a = o.lower(b.defaultArchiveEmail);
            if (a && a.indexOf("@") < 0) { e.json(400, { error: "invalid_request", message: "defaultArchiveEmail must be an address" }); return; }
            cur.defaultArchiveEmail = a;
        }
        if (b.renamePrefix !== undefined) {
            var rp = o.lower(b.renamePrefix), pe = o.prefixError(rp);
            if (pe) { e.json(400, { error: "invalid_request", message: pe }); return; }
            cur.renamePrefix = rp;
        }
        t.set("offboardingSettings", cur); $app.save(t);
        var s = o.settingsOf(t);
        e.json(200, { closeDelayDays: s.closeDelayDays, archiveRetentionDays: s.archiveRetentionDays, defaultArchiveEmail: s.defaultArchiveEmail,
            renamePrefix: s.renamePrefix });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});


routerAdd("POST", "/gws/offboarding/schedule-close", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("offboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        var r = o.scheduleClose(new o.Ctx(sa, t.get("adminEmail") || ""), t, rec, u, b);
        e.json(r.code, r.body);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/offboarding/cancel-close", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("offboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        var r = o.cancelClose(u, rec);
        e.json(r.code, r.body);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// Cases deleted under the old "delete, then add the alias" flow: restore the
// account, move the address the new way, delete again.
routerAdd("POST", "/gws/offboarding/recover-address", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("offboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        var r = o.recoverAddress(new o.Ctx(sa, t.get("adminEmail") || ""), t, rec, u, b);
        e.json(r.code, r.body);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Worker ───────────────────────────────────────────────────────────────────
//
// Each tick: poll running Drive/Calendar transfers (cheap, all of them), then work
// on one mail archive. Scheduled close is added in a later phase.
cronAdd("gws-offboarding-worker", "* * * * *", () => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/offboarding.js");
    try {
        var cases = $app.findRecordsByFilter("offboardingCases", 'status = "in_progress"', "+startedAt", 50, 0);
        for (var i = 0; i < cases.length; i++) {
            var rec = cases[i];
            var steps = o.stepsOf(rec);
            if (steps.transfer.status !== "running" || !h.asObject(rec.get("transfer")).transferId) continue;
            try {
                var owner = $app.findRecordById("users", rec.get("createdBy"));
                var sa = h.decryptSAKey(owner);
                if (!sa) { o.setStep(rec, "transfer", { status: "failed", error: "service account unavailable" }); continue; }
                var ctx = new o.Ctx(sa, owner.get("adminEmail") || "");
                var r = o.pollTransfer(ctx, rec);
                if (r === "completed") {
                    o.setStep(rec, "transfer", { status: "done", finishedAt: new Date().toISOString(), error: "" });
                    o.logAction({ id: rec.get("createdBy"), email: "system" }, rec, "transfer", "transferDone", false, { status: "completed" });
                } else if (r === "failed") {
                    o.setStep(rec, "transfer", { status: "failed", finishedAt: new Date().toISOString(), error: "Google reported the transfer as failed." });
                    o.logAction({ id: rec.get("createdBy"), email: "system" }, rec, "transfer", "transferDone", false, { status: "failed" });
                }
            } catch (perr) {
                // a transient error just means we ask again next tick
                console.log("gws-offboarding-worker transfer poll: " + String((perr && perr.message) || perr));
            }
        }
    } catch (err) { console.log("gws-offboarding-worker error: " + String((err && err.message) || err)); }

    // ── Move the address: finish renames / alias moves that are waiting on Google ──
    try {
        var movers = $app.findRecordsByFilter("offboardingCases", 'status = "in_progress" || status = "waiting_close"', "+startedAt", 50, 0)
            .filter(function (c) { return o.stepsOf(c).move_address.status === "running"; });
        for (var mi = 0; mi < movers.length; mi++) {
            var mc = movers[mi];
            try {
                var mOwner = $app.findRecordById("users", mc.get("createdBy"));
                var mSa = h.decryptSAKey(mOwner);
                if (!mSa) continue;
                var mo = o.moveTick(new o.Ctx(mSa, mOwner.get("adminEmail") || ""), mc);
                if (mo === "done") {
                    // a case that was already finished (suspended) goes back to finished
                    var fresh = $app.findRecordById("offboardingCases", mc.id), fs = o.stepsOf(fresh);
                    if (fresh.get("status") === "in_progress" && fs.suspend.status === "done" && fs.close.status !== "scheduled") {
                        fresh.set("status", "done"); fresh.set("finishedAt", new Date()); $app.save(fresh);
                    }
                }
            } catch (merr) { console.log("gws-offboarding-worker move: " + String((merr && merr.message) || merr)); }
        }
    } catch (merr2) { console.log("gws-offboarding-worker move error: " + String((merr2 && merr2.message) || merr2)); }

    // ── Close: scheduled deletion (+ legacy alias retry) ─────────────────────
    try {
        var due = $app.findRecordsByFilter("offboardingCases", 'status = "waiting_close"', "+closeAt", 20, 0);
        for (var di = 0; di < due.length; di++) {
            var dc = due[di];
            var cs = o.stepsOf(dc).close;
            var pendingAlias = cs.status === "running" && h.asObject(cs.result).aliasPending;
            var dueNow = cs.status === "scheduled" && h.dateMs(dc.get("closeAt")) && h.dateMs(dc.get("closeAt")) <= Date.now();
            if (!pendingAlias && !dueNow) continue;
            try {
                var dOwner = $app.findRecordById("users", dc.get("createdBy"));
                var dSa = h.decryptSAKey(dOwner);
                if (!dSa) continue;
                o.closeTick(new o.Ctx(dSa, dOwner.get("adminEmail") || ""), dc, dOwner);
            } catch (cerr) { console.log("gws-offboarding-worker close: " + String((cerr && cerr.message) || cerr)); }
        }
    } catch (cerr2) { console.log("gws-offboarding-worker close error: " + String((cerr2 && cerr2.message) || cerr2)); }

    // ── Archive: one case at a time per archive account ──────────────────────
    // messages.insert costs 25 quota units and the per-user limit is 6,000 per
    // minute (about 240 messages a minute), so two cases archiving into the same
    // account would only slow each other down and trip the limit.
    var BUDGET_MS = 50000, LOCK_MS = 240000, STALL_LIMIT = 3;
    var rec = null;
    try {
        var running = $app.findRecordsByFilter("offboardingCases", 'status = "in_progress"', "+startedAt", 50, 0)
            .filter(function (c) { return o.stepsOf(c).archive_mail.status === "running"; });
        var firstFor = {};
        var cands = [];
        running.forEach(function (c) {
            var acct = c.get("archiveEmail");
            if (firstFor[acct]) return;            // an older case owns this archive account
            firstFor[acct] = c.id;
            var held = h.dateMs(c.get("lockedAt"));
            var age = Date.now() - held;
            if (held && age >= 0 && age < LOCK_MS) return;
            cands.push(c);
        });
        // productive first, so a case that cannot progress does not starve the others
        for (var pass = 0; pass < 2 && !rec; pass++) {
            for (var k = 0; k < cands.length; k++) {
                if (pass === 0 && (cands[k].get("stallCount") || 0) > 0) continue;
                rec = cands[k]; break;
            }
        }
        if (rec) {
            rec.set("lockedAt", new Date()); $app.save(rec);
            var owner2 = $app.findRecordById("users", rec.get("createdBy"));
            var sa2 = h.decryptSAKey(owner2);
            if (!sa2) {
                o.setStep(rec, "archive_mail", { status: "failed", error: "service account unavailable" });
            } else {
                var res = o.archiveTick(new o.Ctx(sa2, owner2.get("adminEmail") || ""), rec, BUDGET_MS);
                var fresh = $app.findRecordById("offboardingCases", rec.id);
                if (res === "stalled") {
                    var sc = (fresh.get("stallCount") || 0) + 1;
                    fresh.set("stallCount", sc);
                    if (sc >= STALL_LIMIT) o.setStep(fresh, "archive_mail", { status: "failed", error: "stalled: no progress in " + sc + " consecutive ticks" });
                } else if (res !== "cancelled") fresh.set("stallCount", 0);
                fresh.set("lockedAt", null); $app.save(fresh);
            }
            rec = null;
        }
        // dedupe rows of long-finished cases
        var ownerCfg = null;
        try { var some = $app.findRecordsByFilter("offboardingCases", "", "-id", 1, 0); if (some && some.length) ownerCfg = $app.findRecordById("users", some[0].get("createdBy")); } catch (_) {}
        if (ownerCfg) o.purgeArchived(o.settingsOf(ownerCfg).archiveRetentionDays);
    } catch (aerr) {
        console.log("gws-offboarding-worker archive error: " + String((aerr && aerr.message) || aerr));
        try { if (rec) { var fr = $app.findRecordById("offboardingCases", rec.id); fr.set("lockedAt", null); $app.save(fr); } } catch (_) {}
    }
});
