#!/usr/bin/env python3
"""End-to-end test for the Cloud Identity policy watch (docs/POLICY_WATCH_PLAN.md).

Read-only feature: one GET to cloudidentity.googleapis.com/v1/policies, a
normalised snapshot, and a field-level diff against the previous snapshot.
No policy is ever written -- the test asserts that too (the only calls the mock
sees on /v1/policies are GETs).

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_policies.py
"""
import json, os, sqlite3, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8094")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-policies-test-data")
os.environ.setdefault("MOCK_PORT", "9945")
import mock_google  # noqa: E402
import test_drive_exposure as t  # noqa: E402

check = t.check


def api(m, p, b=None, who="admin"):
    return t.api(m, p, b, who)


def policy(setting_type, value, ou=None, group=None, ptype="ADMIN", name=None):
    q = {}
    if group:
        q["group"] = group
    if ou:
        q["orgUnit"] = ou
    return {
        "name": name or ("policies/" + setting_type.replace("/", "_").replace(".", "_") + (ou or group or "")),
        "type": ptype,
        "policyQuery": q,
        "setting": {"type": setting_type, "value": value},
    }


def cfg(**kw):
    base = {"policies": [], "dir": {"orgunits": ["/", "/Sales"], "orgunit_ids": {"/": "root01", "/Sales": "ou02"}}}
    base.update(kw)
    t.mock_config(base)


def scan():
    return api("POST", "/gws/policies/scan", {})


def hooks():
    return t.http("GET", t.MOCK + "/__hooks")[1].get("hooks", [])


def policy_log_entries():
    return [x for x in t.mock_log() if x.get("path") == "/v1/policies"]


TWO_SV = policy("settings/security.two_step_verification_enrollment", {"allowEnrollment": "true"}, ou="root01")
GMAIL_FWD = policy("settings/gmail.auto_forwarding", {"enableAutoForwarding": "true"}, ou="ou02")
DRIVE = policy("settings/drive_and_docs.external_sharing", {"externalSharingMode": "ALLOWED_FOR_ALLOWLISTED_DOMAINS"}, ou="root01")
SYSTEM = policy("settings/security.two_step_verification_enforcement", {"enforcedFrom": "2026-01-01T00:00:00Z"},
                ou="root01", ptype="SYSTEM")


def main():
    mock_google.serve(t.MOCK_PORT)
    try:
        t.setup()

        # audit webhook target, so the policies.changed event can be observed
        db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
        db.execute("UPDATE users SET webhookUrl=? WHERE adminEmail=?", (t.MOCK + "/hook", t.ADMIN_EMAIL))
        db.commit()
        db.close()

        # ── 1. baseline: nothing exists yet ──────────────────────────────────
        st, r = api("GET", "/gws/policies")
        check("empty state returns no snapshot", st == 200 and r.get("snapshot") is None, r)

        cfg(policies=[TWO_SV, GMAIL_FWD, DRIVE], policies_page_size=2)

        st, r = scan()
        check("first scan is a baseline", st == 200 and r.get("baseline") is True, r)
        base_snap = r.get("snapshotId")
        check("paging: all three policies read", r.get("count") == 3, r)
        check("baseline reports no changes", r.get("changesCount") == 0, r)
        check("baseline fires no webhook", len(hooks()) == 0, hooks())

        st, r = api("GET", "/gws/policies")
        pols = r.get("policies") or []
        check("snapshot returned", st == 200 and r["snapshot"]["count"] == 3 and len(pols) == 3, r.get("snapshot"))
        keys = sorted(p["key"] for p in pols)
        check("keys are setting.type + scope",
              keys == ["settings/drive_and_docs.external_sharing|ou:root01",
                       "settings/gmail.auto_forwarding|ou:ou02",
                       "settings/security.two_step_verification_enrollment|ou:root01"], keys)
        by_key = {p["key"]: p for p in pols}
        check("OU id resolved to its path",
              by_key["settings/gmail.auto_forwarding|ou:ou02"]["scopeLabel"] == "Sub-OU: /Sales",
              by_key["settings/gmail.auto_forwarding|ou:ou02"]["scopeLabel"])
        check("the root org unit is named, not an id",
              by_key["settings/security.two_step_verification_enrollment|ou:root01"]["scopeLabel"] == "Root OU (/)",
              by_key["settings/security.two_step_verification_enrollment|ou:root01"]["scopeLabel"])

        # human-readable rows: a title and {label, value} pairs, not raw JSON
        enr = by_key["settings/security.two_step_verification_enrollment|ou:root01"]
        check("row has a human title", enr.get("title") == "2-Step Verification: enrollment", enr.get("title"))
        f0 = (enr.get("fields") or [{}])[0]
        check("field is labelled and its value is words",
              f0.get("label") == "Users can turn on 2-Step Verification" and f0.get("value") == "Yes", f0)

        # The org unit list must ask for the parent too, or the root OU is missing
        # from it (type=all returns only the units below the one you name).
        ou_calls = [x for x in t.mock_log() if str(x.get("path", "")).endswith("/orgunits")]
        check("org units requested with type=allIncludingParent",
              bool(ou_calls) and (ou_calls[-1].get("q") or {}).get("type") == "allIncludingParent",
              [c.get("q") for c in ou_calls][:2])

        # ── 2. same policies again: no diff ──────────────────────────────────
        st, r = scan()
        check("unchanged scan reports no changes", st == 200 and r.get("changesCount") == 0 and r.get("baseline") is False, r)
        check("unchanged scan fires no webhook", len(hooks()) == 0, hooks())

        # ── 3. a change (field flip), an add, a remove ───────────────────────
        two_sv_changed = policy("settings/security.two_step_verification_enrollment", {"allowEnrollment": "false"}, ou="root01")
        gmail_changed = policy("settings/gmail.auto_forwarding", {"enableAutoForwarding": "false"}, ou="ou02")
        added = policy("settings/gmail.imap_access", {"enableImapAccess": "false"}, ou="root01")
        cfg(policies=[two_sv_changed, gmail_changed, added])

        st, r = scan()
        check("scan after changes succeeded", st == 200, r)
        changed_snap = r.get("snapshotId")
        ch = r.get("changes") or []
        kinds = sorted((c["kind"], c["settingType"], c["field"]) for c in ch)
        check("four changes: 2 changed, 1 added, 1 removed", len(ch) == 4, kinds)
        check("changed rows carry field + before/after",
              ("changed", "settings/security.two_step_verification_enrollment", "allowEnrollment") in kinds
              and ("changed", "settings/gmail.auto_forwarding", "enableAutoForwarding") in kinds, kinds)
        check("added row", ("added", "settings/gmail.imap_access", "") in kinds, kinds)
        check("removed row", ("removed", "settings/drive_and_docs.external_sharing", "") in kinds, kinds)
        flipped = [c for c in ch if c["settingType"] == "settings/security.two_step_verification_enrollment"][0]
        check("before/after values", flipped["before"] == "true" and flipped["after"] == "false", flipped)
        check("change carries readable before/after",
              flipped.get("beforeText") == "Yes" and flipped.get("afterText") == "No"
              and flipped.get("title") == "2-Step Verification: enrollment"
              and flipped.get("fieldLabel") == "Users can turn on 2-Step Verification", flipped)

        # ── 4. the change is queryable and exported ──────────────────────────
        st, r = api("GET", "/gws/policies/changes?kind=changed")
        check("changes endpoint filters by kind", st == 200 and r.get("count") == 2, r.get("count"))
        st, r = api("GET", "/gws/policies/changes?settingType=settings/gmail.imap_access")
        check("changes endpoint filters by setting type", st == 200 and r.get("count") == 1, r.get("count"))

        st, body = t.http("GET", t.PB + "/gws/policies/export.csv", None, t.TOK["admin"], raw=True)
        lines = [x for x in body.lstrip("\ufeff").strip().splitlines() if x.strip()]
        check("csv export has the header and one row per policy", st == 200 and len(lines) == 4, (st, lines[:2]))
        check("csv carries the scope and the value",
              any("settings/gmail.imap_access" in x and "enableImapAccess" in x for x in lines), lines[:3])

        # ── 4b. any two snapshots can be compared ─────────────
        st, r = api("GET", "/gws/policies/snapshots")
        snaps = r.get("snapshots") or []
        check("snapshots are listed newest first",
              st == 200 and len(snaps) >= 2 and snaps[0]["id"] == changed_snap, snaps[:2])
        st, r = api("GET", "/gws/policies/diff?a=%s&b=%s" % (base_snap, changed_snap))
        check("diff between two snapshots returns the 4 changes",
              st == 200 and r.get("count") == 4, (st, r.get("count")))
        check("diff names the pair it compared",
              (r.get("from") or {}).get("id") == base_snap and (r.get("to") or {}).get("id") == changed_snap,
              (r.get("from"), r.get("to")))
        chg0 = [c for c in (r.get("changes") or []) if c["kind"] == "changed"][0]
        check("diff rows are readable", bool(chg0.get("title")) and bool(chg0.get("fieldLabel")), chg0)
        st, r = api("GET", "/gws/policies/diff?b=" + changed_snap)
        check("omitting a compares with the snapshot before b",
              st == 200 and bool((r.get("from") or {}).get("id")) and
              (r.get("from") or {}).get("id") == (r.get("to") or {}).get("prevId"), r.get("from"))
        st, r = api("GET", "/gws/policies/diff?a=doesnotexist&b=" + changed_snap)
        check("unknown snapshot -> 404", st == 404, st)

        # ── 5. the webhook fired on the change (and only on the change) ──────
        hk = hooks()
        check("audit webhook fired once for the change", len(hk) == 1, hk)
        sent = json.loads(hk[0]) if hk and isinstance(hk[0], str) else (hk[0] if hk else {})
        text = json.dumps(sent)
        check("webhook says a policy changed", "Cloud Identity Policy Changed" in text and "two_step_verification_enrollment" in text, text[:300])

        # ── 6. read-only: the mock only ever saw GETs on /v1/policies ────────
        verbs = sorted(set(x.get("m") for x in policy_log_entries()))
        check("only GET requests went to the policies API", verbs == ["GET"], verbs)
        check("policies API was called", len(policy_log_entries()) >= 1, len(policy_log_entries()))

        # ── 6b. the org-unit resource name (`orgUnits/<id>`) still resolves ──
        # The live API returns policyQuery.orgUnit as "orgUnits/03ph8a2z…" while
        # the Directory org-unit list keys on the bare id.
        cfg(policies=[policy("settings/gmail.pop_access", {"enablePopAccess": "true"}, ou="orgUnits/ou02")])
        st, r = scan()
        pop = [c for c in (r.get("changes") or []) if c.get("settingType") == "settings/gmail.pop_access"]
        check("orgUnits/ prefixed scope is labelled from the org unit list",
              st == 200 and len(pop) == 1 and pop[0]["scopeLabel"] == "Sub-OU: /Sales", r.get("changes"))
        check("the key keeps the raw scope id (no rename in the diff)",
              len(pop) == 1 and pop[0]["key"] == "settings/gmail.pop_access|ou:orgUnits/ou02", pop)
        st, r = api("GET", "/gws/policies")
        check("...and the stored row label too",
              st == 200 and r["policies"][0]["scopeLabel"] == "Sub-OU: /Sales", r["policies"][0].get("scopeLabel"))

        # ── 6c. a unit the list omits (the root) is looked up by id ───────
        cfg(policies=[policy("settings/gmail.pop_access", {"enablePopAccess": "true"}, ou="orgUnits/root01")],
            dir={"orgunits": ["/Sales"], "orgunit_ids": {"/Sales": "ou02"},
                 "orgunit_by_id": {"root01": "/"}})
        st, r = scan()
        st2, r2 = api("GET", "/gws/policies")
        check("a unit missing from the list is resolved with orgunits.get",
              st == 200 and st2 == 200 and r2["policies"][0]["scopeLabel"] == "Root OU (/)",
              (r2.get("ouNames"), r2["policies"][0].get("scopeLabel")))

        # ── 6d. group scopes and multi-clause (CEL) scopes get names too ──
        grp_policy = {"name": "policies/grp", "type": "ADMIN", "policyQuery": {"group": "grp01"},
                      "setting": {"type": "settings/gmail.pop_access", "value": {"enablePopAccess": "false"}}}
        cel_policy = {"name": "policies/cel", "type": "ADMIN",
                      "policyQuery": {"query": "entity.org_units.exists(org_unit, org_unit.org_unit_id == orgUnitId('ou02'))"},
                      "setting": {"type": "settings/gmail.pop_access", "value": {"enablePopAccess": "false"}}}
        cfg(policies=[grp_policy, cel_policy],
            dir={"orgunits": ["/"], "orgunit_ids": {"/": "root01"},
                 "orgunit_by_id": {"ou02": "/Sales"},
                 "groups": {"grp01": {"id": "grp01", "email": "contractors@example.com", "name": "Contractors", "members": []}}})
        st, r = scan()
        st2, r2 = api("GET", "/gws/policies")
        labels = sorted(x["scopeLabel"] for x in (r2.get("policies") or []))
        check("a group scope shows the group's email",
              st == 200 and st2 == 200 and "Group: contractors@example.com" in labels, labels)
        check("a query scope names the org units it mentions",
              "Sub-OU: /Sales" in labels and len(labels) == 2, labels)

        # ── 6e. the Directory API returns orgUnitId as 'id:<…>' ────────
        # (the list is the only place the name comes from; the ids must match)
        cfg(policies=[policy("settings/gmail.pop_access", {"enablePopAccess": "true"}, ou="orgUnits/0rootX")],
            dir={"orgunits": ["/"], "orgunit_ids": {"/": "id:0rootX"}})
        st, r = scan()
        st2, r2 = api("GET", "/gws/policies")
        check("'id:' prefixed orgUnitId in the list still matches the policy scope",
              st == 200 and st2 == 200 and r2["policies"][0]["scopeLabel"] == "Root OU (/)",
              (r2.get("ouNames"), r2["policies"][0].get("scopeLabel")))

        # ── 7. System policies are snapshotted, and an empty scope means all users ──
        cfg(policies=[policy("settings/security.password", {"allowedStrength": "STRONG"}, ptype="SYSTEM")])
        st, r = scan()
        pw = [c for c in (r.get("changes") or []) if c.get("settingType") == "settings/security.password"]
        check("policy with no scope is 'All users'", st == 200 and len(pw) == 1 and pw[0]["scopeKind"] == "customer", r.get("changes"))
        st, r = api("GET", "/gws/policies")
        check("system policy is labelled SYSTEM",
              r["policies"][0]["policyType"] == "SYSTEM", r["policies"][0])
        check("scope with no org unit is 'All users'",
              r["policies"][0]["scopeLabel"] == "All users", r["policies"][0].get("scopeLabel"))
        check("org unit names reported as available", (r.get("ouNames") or {}).get("ok") is True, r.get("ouNames"))

        # ── 8. a missing DWD scope is reported by name ───────────────────────
        cfg(policies=[TWO_SV], dwd_missing=["cloud-identity.policies"])
        st, r = scan()
        check("missing scope -> scope_not_authorised", st == 400 and r.get("error") == "scope_not_authorised", (st, r))
        check("missing scope names the scope",
              r.get("needsScope") == "https://www.googleapis.com/auth/cloud-identity.policies", r)
        cfg(policies=[TWO_SV])

        # ── 9. role guard ────────────────────────────────────────────────────
        st, r = api("GET", "/gws/policies", None, "help")
        check("helpdesk role is refused (403)", st == 403, (st, r))
        st, r = api("GET", "/gws/policies/snapshots", None, "help")
        check("helpdesk cannot list snapshots (403)", st == 403, st)
        st, r = api("GET", "/gws/policies/diff", None, "help")
        check("helpdesk cannot compare snapshots (403)", st == 403, st)
        st, r = api("POST", "/gws/policies/scan", {}, "help")
        check("helpdesk cannot scan (403)", st == 403, (st, r))
        st, r = t.http("GET", t.PB + "/gws/policies", None, None)
        check("anonymous is refused (401)", st == 401, st)
        st, r = t.http("GET", t.PB + "/api/collections/policySnapshots/records", None, t.TOK["admin"])
        check("collection is not readable through the REST API", st in (400, 403, 404), st)

        print("\n%d passed, %d failed" % (len(t.PASSES), len(t.FAILS)))
        if t.FAILS:
            print("FAILED: " + ", ".join(t.FAILS))
            sys.exit(1)
    finally:
        t.SERVER.stop()


if __name__ == "__main__":
    main()
