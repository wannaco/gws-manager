// Onboarding: templates, hires, scheduled creation and activation.
// See docs/ONBOARDING_PLAN.md. Reached through require() from hooks/onboarding.pb.js
// (module-level code in a hooks file is invisible inside handlers).
//
// Rules this file enforces:
//   * A pending hire makes NO Google call. Nothing is created early and suspended.
//   * Preview (dryRun) never calls a write endpoint.
//   * The password is generated, sent to Google and (for a welcome) mailed, and is
//     NEVER written to the case, its steps, the log, the webhook or the console.
//   * A failure on one item does not stop the rest; mailbox-dependent steps wait and
//     retry while Google provisions the mailbox.
//   * A missing delegation scope becomes an error that names the exact scope.

var h = require(__hooks + "/../lib/helpers.js");
var off = require(__hooks + "/../lib/offboarding.js");
var drv = require(__hooks + "/../lib/drive.js");

var Ctx = off.Ctx, DIR = off.DIR, GMAIL = off.GMAIL, enc = off.enc, lower = off.lower, errText = off.errText;
var CAL = "https://www.googleapis.com/calendar/v3";
var DRIVE = "https://www.googleapis.com/drive/v3";

var SC = {
    user: off.SC.user, userRO: off.SC.userRO, groupRO: off.SC.groupRO, groupMember: off.SC.groupMember,
    basic: off.SC.gmailBasic, sharing: off.SC.gmailSharing,
    drive: "https://www.googleapis.com/auth/drive",
    calendar: "https://www.googleapis.com/auth/calendar",
    send: "https://www.googleapis.com/auth/gmail.send",
    orgunit: "https://www.googleapis.com/auth/admin.directory.orgunit.readonly"
};

var STEPS = ["create", "aliases", "groups", "drives", "calendars", "signature", "sendas", "activate"];
var MAILBOX_STEPS = ["calendars", "signature", "sendas"];
var OPEN = ["pending", "creating", "created", "activating", "failed"];
var RETRY_MS = 5 * 60 * 1000;

// ── Settings ─────────────────────────────────────────────────────────────────

var DEFAULT_SETTINGS = {
    tzOffsetMinutes: 0,
    createDefault: { mode: "scheduled", daysBeforeStart: 1, time: "17:00" },
    activateDefault: { mode: "scheduled", daysBeforeStart: 0, time: "08:00" },
    senderEmail: "",
    mailboxWaitHours: 24
};

function settingsOf(cfg) {
    var s = h.asObject(cfg.get("onboardingSettings"));
    var out = {
        tzOffsetMinutes: isNaN(parseInt(s.tzOffsetMinutes, 10)) ? DEFAULT_SETTINGS.tzOffsetMinutes : parseInt(s.tzOffsetMinutes, 10),
        createDefault: s.createDefault || DEFAULT_SETTINGS.createDefault,
        activateDefault: s.activateDefault || DEFAULT_SETTINGS.activateDefault,
        senderEmail: lower(s.senderEmail) || "",
        mailboxWaitHours: parseInt(s.mailboxWaitHours, 10) > 0 ? parseInt(s.mailboxWaitHours, 10) : DEFAULT_SETTINGS.mailboxWaitHours
    };
    return out;
}

function validRule(r) {
    if (!r || (r.mode !== "scheduled" && r.mode !== "manual")) return "mode must be scheduled or manual";
    if (r.mode === "scheduled") {
        var d = parseInt(r.daysBeforeStart, 10);
        if (isNaN(d) || d < 0 || d > 60) return "daysBeforeStart must be 0 to 60";
        if (h.parseHHMM(r.time) === null) return "time must be HH:MM";
    }
    return "";
}

// ── Names and addresses ──────────────────────────────────────────────────────

var ASCII_FOLD = { "ß": "ss", "æ": "ae", "œ": "oe", "ø": "o", "đ": "d", "ð": "d", "þ": "th", "ł": "l", "ı": "i" };

// lowercase, strip accents (José Núñez -> jose nunez), keep what Google allows
function fold(s) {
    s = String(s || "").toLowerCase();
    try { s = s.normalize("NFD"); } catch (_) {}
    s = s.replace(/[̀-ͯ]/g, "");
    return s.replace(/[ßæœøđðþłı]/g, function (c) { return ASCII_FOLD[c] || ""; });
}

function cleanLocal(s) {
    s = fold(s).replace(/[^a-z0-9._'\-]/g, "");
    s = s.replace(/\.{2,}/g, ".").replace(/^\.+|\.+$/g, "");
    return s;
}

// {first}: first given name; {last}: family name without spaces (de la Cruz -> delacruz)
function nameTokens(first, last) {
    var f = fold(first).trim().split(/\s+/)[0] || "";
    var l = fold(last).trim().replace(/\s+/g, "");
    return { first: cleanLocal(f), last: cleanLocal(l), f: cleanLocal(f).charAt(0), l: cleanLocal(l).charAt(0) };
}

function applyPattern(pattern, first, last) {
    var t = nameTokens(first, last);
    var out = String(pattern || "{first}.{last}").replace(/\{(first|last|f|l)\}/g, function (_, k) { return t[k]; });
    return cleanLocal(out);
}

function patternError(p) {
    var rest = String(p || "").replace(/\{(first|last|f|l)\}/g, "");
    if (/[^a-zA-Z0-9._\-]/.test(rest)) return "Only {first} {last} {f} {l} and . - _ are allowed in a pattern.";
    if (!String(p || "").trim()) return "A pattern is required.";
    return "";
}

// Resolve a free address. Returns { email, taken[], error }.
function resolveAddress(ctx, domain, pattern, first, last, reserved) {
    reserved = reserved || {};
    var base = applyPattern(pattern, first, last);
    if (!base) return { email: "", taken: [], error: "That name gives an empty address. Type one by hand." };
    var taken = [];
    for (var n = 1; n <= 9; n++) {
        var local = n === 1 ? base : base + n;
        if (local.length > 64) return { email: "", taken: taken, error: "The address would be longer than 64 characters. Type one by hand." };
        var addr = local + "@" + domain;
        var inUse = !!reserved[addr];
        if (!inUse) inUse = !!off.lookupAddress(ctx, addr).kind;
        if (!inUse) return { email: addr, taken: taken, error: "" };
        taken.push(addr);
    }
    return { email: "", taken: taken, error: "All of " + taken.slice(0, 3).join(", ") + " … are taken. Type the address by hand." };
}

// ── Time ─────────────────────────────────────────────────────────────────────

function addDays(ymd, n) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
    if (!m) return "";
    var d = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)) + n * 86400000);
    return d.getUTCFullYear() + "-" + (d.getUTCMonth() < 9 ? "0" : "") + (d.getUTCMonth() + 1) + "-" + (d.getUTCDate() < 10 ? "0" : "") + d.getUTCDate();
}

// local "YYYY-MM-DD" + minutes-of-day in the org's fixed offset -> UTC ms
function localToUtc(ymd, minutes, offsetMin) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
    if (!m) return 0;
    return Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)) + minutes * 60000 - offsetMin * 60000;
}

// A default rule applied to a start date. null for manual or when it can't be computed.
function ruleInstant(rule, startDate, offsetMin) {
    if (!rule || rule.mode !== "scheduled" || !/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || ""))) return null;
    var mins = h.parseHHMM(rule.time);
    if (mins === null) mins = 9 * 60;
    return localToUtc(addDays(startDate, -(parseInt(rule.daysBeforeStart, 10) || 0)), mins, offsetMin);
}

// ── Template -> plan snapshot ────────────────────────────────────────────────

function templateView(rec) {
    return {
        id: rec.id, name: rec.get("name") || "", description: rec.get("description") || "", active: !!rec.get("active"),
        orgUnitPath: rec.get("orgUnitPath") || "/", domain: rec.get("domain") || "", addressPattern: rec.get("addressPattern") || "{first}.{last}",
        aliases: h.asArray(rec.get("aliases")), groups: h.asArray(rec.get("groups")), sharedDrives: h.asArray(rec.get("sharedDrives")),
        calendars: h.asArray(rec.get("calendars")), signatureTemplateId: rec.get("signatureTemplateId") || "",
        sendAs: h.asArray(rec.get("sendAs")), welcome: h.asObject(rec.get("welcome"))
    };
}

var DEFAULT_WELCOME = {
    deliverTo: "personal", notifyManager: false,
    subject: "Your new {{company}} account",
    body: "Hi {{firstName}},\n\nYour {{company}} account is ready.\n\nEmail: {{email}}\nTemporary password: {{password}}\n\nYou will be asked to choose a new password the first time you sign in. Your start date is {{startDate}}.\n",
    managerSubject: "{{firstName}} {{lastName}}'s account is ready",
    managerBody: "{{firstName}} {{lastName}}'s account {{email}} is ready. They start on {{startDate}} and will receive their sign-in details separately.\n"
};

function welcomeOf(w) {
    w = w || {};
    var out = {};
    Object.keys(DEFAULT_WELCOME).forEach(function (k) { out[k] = (w[k] === undefined || w[k] === null || w[k] === "") ? DEFAULT_WELCOME[k] : w[k]; });
    if (["personal", "manager", "show_once"].indexOf(out.deliverTo) === -1) out.deliverTo = "personal";
    out.notifyManager = !!out.notifyManager;
    return out;
}

// What a case keeps of its template: a copy, so editing the template later changes nothing.
function snapshotPlan(tpl) {
    var t = templateView(tpl);
    var sigHtml = "";
    if (t.signatureTemplateId) {
        try { sigHtml = h.asString($app.findRecordById("signatureTemplates", t.signatureTemplateId).get("html")); } catch (_) {}
    }
    return {
        templateName: t.name, orgUnitPath: t.orgUnitPath, domain: t.domain, addressPattern: t.addressPattern,
        aliases: t.aliases, groups: t.groups, sharedDrives: t.sharedDrives, calendars: t.calendars,
        signatureTemplateId: t.signatureTemplateId, signatureHtml: sigHtml, sendAs: t.sendAs, welcome: welcomeOf(t.welcome),
        snapshotAt: new Date().toISOString()
    };
}

function templateError(t) {
    if (!String(t.name || "").trim()) return "A name is required.";
    if (!/^\/[^\s]*$/.test(String(t.orgUnitPath || "/"))) return "The org unit path must start with / (for example /Sales).";
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(lower(t.domain))) return "Pick the domain for the address.";
    var pe = patternError(t.addressPattern || "{first}.{last}"); if (pe) return pe;
    var al = h.asArray(t.aliases);
    for (var i = 0; i < al.length; i++) { var ae = patternError(al[i]); if (ae) return "Alias pattern " + al[i] + ": " + ae; }
    var gs = h.asArray(t.groups);
    for (var j = 0; j < gs.length; j++) {
        if (!gs[j] || String(gs[j].email || "").indexOf("@") < 0) return "Every group needs an address.";
        if (["MEMBER", "MANAGER"].indexOf(gs[j].role || "MEMBER") === -1) return "Group role must be MEMBER or MANAGER.";
    }
    var ds = h.asArray(t.sharedDrives);
    for (var k = 0; k < ds.length; k++) {
        if (!ds[k] || !ds[k].driveId) return "Every Shared Drive needs an id.";
        if (["reader", "commenter", "writer", "fileOrganizer", "organizer"].indexOf(ds[k].role || "reader") === -1) return "Shared Drive role is not valid.";
    }
    var sa = h.asArray(t.sendAs);
    for (var m = 0; m < sa.length; m++) {
        if (!sa[m] || String(sa[m].address || "").indexOf("@") < 0 && String(sa[m].address || "").indexOf("{") < 0) return "Every send-as needs an address.";
        if (["alias", "group"].indexOf(sa[m].kind || "alias") === -1) return "Send-as kind must be alias or group.";
    }
    return "";
}

// ── Case helpers ─────────────────────────────────────────────────────────────

function freshSteps() {
    var o = {};
    STEPS.forEach(function (s) { o[s] = { status: "pending" }; });
    return o;
}

function stepsOf(rec) {
    var s = h.asObject(rec.get("steps"));
    STEPS.forEach(function (n) { if (!s[n]) s[n] = { status: "pending" }; });
    return s;
}

function setStep(rec, name, patch) {
    var fresh = $app.findRecordById("onboardingCases", rec.id);
    var s = stepsOf(fresh);
    var cur = s[name] || {};
    Object.keys(patch).forEach(function (k) { cur[k] = patch[k]; });
    s[name] = cur;
    fresh.set("steps", s);
    $app.save(fresh);
    rec.set("steps", s);
    return cur;
}

function setStatus(rec, status, extra) {
    var fresh = $app.findRecordById("onboardingCases", rec.id);
    fresh.set("status", status);
    if (extra) Object.keys(extra).forEach(function (k) { fresh.set(k, extra[k]); });
    $app.save(fresh);
    rec.set("status", status);
    if (extra) Object.keys(extra).forEach(function (k) { rec.set(k, extra[k]); });
}

function iso(v) { var ms = h.dateMs(v); return ms ? new Date(ms).toISOString() : null; }

function caseView(rec, full) {
    var v = {
        id: rec.id, firstName: rec.get("firstName"), lastName: rec.get("lastName"), personalEmail: rec.get("personalEmail") || "",
        managerEmail: rec.get("managerEmail") || "", title: rec.get("title") || "", department: rec.get("department") || "",
        phone: rec.get("phone") || "", startDate: rec.get("startDate") || "", templateId: rec.get("templateId") || "",
        email: rec.get("email") || "", userId: rec.get("userId") || "", status: rec.get("status"),
        createMode: rec.get("createMode") || "manual", activateMode: rec.get("activateMode") || "manual",
        createAt: iso(rec.get("createAt")), activateAt: iso(rec.get("activateAt")), steps: stepsOf(rec),
        source: rec.get("source") || "ui", externalRef: rec.get("externalRef") || "", lastError: rec.get("lastError") || "",
        templateName: (h.asObject(rec.get("plan")).templateName) || "", createdBy: rec.get("createdBy") || ""
    };
    if (full) v.plan = h.asObject(rec.get("plan"));
    return v;
}

function logAction(u, rec, step, action, dryRun, details) {
    try {
        var r = new Record($app.findCollectionByNameOrId("onboardingLog"));
        r.set("caseId", rec.id); r.set("step", step); r.set("action", action); r.set("dryRun", !!dryRun);
        r.set("details", details || {}); r.set("actor", (u && (u.email || u.id)) || "system"); r.set("at", new Date());
        $app.save(r);
    } catch (le) { console.log("onboarding log: " + errText(le)); }
    if (!dryRun && u && u.id) {
        var short = { hire: rec.get("email") || (rec.get("firstName") + " " + rec.get("lastName")), step: step };
        Object.keys(details || {}).forEach(function (k) {
            var v = details[k];
            if (k !== "password" && (typeof v === "number" || typeof v === "string" || typeof v === "boolean")) short[k] = v;
        });
        h.auditLog(u.id, "onboarding." + action, u.email || u.id, short);
    }
}

// ── Validation (UI, CSV and API all use this) ────────────────────────────────

var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// opts: { reserved: {addr:true}, existingCaseId, ctx, cfg, now }
// Returns { errors: [{field, message}], warnings: [], hire }.
function validateHire(ctx, cfg, input, opts) {
    opts = opts || {};
    var errors = [], warnings = [];
    var err = function (field, message) { errors.push({ field: field, message: message }); };
    var settings = settingsOf(cfg);
    var now = opts.now || Date.now();
    var first = String(input.firstName || "").trim(), last = String(input.lastName || "").trim();
    if (!first) err("firstName", "First name is required.");
    if (!last) err("lastName", "Last name is required.");
    if (first.length > 60 || last.length > 60) err("firstName", "Names are limited to 60 characters.");

    // template
    var tpl = null;
    if (input.templateId) { try { tpl = $app.findRecordById("onboardingTemplates", String(input.templateId)); } catch (_) {} }
    else if (input.templateName) {
        var found = $app.findRecordsByFilter("onboardingTemplates", "name = {:n}", "", 1, 0, { n: String(input.templateName) });
        if (found && found.length) tpl = found[0];
    }
    if (!tpl) err("templateId", "Choose a template" + (input.templateName ? " (no template named \"" + input.templateName + "\")." : "."));
    else if (!tpl.get("active")) err("templateId", "That template is inactive.");

    var plan = tpl ? snapshotPlan(tpl) : null;
    // editing a hire keeps ITS snapshot, not whatever the template says today
    if (plan && opts.keepPlan) plan = JSON.parse(JSON.stringify(opts.keepPlan));
    if (plan && input.plan && typeof input.plan === "object") {
        // per-hire overrides of what the template would set up
        ["orgUnitPath", "addressPattern", "aliases", "groups", "sharedDrives", "calendars", "sendAs", "welcome"].forEach(function (k) {
            if (input.plan[k] !== undefined) plan[k] = input.plan[k];
        });
    }
    if (plan && input.welcome && typeof input.welcome === "object") {
        Object.keys(input.welcome).forEach(function (k) { plan.welcome[k] = input.welcome[k]; });
    }
    if (plan) {
        plan.welcome = welcomeOf(plan.welcome);
        if (input.deliverTo) plan.welcome.deliverTo = String(input.deliverTo);
        if (["personal", "manager", "show_once"].indexOf(plan.welcome.deliverTo) === -1) err("deliverTo", "Delivery must be personal, manager or show_once.");
        var te = templateError({ name: "x", orgUnitPath: plan.orgUnitPath, domain: plan.domain, addressPattern: plan.addressPattern,
            aliases: plan.aliases, groups: plan.groups, sharedDrives: plan.sharedDrives, sendAs: plan.sendAs });
        if (te) err("plan", te);
    }

    // personal email: looks like an address and is NOT one of the org's own domains
    var personal = lower(input.personalEmail);
    var domains = drv.internalDomainList(cfg);
    var domSet = drv.domainSet(domains);
    if (personal) {
        if (!EMAIL_RE.test(personal)) err("personalEmail", "That does not look like an email address.");
        else if (domSet[personal.split("@")[1]]) err("personalEmail", "The personal address must be outside the organisation (their own mailbox).");
    }
    if (plan && plan.welcome.deliverTo === "personal" && !personal) err("personalEmail", "A personal email is required when the welcome goes to it.");

    // manager: an active internal user
    var manager = lower(input.managerEmail);
    if (manager) {
        if (!EMAIL_RE.test(manager) || !domSet[manager.split("@")[1]]) err("managerEmail", "The manager must be an address in the organisation.");
        else {
            try {
                var mu = ctx.admin(SC.userRO, "GET", DIR + "/users/" + enc(manager) + "?fields=id,suspended");
                if (mu.suspended) err("managerEmail", "The manager's account is suspended.");
            } catch (me) {
                if (me && me.isScopeError) throw me;
                if (h.statusOf(me) === 404) err("managerEmail", manager + " is not a user in this domain.");
                else throw me;
            }
        }
    }
    if (plan && plan.welcome.deliverTo === "manager" && !manager) err("managerEmail", "A manager is required when the welcome goes to them.");
    if (plan && plan.welcome.notifyManager && !manager) err("managerEmail", "A manager is required to notify them.");

    var start = String(input.startDate || "").trim();
    if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) err("startDate", "The start date must be YYYY-MM-DD.");

    // times: explicit instants win, else the org defaults applied to the start date
    var createMode = input.createMode || "", activateMode = input.activateMode || "";
    var createAt = null, activateAt = null;
    var parseAt = function (v) { var ms = Date.parse(v); return isNaN(ms) ? null : ms; };
    if (!createMode) createMode = input.createAt ? "scheduled" : settings.createDefault.mode;
    if (!activateMode) activateMode = input.activateAt ? "scheduled" : settings.activateDefault.mode;
    if (["scheduled", "manual"].indexOf(createMode) === -1) err("createMode", "Create must be scheduled or manual.");
    if (["scheduled", "manual"].indexOf(activateMode) === -1) err("activateMode", "Activate must be scheduled or manual.");
    if (createMode === "scheduled") {
        createAt = input.createAt ? parseAt(input.createAt) : ruleInstant(settings.createDefault, start, settings.tzOffsetMinutes);
        if (createAt === null) err("createAt", input.createAt ? "Create time is not a valid date." : "Give a start date or a create time: the default rule needs one.");
    }
    if (activateMode === "scheduled") {
        activateAt = input.activateAt ? parseAt(input.activateAt) : ruleInstant(settings.activateDefault, start, settings.tzOffsetMinutes);
        if (activateAt === null) err("activateAt", input.activateAt ? "Activate time is not a valid date." : "Give a start date or an activate time: the default rule needs one.");
    }
    if (createAt !== null && createAt <= now && !opts.allowPast) err("createAt", "The create time must be in the future.");
    if (activateAt !== null && activateAt <= now && !opts.allowPast) err("activateAt", "The activate time must be in the future.");
    if (createAt !== null && activateAt !== null && activateAt < createAt) err("activateAt", "Activate cannot be before create.");
    if (plan && plan.welcome.deliverTo === "show_once" && activateMode === "scheduled") {
        err("deliverTo", "Showing the password once needs a person present: use manual activation, or deliver it by email.");
    }

    // address
    var email = lower(input.email), local = "";
    var domain = plan ? lower(plan.domain) : "";
    if (plan && !errors.some(function (e) { return e.field === "firstName" || e.field === "lastName" || e.field === "plan"; })) {
        if (email) {
            if (!EMAIL_RE.test(email) || email.split("@")[1] !== domain) err("email", "The address must be on " + domain + ".");
            else if (opts.reserved && opts.reserved[email]) err("email", email + " is already used by another hire in this batch.");
            else if (off.lookupAddress(ctx, email).kind) err("email", email + " is already taken.");
            else if (email.split("@")[0].length > 64) err("email", "The address is longer than 64 characters before the @.");
        } else {
            var rr = resolveAddress(ctx, domain, plan.addressPattern, first, last, opts.reserved);
            if (rr.error) err("email", rr.error);
            else { email = rr.email; if (rr.taken.length) warnings.push("Address adjusted to " + email + " because " + rr.taken.join(", ") + " is taken."); }
        }
    }
    if (email) {
        var open = $app.findRecordsByFilter("onboardingCases",
            'email = {:e} && (status = "pending" || status = "creating" || status = "created" || status = "activating")', "", 2, 0, { e: email });
        (open || []).forEach(function (c) { if (c.id !== opts.existingCaseId) err("email", "Another open hire already uses " + email + "."); });
    }

    return {
        errors: errors, warnings: warnings,
        hire: errors.length ? null : {
            firstName: first, lastName: last, personalEmail: personal, managerEmail: manager, title: String(input.title || "").trim(),
            department: String(input.department || "").trim(), phone: String(input.phone || "").trim(), startDate: start,
            templateId: tpl.id, plan: plan, email: email, createMode: createMode, activateMode: activateMode,
            createAt: createAt, activateAt: activateAt, externalRef: String(input.externalRef || "").trim()
        }
    };
}

function saveCase(u, hire, source) {
    var rec = new Record($app.findCollectionByNameOrId("onboardingCases"));
    ["firstName", "lastName", "personalEmail", "managerEmail", "title", "department", "phone", "startDate", "templateId", "email", "createMode", "activateMode", "externalRef"]
        .forEach(function (k) { rec.set(k, hire[k] || ""); });
    rec.set("plan", hire.plan);
    rec.set("status", "pending"); rec.set("steps", freshSteps()); rec.set("source", source || "ui");
    rec.set("createAt", hire.createAt ? new Date(hire.createAt) : null);
    rec.set("activateAt", hire.activateAt ? new Date(hire.activateAt) : null);
    rec.set("createdBy", (u && u.id) || ""); rec.set("stallCount", 0);
    $app.save(rec);
    logAction(u, rec, "case", "createCase", false, { source: source || "ui", email: hire.email, createMode: hire.createMode, activateMode: hire.activateMode,
        createAt: hire.createAt ? new Date(hire.createAt).toISOString() : "manual", activateAt: hire.activateAt ? new Date(hire.activateAt).toISOString() : "manual" });
    return rec;
}

// ── Pickers for the template editor ──────────────────────────────────────────

// Shared Drives in the domain, as the admin (drives.list needs drive.readonly, which the
// Drive exposure scan already uses).
function listSharedDrives(ctx) {
    var all = [], pt = "", pages = 0;
    do {
        var url = DRIVE + "/drives?useDomainAdminAccess=true&pageSize=100&fields=" + enc("nextPageToken,drives(id,name)") + (pt ? "&pageToken=" + enc(pt) : "");
        var r = ctx.admin(drv.DRIVE_LIST, "GET", url);
        all = all.concat(h.asArray(r && r.drives).map(function (d) { return { id: d.id, name: d.name || d.id }; }));
        pt = (r && r.nextPageToken) || "";
        pages++;
    } while (pt && pages < 10);
    return all.sort(function (a, b) { return a.name.localeCompare(b.name); });
}

// Org units of the domain, as paths ("/" first). Read-only.
function listOrgUnits(ctx) {
    var r = ctx.admin(SC.orgunit, "GET", DIR + "/customer/my_customer/orgunits?type=all&orgUnitPath=%2F");
    var out = [{ path: "/", name: "Top level" }];
    h.asArray(r && r.organizationUnits).forEach(function (o) { if (o.orgUnitPath) out.push({ path: o.orgUnitPath, name: o.orgUnitPath }); });
    return out.sort(function (a, b) { return a.path.localeCompare(b.path); });
}

// Calendars the admin can see (shared team calendars). Resource and holiday calendars
// are left out; any other id can still be typed by hand.
function listCalendars(ctx) {
    var r = ctx.admin(SC.calendar, "GET", CAL + "/users/me/calendarList?maxResults=250&minAccessRole=reader");
    return h.asArray(r && r.items).filter(function (c) { return !c.primary && String(c.id || "").indexOf("#holiday") === -1 && c.id; })
        .map(function (c) { return { id: c.id, name: c.summaryOverride || c.summary || c.id }; })
        .sort(function (a, b) { return a.name.localeCompare(b.name); });
}

// ── Mail: render, build, send ────────────────────────────────────────────────

function escHtml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

function fill(tpl, vars, html) {
    return String(tpl || "").replace(/\{\{(\w+)\}\}/g, function (m, k) {
        if (vars[k] === undefined || vars[k] === null) return "";
        return html ? escHtml(vars[k]) : String(vars[k]);
    });
}

function b64(str) { return Buffer.from(String(str), "utf8").toString("base64"); }
function b64url(str) { return b64(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function wrap76(s) { return s.replace(/(.{76})/g, "$1\r\n"); }

// Plain text + simple HTML, UTF-8, base64 bodies. Header values are checked for line breaks.
function buildMime(from, to, subject, text, htmlBody) {
    [from, to, subject].forEach(function (v) { if (/[\r\n]/.test(String(v))) throw new Error("line break in a mail header"); });
    var boundary = "gws_" + $security.randomString(16);
    var subj = /^[\x20-\x7e]*$/.test(subject) ? subject : "=?UTF-8?B?" + b64(subject) + "?=";
    return ["From: " + from, "To: " + to, "Subject: " + subj, "MIME-Version: 1.0",
        "Content-Type: multipart/alternative; boundary=\"" + boundary + "\"", "",
        "--" + boundary, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(text)),
        "--" + boundary, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(htmlBody)),
        "--" + boundary + "--", ""].join("\r\n");
}

function toHtml(text) { return "<div style=\"font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap\">" + text + "</div>"; }

function sendMail(ctx, sender, to, subject, textTpl, vars) {
    var text = fill(textTpl, vars, false);
    var html = toHtml(fill(textTpl, vars, true));
    var raw = b64url(buildMime(sender, to, fill(subject, vars, false), text, html));
    ctx.call(sender, SC.send, "POST", GMAIL + "/users/" + enc(sender) + "/messages/send", { raw: raw });
}

// Copy of the bulk worker's rendering (kept separate on purpose: the bulk worker is not
// refactored here). Replaces {{placeholders}} and removes empty tags.
function renderSignature(html, v) {
    var out = String(html || "");
    out = out.replace(/\{\{name\}\}/g, v.name).replace(/\{\{firstName\}\}/g, v.firstName).replace(/\{\{lastName\}\}/g, v.lastName)
        .replace(/\{\{email\}\}/g, v.email).replace(/\{\{title\}\}/g, v.title).replace(/\{\{department\}\}/g, v.department)
        .replace(/\{\{company\}\}/g, v.company).replace(/\{\{phone\}\}/g, v.phone).replace(/\{\{photoUrl\}\}/g, v.photoUrl || "");
    out = out.replace(/<a[^>]*>\s*<\/a>/gi, "");
    out = out.replace(/<(?:p|div|span)[^>]*>\s*<\/(?:p|div|span)>/gi, "");
    out = out.replace(/^\s*$/gm, "");
    return out;
}

function randomPassword() { return $security.randomString(28) + "aA1!"; }

function companyOf(cfg, plan) { return cfg.get("domain") || (plan && plan.domain) || ""; }

// ── Steps ────────────────────────────────────────────────────────────────────

function isNotReady(err) {
    var st = h.statusOf(err), reason = lower(err && err.reason), msg = lower(err && err.message);
    if (reason === "invalid_grant") return true;                        // token for a user Google has not finished creating
    if (st === 404) return true;
    if (st === 400 && (reason === "failedprecondition" || msg.indexOf("mail service not enabled") > -1)) return true;
    if (st === 403 && (reason === "domainpolicy" || msg.indexOf("mail service not enabled") > -1)) return true;
    return false;
}

function failedItems(list) { return list.filter(function (r) { return !r.ok; }); }

function stepCreate(ctx, cfg, rec, dryRun) {
    var plan = h.asObject(rec.get("plan"));
    var email = rec.get("email");
    var body = { primaryEmail: email, name: { givenName: rec.get("firstName"), familyName: rec.get("lastName") },
        changePasswordAtNextLogin: true, orgUnitPath: plan.orgUnitPath || "/" };
    if (rec.get("title") || rec.get("department")) body.organizations = [{ title: rec.get("title") || undefined, department: rec.get("department") || undefined, primary: true }];
    if (rec.get("managerEmail")) body.relations = [{ type: "manager", value: rec.get("managerEmail") }];
    if (rec.get("personalEmail")) body.recoveryEmail = rec.get("personalEmail");
    if (rec.get("phone")) body.phones = [{ type: "work", value: rec.get("phone") }];
    if (dryRun) {
        var shown = JSON.parse(JSON.stringify(body)); shown.password = "(random, never stored)";
        var taken = off.lookupAddress(ctx, email);
        return { dryRun: true, request: shown, problems: taken.kind ? [email + " is already taken."] : [] };
    }
    if (rec.get("userId")) return { dryRun: false, userId: rec.get("userId"), note: "already created" };
    // the address may have been taken since the case was made: fail, do not guess another
    var now = off.lookupAddress(ctx, email);
    if (now.kind) { var te = new Error(email + " is already taken by another " + now.kind + ". Edit the address and try again."); te.userError = true; throw te; }
    body.password = randomPassword();
    var created;
    try { created = ctx.admin(SC.user, "POST", DIR + "/users", body); }
    catch (ce) {
        if (h.statusOf(ce) === 409) { var ae = new Error(email + " is already taken. Edit the address and try again."); ae.userError = true; throw ae; }
        throw ce;
    }
    body.password = null;
    return { dryRun: false, userId: created && created.id ? String(created.id) : "" };
}

function stepAliases(ctx, rec, dryRun) {
    var plan = h.asObject(rec.get("plan"));
    var domain = lower(plan.domain);
    var wanted = h.asArray(plan.aliases).map(function (p) { return applyPattern(p, rec.get("firstName"), rec.get("lastName")); })
        .filter(function (l) { return l; }).map(function (l) { return l + "@" + domain; })
        .filter(function (a) { return a !== lower(rec.get("email")); });
    if (dryRun) return { dryRun: true, plan: wanted, results: [] };
    var results = [];
    wanted.forEach(function (a) {
        try {
            if (off.lookupAddress(ctx, a).kind) { results.push({ item: a, ok: true, skipped: true, note: "already taken, skipped" }); return; }
            ctx.admin(SC.user, "POST", DIR + "/users/" + enc(rec.get("userId")) + "/aliases", { alias: a });
            results.push({ item: a, ok: true });
        } catch (err) {
            if (err && err.isScopeError) throw err;
            if (h.statusOf(err) === 409) results.push({ item: a, ok: true, skipped: true, note: "already taken, skipped" });
            else results.push({ item: a, ok: false, error: errText(err) });
        }
    });
    return { dryRun: false, plan: wanted, results: results, failed: failedItems(results).length };
}

function stepGroups(ctx, rec, dryRun) {
    var groups = h.asArray(h.asObject(rec.get("plan")).groups);
    if (dryRun) return { dryRun: true, plan: groups.map(function (g) { return g.email + " as " + (g.role || "MEMBER"); }), results: [] };
    var results = [];
    groups.forEach(function (g) {
        try {
            ctx.admin(SC.groupMember, "POST", DIR + "/groups/" + enc(g.email) + "/members", { email: rec.get("email"), role: g.role || "MEMBER" });
            results.push({ item: g.email, ok: true });
        } catch (err) {
            if (err && err.isScopeError) throw err;
            if (h.statusOf(err) === 409) results.push({ item: g.email, ok: true, note: "already a member" });
            else results.push({ item: g.email, ok: false, error: errText(err) });
        }
    });
    return { dryRun: false, results: results, failed: failedItems(results).length };
}

function stepDrives(ctx, rec, dryRun) {
    var drives = h.asArray(h.asObject(rec.get("plan")).sharedDrives);
    if (dryRun) return { dryRun: true, plan: drives.map(function (d) { return (d.name || d.driveId) + " as " + (d.role || "reader"); }), results: [] };
    var results = [];
    drives.forEach(function (d) {
        try {
            ctx.admin(SC.drive, "POST", DRIVE + "/files/" + enc(d.driveId) + "/permissions?supportsAllDrives=true&useDomainAdminAccess=true&sendNotificationEmail=false",
                { type: "user", role: d.role || "reader", emailAddress: rec.get("email") });
            results.push({ item: d.name || d.driveId, ok: true });
        } catch (err) {
            if (err && err.isScopeError) throw err;
            if (h.statusOf(err) === 409) results.push({ item: d.name || d.driveId, ok: true, note: "already a member" });
            else results.push({ item: d.name || d.driveId, ok: false, error: errText(err) });
        }
    });
    return { dryRun: false, results: results, failed: failedItems(results).length };
}

// The mailbox-dependent steps. Each returns { results, notReady } and THROWS only for
// scope problems and unexpected errors; "Google is not ready yet" comes back as notReady.
function mailboxStep(name, ctx, cfg, rec, dryRun) {
    var plan = h.asObject(rec.get("plan"));
    var email = rec.get("email");
    var probe = function () {
        if (name === "calendars") ctx.call(email, SC.calendar, "GET", CAL + "/users/me/calendarList?maxResults=1");
        else ctx.call(email, SC.basic, "GET", GMAIL + "/users/" + enc(email) + "/settings/sendAs");
    };
    if (dryRun) {
        if (name === "calendars") return { dryRun: true, plan: h.asArray(plan.calendars), results: [] };
        if (name === "signature") return { dryRun: true, plan: plan.signatureHtml ? ["Apply the signature from the template"] : ["No signature in the template"], results: [] };
        return { dryRun: true, plan: h.asArray(plan.sendAs).map(function (s) { return s.address + " (" + (s.kind || "alias") + ")" + (s.makeDefault ? " as default" : ""); }), results: [] };
    }
    var results = [];
    try { probe(); }
    catch (pe) { if (isNotReady(pe)) return { notReady: true, reason: errText(pe), results: [] }; throw pe; }

    if (name === "calendars") {
        h.asArray(plan.calendars).forEach(function (calId) {
            try { ctx.call(email, SC.calendar, "POST", CAL + "/users/me/calendarList", { id: calId }); results.push({ item: calId, ok: true }); }
            catch (err) {
                if (err && err.isScopeError) throw err;
                if (h.statusOf(err) === 409) results.push({ item: calId, ok: true, note: "already in the list" });
                else results.push({ item: calId, ok: false, error: h.statusOf(err) === 404 ? "calendar not found or not shared with this person" : errText(err) });
            }
        });
    } else if (name === "signature") {
        if (!plan.signatureHtml) return { results: [], note: "nothing to apply" };
        var token = ctx.token(email, SC.basic);
        var sendAsEmail = h.resolveSendAs(token, email);
        var html = renderSignature(plan.signatureHtml, {
            name: rec.get("firstName") + " " + rec.get("lastName"), firstName: rec.get("firstName"), lastName: rec.get("lastName"), email: email,
            title: rec.get("title") || "", department: rec.get("department") || "", company: companyOf(cfg, plan), phone: rec.get("phone") || "", photoUrl: "" });
        try { ctx.call(email, SC.basic, "PATCH", GMAIL + "/users/" + enc(email) + "/settings/sendAs/" + enc(sendAsEmail), { signature: html }); results.push({ item: sendAsEmail, ok: true }); }
        catch (se) {
            if (se && se.isScopeError) throw se;
            if (isNotReady(se)) return { notReady: true, reason: errText(se), results: [] };
            results.push({ item: sendAsEmail, ok: false, error: errText(se) });
        }
    } else {
        h.asArray(plan.sendAs).forEach(function (s) {
            var addr = lower(s.address);
            try {
                if ((s.kind || "alias") === "alias") {
                    try { ctx.admin(SC.user, "POST", DIR + "/users/" + enc(rec.get("userId")) + "/aliases", { alias: addr }); }
                    catch (ae) { if (h.statusOf(ae) !== 409) throw ae; }
                }
                try {
                    ctx.call(email, SC.sharing, "POST", GMAIL + "/users/" + enc(email) + "/settings/sendAs",
                        { sendAsEmail: addr, displayName: s.displayName || "", treatAsAlias: true });
                } catch (ce) { if (h.statusOf(ce) !== 409) throw ce; }
                if (s.makeDefault) ctx.call(email, SC.basic, "PATCH", GMAIL + "/users/" + enc(email) + "/settings/sendAs/" + enc(addr), { isDefault: true });
                results.push({ item: addr, ok: true });
            } catch (err) {
                if (err && err.isScopeError) throw err;
                if (isNotReady(err) && h.statusOf(err) !== 404) throw err;
                results.push({ item: addr, ok: false, error: errText(err) });
            }
        });
    }
    return { results: results, failed: failedItems(results).length };
}

// Run one mailbox step with the wait-and-retry bookkeeping.
function runMailbox(ctx, cfg, rec, name, u) {
    var settings = settingsOf(cfg);
    var cur = stepsOf(rec)[name] || {};
    var attempts = (cur.attempts || 0) + 1;
    var giveUpAt = cur.giveUpAt || (Date.now() + settings.mailboxWaitHours * 3600000);
    var res;
    try { res = mailboxStep(name, ctx, cfg, rec, false); }
    catch (err) {
        if (err && err.isScopeError) { setStep(rec, name, { status: "failed", error: errText(err), needsScope: err.needsScope, attempts: attempts, nextAt: 0 }); return "failed"; }
        if (isNotReady(err)) res = { notReady: true, reason: errText(err), results: [] };
        else { setStep(rec, name, { status: "failed", error: errText(err), attempts: attempts, nextAt: 0 }); return "failed"; }
    }
    if (res.notReady) {
        if (Date.now() >= giveUpAt) {
            setStep(rec, name, { status: "failed", attempts: attempts, nextAt: 0, giveUpAt: giveUpAt, finishedAt: new Date().toISOString(),
                error: "Google had not finished setting up the mailbox after " + settings.mailboxWaitHours + " hours (" + res.reason + "). Check that the account has a licence, then run this step again." });
            logAction(u, rec, name, name, false, { gaveUp: true, attempts: attempts });
            return "failed";
        }
        setStep(rec, name, { status: "waiting", attempts: attempts, nextAt: Date.now() + RETRY_MS, giveUpAt: giveUpAt, error: "",
            note: "Google is still setting up the mailbox; retrying (attempt " + attempts + ")." });
        return "waiting";
    }
    var failed = res.failed || 0;
    setStep(rec, name, { status: failed ? "failed" : "done", attempts: attempts, nextAt: 0, giveUpAt: giveUpAt, finishedAt: new Date().toISOString(), note: "",
        result: res, error: failed ? (failed + " item(s) failed. " + ((failedItems(res.results)[0] || {}).error || "")) : "" });
    logAction(u, rec, name, name, false, { items: res.results.length, failed: failed, attempts: attempts });
    return failed ? "failed" : "done";
}

// 8. activate: new one-time password, delivered per plan.welcome.deliverTo.
// Returns { result, oneTimePassword } -- the password is NEVER part of `result`.
function stepActivate(ctx, cfg, rec, dryRun, manual) {
    var plan = h.asObject(rec.get("plan"));
    var w = welcomeOf(plan.welcome);
    var settings = settingsOf(cfg);
    var to = w.deliverTo === "manager" ? rec.get("managerEmail") : (w.deliverTo === "personal" ? rec.get("personalEmail") : "");
    var problems = [];
    if (w.deliverTo !== "show_once" && !settings.senderEmail) problems.push("Set the sender mailbox in Onboarding settings first.");
    if (w.deliverTo !== "show_once" && !to) problems.push("There is nobody to send the welcome to.");
    if (w.deliverTo === "show_once" && !manual) problems.push("Showing the password once needs manual activation.");
    if (w.notifyManager && !rec.get("managerEmail")) problems.push("A manager is required to notify them.");
    var summary = { deliverTo: w.deliverTo, to: to || "(shown once to you)", notifyManager: w.notifyManager, sender: settings.senderEmail };
    if (dryRun) return { result: { dryRun: true, plan: summary, problems: problems } };
    if (problems.length) { var pe = new Error(problems.join(" ")); pe.userError = true; throw pe; }
    var pw = randomPassword();
    ctx.admin(SC.user, "PUT", DIR + "/users/" + enc(rec.get("userId")), { password: pw, changePasswordAtNextLogin: true });
    var vars = { firstName: rec.get("firstName"), lastName: rec.get("lastName"), email: rec.get("email"), startDate: rec.get("startDate") || "",
        manager: rec.get("managerEmail") || "", company: companyOf(cfg, plan), password: pw };
    var delivered = "";
    if (w.deliverTo !== "show_once") {
        if (String(w.body).indexOf("{{password}}") < 0) throw Object.assign(new Error("The welcome message must contain {{password}}."), { userError: true });
        sendMail(ctx, settings.senderEmail, to, w.subject, w.body, vars);
        delivered = to;
    }
    var notified = "";
    if (w.notifyManager) {
        var mvars = Object.assign({}, vars); mvars.password = "";
        if (String(w.managerBody).indexOf("{{password}}") > -1) throw Object.assign(new Error("The manager message must not contain {{password}}."), { userError: true });
        sendMail(ctx, settings.senderEmail, rec.get("managerEmail"), w.managerSubject, w.managerBody, mvars);
        notified = rec.get("managerEmail");
    }
    return { result: { dryRun: false, delivered: delivered, notifiedManager: notified, shown: w.deliverTo === "show_once" },
        oneTimePassword: w.deliverTo === "show_once" ? pw : "" };
}

// ── Running steps ────────────────────────────────────────────────────────────

var ACTIONS = { create: "create", aliases: "aliases", groups: "groups", drives: "drives", calendars: "calendars", signature: "signature", sendas: "sendas", activate: "activate" };

function gate(rec, step) {
    var st = rec.get("status"), s = stepsOf(rec);
    if (st === "cancelled") return "This hire was cancelled.";
    if (step === "create") {
        if (st === "creating") return "Creating right now.";
        if (rec.get("userId") && s.create.status === "done") return "The account already exists.";
    } else if (step === "activate") {
        if (s.create.status !== "done") return "Create the account first.";
        if (st === "active" && s.activate.status === "done") return "Already activated.";
        if (st === "activating") return "Activating right now.";
    } else {
        if (s.create.status !== "done") return "Create the account first.";
    }
    return "";
}

// Create + set up: create, then steps 2-7 in order (mailbox steps may end up waiting).
function runSetup(ctx, cfg, rec, u) {
    var results = {};
    ["aliases", "groups", "drives"].forEach(function (name) {
        var fn = { aliases: stepAliases, groups: stepGroups, drives: stepDrives }[name];
        try {
            var r = fn(ctx, rec, false);
            var f = r.failed || 0;
            setStep(rec, name, { status: f ? "failed" : "done", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: r,
                error: f ? (f + " item(s) failed. " + ((failedItems(r.results)[0] || {}).error || "")) : "" });
            logAction(u, rec, name, name, false, { items: r.results.length, failed: f });
        } catch (err) {
            setStep(rec, name, { status: "failed", finishedAt: new Date().toISOString(), error: errText(err), needsScope: (err && err.needsScope) || "" });
            logAction(u, rec, name, name, false, { error: errText(err) });
        }
    });
    MAILBOX_STEPS.forEach(function (name) { runMailbox(ctx, cfg, rec, name, u); });
}

// Returns { code, body }.
function execStep(ctx, cfg, rec, u, step, dryRun, confirm, manual) {
    if (STEPS.indexOf(step) === -1) return { code: 400, body: { error: "invalid_request", message: "unknown step" } };
    var reason = gate(rec, step);
    if (reason && !(dryRun && step !== "create" && step !== "activate")) return { code: 409, body: { error: "locked", message: reason } };
    if (!dryRun && (step === "create" || step === "activate") && confirm !== true) {
        return { code: 400, body: { error: "confirm_required", message: "This " + (step === "create" ? "creates the account now" : "activates the account and sends the welcome now") + ". Send confirm: true." } };
    }
    try {
        if (dryRun) {
            var pre;
            if (step === "create") pre = stepCreate(ctx, cfg, rec, true);
            else if (step === "aliases") pre = stepAliases(ctx, rec, true);
            else if (step === "groups") pre = stepGroups(ctx, rec, true);
            else if (step === "drives") pre = stepDrives(ctx, rec, true);
            else if (step === "activate") pre = stepActivate(ctx, cfg, rec, true, manual).result;
            else pre = mailboxStep(step, ctx, cfg, rec, true);
            logAction(u, rec, step, ACTIONS[step], true, { preview: true });
            return { code: 200, body: { ok: true, step: step, dryRun: true, result: pre, case: caseView(rec) } };
        }
        if (step === "create") {
            setStatus(rec, "creating", { startedAt: new Date() });
            setStep(rec, "create", { status: "running", startedAt: new Date().toISOString(), error: "" });
            var r = stepCreate(ctx, cfg, rec, false);
            setStatus(rec, "created", { userId: r.userId, lastError: "" });
            setStep(rec, "create", { status: "done", finishedAt: new Date().toISOString(), result: { userId: r.userId, email: rec.get("email") }, error: "" });
            logAction(u, rec, "create", "create", false, { email: rec.get("email") });
            runSetup(ctx, cfg, rec, u);
            return { code: 200, body: { ok: true, step: step, dryRun: false, result: { userId: r.userId }, case: caseView(rec) } };
        }
        if (step === "activate") {
            setStatus(rec, "activating");
            setStep(rec, "activate", { status: "running", startedAt: new Date().toISOString(), error: "" });
            var a = stepActivate(ctx, cfg, rec, false, manual);
            setStatus(rec, "active", { finishedAt: new Date(), lastError: "" });
            setStep(rec, "activate", { status: "done", finishedAt: new Date().toISOString(), result: a.result, error: "" });
            logAction(u, rec, "activate", "activate", false, { deliveredTo: a.result.delivered || "(shown once)", notifiedManager: a.result.notifiedManager || "" });
            var body = { ok: true, step: step, dryRun: false, result: a.result, case: caseView(rec) };
            if (a.oneTimePassword) body.oneTimePassword = a.oneTimePassword;   // returned once, never stored
            return { code: 200, body: body };
        }
        if (MAILBOX_STEPS.indexOf(step) > -1) {
            var outcome = runMailbox(ctx, cfg, rec, step, u);
            return { code: 200, body: { ok: true, step: step, dryRun: false, result: { outcome: outcome }, case: caseView(rec) } };
        }
        var fn2 = { aliases: stepAliases, groups: stepGroups, drives: stepDrives }[step];
        setStep(rec, step, { status: "running", startedAt: new Date().toISOString(), error: "" });
        var r2 = fn2(ctx, rec, false);
        var f2 = r2.failed || 0;
        setStep(rec, step, { status: f2 ? "failed" : "done", finishedAt: new Date().toISOString(), result: r2,
            error: f2 ? (f2 + " item(s) failed. " + ((failedItems(r2.results)[0] || {}).error || "")) : "" });
        logAction(u, rec, step, step, false, { items: r2.results.length, failed: f2 });
        return { code: 200, body: { ok: true, step: step, dryRun: false, result: r2, case: caseView(rec) } };
    } catch (err) {
        var msg = errText(err);
        if (!dryRun) {
            if (step === "create") { setStatus(rec, "failed", { lastError: msg }); }
            else if (step === "activate") { setStatus(rec, rec.get("userId") ? "created" : "failed", { lastError: msg }); }
            setStep(rec, step, { status: "failed", finishedAt: new Date().toISOString(), error: msg, needsScope: (err && err.needsScope) || "" });
            logAction(u, rec, step, ACTIONS[step], false, { error: msg });
        }
        if (err && err.isScopeError) return { code: 400, body: { error: "scope_not_authorised", message: msg, needsScope: err.needsScope } };
        if (err && err.userError) return { code: 409, body: { error: "cannot_run", message: msg } };
        return { code: 502, body: { error: "google_error", message: msg } };
    }
}

// ── Worker duties ────────────────────────────────────────────────────────────

function systemUser(rec) { return { id: rec.get("createdBy"), email: "system" }; }

function contextFor(rec) {
    var owner = $app.findRecordById("users", rec.get("createdBy"));
    var sa = h.decryptSAKey(owner);
    if (!sa) return null;
    return { owner: owner, ctx: new Ctx(sa, owner.get("adminEmail") || "") };
}

// One due scheduled create. Returns an outcome string.
function dueCreate(rec) {
    var c = contextFor(rec);
    if (!c) { setStatus(rec, "failed", { lastError: "service account unavailable" }); return "failed"; }
    var r = execStep(c.ctx, c.owner, rec, systemUser(rec), "create", false, true, false);
    return r.code === 200 ? "created" : "failed";
}

function dueActivate(rec) {
    var c = contextFor(rec);
    if (!c) return "failed";
    var r = execStep(c.ctx, c.owner, rec, systemUser(rec), "activate", false, true, false);
    return r.code === 200 ? "active" : "failed";
}

function retryMailbox(rec) {
    var c = contextFor(rec);
    if (!c) return "failed";
    var s = stepsOf(rec), out = [];
    MAILBOX_STEPS.forEach(function (name) {
        var st = s[name];
        if (st && st.status === "waiting" && (st.nextAt || 0) <= Date.now()) out.push(runMailbox(c.ctx, c.owner, rec, name, systemUser(rec)));
    });
    return out.join(",");
}

// ── API tokens ───────────────────────────────────────────────────────────────

function newToken() { return "onb_" + $security.randomString(40); }
function hashToken(t) { return $security.sha256(String(t)); }

// Look the token up by hash. Returns { rec, error, status }. Applies the rate limit
// (60 a minute per token, fixed window kept on the token record).
function authToken(headerValue) {
    var m = /^Bearer\s+(\S+)$/i.exec(String(headerValue || ""));
    if (!m) return { status: 401, error: "unauthorized" };
    var found = $app.findRecordsByFilter("onboardingApiTokens", "tokenHash = {:h}", "", 1, 0, { h: hashToken(m[1]) });
    if (!found || !found.length || found[0].get("revoked")) return { status: 401, error: "unauthorized" };
    var rec = found[0];
    var now = Date.now();
    var ws = rec.get("windowStart") || 0, wc = rec.get("windowCount") || 0;
    if (now - ws >= 60000) { ws = now; wc = 0; }
    if (wc >= 60) return { status: 429, error: "rate_limited", retryAfter: Math.ceil((ws + 60000 - now) / 1000) };
    rec.set("windowStart", ws); rec.set("windowCount", wc + 1); rec.set("lastUsedAt", new Date());
    $app.save(rec);
    return { rec: rec };
}

// ── CSV rows ─────────────────────────────────────────────────────────────────

var CSV_FIELDS = ["firstName", "lastName", "personalEmail", "managerEmail", "title", "department", "phone", "startDate", "templateName",
    "email", "createAt", "activateAt", "createMode", "activateMode", "deliverTo", "externalRef"];

module.exports = {
    SC: SC, STEPS: STEPS, MAILBOX_STEPS: MAILBOX_STEPS, OPEN: OPEN, CSV_FIELDS: CSV_FIELDS, DEFAULT_WELCOME: DEFAULT_WELCOME,
    settingsOf: settingsOf, validRule: validRule, nameTokens: nameTokens, applyPattern: applyPattern, patternError: patternError,
    resolveAddress: resolveAddress, ruleInstant: ruleInstant, addDays: addDays, localToUtc: localToUtc,
    listSharedDrives: listSharedDrives, listOrgUnits: listOrgUnits, listCalendars: listCalendars, templateView: templateView, templateError: templateError, snapshotPlan: snapshotPlan, welcomeOf: welcomeOf,
    freshSteps: freshSteps, stepsOf: stepsOf, setStep: setStep, setStatus: setStatus, caseView: caseView, logAction: logAction, iso: iso,
    validateHire: validateHire, saveCase: saveCase, execStep: execStep, gate: gate, runSetup: runSetup,
    dueCreate: dueCreate, dueActivate: dueActivate, retryMailbox: retryMailbox,
    newToken: newToken, hashToken: hashToken, authToken: authToken, buildMime: buildMime, fill: fill, isNotReady: isNotReady
};
