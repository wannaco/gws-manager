// Cloud Identity policy watch — read-only snapshots + field-level diff.
// See docs/POLICY_WATCH_PLAN.md.
//
// One GET to cloudidentity.googleapis.com/v1/policies, normalised into
// { settingType, scope, value } rows, stored per snapshot. Taking a second
// snapshot diffs it against the previous one and records what changed.
//
// NOTHING HERE WRITES TO GOOGLE. There is no create/patch/delete in this file
// on purpose: the point is to notice that someone changed a policy (or that a
// policy disappeared and the org fell back to Google's default), not to change
// one. The scope covers write as well, but nothing calls it.
//
// Lives in lib/ (not inline in hooks/) for the reason given in DEVELOPMENT.md:
// module-level bindings in a hooks file are invisible inside handlers, but code
// reached through require() is fine.

var h = require(__hooks + "/../lib/helpers.js");
var dr = require(__hooks + "/../lib/drive.js");

var CI = "https://cloudidentity.googleapis.com/v1";
var DIR = "https://admin.googleapis.com/admin/directory/v1";
var SCOPE = "https://www.googleapis.com/auth/cloud-identity.policies";
// Only used to turn an org-unit id into a readable path. Optional: if it fails
// the snapshot still works and the scope shows the raw id.
var ORGUNIT_READ = "https://www.googleapis.com/auth/admin.directory.orgunit.readonly";
// Group names for group-scoped policies (id -> email). Already granted for the rest of the app.
var GROUP_READ = "https://www.googleapis.com/auth/admin.directory.group.readonly";
var DWD_MESSAGE = "Cloud Identity policies scope not authorised for domain-wide delegation. " +
    "Add " + SCOPE + " in Admin console → Security → API controls → Domain-wide delegation, " +
    "and enable cloudidentity.googleapis.com on the project.";
var KEEP_SNAPSHOTS = 60;

function enc(s) { return encodeURIComponent(s); }
function lower(s) { return dr.lower(s); }
function errText(err) { return String((err && err.message) || err); }

// "dwd"   : scope not delegated -> fail the whole snapshot
// "rate"  : still throttled after withRetry
// "other" : anything else
function errKind(err) {
    var st = h.statusOf(err);
    var reason = lower(err && err.reason);
    if (reason === "unauthorized_client" || st === 401) return "dwd";
    if (h.isRateLimitError(err)) return "rate";
    return "other";
}

// Shape the JSON body + status for a Google error, so every route reports a
// missing DWD scope the same way (same pattern as groups exposure).
function scopeError(err) {
    var k = errKind(err);
    if (k === "dwd") return { status: 400, body: { error: "scope_not_authorised", message: DWD_MESSAGE, needsScope: SCOPE } };
    if (k === "rate") return { status: 429, body: { error: "rate_limited", message: "Google is throttling requests; try again in a minute." } };
    return { status: 500, body: { error: "google_error", message: errText(err) } };
}

// ── Normalisation ────────────────────────────────────────────────────────────

// JSON.stringify with object keys sorted, so two equal values always hash and
// compare the same regardless of the order Google returned them in.
function stableJson(v) {
    if (v === null || v === undefined) return "null";
    if (Array.isArray(v)) {
        var parts = [];
        for (var i = 0; i < v.length; i++) parts.push(stableJson(v[i]));
        return "[" + parts.join(",") + "]";
    }
    if (typeof v === "object") {
        var keys = Object.keys(v).sort();
        var out = [];
        for (var k = 0; k < keys.length; k++) out.push(JSON.stringify(keys[k]) + ":" + stableJson(v[keys[k]]));
        return "{" + out.join(",") + "}";
    }
    return JSON.stringify(v);
}

// PolicyQuery carries the scope as ids: `group` (a group id) and/or `orgUnit`
// (an org-unit id, defaulting to the root). A query with several clauses leaves
// the helper fields empty and only `query` (CEL) is set.
//
// ou is what ouPaths() returned: { map: { id -> path }, error }. When the path
// cannot be resolved the label still says what kind of scope it is instead of
// presenting a bare id as if it meant something.
// `policyQuery.orgUnit` comes back as a resource name — `orgUnits/03ph8a2z…` —
// while the Directory API's org units list returns the id as `id:03ph8a2z…`.
// Strip both decorations before comparing. (The raw value is still what goes
// into the snapshot key, so the diff does not see a rename.)
function ouKey(id) {
    return String(id === undefined || id === null ? "" : id)
        .replace(/^orgUnits\//, "").replace(/^id:/, "");
}

// path for an org-unit id, or "" when it cannot be resolved.
function resolveOuPath(ou, id) {
    var map = (ou && ou.map) || {};
    var raw = String(id === undefined || id === null ? "" : id);
    var key = ouKey(raw);
    if (map[key]) return map[key];
    if (map[raw]) return map[raw];
    // some responses already carry the path instead of an id
    if (raw.charAt(0) === "/") return raw;
    return "";
}

// Org-unit ids embedded in a CEL query: org_unit.org_unit_id == orgUnitId('03ph8a2z…')
function ouIdsInQuery(cel) {
    var out = [], m, re = /orgUnitId\('([^']+)'\)/g;
    while ((m = re.exec(String(cel || ""))) !== null) out.push(m[1]);
    return out;
}

function resolveGroupName(groups, id) {
    var map = (groups && groups.map) || {};
    var raw = String(id === undefined || id === null ? "" : id);
    return map[raw] || "";
}

// One place that turns a scope into words, used when a snapshot is taken and
// when stored rows are re-labelled on read.
function labelForScope(kind, id, ou, groups) {
    if (kind === "group") {
        var gname = resolveGroupName(groups, id);
        return gname ? ("Group: " + gname) : ("Group " + id);
    }
    if (kind === "ou") {
        var path = resolveOuPath(ou, id);
        if (path === "/") return "Root OU (/)";
        if (path) return "Sub-OU: " + path;
        return "Org unit (name unavailable — id " + ouKey(id) + ")";
    }
    if (kind === "query") {
        // A multi-clause query has no single org unit: name the org units it
        // mentions so the scope is still readable.
        var ids = ouIdsInQuery(id);
        var paths = [], missing = 0;
        for (var i = 0; i < ids.length; i++) {
            var p = resolveOuPath(ou, ids[i]);
            if (p === "/") paths.push("Root OU (/)");
            else if (p) paths.push("Sub-OU: " + p);
            else missing++;
        }
        if (paths.length && !missing) {
            return (paths.length > 1 ? "Org units: " : "") + paths.join(" + ");
        }
        return "Query: " + id;
    }
    return "All users";
}

function scopeOf(policy, ou, groups) {
    var q = (policy && policy.policyQuery) || {};
    if (q.group) return { kind: "group", id: String(q.group), label: labelForScope("group", String(q.group), ou, groups) };
    if (q.orgUnit) return { kind: "ou", id: String(q.orgUnit), label: labelForScope("ou", String(q.orgUnit), ou, groups) };
    if (q.query) return { kind: "query", id: String(q.query), label: labelForScope("query", String(q.query), ou, groups) };
    return { kind: "customer", id: "", label: "All users" };
}

function normalizePolicy(policy, ou, groups) {
    var setting = (policy && policy.setting) || {};
    var settingType = String(setting.type || "");
    var sc = scopeOf(policy, ou, groups);
    return {
        key: settingType + "|" + sc.kind + ":" + sc.id,
        name: String((policy && policy.name) || ""),
        settingType: settingType,
        // ADMIN = configured by the customer, SYSTEM = configured by Google
        policyType: String((policy && policy.type) || ""),
        scopeKind: sc.kind,
        scopeId: sc.id,
        scopeLabel: sc.label,
        value: (setting.value && typeof setting.value === "object") ? setting.value : {}
    };
}

// ── Human-readable labels ────────────────────────────────────────────────────
//
// `setting.type` is an API identifier and `setting.value` is free-form JSON. An
// admin reads "Users can turn on 2-Step Verification: Yes", not
// {"allowEnrollment":"true"}. Presentation only: the raw type and value stay in
// the snapshot and in the response, and an unknown setting type or field falls
// back to a humanised version of the identifier.

var SETTINGS = {
    "settings/security.two_step_verification_enrollment": {
        title: "2-Step Verification: enrollment",
        fields: { allowEnrollment: { label: "Users can turn on 2-Step Verification", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/security.two_step_verification_enforcement": {
        title: "2-Step Verification: enforcement",
        fields: { enforcedFrom: { label: "Enforced since" } }
    },
    "settings/security.two_step_verification_enforcement_factor": {
        title: "2-Step Verification: allowed verification methods",
        fields: { allowedSignInFactorSet: { label: "Allowed methods", map: {
            SECURITY_KEY_ONLY: "Security key only", NO_TELEPHONY: "Any except text message or phone call" } } }
    },
    "settings/security.two_step_verification_device_trust": {
        title: "2-Step Verification: trusted devices",
        fields: { allowTrustingDevice: { label: "Users can skip 2-Step Verification on trusted devices", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/security.password": {
        title: "Password policy",
        fields: {
            allowedStrength: { label: "Password strength", map: { STRONG: "Strong", DEFAULT: "Default (8 characters)" } },
            allowReuse: { label: "Allow password reuse", map: { "true": "Yes", "false": "No" } },
            enforceRequirementsAtLogin: { label: "Enforce at next sign-in", map: { "true": "Yes", "false": "No" } }
        }
    },
    "settings/security.less_secure_apps": {
        title: "Less secure apps",
        fields: { allowLessSecureApps: { label: "Allow less secure apps", map: { "true": "Yes", "false": "No (blocked)" } } }
    },
    "settings/security.super_admin_account_recovery": {
        title: "Super admin account recovery",
        fields: { enableAccountRecovery: { label: "Super admins can recover their own account", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/security.advanced_protection_program": {
        title: "Advanced Protection Program",
        fields: { enableAdvancedProtectionSelfEnrollment: { label: "Users can enrol themselves", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/security.session_controls": {
        title: "Google session control",
        fields: { webSessionDuration: { label: "Web session lasts" } }
    },
    "settings/security.passkeys_restriction": {
        title: "Passkeys",
        fields: { allowedPasskeysType: { label: "Allowed passkeys", map: {
            ANY_DEVICE_OR_PLATFORM: "Any device or platform", HARDWARE_ONLY: "Hardware security keys only" } } }
    },
    "settings/api_controls.unconfigured_third_party_apps": {
        title: "Third-party apps (apps nobody configured)",
        fields: { accessLevel: { label: "Access", map: {
            BLOCK_ALL: "Blocked", LIMITED: "Limited to approved scopes", UNSPECIFIED: "Users can grant any app" } } }
    },
    "settings/api_controls.internal_apps": {
        title: "Internal apps",
        fields: { trustInternalApps: { label: "Trust apps from your own domain", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/drive_and_docs.external_sharing": {
        title: "Drive: sharing outside the organisation",
        fields: {
            externalSharingMode: { label: "Sharing outside the organisation", map: {
                ALLOWED: "Allowed", ALLOWED_FOR_ALLOWLISTED_DOMAINS: "Allowlisted domains only", DISALLOWED: "Not allowed" } },
            allowNonGoogleInvites: { label: "Invite people without a Google account", map: { "true": "Yes", "false": "No" } }
        }
    },
    "settings/drive_and_docs.external_file_warning": {
        title: "Drive: warn when sharing outside",
        fields: { highlightingEnabled: { label: "Warn users when they share outside", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/drive_and_docs.shared_drive_creation": {
        title: "Shared drive creation",
        fields: {
            allowExternalUserAccess: { label: "External users allowed in new Shared Drives", map: { "true": "Yes", "false": "No" } },
            allowManagersToOverrideSettings: { label: "Managers can override these settings", map: { "true": "Yes", "false": "No" } }
        }
    },
    "settings/drive_and_docs.file_security_update": {
        title: "Drive: link-sharing security update",
        fields: { securityUpdate: { label: "Security update", map: { APPLY_TO_IMPACTED_FILES: "Applied to impacted files" } } }
    },
    "settings/drive_and_docs.drive_sdk": {
        title: "Drive SDK",
        fields: { enableDriveSdkApiAccess: { label: "Drive SDK API access", map: { "true": "On", "false": "Off" } } }
    },
    "settings/gmail.auto_forwarding": {
        title: "Gmail: automatic forwarding",
        fields: { enableAutoForwarding: { label: "Users can auto-forward mail", map: { "true": "Allowed", "false": "Off" } } }
    },
    "settings/gmail.imap_access": {
        title: "Gmail: IMAP access",
        fields: { enableImapAccess: { label: "IMAP access", map: { "true": "On", "false": "Off" } } }
    },
    "settings/gmail.pop_access": {
        title: "Gmail: POP access",
        fields: { enablePopAccess: { label: "POP access", map: { "true": "On", "false": "Off" } } }
    },
    "settings/gmail.per_user_outbound_gateway": {
        title: "Gmail: per-user SMTP gateways",
        fields: { allowUsersToUseExternalSmtpServers: { label: "Users can send through an external SMTP server", map: { "true": "Yes", "false": "No" } } }
    },
    "settings/gmail.spoofing_and_authentication": {
        title: "Gmail: spoofing and authentication protection",
        fields: {
            detectDomainNameSpoofing: { label: "Detect name spoofing", map: { "true": "On", "false": "Off" } },
            detectDomainSpoofingFromUnauthenticatedSenders: { label: "Detect unauthenticated senders", map: { "true": "On", "false": "Off" } }
        }
    },
    "settings/gmail.links_and_external_images": {
        title: "Gmail: untrusted links and external images",
        fields: {
            enableAggressiveWarningsOnUntrustedLinks: { label: "Warn on untrusted links", map: { "true": "On", "false": "Off" } },
            enableExternalImageScanning: { label: "Scan external images", map: { "true": "On", "false": "Off" } }
        }
    },
    "settings/gmail.enhanced_pre_delivery_message_scanning": {
        title: "Gmail: enhanced pre-delivery message scanning",
        fields: { enableImprovedSuspiciousContentDetection: { label: "Enhanced scanning", map: { "true": "On", "false": "Off" } } }
    },
    "settings/gmail.external_recipient_warning": {
        title: "Gmail: external recipient warning",
        fields: { enabled: { label: "Warn before sending to external recipients", map: { "true": "On", "false": "Off" } } }
    },
    "settings/calendar.primary_calendar_max_allowed_external_sharing": {
        title: "Calendar: external sharing",
        fields: { maxAllowedExternalSharing: { label: "Primary calendar sharing", map: {
            EXTERNAL_FREE_BUSY_ONLY: "Free/busy only", NONE: "No external sharing", EXTERNAL_ALL: "Full details" } } }
    },
    "settings/chat.external_chat_restriction": {
        title: "Google Chat: external chat",
        fields: {
            allowExternalChat: { label: "External chat allowed", map: { "true": "Yes", "false": "No" } },
            externalChatRestriction: { label: "Restriction", map: { NO_RESTRICTION: "No restriction" } }
        }
    },
    "settings/groups_for_business.groups_sharing": {
        title: "Groups for Business: sharing",
        fields: {
            collaborationCapability: { label: "Who can access groups", map: { DOMAIN_USERS_ONLY: "Domain users only" } },
            createGroupsAccessLevel: { label: "Who can create groups", map: { ADMIN_ONLY: "Admins only", DOMAIN_ADMINS_ONLY: "Admins only", ANYONE: "Any user" } }
        }
    },
    "settings/rule.dlp": { title: "Data loss prevention rules", fields: {} },
    "settings/rule.system_defined_alerts": { title: "System-defined alert rules", fields: {} },
    "settings/devices.password_requirements": {
        title: "Devices: password requirements",
        fields: { passwordRequired: { label: "Screen lock password required", map: { "true": "Yes", "false": "No" } } }
    }
};

function humanise(field) {
    var s = String(field === undefined || field === null ? "" : field);
    s = s.replace(/[_.]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    if (!s) return "";
    s = s.toLowerCase();
    return s.charAt(0).toUpperCase() + s.slice(1);
}

function fmtDuration(seconds) {
    var n = parseInt(seconds, 10);
    if (isNaN(n)) return String(seconds);
    if (n >= 86400 && n % 86400 === 0) return (n / 86400) + (n === 86400 ? " day" : " days");
    if (n >= 3600 && n % 3600 === 0) return (n / 3600) + (n === 3600 ? " hour" : " hours");
    if (n >= 60 && n % 60 === 0) return (n / 60) + (n === 60 ? " minute" : " minutes");
    return n + " seconds";
}

// Compact readable text for a nested value: { a: 1, b: { c: 2 } } -> "A: 1, B: (C: 2)".
function fmtNested(v) {
    if (v === undefined || v === null || v === "") return "—";
    if (Array.isArray(v)) return v.length ? v.map(fmtNested).join(", ") : "—";
    if (typeof v === "object") {
        var keys = Object.keys(v);
        if (!keys.length) return "—";
        return keys.map(function (k) {
            var inner = v[k];
            if (inner && typeof inner === "object" && !Array.isArray(inner) && !Object.keys(inner).length) return humanise(k);
            var t = fmtNested(inner);
            if (inner && typeof inner === "object" && !Array.isArray(inner)) t = "(" + t + ")";
            return humanise(k) + ": " + t;
        }).join(", ");
    }
    return fmtValue(null, v);
}

// A single value as words. spec is the per-field entry from SETTINGS (optional).
function fmtValue(spec, raw) {
    if (raw === undefined || raw === null || raw === "") return "—";
    // Nested objects/arrays (e.g. alert rule action/condition) must not reach
    // String(), which would render "[object Object]".
    if (typeof raw === "object") return fmtNested(raw);
    var s = (raw === true) ? "true" : (raw === false) ? "false" : String(raw);
    if (spec && spec.map && spec.map[s] !== undefined) return spec.map[s];
    if (s === "true") return "Yes";
    if (s === "false") return "No";
    // An enum value with no explicit mapping: NO_RESTRICTION -> "No restriction".
    if (/^[A-Z][A-Z0-9_]+$/.test(s)) return humanise(s);
    if (/^\d+s$/.test(s)) return fmtDuration(s.slice(0, -1));
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
    if (s.charAt(0) === "{" || s.charAt(0) === "[") {
        try { return stableJson(JSON.parse(s)); } catch (_) {}
    }
    return s;
}

// Title for a setting type we have no entry for: "settings/foo.bar_baz" ->
// "Foo: bar baz".
function titleFor(settingType) {
    var t = String(settingType || "");
    var slash = t.indexOf("/");
    var group = slash > -1 ? t.slice(0, slash) : "";
    var rest = slash > -1 ? t.slice(slash + 1) : t;
    var dot = rest.indexOf(".");
    var part = dot > -1 ? rest.slice(dot + 1) : rest;
    var title = humanise(part);
    return group ? (humanise(group) + ": " + title) : title;
}

function specFor(settingType) {
    var s = SETTINGS[String(settingType || "")] || null;
    return s || { title: titleFor(settingType), fields: {} };
}

// { title, fields: [{ field, label, value }] } for one snapshot row.
function describePolicy(row) {
    var spec = specFor(row && row.settingType);
    var value = (row && row.value) || {};
    var fields = [];
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length; i++) {
        var f = keys[i];
        var fs = (spec.fields && spec.fields[f]) || {};
        fields.push({ field: f, label: fs.label || humanise(f), value: fmtValue(fs, value[f]) });
    }
    return { title: spec.title, fields: fields };
}

// One-line summary of a whole policy value, for added/removed change rows.
function summaryOf(settingType, value) {
    var d = describePolicy({ settingType: settingType, value: value });
    var out = [];
    for (var i = 0; i < d.fields.length; i++) out.push(d.fields[i].label + ": " + d.fields[i].value);
    return out.join(" · ");
}

function parseMaybeJson(s) {
    var t = String(s === undefined || s === null ? "" : s);
    if (t.charAt(0) === "{" || t.charAt(0) === "[") {
        try { return JSON.parse(t); } catch (_) {}
    }
    return t;
}

// { title, fieldLabel, beforeText, afterText } for one change row.
function describeChange(c) {
    var spec = specFor(c && c.settingType);
    var fs = (c && c.field && spec.fields && spec.fields[c.field]) || {};
    var before = parseMaybeJson(c && c.before);
    var after = parseMaybeJson(c && c.after);
    return {
        title: spec.title,
        fieldLabel: c && c.field ? (fs.label || humanise(c.field)) : "",
        beforeText: (c && c.kind === "removed") ? summaryOf(c.settingType, before) : fmtValue(fs, before),
        afterText: (c && c.kind === "added") ? summaryOf(c.settingType, after) : fmtValue(fs, after)
    };
}

// ── Google calls ─────────────────────────────────────────────────────────────

function listPolicies(sa, adminEmail) {
    var token = h.googleAccessToken(sa, adminEmail, [SCOPE]);
    var all = [], pt = "", pages = 0;
    do {
        var url = CI + "/policies?pageSize=100";
        if (pt) url += "&pageToken=" + enc(pt);
        var resp = h.googleApiRequest(token, url, "GET", null, { retryOn5xx: true });
        var arr = h.asArray(resp && resp.policies);
        for (var i = 0; i < arr.length; i++) all.push(arr[i]);
        pt = (resp && resp.nextPageToken) || "";
        pages++;
    } while (pt && pages < 50);
    return all;
}

// { map: id -> path, error: "", count, via }. Never fatal.
//
// type=allIncludingParent: with plain type=all the ROOT org unit is not in the
// list (it returns the units *below* the one you name), and almost every policy
// is set on the root — which is exactly the one an admin needs named. Fall back
// to type=all if the first form is rejected, and then look up individually any
// id the list did not return (orgunits.get accepts the orgUnitId, so one call
// settles the root even when the list omits it).
function ouPaths(sa, adminEmail, wantIds) {
    var out = { map: {}, error: "", count: 0, via: "", gets: 0, getFails: 0 };
    var token;
    try {
        token = h.googleAccessToken(sa, adminEmail, [ORGUNIT_READ]);
    } catch (err) {
        out.error = errKind(err) === "dwd" ? "scope" : errText(err);
        return out;
    }
    var urls = [
        { u: DIR + "/customer/my_customer/orgunits?type=allIncludingParent&orgUnitPath=%2F", via: "list-allIncludingParent" },
        { u: DIR + "/customer/my_customer/orgunits?type=all&orgUnitPath=%2F", via: "list-all" },
        { u: DIR + "/customer/my_customer/orgunits?type=children&orgUnitPath=%2F", via: "list-children" }
    ];
    var lastErr = "";
    for (var u = 0; u < urls.length; u++) {
        try {
            var resp = h.googleApiRequest(token, urls[u].u, "GET");
            var arr = h.asArray(resp && resp.organizationUnits);
            for (var i = 0; i < arr.length; i++) {
                if (arr[i] && arr[i].orgUnitId) out.map[ouKey(arr[i].orgUnitId)] = String(arr[i].orgUnitPath || "");
            }
            out.count = arr.length;
            if (arr.length) { out.error = ""; out.via = urls[u].via; break; }
            lastErr = "empty";
        } catch (err) {
            lastErr = errKind(err) === "dwd" ? "scope" : errText(err);
            if (lastErr === "scope") { out.error = "scope"; return out; }
        }
    }
    if (!out.via) out.error = lastErr || "empty";

    // Anything the list did not name: ask for it directly by id.
    var ids = wantIds || [];
    var seen = {}, asked = 0;
    for (var w = 0; w < ids.length; w++) {
        var id = String(ids[w] || "");
        var bare = ouKey(id);
        if (!bare || out.map[bare] || seen[bare]) continue;
        seen[bare] = 1;
        if (asked++ > 60) break;
        out.gets++;
        // the API's own id format is `id:<…>`; the bare id is accepted too
        var got = null;
        try { got = h.googleApiRequest(token, DIR + "/customer/my_customer/orgunits/" + enc("id:" + bare), "GET"); } catch (_) { got = null; }
        if (!got || !got.orgUnitPath) {
            try { got = h.googleApiRequest(token, DIR + "/customer/my_customer/orgunits/" + enc(bare), "GET"); } catch (_) { got = null; }
        }
        if (got && got.orgUnitPath) {
            out.map[bare] = String(got.orgUnitPath);
            if (!out.via) out.via = "get";
        } else out.getFails++;
    }
    if (out.map && Object.keys(out.map).length && out.error === "empty") out.error = "";
    return out;
}

// { map: groupId -> email, error }. Best effort: a group-scoped policy still
// shows its id if the lookup fails. Directory groups.get accepts the group id.
function groupNames(sa, adminEmail, wantIds) {
    var out = { map: {}, error: "" };
    var ids = wantIds || [];
    if (!ids.length) return out;
    var token;
    try {
        token = h.googleAccessToken(sa, adminEmail, [GROUP_READ]);
    } catch (err) {
        out.error = errKind(err) === "dwd" ? "scope" : errText(err);
        return out;
    }
    var seen = {}, asked = 0;
    for (var i = 0; i < ids.length; i++) {
        var id = String(ids[i] || "");
        if (!id || seen[id]) continue;
        seen[id] = 1;
        if (asked++ > 300) break;
        try {
            var g = h.googleApiRequest(token, DIR + "/groups/" + enc(id), "GET");
            if (g && g.email) out.map[id] = String(g.email);
        } catch (_) {}
    }
    return out;
}

// ── Diff ─────────────────────────────────────────────────────────────────────

function show(v) {
    if (v === undefined || v === null) return "";
    if (typeof v === "string") return v.length > 400 ? v.slice(0, 400) + "…" : v;
    var s = stableJson(v);
    return s.length > 400 ? s.slice(0, 400) + "…" : s;
}

// prev / next are arrays of normalised rows. Returns [{ key, settingType,
// policyType, scopeKind, scopeId, scopeLabel, kind, field, before, after }].
//
// added   : the policy did not exist before (Google's default applied then)
// removed : the policy is gone (back to default / inherited)
// changed : same policy, same scope, one or more setting.value fields differ
function diffPolicies(prevRows, nextRows) {
    var before = {}, after = {};
    (prevRows || []).forEach(function (r) { if (r && r.key) before[r.key] = r; });
    (nextRows || []).forEach(function (r) { if (r && r.key) after[r.key] = r; });

    var keys = {};
    Object.keys(before).forEach(function (k) { keys[k] = true; });
    Object.keys(after).forEach(function (k) { keys[k] = true; });
    var sorted = Object.keys(keys).sort();

    var out = [];
    for (var i = 0; i < sorted.length; i++) {
        var key = sorted[i], a = before[key], b = after[key];
        var ref = b || a;
        var base = { key: key, settingType: ref.settingType, policyType: ref.policyType,
            scopeKind: ref.scopeKind, scopeId: ref.scopeId, scopeLabel: ref.scopeLabel };
        if (!a) {
            out.push(merge(base, { kind: "added", field: "", before: "", after: show(b.value) }));
            continue;
        }
        if (!b) {
            out.push(merge(base, { kind: "removed", field: "", before: show(a.value), after: "" }));
            continue;
        }
        var va = a.value || {}, vb = b.value || {};
        var fields = {};
        Object.keys(va).forEach(function (f) { fields[f] = true; });
        Object.keys(vb).forEach(function (f) { fields[f] = true; });
        var flist = Object.keys(fields).sort();
        for (var j = 0; j < flist.length; j++) {
            var f = flist[j];
            if (stableJson(va[f]) !== stableJson(vb[f])) {
                out.push(merge(base, { kind: "changed", field: f, before: show(va[f]), after: show(vb[f]) }));
            }
        }
    }
    return out;
}

function merge(a, b) {
    var o = {};
    Object.keys(a).forEach(function (k) { o[k] = a[k]; });
    Object.keys(b).forEach(function (k) { o[k] = b[k]; });
    return o;
}

// Short "settings/gmail.auto_forwarding → enableAutoForwarding: false → true"
// line for the audit webhook.
function changeLine(c) {
    var what = c.kind === "changed"
        ? (c.field + ": " + c.before + " → " + c.after)
        : (c.kind === "added" ? "added" : "removed");
    return c.settingType.replace("settings/", "") + " (" + c.scopeLabel + ") — " + what;
}

// ── Snapshots ────────────────────────────────────────────────────────────────

function latestSnapshot() {
    var recs = $app.findRecordsByFilter("policySnapshots", "", "-takenAt", 1, 0);
    return (recs && recs.length) ? recs[0] : null;
}

function snapshotRows(rec) {
    if (!rec) return [];
    return h.asArray(rec.get("policies"));
}

function snapshotView(rec) {
    if (!rec) return null;
    return {
        id: rec.id,
        takenAt: rec.get("takenAt") || null,
        kind: rec.get("kind") || "",
        actor: rec.get("actor") || "",
        count: rec.get("count") || 0,
        hash: rec.get("hash") || "",
        prevId: rec.get("prevId") || "",
        changesCount: rec.get("changesCount") || 0,
        lastError: rec.get("lastError") || ""
    };
}

// Every stored snapshot, newest first (the store keeps KEEP_SNAPSHOTS).
function listSnapshots(limit) {
    var lim = parseInt(limit, 10); if (isNaN(lim) || lim < 1) lim = KEEP_SNAPSHOTS; if (lim > KEEP_SNAPSHOTS) lim = KEEP_SNAPSHOTS;
    var recs = $app.findRecordsByFilter("policySnapshots", "", "-takenAt", lim, 0);
    var out = [];
    for (var i = 0; i < recs.length; i++) out.push(snapshotView(recs[i]));
    return out;
}

function snapshotById(id) {
    try { return $app.findRecordById("policySnapshots", String(id || "")); } catch (_) { return null; }
}

// Diff any two stored snapshots. Returns null when either id is unknown.
// The row shape is the same as the live snapshot diff, so the UI renders both
// with the same table.
function diffSnapshots(fromId, toId) {
    var fromRec = snapshotById(fromId), toRec = snapshotById(toId);
    if (!fromRec || !toRec) return null;
    var changes = diffPolicies(snapshotRows(fromRec), snapshotRows(toRec));
    for (var i = 0; i < changes.length; i++) {
        var d = describeChange(changes[i]);
        changes[i].title = d.title;
        changes[i].fieldLabel = d.fieldLabel;
        changes[i].beforeText = d.beforeText;
        changes[i].afterText = d.afterText;
    }
    return { from: snapshotView(fromRec), to: snapshotView(toRec), changes: changes, count: changes.length };
}

function changeView(r) {
    return {
        id: r.id,
        snapshotId: r.get("snapshotId"),
        key: r.get("key"),
        settingType: r.get("settingType"),
        policyType: r.get("policyType"),
        scopeKind: r.get("scopeKind"),
        scopeId: r.get("scopeId"),
        scopeLabel: r.get("scopeLabel"),
        kind: r.get("kind"),
        field: r.get("field"),
        before: r.get("before"),
        after: r.get("after"),
        detectedAt: r.get("detectedAt") || null
    };
}

function pruneSnapshots() {
    var recs = $app.findRecordsByFilter("policySnapshots", "", "-takenAt", 500, 0);
    if (!recs || recs.length <= KEEP_SNAPSHOTS) return;
    for (var i = KEEP_SNAPSHOTS; i < recs.length; i++) {
        var id = recs[i].id;
        try {
            var ch = $app.findRecordsByFilter("policyChanges", "snapshotId = {:s}", "", 1000, 0, { s: id });
            for (var j = 0; j < ch.length; j++) $app.delete(ch[j]);
        } catch (_) {}
        try { $app.delete(recs[i]); } catch (_) {}
    }
}

// Fetch the policies and store a snapshot. Diffs against the previous snapshot
// and records the changes. opts = { kind: "manual"|"cron", actor, userId }.
// Returns { ok, snapshotId, count, changesCount, changes, baseline }.
// Throws on a Google error (caller decides how to report it).
function takeSnapshot(sa, adminEmail, opts) {
    opts = opts || {};
    var raw = listPolicies(sa, adminEmail);
    var wantIds = [], wantGroups = [];
    for (var r0 = 0; r0 < raw.length; r0++) {
        var q0 = (raw[r0] && raw[r0].policyQuery) || {};
        if (q0.orgUnit) wantIds.push(String(q0.orgUnit));
        if (q0.group) wantGroups.push(String(q0.group));
        if (q0.query) {
            var celIds = ouIdsInQuery(q0.query);
            for (var ci = 0; ci < celIds.length; ci++) wantIds.push(celIds[ci]);
        }
    }
    var ou = ouPaths(sa, adminEmail, wantIds);
    var groups = groupNames(sa, adminEmail, wantGroups);
    var rows = [];
    for (var i = 0; i < raw.length; i++) rows.push(normalizePolicy(raw[i], ou, groups));
    rows.sort(function (a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; });

    var prev = latestSnapshot();
    var prevRows = snapshotRows(prev);
    var changes = prev ? diffPolicies(prevRows, rows) : [];
    for (var dc = 0; dc < changes.length; dc++) {
        var dd = describeChange(changes[dc]);
        changes[dc].title = dd.title;
        changes[dc].fieldLabel = dd.fieldLabel;
        changes[dc].beforeText = dd.beforeText;
        changes[dc].afterText = dd.afterText;
    }

    var hsh = "";
    try { hsh = String($security.sha256(stableJson(rows.map(function (r) { return [r.key, r.value]; })))); } catch (_) {}

    var coll = $app.findCollectionByNameOrId("policySnapshots");
    var rec = new Record(coll);
    rec.set("takenAt", new Date());
    rec.set("kind", opts.kind || "manual");
    rec.set("actor", opts.actor || "");
    rec.set("count", rows.length);
    rec.set("hash", hsh);
    rec.set("policies", rows);
    rec.set("prevId", prev ? prev.id : "");
    rec.set("changesCount", changes.length);
    $app.save(rec);

    if (changes.length) {
        var ccoll = $app.findCollectionByNameOrId("policyChanges");
        for (var c = 0; c < changes.length; c++) {
            var ch = changes[c];
            var cre = new Record(ccoll);
            cre.set("snapshotId", rec.id);
            cre.set("key", ch.key);
            cre.set("settingType", ch.settingType);
            cre.set("policyType", ch.policyType);
            cre.set("scopeKind", ch.scopeKind);
            cre.set("scopeId", ch.scopeId);
            cre.set("scopeLabel", ch.scopeLabel);
            cre.set("kind", ch.kind);
            cre.set("field", ch.field);
            cre.set("before", ch.before);
            cre.set("after", ch.after);
            cre.set("detectedAt", new Date());
            $app.save(cre);
        }
    }

    pruneSnapshots();

    // Only alert on a real change against a previous snapshot: the first
    // snapshot is a baseline and must not fire a webhook for every policy.
    if (changes.length && opts.userId) {
        var lines = [];
        for (var l = 0; l < changes.length && l < 5; l++) lines.push("• " + changeLine(changes[l]));
        if (changes.length > 5) lines.push("…and " + (changes.length - 5) + " more");
        h.auditLog(opts.userId, "policies.changed", opts.actor || "watch",
            { changes: changes.length, detail: lines.join("\n") });
    }

    return { ok: true, snapshotId: rec.id, count: rows.length, changesCount: changes.length,
        changes: changes, baseline: !prev };
}

function changesQuery(opts) {
    opts = opts || {};
    var where = [], p = {};
    if (opts.snapshotId) { where.push("snapshotId = {:s}"); p.s = String(opts.snapshotId); }
    if (opts.kind) { where.push("kind = {:k}"); p.k = String(opts.kind); }
    if (opts.settingType) { where.push("settingType = {:t}"); p.t = String(opts.settingType); }
    if (opts.since) { where.push("detectedAt >= {:d}"); p.d = new Date(opts.since); }
    return { sql: where.length ? where.join(" AND ") : "", params: p };
}

function recentChanges(opts) {
    opts = opts || {};
    var lim = parseInt(opts.limit, 10); if (isNaN(lim) || lim < 1) lim = 50; if (lim > 500) lim = 500;
    var w = changesQuery(opts);
    var recs = $app.findRecordsByFilter("policyChanges", w.sql, "-detectedAt", lim, 0, w.params);
    var out = [];
    for (var i = 0; i < recs.length; i++) out.push(changeView(recs[i]));
    return out;
}

// ── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
    SCOPE: SCOPE,
    DWD_MESSAGE: DWD_MESSAGE,
    KEEP_SNAPSHOTS: KEEP_SNAPSHOTS,
    errKind: errKind,
    errText: errText,
    scopeError: scopeError,
    stableJson: stableJson,
    normalizePolicy: normalizePolicy,
    diffPolicies: diffPolicies,
    changeLine: changeLine,
    listPolicies: listPolicies,
    ouPaths: ouPaths,
    groupNames: groupNames,
    labelForScope: labelForScope,
    ouIdsInQuery: ouIdsInQuery,
    ouKey: ouKey,
    resolveOuPath: resolveOuPath,
    scopeOf: scopeOf,
    describePolicy: describePolicy,
    describeChange: describeChange,
    summaryOf: summaryOf,
    humanise: humanise,
    takeSnapshot: takeSnapshot,
    latestSnapshot: latestSnapshot,
    snapshotRows: snapshotRows,
    snapshotView: snapshotView,
    listSnapshots: listSnapshots,
    snapshotById: snapshotById,
    diffSnapshots: diffSnapshots,
    changeView: changeView,
    recentChanges: recentChanges,
    pruneSnapshots: pruneSnapshots,
    csvRow: dr.csvRow
};
