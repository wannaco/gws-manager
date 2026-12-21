/// <reference path="../pb_data/types.d.ts" />
// Cloud Identity policy watch — read-only snapshots of the org's Admin policies
// (2-Step Verification, password, Drive/Gmail sharing, etc.) plus the field-level
// diff against the previous snapshot. See docs/POLICY_WATCH_PLAN.md.
//
// Nothing here changes a policy: the whole feature is one GET to
// cloudidentity.googleapis.com/v1/policies, a normalise + diff in lib/policies.js,
// and these two collections.
//
// SUPERUSER ONLY (all rules null): the rows list the domain's security settings
// per org unit, so they must only be reachable through the admin-guarded
// /gws/policies/* routes, never through PocketBase's REST API.
migrate((app) => {
  let snaps = null;
  try { snaps = app.findCollectionByNameOrId("policySnapshots"); } catch (_) {}
  if (!snaps) {
    snaps = new Collection({
      type: "base",
      name: "policySnapshots",
      fields: [
        { name: "takenAt", type: "date", required: true },
        // manual (an admin pressed Scan now) | cron (the daily watch)
        { name: "kind", type: "text" },
        { name: "actor", type: "text" },
        { name: "count", type: "number" },
        // sha256 of the sorted normalised rows — cheap "did anything change"
        { name: "hash", type: "text" },
        // [{ key, name, settingType, policyType, scopeKind, scopeId, scopeLabel, value }]
        { name: "policies", type: "json", maxSize: 8000000 },
        { name: "prevId", type: "text" },
        { name: "changesCount", type: "number" },
        { name: "lastError", type: "text" }
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: ["CREATE INDEX idx_policySnapshots_taken ON policySnapshots (takenAt)"]
    });
    app.save(snaps);
  }

  let chg = null;
  try { chg = app.findCollectionByNameOrId("policyChanges"); } catch (_) {}
  if (!chg) {
    chg = new Collection({
      type: "base",
      name: "policyChanges",
      fields: [
        { name: "snapshotId", type: "text", required: true },
        // stable identity of the policy: setting.type + scope
        { name: "key", type: "text" },
        { name: "settingType", type: "text" },
        { name: "policyType", type: "text" },
        { name: "scopeKind", type: "text" },
        { name: "scopeId", type: "text" },
        { name: "scopeLabel", type: "text" },
        // added | removed | changed
        { name: "kind", type: "text", required: true },
        // the setting.value key that changed ("" for added/removed)
        { name: "field", type: "text" },
        { name: "before", type: "text" },
        { name: "after", type: "text" },
        { name: "detectedAt", type: "date" }
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: [
        "CREATE INDEX idx_policyChanges_snapshot ON policyChanges (snapshotId)",
        "CREATE INDEX idx_policyChanges_detected ON policyChanges (detectedAt)"
      ]
    });
    app.save(chg);
  }
}, (app) => {
  ["policyChanges", "policySnapshots"].forEach((n) => {
    try { const c = app.findCollectionByNameOrId(n); if (c) app.delete(c); } catch (_) {}
  });
});
