#!/usr/bin/env python3
"""End-to-end test for Groups exposure Phase 2: remediation, preview, undo
(docs/GROUPS_EXPOSURE_PLAN.md). Reuses the Phase 1 harness in
test_groups_exposure.py: the REAL PocketBase against the local stand-in for
Google (mock_google.py), in a throwaway data dir.

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_groups_remediation.py [scenario ...]

Scenarios: main owner bulk dwd   (default: all). `bulk` waits for cron ticks
(a couple of minutes).
"""
import os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mock_google  # noqa: E402
import test_groups_exposure as T  # noqa: E402

check, api, http, PB, MOCK = T.check, T.api, T.http, T.PB, T.MOCK
M, G = T.M, T.G
SETTINGS_SCOPE = "https://www.googleapis.com/auth/apps.groups.settings"
MEMBER_SCOPE = "https://www.googleapis.com/auth/admin.directory.group.member"


def reset():
    T.reset_scans()
    su = T.TOK["su"]
    st, r = http("GET", PB + "/api/collections/groupRemediations/records?perPage=500", None, su)
    for rec in r.get("items", []):
        http("DELETE", PB + "/api/collections/groupRemediations/records/" + rec["id"], None, su)


def mock_groups():
    return http("GET", MOCK + "/__state")[1]["dir"]["groups"]


def settings_of(gid):
    return mock_groups()[gid].get("settings", {})


def members_of(gid):
    return {m["email"]: m["role"] for m in mock_groups()[gid]["members"]}


def writes(since=0):
    return [l for l in T.mock_log()[since:] if l["m"] in ("PATCH", "POST", "DELETE") and l["path"] != "/token"]


def scan(fixture):
    T.mock_config(fixture)
    st, r = api("POST", "/gws/groups/scan/start", {})
    assert st == 200, r
    s = T.wait_scan(r["scanId"], ("done", "failed", "cancelled"), 240)
    assert s and s["status"] == "done", s
    return r["scanId"]


def row(sid, email):
    st, r = api("GET", "/gws/groups/exposure/groups?scanId=%s&perPage=200&q=%s" % (sid, email))
    return next(g for g in r["groups"] if g["groupEmail"] == email)


def fix(ids, action, options=None, dry=None, **extra):
    body = {"exposureIds": ids if isinstance(ids, list) else [ids], "action": action, "options": options or {}}
    if dry is not None:
        body["dryRun"] = dry
    body.update(extra)
    return api("POST", "/gws/groups/remediate", body)


def undo(ids):
    return api("POST", "/gws/groups/remediations/undo", {"ids": ids})


def fixture():
    groups = {
        "g-shadow": G("g-shadow", "shadow-group@example.com", "Shadow Group",
                      [M("alice@example.com", "OWNER"), M("x@gmail.com")],
                      {"whoCanJoin": "ANYONE_CAN_JOIN", "includeInGlobalAddressList": "false"}),
        "g-public": G("g-public", "public-content@example.com", "Public Content",
                      [M("alice@example.com", "OWNER")], {"whoCanViewGroup": "ANYONE_CAN_VIEW"}),
        "g-ext": G("g-ext", "ext-present@example.com", "External Present",
                   [M("bob@example.com", "OWNER"), M("p1@partner.org"), M("p2@partner.org", "MANAGER")]),
        "g-orphan": G("g-orphan", "orphaned@example.com", "Orphaned",
                      [M("alice@example.com"), M("bob@example.com")]),
        "g-orphan2": G("g-orphan2", "orphaned2@example.com", "Orphaned 2", [M("bob@example.com")]),
        "g-allowed": G("g-allowed", "ext-allowed@example.com", "External Allowed",
                       [M("bob@example.com", "OWNER")], {"allowExternalMembers": "true"}),
    }
    return {"admin": T.ADMIN_EMAIL, "dir": {"groups": groups, "users": {}}}


# ── scenarios ────────────────────────────────────────────────────────────────
ROUTES = [("POST", "/gws/groups/remediate", {"action": "show_in_gal", "exposureIds": ["x"]}),
          ("GET", "/gws/groups/remediations", None),
          ("POST", "/gws/groups/remediations/undo", {"ids": ["x"]})]


def scenario_access():
    print("\n[access] Phase 2 routes + groupRemediations REST")
    for m, p, b in ROUTES:
        check("helpdesk 403  %s %s" % (m, p), http(m, PB + p, b, T.TOK["help"])[0] == 403)
        check("anonymous 401 %s %s" % (m, p), http(m, PB + p, b, None)[0] == 401)
        check("admin reachable %s %s" % (m, p), http(m, PB + p, b, T.TOK["admin"])[0] not in (401, 403))
    for who in ("help", "admin"):
        st, _ = http("GET", PB + "/api/collections/groupRemediations/records", None, T.TOK[who])
        check("groupRemediations REST blocked for %s" % who, st in (403, 404), st)


def scenario_main():
    print("\n[main] settings + member fixes, preview, undo, validation")
    reset()
    sid = scan(fixture())
    sh = row(sid, "shadow-group@example.com")
    check("shadow group flagged", sh["isShadowGroup"] and "public_joinable" in sh["classes"], sh)

    # validation
    st, r = fix(sh["id"], "restrict_join", {"value": "ANYONE_CAN_JOIN"}, dry=False)
    check("rejects the risky value as a target", st == 400, (st, r))
    st, r = fix(sh["id"], "make_public")
    check("rejects unknown action", st == 400, (st, r))
    st, r = fix(sh["id"], "assign_owner", {"email": "eve@gmail.com"}, dry=False)
    check("rejects an external new owner", st == 400, (st, r))
    st, r = fix(sh["id"], "remove_external_members", {"emails": ["alice@example.com"]}, dry=False)
    check("rejects removing an internal member", st == 400, (st, r))

    # preview is the default and writes nothing
    n0 = len(T.mock_log())
    st, r = fix(sh["id"], "restrict_join")
    res = r["results"][0]
    check("no dryRun field -> preview", st == 200 and r["dryRun"] is True, r)
    check("preview shows the change", res["status"] == "done" and
          res["settingsChanged"] == {"whoCanJoin": {"from": "ANYONE_CAN_JOIN", "to": "INVITED_CAN_JOIN"}}, res)
    check("preview wrote nothing to Google", writes(n0) == [], writes(n0))
    check("preview left the row alone", "public_joinable" in row(sid, "shadow-group@example.com")["classes"])

    # apply: one PATCH, only that field
    n0 = len(T.mock_log())
    st, r = fix(sh["id"], "restrict_join", dry=False)
    join_id = r["results"][0]["id"]
    w = writes(n0)
    check("apply -> exactly one write", len(w) == 1, w)
    check("apply -> PATCH with only whoCanJoin", w and w[0]["m"] == "PATCH" and w[0]["body"] == {"whoCanJoin": "INVITED_CAN_JOIN"}, w)
    check("apply -> uses the Groups Settings scope", w and w[0]["scope"] == SETTINGS_SCOPE, w)
    s = settings_of("g-shadow")
    check("Google now has INVITED_CAN_JOIN, GAL setting untouched",
          s.get("whoCanJoin") == "INVITED_CAN_JOIN" and s.get("includeInGlobalAddressList") == "false", s)
    r1 = row(sid, "shadow-group@example.com")
    check("row: no longer public_joinable, still shadow (external member left)",
          "public_joinable" not in r1["classes"] and r1["isShadowGroup"] and not r1["remediated"], r1)

    # same fix again: nothing left to do
    n0 = len(T.mock_log())
    st, r = fix(sh["id"], "restrict_join", dry=False)
    check("second apply skipped, no write", r["results"][0]["status"] == "skipped" and writes(n0) == [], r)

    # remove external members
    st, r = fix(sh["id"], "remove_external_members")
    check("preview lists x@gmail.com", [m["email"] for m in r["results"][0]["membersChanged"]] == ["x@gmail.com"], r)
    n0 = len(T.mock_log())
    st, r = fix(sh["id"], "remove_external_members", dry=False)
    rem_id = r["results"][0]["id"]
    w = writes(n0)
    check("one DELETE with the member scope", len(w) == 1 and w[0]["m"] == "DELETE" and w[0]["scope"] == MEMBER_SCOPE, w)
    check("member gone at Google", "x@gmail.com" not in members_of("g-shadow"), members_of("g-shadow"))
    r2 = row(sid, "shadow-group@example.com")
    check("row fixed: not shadow, no externals, remediated", not r2["isShadowGroup"] and not r2["hasExternalMembers"]
          and r2["remediated"] and r2["memberCount"] == 1, r2)
    sm = api("GET", "/gws/groups/exposure/summary?scanId=" + sid)[1]
    check("summary shadow count drops to 0", sm["shadowGroups"] == 0, sm)

    # pick specific members on one group
    ex = row(sid, "ext-present@example.com")
    st, r = fix(ex["id"], "remove_external_members", {"emails": ["p2@partner.org"]}, dry=False)
    mem = members_of("g-ext")
    check("only the chosen external removed", "p2@partner.org" not in mem and "p1@partner.org" in mem, mem)
    ext_id = r["results"][0]["id"]
    st, r = api("POST", "/gws/groups/remediate", {"exposureIds": [ex["id"], sh["id"]], "action": "remove_external_members",
                                                   "options": {"emails": ["p1@partner.org"]}})
    check("chosen members only allowed for one group", st == 400, (st, r))

    # history
    st, h = api("GET", "/gws/groups/remediations?hideDryRun=1&perPage=100")
    acts = [x["action"] for x in h["remediations"]]
    check("history hides previews", all(not x["dryRun"] for x in h["remediations"]), h)
    check("history has the applied fixes", acts.count("restrict_join") == 2 and acts.count("remove_external_members") == 2, acts)
    j = next(x for x in h["remediations"] if x["id"] == join_id)
    check("applied fix can be undone", j["canUndo"], j)
    sk = next(x for x in h["remediations"] if x["status"] == "skipped")
    check("skipped fix cannot be undone", not sk["canUndo"], sk)

    # undo, newest first
    st, r = undo([rem_id])
    check("undo member removal", st == 200 and r["undone"] == 1, r)
    check("member back with its role", members_of("g-shadow").get("x@gmail.com") == "MEMBER", members_of("g-shadow"))
    r3 = row(sid, "shadow-group@example.com")
    check("row is shadow again after undo", r3["isShadowGroup"] and r3["hasExternalMembers"] and not r3["remediated"], r3)
    st, r = undo([join_id])
    check("undo settings change", r["undone"] == 1 and settings_of("g-shadow").get("whoCanJoin") == "ANYONE_CAN_JOIN",
          (r, settings_of("g-shadow")))
    check("row public_joinable again", "public_joinable" in row(sid, "shadow-group@example.com")["classes"])
    st, r = undo([join_id])
    check("undo twice is a no-op", r["results"][0]["status"] == "undone" and r["results"][0].get("note") == "already undone", r)
    st, r = undo([ext_id])
    check("undo restores a MANAGER with its role", members_of("g-ext").get("p2@partner.org") == "MANAGER", members_of("g-ext"))

    # other settings actions
    pc = row(sid, "public-content@example.com")
    fix(pc["id"], "restrict_view", {"value": "ALL_IN_DOMAIN_CAN_VIEW"}, dry=False)
    check("restrict_view with a chosen value", settings_of("g-public").get("whoCanViewGroup") == "ALL_IN_DOMAIN_CAN_VIEW")
    check("public content row remediated", row(sid, "public-content@example.com")["remediated"])
    al = row(sid, "ext-allowed@example.com")
    fix(al["id"], "block_external_members", dry=False)
    check("block external members -> allowExternalMembers false",
          settings_of("g-allowed").get("allowExternalMembers") == "false" and row(sid, "ext-allowed@example.com")["remediated"])

    # Google refuses a settings change
    fx = http("GET", MOCK + "/__state")[1]
    fx["settings_patch_fail"] = "shadow-group@example.com"
    T.mock_config(fx)
    st, r = fix(sh["id"], "restrict_join", dry=False)
    check("Google 400 -> that group failed, request still 200",
          st == 200 and r["results"][0]["status"] == "failed", r)
    check("refused fix leaves the row flagged", "public_joinable" in row(sid, "shadow-group@example.com")["classes"])
    f = r["results"][0]
    st, h = api("GET", "/gws/groups/remediations?hideDryRun=1&perPage=100")
    fr = next((x for x in h["remediations"] if x["id"] == f.get("id")), None)
    check("refused fix is in History as failed, with no undo", fr and fr["status"] == "failed" and not fr["canUndo"]
          and "refused" in fr["error"], fr)


def scenario_owner():
    print("\n[owner] assign an owner to a group with none")
    reset()
    sid = scan(fixture())
    o = row(sid, "orphaned@example.com")
    check("orphan flagged", o["orphaned"], o)
    st, r = fix(o["id"], "assign_owner", {"email": "Alice@Example.com"})
    check("preview: existing member promoted", r["results"][0]["membersChanged"] ==
          [{"email": "alice@example.com", "role": "OWNER", "op": "role", "prevRole": "MEMBER"}], r)
    n0 = len(T.mock_log())
    st, r = fix(o["id"], "assign_owner", {"email": "alice@example.com"}, dry=False)
    promote = r["results"][0]["id"]
    w = writes(n0)
    check("PATCH role, not a second membership", len(w) == 1 and w[0]["m"] == "PATCH" and w[0]["body"] == {"role": "OWNER"}, w)
    check("alice is OWNER at Google", members_of("g-orphan")["alice@example.com"] == "OWNER")
    o1 = row(sid, "orphaned@example.com")
    check("row: owner listed, not orphaned, remediated", o1["owners"] == ["alice@example.com"] and not o1["orphaned"]
          and o1["remediated"], o1)
    st, r = fix(o["id"], "assign_owner", {"email": "alice@example.com"}, dry=False)
    check("already an owner -> skipped", r["results"][0]["status"] == "skipped", r)
    undo([promote])
    check("undo demotes back to MEMBER", members_of("g-orphan")["alice@example.com"] == "MEMBER", members_of("g-orphan"))
    check("row orphaned again", row(sid, "orphaned@example.com")["orphaned"])

    o2 = row(sid, "orphaned2@example.com")
    st, r = fix(o2["id"], "assign_owner", {"email": "carol@example.com"}, dry=False)
    added = r["results"][0]["id"]
    check("non-member added as OWNER", members_of("g-orphan2").get("carol@example.com") == "OWNER", members_of("g-orphan2"))
    check("memberCount +1", row(sid, "orphaned2@example.com")["memberCount"] == 2)
    undo([added])
    check("undo removes the added owner", "carol@example.com" not in members_of("g-orphan2"), members_of("g-orphan2"))
    r2 = row(sid, "orphaned2@example.com")
    check("row orphaned again, memberCount back", r2["orphaned"] and r2["memberCount"] == 1, r2)


def scenario_bulk():
    print("\n[bulk] >25 groups by filter -> background job, then undo the batch")
    reset()
    groups = {"p%d" % i: G("p%d" % i, "post%02d@example.com" % i, "post-%d" % i,
                           [M("admin@example.com", "OWNER")], {"whoCanPostMessage": "ANYONE_CAN_POST"}) for i in range(30)}
    sid = scan({"admin": T.ADMIN_EMAIL, "dir": {"groups": groups, "users": {}}})
    flt = {"scanId": sid, "class": "public_postable"}
    st, r = api("POST", "/gws/groups/remediate", {"filter": flt, "action": "restrict_post"})
    check("preview of 30 samples the first 25", st == 200 and r["sampled"] and r["previewed"] == 25 and r["groups"] == 30, r)
    st, r = api("POST", "/gws/groups/remediate", {"filter": flt, "action": "restrict_post", "dryRun": False})
    check("apply without confirmCount refused", st == 400 and r.get("error") == "confirm_required" and r.get("count") == 30, r)
    st, r = api("POST", "/gws/groups/remediate", {"filter": flt, "action": "restrict_post", "dryRun": False, "confirmCount": 30})
    check("apply with confirmCount -> job", st == 200 and r.get("job"), r)
    job = r["jobId"]
    st, r2 = api("POST", "/gws/groups/remediate", {"filter": flt, "action": "restrict_post", "dryRun": False, "confirmCount": 30})
    check("second job refused while one runs", st == 409, (st, r2))
    st, sc = api("GET", "/gws/groups/scans")
    check("job not listed as a scan", all(x["id"] != job for x in sc["scans"]), sc)
    st, r3 = api("GET", "/gws/groups/exposure/summary")
    check("report still points at the scan", r3["scanId"] == sid, r3)

    def done():
        s = api("GET", "/gws/groups/scan/status?id=" + job)[1]
        return s if s["status"] in ("done", "failed") else None
    s = T.wait_for(done, 200, 2)
    check("job finished", bool(s) and s["status"] == "done" and s["kind"] == "remediate" and s["done"] == 30, s)
    vals = [g.get("settings", {}).get("whoCanPostMessage") for g in mock_groups().values()]
    check("all 30 groups restricted at Google", vals.count("ALL_MEMBERS_CAN_POST") == 30, vals)
    st, r4 = api("GET", "/gws/groups/exposure/groups?scanId=%s&perPage=200" % sid)
    check("all 30 rows remediated", all(g["remediated"] for g in r4["groups"]) and r4["total"] == 30, r4["total"])

    undone, left = 0, 1
    while left:
        st, u = api("POST", "/gws/groups/remediations/undo", {"batchId": job})
        undone += u["undone"]; left = u["remaining"]
        if not u["results"]:
            break
    check("undo whole batch in pages of 50", undone == 30, undone)
    vals = [g.get("settings", {}).get("whoCanPostMessage") for g in mock_groups().values()]
    check("all 30 back to ANYONE_CAN_POST", vals.count("ANYONE_CAN_POST") == 30, vals)
    st, r = api("POST", "/gws/groups/scan/start", {})
    check("a new scan can start after the job", st == 200, (st, r))
    T.wait_scan(r["scanId"], ("done", "failed", "cancelled"), 240)


def scenario_dwd():
    print("\n[dwd] membership scope not delegated")
    reset()
    fx = fixture()
    sid = scan(fx)
    fx = http("GET", MOCK + "/__state")[1]
    fx["dwd_missing"] = ["admin.directory.group.member"]
    T.mock_config(fx)
    ex = row(sid, "ext-present@example.com")
    st, r = fix(ex["id"], "remove_external_members", dry=False)
    check("member fix -> 400 scope_not_authorised", st == 400 and r.get("error") == "scope_not_authorised", (st, r))
    check("names the member scope", r.get("needsScope") == MEMBER_SCOPE, r)
    check("nothing removed", len(members_of("g-ext")) == 3, members_of("g-ext"))
    sh = row(sid, "shadow-group@example.com")
    st, r = fix(sh["id"], "restrict_join", dry=False)
    check("settings fix still works without the member scope", st == 200 and r["results"][0]["status"] == "done", r)


SCENARIOS = {"main": scenario_main, "owner": scenario_owner, "bulk": scenario_bulk, "dwd": scenario_dwd}

if __name__ == "__main__":
    want = sys.argv[1:] or list(SCENARIOS)
    mock_google.serve(T.MOCK_PORT)
    try:
        T.setup()
        scenario_access()
        for name in want:
            SCENARIOS[name]()
    finally:
        T.SERVER.stop()
    print("\n%d passed, %d failed" % (len(T.PASSES), len(T.FAILS)))
    for f in T.FAILS:
        print("  FAILED: " + f)
    sys.exit(1 if T.FAILS else 0)
