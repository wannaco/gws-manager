/// <reference path="../pb_data/types.d.ts" />
// Drive exposure Phase 3: a recurring scan. Reports only; never fixes anything.
// Superuser only like the rest of the Drive exposure data.
migrate((app) => {
  let c = null;
  try { c = app.findCollectionByNameOrId("driveScanSchedules"); } catch (_) {}
  if (c) return;
  c = new Collection({
    type: "base",
    name: "driveScanSchedules",
    fields: [
      { name: "enabled", type: "bool" },
      // daily | weekly | monthly (recurrence maths: nextRunAfter in lib/helpers.js)
      { name: "freq", type: "text" },
      { name: "time", type: "text" },
      { name: "weekdays", type: "json", maxSize: 200 },
      { name: "dayOfMonth", type: "number" },
      { name: "tzOffsetMinutes", type: "number" },
      { name: "includeMyDrive", type: "bool" },
      { name: "includeSharedDrives", type: "bool" },
      { name: "createdBy", type: "text" },
      { name: "nextRunAt", type: "date" },
      { name: "lastRunAt", type: "date" },
      // queued | done | failed | skipped | error
      { name: "lastStatus", type: "text" },
      { name: "lastError", type: "text" },
      { name: "lastScanId", type: "text" },
      { name: "lastNewlyExposed", type: "number" },
      { name: "runCount", type: "number" },
    ],
    listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
  });
  app.save(c);
}, (app) => {
  try { const c = app.findCollectionByNameOrId("driveScanSchedules"); if (c) app.delete(c); } catch (_) {}
});
