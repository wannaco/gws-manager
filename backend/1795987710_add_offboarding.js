/// <reference path="../pb_data/types.d.ts" />
// Offboarding (docs/OFFBOARDING_PLAN.md). All three collections are superuser
// only: they hold who is leaving, what they are connected to, and an audit trail.
// Reachable only through the admin-guarded /gws/offboarding/* routes.
migrate((app) => {
  const make = (name, fields, indexes) => {
    try { if (app.findCollectionByNameOrId(name)) return; } catch (_) {}
    const c = new Collection({
      type: "base", name, fields, indexes: indexes || [],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
    });
    app.save(c);
  };

  make("offboardingCases", [
    { name: "userEmail", type: "text", required: true },
    { name: "userId", type: "text" },
    { name: "successorEmail", type: "text" },
    { name: "successorId", type: "text" },
    { name: "archiveEmail", type: "text" },
    // draft | in_progress | waiting_close | done | cancelled
    { name: "status", type: "text", required: true },
    // { inventory: {status, startedAt, finishedAt, result, error}, cut_access: {...}, ... }
    { name: "steps", type: "json", maxSize: 2000000 },
    { name: "inventory", type: "json", maxSize: 2000000 },
    { name: "appsReviewed", type: "bool" },
    { name: "options", type: "json", maxSize: 200000 },
    // Phase 2: { pageToken, listed, copied, skipped, failed, bytes, labelId, labelMap }
    { name: "archive", type: "json", maxSize: 2000000 },
    // { transferId, status, requestedAt }
    { name: "transfer", type: "json", maxSize: 100000 },
    // Phase 3
    { name: "closeAt", type: "date" },
    { name: "closeConfirmedBy", type: "text" },
    { name: "closeAction", type: "text" },
    { name: "aliasTarget", type: "text" },
    { name: "lockedAt", type: "date" },
    { name: "stallCount", type: "number" },
    { name: "createdBy", type: "text" },
    { name: "lastError", type: "text" },
    { name: "startedAt", type: "date" },
    { name: "finishedAt", type: "date" },
  ], ["CREATE INDEX idx_offboardingCases_status ON offboardingCases (status)",
      "CREATE INDEX idx_offboardingCases_user ON offboardingCases (userEmail)"]);

  make("offboardingLog", [
    { name: "caseId", type: "text", required: true },
    { name: "step", type: "text" },
    { name: "action", type: "text" },
    { name: "dryRun", type: "bool" },
    { name: "details", type: "json", maxSize: 200000 },
    { name: "actor", type: "text" },
    { name: "at", type: "date" },
  ], ["CREATE INDEX idx_offboardingLog_case ON offboardingLog (caseId)"]);

  // Phase 2 dedupe: one row per message copied.
  make("offboardingArchived", [
    { name: "caseId", type: "text", required: true },
    { name: "sourceId", type: "text", required: true },
  ], ["CREATE UNIQUE INDEX idx_offboardingArchived_case_src ON offboardingArchived (caseId, sourceId)"]);

  // Settings live on the same `users` config record as the other install settings.
  const users = app.findCollectionByNameOrId("users");
  if (!users.fields.getByName("offboardingSettings")) {
    users.fields.add(new JSONField({ name: "offboardingSettings", maxSize: 20000 }));
    app.save(users);
  }
}, (app) => {
  ["offboardingArchived", "offboardingLog", "offboardingCases"].forEach((n) => {
    try { const c = app.findCollectionByNameOrId(n); if (c) app.delete(c); } catch (_) {}
  });
  try {
    const u = app.findCollectionByNameOrId("users");
    if (u.fields.getByName("offboardingSettings")) { u.fields.remove("offboardingSettings"); app.save(u); }
  } catch (_) {}
});
