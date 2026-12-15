/// <reference path="../pb_data/types.d.ts" />
// Groups exposure scans (docs/GROUPS_EXPOSURE_PLAN.md).
//
// A scan lists every Google Group in the domain, reads its Groups Settings
// (join/view/discover/post visibility, external members, hidden from the
// Global Address List) and its member list, and records groups that are
// exposed, at risk, hidden, or have no owner. It cannot run inside one HTTP
// request, so this collection is the queue entry AND the resume cursor: the
// gws-groups-worker cron saves phase/targetIdx after every group.
//
// SUPERUSER ONLY (all rules null). The exposure rows hold group member e-mail
// addresses; they must only be reachable through the admin-guarded
// /gws/groups/* routes, never through PocketBase's REST API.
migrate((app) => {
  let scans = null;
  try { scans = app.findCollectionByNameOrId("groupScans"); } catch (_) {}
  if (!scans) {
    scans = new Collection({
      type: "base",
      name: "groupScans",
      fields: [
        // queued | running | done | failed | cancelled
        { name: "status", type: "text", required: true },
        { name: "createdBy", type: "text" },
        // [{ id, email, name }] -- filled when the groups_list phase completes
        { name: "groups", type: "json", maxSize: 5000000 },
        { name: "internalDomains", type: "json", maxSize: 100000 },
        // groups_list | groups | done
        { name: "phase", type: "text" },
        { name: "targetIdx", type: "number" },
        { name: "groupsSeen", type: "number" },
        { name: "exposedGroups", type: "number" },
        { name: "atRiskGroups", type: "number" },
        { name: "hiddenGroups", type: "number" },
        { name: "orphanedGroups", type: "number" },
        // [{ target, error, at }]
        { name: "failed", type: "json", maxSize: 5000000 },
        { name: "lockedAt", type: "date" },
        { name: "stallCount", type: "number" },
        { name: "retries", type: "number" },
        { name: "rateLimited", type: "number" },
        { name: "throttledMs", type: "number" },
        { name: "lastError", type: "text" },
        { name: "startedAt", type: "date" },
        { name: "finishedAt", type: "date" },
        // Phase 3
        { name: "scheduleId", type: "text" },
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: ["CREATE INDEX idx_groupScans_status ON groupScans (status)"],
    });
    app.save(scans);
  }

  let ex = null;
  try { ex = app.findCollectionByNameOrId("groupExposures"); } catch (_) {}
  if (!ex) {
    ex = new Collection({
      type: "base",
      name: "groupExposures",
      fields: [
        { name: "scanId", type: "text", required: true },
        { name: "groupId", type: "text" },
        { name: "groupEmail", type: "text", required: true },
        { name: "groupName", type: "text" },
        // the Groups Settings fields relevant to classification, for the
        // drawer and for Phase 2 undo
        { name: "settings", type: "json", maxSize: 8192 },
        // e.g. ["public_joinable","external_members_present"]
        { name: "classes", type: "json", maxSize: 2000 },
        // hidden from the GAL AND (exposed OR external members allowed) --
        // the headline case this feature exists for
        { name: "isShadowGroup", type: "bool" },
        // Per-class flags so the summary can be plain SUM() queries.
        { name: "isPublicJoinable", type: "bool" },
        { name: "isPublicContent", type: "bool" },
        { name: "isPubliclyDiscoverable", type: "bool" },
        { name: "isPublicPostable", type: "bool" },
        { name: "hasExternalMembers", type: "bool" },
        // setting allows external members, whether or not any are present yet
        { name: "externalMembersAllowed", type: "bool" },
        { name: "hiddenFromGal", type: "bool" },
        // no member with role OWNER
        { name: "orphaned", type: "bool" },
        { name: "externalMembers", type: "json", maxSize: 200000 },
        { name: "externalDomains", type: "json", maxSize: 200000 },
        { name: "owners", type: "json", maxSize: 20000 },
        { name: "memberCount", type: "number" },
        // Phase 2
        { name: "remediated", type: "bool" },
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: [
        "CREATE INDEX idx_groupExposures_scan ON groupExposures (scanId)",
        "CREATE UNIQUE INDEX idx_groupExposures_scan_group ON groupExposures (scanId, groupEmail)",
      ],
    });
    app.save(ex);
  }
}, (app) => {
  ["groupExposures", "groupScans"].forEach((n) => {
    try { const c = app.findCollectionByNameOrId(n); if (c) app.delete(c); } catch (_) {}
  });
});
