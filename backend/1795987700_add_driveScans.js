/// <reference path="../pb_data/types.d.ts" />
// Drive exposure scans (docs/DRIVE_EXPOSURE_PLAN.md).
//
// A scan walks every user's owned files and every Shared Drive and records the
// files that are shared outside the organisation. It cannot run inside one HTTP
// request, so this collection is the queue entry AND the resume cursor: the
// gws-drive-worker cron saves phase/targetIdx/pageToken after every page.
//
// SUPERUSER ONLY (all rules null). The exposure rows hold file names and
// external e-mail addresses; they must only be reachable through the
// admin-guarded /gws/drive/* routes, never through PocketBase's REST API.
migrate((app) => {
  let scans = null;
  try { scans = app.findCollectionByNameOrId("driveScans"); } catch (_) {}
  if (!scans) {
    scans = new Collection({
      type: "base",
      name: "driveScans",
      fields: [
        // scan | remediate (Phase 2)
        { name: "kind", type: "text" },
        // queued | running | done | failed | cancelled
        { name: "status", type: "text", required: true },
        { name: "createdBy", type: "text" },
        { name: "includeMyDrive", type: "bool" },
        { name: "includeSharedDrives", type: "bool" },
        { name: "emails", type: "json", maxSize: 20000000 },
        // [{ id, name }] -- filled when the Shared Drive phase starts
        { name: "drives", type: "json", maxSize: 5000000 },
        { name: "internalDomains", type: "json", maxSize: 100000 },
        // my_drive | shared_drives | done
        { name: "phase", type: "text" },
        { name: "targetIdx", type: "number" },
        { name: "pageToken", type: "text" },
        { name: "actingAs", type: "text" },
        { name: "filesSeen", type: "number" },
        { name: "exposedFiles", type: "number" },
        { name: "targetsDone", type: "number" },
        // [{ target, kind: "user" | "drive", error }]
        { name: "failed", type: "json", maxSize: 20000000 },
        { name: "skippedFiles", type: "number" },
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
      indexes: ["CREATE INDEX idx_driveScans_status ON driveScans (status)"],
    });
    app.save(scans);
  }

  let ex = null;
  try { ex = app.findCollectionByNameOrId("driveExposures"); } catch (_) {}
  if (!ex) {
    ex = new Collection({
      type: "base",
      name: "driveExposures",
      fields: [
        { name: "scanId", type: "text", required: true },
        { name: "fileId", type: "text", required: true },
        { name: "name", type: "text" },
        { name: "mimeType", type: "text" },
        { name: "webViewLink", type: "text" },
        { name: "modifiedTime", type: "date" },
        // my_drive | shared_drive
        { name: "location", type: "text" },
        { name: "ownerEmail", type: "text" },
        { name: "driveId", type: "text" },
        { name: "driveName", type: "text" },
        // who to impersonate to change this file (owner, or an organizer)
        { name: "actingAs", type: "text" },
        { name: "classes", type: "json", maxSize: 2000 },
        { name: "externalEmails", type: "json", maxSize: 200000 },
        { name: "externalDomains", type: "json", maxSize: 200000 },
        { name: "permissions", type: "json", maxSize: 65536 },
        // Per-class flags so the summary can be plain SUM() queries.
        { name: "isPublic", type: "bool" },
        { name: "hasLink", type: "bool" },
        { name: "hasExternalUser", type: "bool" },
        { name: "hasExternalDomain", type: "bool" },
        { name: "isFolder", type: "bool" },
        // true for the synthetic "Shared Drive membership" row
        { name: "isMembership", type: "bool" },
        // Phase 2
        { name: "remediated", type: "bool" },
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: [
        "CREATE INDEX idx_driveExposures_scan ON driveExposures (scanId)",
        "CREATE UNIQUE INDEX idx_driveExposures_scan_file ON driveExposures (scanId, fileId)",
        "CREATE INDEX idx_driveExposures_scan_owner ON driveExposures (scanId, ownerEmail)",
        "CREATE INDEX idx_driveExposures_scan_drive ON driveExposures (scanId, driveId)",
      ],
    });
    app.save(ex);
  }
}, (app) => {
  ["driveExposures", "driveScans"].forEach((n) => {
    try { const c = app.findCollectionByNameOrId(n); if (c) app.delete(c); } catch (_) {}
  });
});
