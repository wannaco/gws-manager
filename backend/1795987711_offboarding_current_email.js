/// <reference path="../pb_data/types.d.ts" />
// Offboarding "Move the address" step: the account is renamed (e.g. former-jane@)
// and its old address goes to the successor or a group as an alias.
// `currentEmail` is the account's primary address after the rename; `userEmail`
// keeps the original address the admin knows the person by.
migrate((app) => {
  const c = app.findCollectionByNameOrId("offboardingCases");
  if (!c.fields.getByName("currentEmail")) {
    c.fields.add(new TextField({ name: "currentEmail" }));
    app.save(c);
  }
}, (app) => {
  try {
    const c = app.findCollectionByNameOrId("offboardingCases");
    if (c.fields.getByName("currentEmail")) { c.fields.remove("currentEmail"); app.save(c); }
  } catch (_) {}
});
