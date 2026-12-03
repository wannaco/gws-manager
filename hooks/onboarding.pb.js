// Onboarding routes and worker. See docs/ONBOARDING_PLAN.md.
//
// Logic lives in lib/onboarding.js (module-level code in a hooks file is invisible
// inside handlers). Every handler repeats the same preamble on purpose so
// `requireAdmin` is greppable at each route:
//
//   addCorsHeaders -> authUser -> requireAdmin -> getUserConfig [-> decryptSAKey]
//
// The one exception is POST /gws/onboarding/api/hires, which is authenticated by an
// API token instead of a session and can only ever create a PENDING case.

// ── Templates ────────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/onboarding/templates", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var recs = $app.findRecordsByFilter("onboardingTemplates", "", "+name", 200, 0);
        var out = recs.map(function (r) {
            var v = o.templateView(r);
            var used = $app.findRecordsByFilter("onboardingCases", 'templateId = {:t} && status = "pending"', "", 500, 0, { t: r.id });
            v.pendingHires = used ? used.length : 0;
            return v;
        });
        e.json(200, { templates: out });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/templates", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var tpl = { name: b.name, orgUnitPath: b.orgUnitPath || "/", domain: b.domain || t.get("domain"), addressPattern: b.addressPattern || "{first}.{last}",
            aliases: h.asArray(b.aliases), groups: h.asArray(b.groups), sharedDrives: h.asArray(b.sharedDrives), sendAs: h.asArray(b.sendAs) };
        var bad = o.templateError(tpl);
        if (bad) { e.json(400, { error: "invalid_request", message: bad }); return; }
        var dup = $app.findRecordsByFilter("onboardingTemplates", "name = {:n}", "", 1, 0, { n: String(b.name).trim() });
        if (dup && dup.length) { e.json(409, { error: "name_taken", message: "A template with that name already exists." }); return; }
        var rec = new Record($app.findCollectionByNameOrId("onboardingTemplates"));
        rec.set("name", String(b.name).trim()); rec.set("description", String(b.description || ""));
        rec.set("active", b.active === undefined ? true : !!b.active);
        rec.set("orgUnitPath", tpl.orgUnitPath); rec.set("domain", String(tpl.domain).toLowerCase()); rec.set("addressPattern", tpl.addressPattern);
        rec.set("aliases", tpl.aliases); rec.set("groups", tpl.groups); rec.set("sharedDrives", tpl.sharedDrives);
        rec.set("calendars", h.asArray(b.calendars)); rec.set("signatureTemplateId", String(b.signatureTemplateId || ""));
        rec.set("sendAs", tpl.sendAs); rec.set("welcome", b.welcome && typeof b.welcome === "object" ? b.welcome : {});
        rec.set("updatedBy", u.email || u.id);
        $app.save(rec);
        e.json(200, o.templateView(rec));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/templates/update", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingTemplates", String(b.id || "")); } catch (_) { e.json(404, { error: "template_not_found" }); return; }
        var cur = o.templateView(rec);
        var next = {};
        ["name", "description", "active", "orgUnitPath", "domain", "addressPattern", "aliases", "groups", "sharedDrives", "calendars", "signatureTemplateId", "sendAs", "welcome"]
            .forEach(function (k) { next[k] = b[k] !== undefined ? b[k] : cur[k]; });
        var bad = o.templateError(next);
        if (bad) { e.json(400, { error: "invalid_request", message: bad }); return; }
        if (String(next.name).trim() !== cur.name) {
            var dup = $app.findRecordsByFilter("onboardingTemplates", "name = {:n}", "", 1, 0, { n: String(next.name).trim() });
            if (dup && dup.length) { e.json(409, { error: "name_taken", message: "A template with that name already exists." }); return; }
        }
        rec.set("name", String(next.name).trim()); rec.set("description", String(next.description || "")); rec.set("active", !!next.active);
        rec.set("orgUnitPath", next.orgUnitPath || "/"); rec.set("domain", String(next.domain).toLowerCase()); rec.set("addressPattern", next.addressPattern);
        rec.set("aliases", h.asArray(next.aliases)); rec.set("groups", h.asArray(next.groups)); rec.set("sharedDrives", h.asArray(next.sharedDrives));
        rec.set("calendars", h.asArray(next.calendars)); rec.set("signatureTemplateId", String(next.signatureTemplateId || ""));
        rec.set("sendAs", h.asArray(next.sendAs)); rec.set("welcome", next.welcome && typeof next.welcome === "object" ? next.welcome : {});
        rec.set("updatedBy", u.email || u.id);
        $app.save(rec);   // existing hires keep their own snapshot
        e.json(200, o.templateView(rec));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/templates/delete", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingTemplates", String(b.id || "")); } catch (_) { e.json(404, { error: "template_not_found" }); return; }
        var used = $app.findRecordsByFilter("onboardingCases", 'templateId = {:t} && status = "pending"', "", 1, 0, { t: rec.id });
        if (used && used.length) {
            // pending hires still point at it: deactivate instead of deleting
            rec.set("active", false); $app.save(rec);
            e.json(200, { ok: true, deleted: false, deactivated: true, message: "Pending hires use this template, so it was deactivated instead." }); return;
        }
        $app.delete(rec);
        e.json(200, { ok: true, deleted: true });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Pickers for the template editor (read-only) ──────────────────────────────

// Domains a new address can be created in: the ones GWS Manager already knows as internal.
routerAdd("GET", "/gws/onboarding/domains", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try { e.json(200, { domains: d.internalDomainList(t) }); }
    catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/onboarding/orgunits", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try { e.json(200, { orgUnits: o.listOrgUnits(new off.Ctx(sa, t.get("adminEmail") || "")) }); }
    catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

routerAdd("GET", "/gws/onboarding/drives", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try { e.json(200, { drives: o.listSharedDrives(new off.Ctx(sa, t.get("adminEmail") || "")) }); }
    catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

routerAdd("GET", "/gws/onboarding/calendars", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try { e.json(200, { calendars: o.listCalendars(new off.Ctx(sa, t.get("adminEmail") || "")) }); }
    catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

// ── Address preview (live in the form) ───────────────────────────────────────

routerAdd("POST", "/gws/onboarding/resolve-address", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var pattern = b.pattern, domain = b.domain;
        if (b.templateId) {
            try { var tr = $app.findRecordById("onboardingTemplates", String(b.templateId)); pattern = pattern || tr.get("addressPattern"); domain = domain || tr.get("domain"); } catch (_) {}
        }
        pattern = pattern || "{first}.{last}"; domain = String(domain || t.get("domain") || "").toLowerCase();
        var pe = o.patternError(pattern);
        if (pe) { e.json(400, { error: "invalid_request", message: pe }); return; }
        if (!String(b.firstName || "").trim() || !String(b.lastName || "").trim()) { e.json(200, { email: "", taken: [], empty: true }); return; }
        var ctx = new (require(__hooks + "/../lib/offboarding.js").Ctx)(sa, t.get("adminEmail") || "");
        var r = o.resolveAddress(ctx, domain, pattern, b.firstName, b.lastName, {});
        e.json(200, { email: r.email, taken: r.taken, error: r.error });
    } catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

// ── Cases ────────────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/onboarding/cases", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var status = e.request.url.query().get("status");
        var recs = status
            ? $app.findRecordsByFilter("onboardingCases", "status = {:s}", "-id", 300, 0, { s: status })
            : $app.findRecordsByFilter("onboardingCases", "", "-id", 300, 0);
        e.json(200, { cases: recs.map(function (r) { return o.caseView(r, false); }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/cases", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var ctx = new off.Ctx(sa, t.get("adminEmail") || "");
        var v = o.validateHire(ctx, t, b, {});
        if (v.errors.length) { e.json(400, { error: "validation_failed", errors: v.errors, message: v.errors[0].message }); return; }
        if (v.hire.externalRef) {
            var ex = $app.findRecordsByFilter("onboardingCases", "externalRef = {:r}", "", 1, 0, { r: v.hire.externalRef });
            if (ex && ex.length) { e.json(409, { error: "duplicate_ref", message: "A hire with that external reference already exists.", caseId: ex[0].id }); return; }
        }
        var rec = o.saveCase(u, v.hire, "ui");
        var out = o.caseView(rec, true); out.warnings = v.warnings;
        e.json(200, out);
    } catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

routerAdd("GET", "/gws/onboarding/case", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var rec = $app.findRecordById("onboardingCases", e.request.url.query().get("id"));
        var v = o.caseView(rec, true);
        v.locks = {};
        o.STEPS.forEach(function (s) { v.locks[s] = o.gate(rec, s); });
        v.now = Date.now();
        e.json(200, v);
    } catch (err) { e.json(404, { error: "case_not_found" }); }
});

routerAdd("POST", "/gws/onboarding/case/update", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        var st = rec.get("status");
        var ctx = new off.Ctx(sa, t.get("adminEmail") || "");

        // after create only the activation moment can still change
        if (st === "created") {
            var allowed = ["id", "activateAt", "activateMode"];
            var extra = Object.keys(b).filter(function (k) { return allowed.indexOf(k) === -1; });
            if (extra.length) { e.json(409, { error: "locked", message: "The account exists. Only the activation time can still change (not " + extra.join(", ") + ")." }); return; }
            var mode = b.activateMode || (b.activateAt ? "scheduled" : rec.get("activateMode"));
            var at = null;
            if (mode === "scheduled") {
                at = Date.parse(b.activateAt || o.iso(rec.get("activateAt")));
                if (isNaN(at) || at <= Date.now()) { e.json(400, { error: "invalid_request", message: "The activate time must be in the future." }); return; }
                if (h.asObject(rec.get("plan")).welcome && o.welcomeOf(h.asObject(rec.get("plan")).welcome).deliverTo === "show_once") {
                    e.json(400, { error: "invalid_request", message: "Showing the password once needs manual activation." }); return;
                }
            }
            var before = o.iso(rec.get("activateAt")) || "manual";
            rec.set("activateMode", mode); rec.set("activateAt", at ? new Date(at) : null); $app.save(rec);
            o.logAction(u, rec, "case", "changeTimes", false, { activateFrom: before, activateTo: at ? new Date(at).toISOString() : "manual" });
            e.json(200, o.caseView(rec, true)); return;
        }
        if (st !== "pending") { e.json(409, { error: "locked", message: "This hire can no longer be edited." }); return; }

        var cur = o.caseView(rec, true);
        var input = {
            firstName: b.firstName !== undefined ? b.firstName : cur.firstName, lastName: b.lastName !== undefined ? b.lastName : cur.lastName,
            personalEmail: b.personalEmail !== undefined ? b.personalEmail : cur.personalEmail, managerEmail: b.managerEmail !== undefined ? b.managerEmail : cur.managerEmail,
            title: b.title !== undefined ? b.title : cur.title, department: b.department !== undefined ? b.department : cur.department,
            phone: b.phone !== undefined ? b.phone : cur.phone, startDate: b.startDate !== undefined ? b.startDate : cur.startDate,
            templateId: b.templateId || cur.templateId, email: b.email !== undefined ? b.email : cur.email, externalRef: cur.externalRef,
            plan: b.plan, deliverTo: b.deliverTo, welcome: b.welcome,
            createMode: b.createMode !== undefined ? b.createMode : cur.createMode, activateMode: b.activateMode !== undefined ? b.activateMode : cur.activateMode,
            createAt: b.createAt !== undefined ? b.createAt : cur.createAt, activateAt: b.activateAt !== undefined ? b.activateAt : cur.activateAt
        };
        if (input.createMode === "manual") input.createAt = null;
        if (input.activateMode === "manual") input.activateAt = null;
        var changedCreate = b.createAt !== undefined || b.createMode !== undefined, changedActivate = b.activateAt !== undefined || b.activateMode !== undefined;
        var templateChanged = b.templateId && b.templateId !== cur.templateId;
        // times that did not change may already be due, so only the changed ones must be in the future
        var v = o.validateHire(ctx, t, input, { existingCaseId: rec.id, allowPast: true, keepPlan: templateChanged ? null : cur.plan });
        var errs = v.errors.slice();
        var now = Date.now();
        if (v.hire) {
            if (changedCreate && v.hire.createAt !== null && v.hire.createAt <= now) errs.push({ field: "createAt", message: "The create time must be in the future." });
            if (changedActivate && v.hire.activateAt !== null && v.hire.activateAt <= now) errs.push({ field: "activateAt", message: "The activate time must be in the future." });
        }
        if (errs.length) { e.json(400, { error: "validation_failed", errors: errs, message: errs[0].message }); return; }
        var hire = v.hire;
        ["firstName", "lastName", "personalEmail", "managerEmail", "title", "department", "phone", "startDate", "templateId", "email", "createMode", "activateMode"]
            .forEach(function (k) { rec.set(k, hire[k] || ""); });
        rec.set("plan", hire.plan);
        rec.set("createAt", hire.createAt ? new Date(hire.createAt) : null); rec.set("activateAt", hire.activateAt ? new Date(hire.activateAt) : null);
        $app.save(rec);
        var changed = { createAt: hire.createAt ? new Date(hire.createAt).toISOString() : "manual", activateAt: hire.activateAt ? new Date(hire.activateAt).toISOString() : "manual" };
        o.logAction(u, rec, "case", changedCreate || changedActivate ? "changeTimes" : "update", false, changed);
        var out = o.caseView(rec, true); out.warnings = v.warnings;
        e.json(200, out);
    } catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

routerAdd("POST", "/gws/onboarding/refresh-from-template", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        if (rec.get("status") !== "pending") { e.json(409, { error: "locked", message: "Only a pending hire can be refreshed from its template." }); return; }
        var tpl = null;
        try { tpl = $app.findRecordById("onboardingTemplates", rec.get("templateId")); } catch (_) { e.json(404, { error: "template_not_found" }); return; }
        rec.set("plan", o.snapshotPlan(tpl)); $app.save(rec);
        o.logAction(u, rec, "case", "refreshFromTemplate", false, { template: tpl.get("name") });
        e.json(200, o.caseView(rec, true));
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/step", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        // PREVIEW IS THE DEFAULT. Only an explicit dryRun:false changes anything, and
        // create / activate also need confirm:true.
        var dryRun = b.dryRun === false ? false : true;
        var ctx = new off.Ctx(sa, t.get("adminEmail") || "");
        var r = o.execStep(ctx, t, rec, u, String(b.step || ""), dryRun, b.confirm === true, true);
        e.json(r.code, r.body);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/cancel", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingCases", String(b.id || "")); } catch (_) { e.json(404, { error: "case_not_found" }); return; }
        var st = rec.get("status");
        if (st === "cancelled") { e.json(409, { error: "locked", message: "Already cancelled." }); return; }
        if (st === "active") { e.json(409, { error: "locked", message: "This person is already active. Start an offboarding case instead." }); return; }
        if (st === "creating" || st === "activating") { e.json(409, { error: "locked", message: "A step is running right now. Try again in a moment." }); return; }
        var existed = !!rec.get("userId");
        o.setStatus(rec, "cancelled", { finishedAt: new Date(), createAt: null, activateAt: null });
        o.logAction(u, rec, "case", "cancel", false, { accountExists: existed, note: "Nothing is deleted." });
        var out = o.caseView(rec, false);
        if (existed) out.notice = "The Google account " + rec.get("email") + " already exists and was NOT deleted. Start an offboarding case if it should go.";
        e.json(200, out);
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("GET", "/gws/onboarding/log", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var recs = $app.findRecordsByFilter("onboardingLog", "caseId = {:c}", "-at", 300, 0, { c: e.request.url.query().get("id") });
        e.json(200, { log: recs.map(function (r) {
            var ms = h.dateMs(r.get("at"));
            return { id: r.id, step: r.get("step"), action: r.get("action"), dryRun: !!r.get("dryRun"), details: h.asObject(r.get("details")),
                actor: r.get("actor"), at: ms ? new Date(ms).toISOString() : null };
        }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Settings ─────────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/onboarding/settings", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    e.json(200, o.settingsOf(t));
});

routerAdd("POST", "/gws/onboarding/settings", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var d = require(__hooks + "/../lib/drive.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var cur = h.asObject(t.get("onboardingSettings"));
        if (b.tzOffsetMinutes !== undefined) {
            var tz = parseInt(b.tzOffsetMinutes, 10);
            if (isNaN(tz) || tz < -840 || tz > 840) { e.json(400, { error: "invalid_request", message: "tzOffsetMinutes: -840 to 840" }); return; }
            cur.tzOffsetMinutes = tz;
        }
        ["createDefault", "activateDefault"].forEach(function (k) {
            if (b[k] === undefined) return;
            var bad = o.validRule(b[k]);
            if (bad) throw Object.assign(new Error(k + ": " + bad), { userError: true });
            cur[k] = b[k].mode === "manual" ? { mode: "manual" } : { mode: "scheduled", daysBeforeStart: parseInt(b[k].daysBeforeStart, 10), time: b[k].time };
        });
        if (b.senderEmail !== undefined) {
            var se = String(b.senderEmail || "").trim().toLowerCase();
            if (se) {
                var doms = d.domainSet(d.internalDomainList(t));
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(se) || !doms[se.split("@")[1]]) { e.json(400, { error: "invalid_request", message: "The sender must be a mailbox in your own domain." }); return; }
            }
            cur.senderEmail = se;
        }
        if (b.mailboxWaitHours !== undefined) {
            var mh = parseInt(b.mailboxWaitHours, 10);
            if (isNaN(mh) || mh < 1 || mh > 168) { e.json(400, { error: "invalid_request", message: "mailboxWaitHours: 1 to 168" }); return; }
            cur.mailboxWaitHours = mh;
        }
        t.set("onboardingSettings", cur); $app.save(t);
        e.json(200, o.settingsOf(t));
    } catch (err) {
        if (err && err.userError) { e.json(400, { error: "invalid_request", message: err.message }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

// ── CSV import (the UI parses the file and sends rows) ───────────────────────

routerAdd("POST", "/gws/onboarding/import", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rows = Array.isArray(b.rows) ? b.rows : [];
        if (!rows.length) { e.json(400, { error: "invalid_request", message: "No rows." }); return; }
        if (rows.length > 500) { e.json(400, { error: "too_many", message: "At most 500 rows at a time." }); return; }
        var dryRun = b.dryRun === false ? false : true;
        var ctx = new off.Ctx(sa, t.get("adminEmail") || "");
        var reserved = {}, refs = {}, report = [], created = 0;
        for (var i = 0; i < rows.length; i++) {
            var row = {};
            o.CSV_FIELDS.forEach(function (k) { if (rows[i][k] !== undefined && rows[i][k] !== null && String(rows[i][k]).trim() !== "") row[k] = String(rows[i][k]).trim(); });
            var errs = [], warnings = [], email = "", caseId = "";
            var ref = row.externalRef || "";
            if (ref && refs[ref]) errs.push({ field: "externalRef", message: "Reference " + ref + " appears twice in this file." });
            if (ref) refs[ref] = true;
            if (ref) {
                var ex = $app.findRecordsByFilter("onboardingCases", "externalRef = {:r}", "", 1, 0, { r: ref });
                if (ex && ex.length) errs.push({ field: "externalRef", message: "Already imported as hire " + ex[0].id + "." });
            }
            if (!errs.length) {
                var v = o.validateHire(ctx, t, row, { reserved: reserved });
                errs = v.errors; warnings = v.warnings;
                if (v.hire) {
                    email = v.hire.email; reserved[email] = true;
                    if (!dryRun) { var rec = o.saveCase(u, v.hire, "csv"); caseId = rec.id; created++; }
                }
            }
            report.push({ row: i + 1, ok: errs.length === 0, errors: errs, warnings: warnings, email: email, caseId: caseId });
        }
        e.json(200, { ok: true, dryRun: dryRun, rows: report, valid: report.filter(function (r) { return r.ok; }).length, invalid: report.filter(function (r) { return !r.ok; }).length, created: created });
    } catch (err) {
        if (err && err.isScopeError) { e.json(400, { error: "scope_not_authorised", message: err.message, needsScope: err.needsScope }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

// ── API tokens (managed by an admin) ─────────────────────────────────────────

routerAdd("GET", "/gws/onboarding/api-tokens", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var recs = $app.findRecordsByFilter("onboardingApiTokens", "", "-id", 100, 0);
        e.json(200, { tokens: recs.map(function (r) { return { id: r.id, name: r.get("name"), revoked: !!r.get("revoked"), lastUsedAt: o.iso(r.get("lastUsedAt")) }; }) });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/api-tokens", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    if (h.addCorsHeaders(e, "GET, POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var name = String(b.name || "").trim();
        if (!name) { e.json(400, { error: "invalid_request", message: "Give the token a name." }); return; }
        var token = o.newToken();
        var rec = new Record($app.findCollectionByNameOrId("onboardingApiTokens"));
        rec.set("name", name); rec.set("tokenHash", o.hashToken(token)); rec.set("createdBy", u.id); rec.set("revoked", false);
        rec.set("windowStart", 0); rec.set("windowCount", 0);
        $app.save(rec);
        h.auditLog(u.id, "onboarding.tokenCreate", u.email || u.id, { name: name });
        e.json(200, { id: rec.id, name: name, token: token, note: "Copy it now. It is shown once and cannot be recovered." });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

routerAdd("POST", "/gws/onboarding/api-tokens/revoke", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var rec = null;
        try { rec = $app.findRecordById("onboardingApiTokens", String(b.id || "")); } catch (_) { e.json(404, { error: "token_not_found" }); return; }
        rec.set("revoked", true); $app.save(rec);
        h.auditLog(u.id, "onboarding.tokenRevoke", u.email || u.id, { name: rec.get("name") });
        e.json(200, { ok: true });
    } catch (err) { e.json(500, { error: "internal_error", message: String((err && err.message) || err) }); }
});

// ── Token API: submit a hire without a session (HR system, n8n, ...) ─────────
//
// Authenticated ONLY by `Authorization: Bearer <token>` (compared by hash). It can
// create a PENDING case and nothing else: no Google write ever happens from here.

routerAdd("POST", "/gws/onboarding/api/hires", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var off = require(__hooks + "/../lib/offboarding.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    try {
        var auth = o.authToken(e.request.header.get("Authorization"));
        if (auth.error) {
            if (auth.retryAfter) e.response.header().set("Retry-After", String(auth.retryAfter));
            e.json(auth.status, { error: auth.error }); return;
        }
        var owner = null;
        try { owner = $app.findRecordById("users", auth.rec.get("createdBy")); } catch (_) {}
        if (!owner) { e.json(503, { error: "unavailable", message: "The token's owner no longer exists." }); return; }
        var sa = h.decryptSAKey(owner);
        if (!sa) { e.json(503, { error: "unavailable", message: "Google is not connected." }); return; }
        var b = {};
        try { b = JSON.parse(toString(e.request.body)) || {}; } catch (_) { b = {}; }
        var ref = String(b.externalRef || "").trim();
        if (ref) {
            // idempotent: the same reference returns the case it already made
            var ex = $app.findRecordsByFilter("onboardingCases", "externalRef = {:r}", "", 1, 0, { r: ref });
            if (ex && ex.length) {
                e.json(200, { caseId: ex[0].id, email: ex[0].get("email"), createAt: o.iso(ex[0].get("createAt")), activateAt: o.iso(ex[0].get("activateAt")), existing: true }); return;
            }
        }
        var ctx = new off.Ctx(sa, owner.get("adminEmail") || "");
        var v = o.validateHire(ctx, owner, b, {});
        if (v.errors.length) { e.json(400, { error: "validation_failed", errors: v.errors }); return; }
        var rec = o.saveCase({ id: owner.id, email: "api:" + auth.rec.get("name") }, v.hire, "api");
        e.json(200, { caseId: rec.id, email: rec.get("email"), createAt: o.iso(rec.get("createAt")), activateAt: o.iso(rec.get("activateAt")), existing: false, warnings: v.warnings });
    } catch (err) {
        if (err && err.isScopeError) { e.json(503, { error: "unavailable", message: err.message }); return; }
        e.json(500, { error: "internal_error", message: String((err && err.message) || err) });
    }
});

// ── Worker ───────────────────────────────────────────────────────────────────
//
// Each tick: (1) scheduled creates that are due, (2) mailbox steps whose retry time has
// come, (3) scheduled activations that are due. Everything resumes after a restart from
// what is on the case record. A failed create or activation is NOT retried by the worker.
cronAdd("gws-onboarding-worker", "* * * * *", () => {
    var h = require(__hooks + "/../lib/helpers.js");
    var o = require(__hooks + "/../lib/onboarding.js");
    var BUDGET_MS = 50000, LOCK_MS = 240000;
    var t0 = Date.now();
    var free = function (c) {
        var held = h.dateMs(c.get("lockedAt"));
        if (!held) return true;
        var age = Date.now() - held;
        return age < 0 || age >= LOCK_MS;
    };
    var guarded = function (c, fn) {
        try { c.set("lockedAt", new Date()); $app.save(c); } catch (_) {}
        try { return fn(c); }
        catch (err) { console.log("gws-onboarding-worker: " + String((err && err.message) || err)); return "error"; }
        finally { try { var f = $app.findRecordById("onboardingCases", c.id); f.set("lockedAt", null); $app.save(f); } catch (_) {} }
    };
    try {
        // 1. due creates
        var due = $app.findRecordsByFilter("onboardingCases",
            'status = "pending" && createMode = "scheduled" && createAt != null && createAt <= {:now}', "+createAt", 10, 0, { now: new Date() });
        for (var i = 0; i < due.length && Date.now() - t0 < BUDGET_MS; i++) {
            if (!free(due[i])) continue;
            guarded(due[i], function (c) { return o.dueCreate(c); });
        }
        // 2. mailbox retries
        var live = $app.findRecordsByFilter("onboardingCases", 'status = "created" || status = "active"', "+id", 100, 0);
        for (var j = 0; j < live.length && Date.now() - t0 < BUDGET_MS; j++) {
            var s = o.stepsOf(live[j]);
            var waiting = o.MAILBOX_STEPS.some(function (n) { return s[n].status === "waiting" && (s[n].nextAt || 0) <= Date.now(); });
            if (!waiting || !free(live[j])) continue;
            guarded(live[j], function (c) { return o.retryMailbox(c); });
        }
        // 3. due activations (never retried automatically after a failure)
        var act = $app.findRecordsByFilter("onboardingCases",
            'status = "created" && activateMode = "scheduled" && activateAt != null && activateAt <= {:now}', "+activateAt", 10, 0, { now: new Date() });
        for (var k = 0; k < act.length && Date.now() - t0 < BUDGET_MS; k++) {
            var st = o.stepsOf(act[k]).activate.status;
            if (st === "failed" || st === "running" || !free(act[k])) continue;
            guarded(act[k], function (c) { return o.dueActivate(c); });
        }
    } catch (err) { console.log("gws-onboarding-worker error: " + String((err && err.message) || err)); }
});
