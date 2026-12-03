/// <reference path="../pb_data/types.d.ts" />
// Onboarding (docs/ONBOARDING_PLAN.md). Every collection is superuser only: they hold
// who is joining, their personal addresses and the API token hashes. Reachable only
// through the admin-guarded /gws/onboarding/* routes (and the token API).
migrate((app) => {
  const make = (name, fields, indexes) => {
    try { if (app.findCollectionByNameOrId(name)) return; } catch (_) {}
    app.save(new Collection({
      type: "base", name, fields, indexes: indexes || [],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
    }));
  };

  make("onboardingTemplates", [
    { name: "name", type: "text", required: true },
    { name: "description", type: "text" },
    { name: "active", type: "bool" },
    { name: "orgUnitPath", type: "text" },
    { name: "domain", type: "text" },
    { name: "addressPattern", type: "text" },
    { name: "aliases", type: "json", maxSize: 20000 },
    { name: "groups", type: "json", maxSize: 200000 },
    { name: "sharedDrives", type: "json", maxSize: 200000 },
    { name: "calendars", type: "json", maxSize: 100000 },
    { name: "signatureTemplateId", type: "text" },
    { name: "sendAs", type: "json", maxSize: 100000 },
    { name: "welcome", type: "json", maxSize: 100000 },
    { name: "updatedBy", type: "text" },
  ], ["CREATE UNIQUE INDEX idx_onboardingTemplates_name ON onboardingTemplates (name)"]);

  make("onboardingCases", [
    { name: "firstName", type: "text", required: true },
    { name: "lastName", type: "text", required: true },
    { name: "personalEmail", type: "text" },
    { name: "managerEmail", type: "text" },
    { name: "title", type: "text" },
    { name: "department", type: "text" },
    { name: "phone", type: "text" },
    { name: "startDate", type: "text" },
    { name: "templateId", type: "text" },
    // snapshot of the template + per-hire overrides; later template edits don't touch it
    { name: "plan", type: "json", maxSize: 2000000 },
    { name: "email", type: "text" },
    { name: "userId", type: "text" },
    // pending | creating | created | activating | active | failed | cancelled
    { name: "status", type: "text", required: true },
    { name: "createMode", type: "text" },
    { name: "activateMode", type: "text" },
    { name: "createAt", type: "date" },
    { name: "activateAt", type: "date" },
    { name: "steps", type: "json", maxSize: 2000000 },
    // ui | csv | api
    { name: "source", type: "text" },
    { name: "externalRef", type: "text" },
    { name: "createdBy", type: "text" },
    { name: "lockedAt", type: "date" },
    { name: "stallCount", type: "number" },
    { name: "lastError", type: "text" },
    { name: "startedAt", type: "date" },
    { name: "finishedAt", type: "date" },
  ], ["CREATE INDEX idx_onboardingCases_status ON onboardingCases (status)",
      "CREATE INDEX idx_onboardingCases_email ON onboardingCases (email)",
      "CREATE INDEX idx_onboardingCases_ref ON onboardingCases (externalRef)"]);

  make("onboardingLog", [
    { name: "caseId", type: "text", required: true },
    { name: "step", type: "text" },
    { name: "action", type: "text" },
    { name: "dryRun", type: "bool" },
    { name: "details", type: "json", maxSize: 200000 },
    { name: "actor", type: "text" },
    { name: "at", type: "date" },
  ], ["CREATE INDEX idx_onboardingLog_case ON onboardingLog (caseId)"]);

  make("onboardingApiTokens", [
    { name: "name", type: "text", required: true },
    // sha256 of the token; the token itself is shown once and never stored
    { name: "tokenHash", type: "text", required: true },
    { name: "createdBy", type: "text" },
    { name: "lastUsedAt", type: "date" },
    { name: "revoked", type: "bool" },
    // fixed one-minute window for the rate limit (60 requests a minute per token)
    { name: "windowStart", type: "number" },
    { name: "windowCount", type: "number" },
  ], ["CREATE UNIQUE INDEX idx_onboardingApiTokens_hash ON onboardingApiTokens (tokenHash)"]);

  const users = app.findCollectionByNameOrId("users");
  if (!users.fields.getByName("onboardingSettings")) {
    users.fields.add(new JSONField({ name: "onboardingSettings", maxSize: 50000 }));
    app.save(users);
  }
}, (app) => {
  ["onboardingApiTokens", "onboardingLog", "onboardingCases", "onboardingTemplates"].forEach((n) => {
    try { const c = app.findCollectionByNameOrId(n); if (c) app.delete(c); } catch (_) {}
  });
  try {
    const u = app.findCollectionByNameOrId("users");
    if (u.fields.getByName("onboardingSettings")) { u.fields.remove("onboardingSettings"); app.save(u); }
  } catch (_) {}
});
