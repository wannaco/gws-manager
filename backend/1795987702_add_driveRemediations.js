/// <reference path="../pb_data/types.d.ts" />
// Drive exposure Phase 2: remediation history (with what is needed to undo it)
// and the extra fields a bulk remediation job keeps on driveScans (kind =
// "remediate"). Superuser only, like the rest of the Drive exposure data.
migrate((app) => {
  let rem = null;
  try { rem = app.findCollectionByNameOrId("driveRemediations"); } catch (_) {}
  if (!rem) {
    rem = new Collection({
      type: "base",
      name: "driveRemediations",
      fields: [
        { name: "scanId", type: "text" },
        { name: "exposureId", type: "text" },
        { name: "fileId", type: "text" },
        { name: "fileName", type: "text" },
        // one batch = one inline request or one bulk job
        { name: "batchId", type: "text" },
        { name: "action", type: "text" },
        { name: "options", type: "json", maxSize: 20000 },
        { name: "actingAs", type: "text" },
        { name: "dryRun", type: "bool" },
        // done | failed | skipped | undone | undo_failed
        { name: "status", type: "text" },
        // full permission objects as they were BEFORE removal (for undo)
        { name: "permissionsRemoved", type: "json", maxSize: 200000 },
        // permissions created by the change (e.g. the domain-only link)
        { name: "permissionsAdded", type: "json", maxSize: 200000 },
        // [{ permissionId, reason }] e.g. inherited
        { name: "skipped", type: "json", maxSize: 200000 },
        { name: "error", type: "text" },
        { name: "actor", type: "text" },
        { name: "createdAt", type: "date" },
        { name: "undoneAt", type: "date" },
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: [
        "CREATE INDEX idx_driveRemediations_batch ON driveRemediations (batchId)",
        "CREATE INDEX idx_driveRemediations_scan ON driveRemediations (scanId)",
      ],
    });
    app.save(rem);
  }

  const scans = app.findCollectionByNameOrId("driveScans");
  const add = (f) => { if (!scans.fields.getByName(f.name)) scans.fields.add(f); };
  add(new JSONField({ name: "exposureIds", maxSize: 5000000 }));
  add(new TextField({ name: "action" }));
  add(new JSONField({ name: "options", maxSize: 20000 }));
  add(new BoolField({ name: "dryRun" }));
  add(new TextField({ name: "actor" }));
  app.save(scans);
}, (app) => {
  try { const c = app.findCollectionByNameOrId("driveRemediations"); if (c) app.delete(c); } catch (_) {}
  try {
    const s = app.findCollectionByNameOrId("driveScans");
    ["exposureIds", "action", "options", "dryRun", "actor"].forEach((n) => { if (s.fields.getByName(n)) s.fields.remove(n); });
    app.save(s);
  } catch (_) {}
});
