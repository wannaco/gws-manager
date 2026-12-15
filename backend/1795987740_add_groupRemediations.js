/// <reference path="../pb_data/types.d.ts" />
// Groups exposure Phase 2: remediation history (with what is needed to undo
// it) and the extra fields a bulk remediation job keeps on groupScans (kind =
// "remediate"). Superuser only, like the rest of the Groups exposure data.
// Mirrors 1795987702_add_driveRemediations.js.
migrate((app) => {
  let rem = null;
  try { rem = app.findCollectionByNameOrId("groupRemediations"); } catch (_) {}
  if (!rem) {
    rem = new Collection({
      type: "base",
      name: "groupRemediations",
      fields: [
        { name: "scanId", type: "text" },
        { name: "exposureId", type: "text" },
        { name: "groupEmail", type: "text" },
        { name: "groupName", type: "text" },
        // one batch = one inline request or one bulk job
        { name: "batchId", type: "text" },
        { name: "action", type: "text" },
        { name: "options", type: "json", maxSize: 20000 },
        { name: "dryRun", type: "bool" },
        // done | failed | skipped | undone | undo_failed
        { name: "status", type: "text" },
        // settings actions: { field: { from, to } } -- only the fields changed
        { name: "settingsChanged", type: "json", maxSize: 20000 },
        // membership actions: [{ email, role, op: "removed"|"added"|"role", prevRole }]
        // -- only changes Google accepted, so undo reverses exactly these
        { name: "membersChanged", type: "json", maxSize: 500000 },
        { name: "error", type: "text" },
        { name: "actor", type: "text" },
        { name: "createdAt", type: "date" },
        { name: "undoneAt", type: "date" },
      ],
      listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
      indexes: [
        "CREATE INDEX idx_groupRemediations_batch ON groupRemediations (batchId)",
        "CREATE INDEX idx_groupRemediations_scan ON groupRemediations (scanId)",
      ],
    });
    app.save(rem);
  }

  const scans = app.findCollectionByNameOrId("groupScans");
  const add = (f) => { if (!scans.fields.getByName(f.name)) scans.fields.add(f); };
  // "" (every Phase 1 record) or "scan" = a scan; "remediate" = a bulk job
  add(new TextField({ name: "kind" }));
  add(new JSONField({ name: "exposureIds", maxSize: 5000000 }));
  add(new TextField({ name: "action" }));
  add(new JSONField({ name: "options", maxSize: 20000 }));
  add(new BoolField({ name: "dryRun" }));
  add(new TextField({ name: "actor" }));
  add(new NumberField({ name: "targetsDone" }));
  app.save(scans);
}, (app) => {
  try { const c = app.findCollectionByNameOrId("groupRemediations"); if (c) app.delete(c); } catch (_) {}
  try {
    const s = app.findCollectionByNameOrId("groupScans");
    ["kind", "exposureIds", "action", "options", "dryRun", "actor", "targetsDone"].forEach((n) => { if (s.fields.getByName(n)) s.fields.remove(n); });
    app.save(s);
  } catch (_) {}
});
