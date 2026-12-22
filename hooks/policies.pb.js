// Cloud Identity policy watch — read-only. See docs/POLICY_WATCH_PLAN.md.
//
// Kept in its own hooks file, same reasoning as hooks/groups-exposure.pb.js:
// the logic lives in lib/policies.js (module-level code in a hooks file is
// invisible inside handlers, see DEVELOPMENT.md). Every handler repeats the
// same preamble on purpose -- `requireAdmin` must be greppable at each route:
//
//   addCorsHeaders -> authUser -> requireAdmin -> getUserConfig
//
// The rows are the domain's security settings per org unit, so the helpdesk
// `user` role must not read them either. Nothing here writes to Google.

// ── Current state ────────────────────────────────────────────────────────────

routerAdd("GET", "/gws/policies", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var snap = p.latestSnapshot();
        var rows = p.snapshotRows(snap);
        var changes = snap ? p.recentChanges({ snapshotId: snap.id, limit: 100 }) : [];

        // Org-unit names: best effort on every read, so a snapshot taken while the
        // orgunit scope was missing still shows the OU once it is fixed (and a
        // missing scope is reported instead of quietly showing raw ids).
        var ou = null, ouError = "";
        var sa = null;
        try { sa = h.decryptSAKey(t); } catch (_) {}
        var adminEmail = t.get("adminEmail") || "";
        var groups = null;
        if (sa && adminEmail) {
            var wantIds = [], wantGroups = [];
            var addScope = function (kind, id) {
                if (!id) return;
                if (kind === "ou") wantIds.push(id);
                else if (kind === "group") wantGroups.push(id);
                else if (kind === "query") {
                    var ids = p.ouIdsInQuery(id);
                    for (var k = 0; k < ids.length; k++) wantIds.push(ids[k]);
                }
            };
            for (var wi = 0; wi < rows.length; wi++) addScope(rows[wi].scopeKind, rows[wi].scopeId);
            for (var wj = 0; wj < changes.length; wj++) addScope(changes[wj].scopeKind, changes[wj].scopeId);
            ou = p.ouPaths(sa, adminEmail, wantIds);
            groups = p.groupNames(sa, adminEmail, wantGroups);
            ouError = ou.error || "";
            if (ouError) console.log("gws-policies: org units unavailable: " + ouError);
        }

        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            var desc = p.describePolicy(r);
            r.title = desc.title;
            r.fields = desc.fields;
            r.scopeLabel = p.labelForScope(r.scopeKind, r.scopeId, ou, groups);
        }
        // One line per page load: what the scope resolution actually saw. Low
        // volume, and the only way to diagnose a domain where an OU stays unnamed.
        try {
            var kinds = { ou: 0, group: 0, query: 0, other: 0 };
            var resolved = 0, unresolved = [];
            for (var ki = 0; ki < rows.length; ki++) {
                var kr = rows[ki];
                if (kr.scopeKind === "ou") {
                    kinds.ou++;
                    if (p.resolveOuPath(ou, kr.scopeId)) resolved++; else unresolved.push(p.ouKey(kr.scopeId));
                } else if (kr.scopeKind === "group") kinds.group++;
                else if (kr.scopeKind === "query") kinds.query++;
                else kinds.other++;
            }
            var sample = [];
            if (ou && ou.map) {
                var sk = Object.keys(ou.map);
                for (var si = 0; si < sk.length && si < 4; si++) sample.push(sk[si] + "=" + ou.map[sk[si]]);
            }
            console.log("gws-policies: rows=" + rows.length + " ou=" + kinds.ou + " group=" + kinds.group +
                " query=" + kinds.query + " | resolvedOu=" + resolved + " unresolved=" + unresolved.length +
                (unresolved.length ? " [" + unresolved.slice(0, 5).join(",") + "]" : "") +
                " | listCount=" + (ou ? ou.count : -1) + " via=" + (ou ? ou.via : "") +
                " gets=" + (ou ? ou.gets : 0) + " getFails=" + (ou ? ou.getFails : 0) +
                " error=" + (ouError || "-") + " map=" + (ou && ou.map ? Object.keys(ou.map).length : 0) +
                " sample=" + sample.join(";"));
        } catch (_) {}
        for (var j = 0; j < changes.length; j++) {
            var c = changes[j];
            var d = p.describeChange(c);
            c.title = d.title;
            c.fieldLabel = d.fieldLabel;
            c.beforeText = d.beforeText;
            c.afterText = d.afterText;
            c.scopeLabel = p.labelForScope(c.scopeKind, c.scopeId, ou, groups);
        }

        e.json(200, {
            snapshot: p.snapshotView(snap),
            policies: rows,
            changes: changes,
            ouNames: {
                ok: !!(ou && !ouError && ou.count > 0),
                error: ouError,
                count: ou ? (ou.count || 0) : 0,
                via: ou ? (ou.via || "") : ""
            }
        });
    } catch (err) { e.json(500, { error: "internal_error", message: p.errText(err) }); }
});

// ── Take a snapshot (manual) ─────────────────────────────────────────────────

routerAdd("POST", "/gws/policies/scan", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    if (h.addCorsHeaders(e, "POST, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    var sa = h.decryptSAKey(t); if (!sa) { e.json(400, { error: "no_service_account" }); return; }
    var adminEmail = t.get("adminEmail") || "";
    if (!adminEmail) { e.json(400, { error: "no_admin_email", message: "Finish the setup first." }); return; }
    try {
        var r = p.takeSnapshot(sa, adminEmail, { kind: "manual", actor: u.email || u.id, userId: u.id });
        e.json(200, r);
    } catch (err) {
        var se = p.scopeError(err);
        e.json(se.status, se.body);
    }
});

// ── Change history ───────────────────────────────────────────────────────────

// ── Snapshots + diff between any two of them ────────────────────────────────

routerAdd("GET", "/gws/policies/snapshots", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        e.json(200, { snapshots: p.listSnapshots(e.request.url.query().get("limit")) });
    } catch (err) { e.json(500, { error: "internal_error", message: p.errText(err) }); }
});

// ?a=<from>&b=<to>. b defaults to the latest snapshot, a to the one before b.
routerAdd("GET", "/gws/policies/diff", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var bId = q.get("b") || "";
        var aId = q.get("a") || "";
        if (!bId) {
            var latest = p.latestSnapshot();
            if (latest) bId = latest.id;
        }
        if (!aId) {
            var toRec = p.snapshotById(bId);
            if (toRec) aId = toRec.get("prevId") || "";
        }
        if (!aId || !bId) { e.json(400, { error: "invalid_request", message: "Two snapshots are needed to compare" }); return; }
        var d = p.diffSnapshots(aId, bId);
        if (!d) { e.json(404, { error: "snapshot_not_found" }); return; }
        e.json(200, d);
    } catch (err) { e.json(500, { error: "internal_error", message: p.errText(err) }); }
});

routerAdd("GET", "/gws/policies/changes", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var q = e.request.url.query();
        var since = q.get("since") || "";
        var out = p.recentChanges({
            snapshotId: q.get("snapshotId") || "", kind: q.get("kind") || "",
            settingType: q.get("settingType") || "", since: since, limit: q.get("limit") || 100
        });
        e.json(200, { changes: out, count: out.length });
    } catch (err) { e.json(500, { error: "internal_error", message: p.errText(err) }); }
});

// ── CSV of the latest snapshot ───────────────────────────────────────────────

routerAdd("GET", "/gws/policies/export.csv", (e) => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    if (h.addCorsHeaders(e, "GET, OPTIONS")) return;
    var u = h.authUser(e); if (!u) return;
    if (!h.requireAdmin(e, u)) return;
    var t = h.getUserConfig(e, u.id); if (!t) return;
    try {
        var snap = p.latestSnapshot();
        if (!snap) { e.json(404, { error: "no_snapshot" }); return; }
        var rows = p.snapshotRows(snap);
        var out = p.csvRow(["setting_type", "policy_type", "scope_kind", "scope", "value"]);
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            out += p.csvRow([r.settingType, r.policyType, r.scopeKind, r.scopeId || "", p.stableJson(r.value)]);
        }
        e.response.header().set("Content-Disposition", 'attachment; filename="policies-' + snap.id + '.csv"');
        e.response.header().set("Cache-Control", "no-store");
        e.blob(200, "text/csv; charset=utf-8", toBytes("\ufeff" + out));
    } catch (err) { e.json(500, { error: "internal_error", message: p.errText(err) }); }
});

// ── Daily watch ──────────────────────────────────────────────────────────────
//
// One snapshot per configured user (each user is their own tenant here), then
// the diff alerts through the existing audit webhook. The first snapshot for a
// tenant is a baseline and sends nothing. A missing scope fails quietly into
// lastError on the snapshot -- the UI shows it and the admin fixes the
// delegation entry; there is nothing to retry.

cronAdd("gws-policy-watch", "0 5 * * *", () => {
    var h = require(__hooks + "/../lib/helpers.js");
    var p = require(__hooks + "/../lib/policies.js");
    try {
        var users = $app.findRecordsByFilter("users", "id != ''", "", 100, 0);
        for (var i = 0; i < users.length; i++) {
            var u = users[i];
            var adminEmail = u.get("adminEmail") || "";
            if (!adminEmail) continue;
            var sa = null;
            try { sa = h.decryptSAKey(u); } catch (_) {}
            if (!sa) continue;
            try {
                p.takeSnapshot(sa, adminEmail, { kind: "cron", actor: "policy watch", userId: u.id });
            } catch (err) {
                console.log("gws-policy-watch: " + adminEmail + ": " + p.errText(err));
            }
        }
    } catch (err) {
        console.log("gws-policy-watch error: " + p.errText(err));
    }
});
