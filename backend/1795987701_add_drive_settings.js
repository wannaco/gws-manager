/// <reference path="../pb_data/types.d.ts" />
// Drive exposure settings live on the same `users` config record as the other
// per-install settings (domain, adminEmail, webhookUrl ...).
migrate((app) => {
  const coll = app.findCollectionByNameOrId("users");
  if (!coll) return;
  if (!coll.fields.getByName("driveInternalDomains")) {
    coll.fields.add(new JSONField({ name: "driveInternalDomains", maxSize: 100000 }));
  }
  if (!coll.fields.getByName("driveScanRetention")) {
    coll.fields.add(new NumberField({ name: "driveScanRetention" }));
  }
  app.save(coll);
}, (app) => {
  const coll = app.findCollectionByNameOrId("users");
  if (!coll) return;
  ["driveInternalDomains", "driveScanRetention"].forEach((n) => {
    if (coll.fields.getByName(n)) coll.fields.remove(n);
  });
  app.save(coll);
});
