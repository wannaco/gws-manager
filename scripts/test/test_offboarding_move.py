#!/usr/bin/env python3
"""Offboarding: "Move the address" (rename with a prefix, give the old address to
the successor or a group as an alias), and recovery of cases deleted under the
old "delete, then add the alias" flow.

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_offboarding_move.py

Parts of the move are finished by the once-a-minute worker, so this takes a few
minutes.
"""
import json, os, sqlite3, sys, time, urllib.parse
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8092")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-offb-move-data")
os.environ.setdefault("MOCK_PORT", "9999")
import mock_google
import test_drive_exposure as t
import test_offboarding as o

check = t.check
EXTRA = ["amy", "ben", "cat", "dan", "eve", "fay", "gus", "hal"]


def dbq(sql, args=()):
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    cur = db.execute(sql, args); rows = cur.fetchall(); db.commit(); db.close()
    return rows


def set_dir(**kw):
    st = t.http("GET", t.MOCK + "/__state")[1]
    d = st["dir"]; d.update(kw)
    t.http("POST", t.MOCK + "/__config", dict(st, dir=d))


def view(cid):
    return t.api("GET", "/gws/offboarding/case?id=" + cid)[1]


def ready_case(user, target=None, prefix=None, cut=True):
    """Inventory done and access cut (or skipped): the point where the move may run."""
    st, c = o.new_case(user + "@example.com")
    assert st == 200, c
    cid = c["id"]
    o.step(cid, "inventory")
    if cut:
        o.post("/gws/offboarding/step", {"id": cid, "step": "cut_access", "skip": True})
    opts = {}
    if target: opts["target"] = target
    if prefix: opts["prefix"] = prefix
    if opts:
        st, r = o.post("/gws/offboarding/case/update", {"id": cid, "options": {"move": opts}})
        assert st == 200, r
    return cid


def pull_forward(cid, **patch):
    steps = json.loads(dbq("select steps from offboardingCases where id=?", (cid,))[0][0])
    steps["move_address"]["result"].update(patch)
    dbq("update offboardingCases set steps=? where id=?", (json.dumps(steps), cid))


def wait_move(cid, timeout=200):
    return t.wait_for(lambda: (lambda v: v if v["steps"]["move_address"]["status"] in ("done", "failed") else None)(view(cid)), timeout, 3)


def run():
    fx = o.fixture()
    for n in EXTRA:
        fx["dir"]["users"][n + "@example.com"] = o.U("u-" + n)
        fx["users"][n + "@example.com"] = {"files": []}
    t.mock_config(fx)

    print("\n[access]")
    p = "/gws/offboarding/recover-address"
    check("helpdesk 403 " + p, t.http("POST", t.PB + p, {}, t.TOK["help"])[0] == 403)
    check("anonymous 401 " + p, t.http("POST", t.PB + p, {}, None)[0] == 401)

    print("\n[settings] default prefix")
    st, s = t.api("GET", "/gws/offboarding/settings")
    check("default prefix is former-", st == 200 and s["renamePrefix"] == "former-", s)
    st, r = o.post("/gws/offboarding/settings", {"renamePrefix": "Bad Prefix!"})
    check("invalid prefix refused", st == 400, (st, r))

    print("\n[order] the move needs the inventory and cut access first")
    st, c = o.new_case("amy@example.com"); aid = c["id"]
    st, r = o.step(aid, "move_address", False)
    check("locked before the inventory", st == 409 and "inventory" in r["message"], (st, r))
    o.step(aid, "inventory")
    st, r = o.step(aid, "move_address", False)
    check("locked before access is cut", st == 409 and "Cut access" in r["message"], (st, r))
    st, r = o.step(aid, "suspend", False)
    check("suspend is locked until the address is moved or skipped", st == 409 and "Move the address" in r["message"], (st, r))

    print("\n[preview] nothing is written, problems are reported")
    jid = ready_case("jane", prefix="fe-")
    n0 = len(t.mock_log())
    st, r = o.step(jid, "move_address")
    plan = r["result"]["plan"]
    check("preview: jane@ -> fe-jane@, alias to the successor", st == 200 and plan["from"] == "jane@example.com" and plan["to"] == "fe-jane@example.com" and
          plan["target"] == "sam@example.com" and plan["targetKind"] == "user" and not plan["problems"], r)
    check("preview made no write call", not o.writes_since(n0), o.writes_since(n0))
    bid = ready_case("ben", target="nobody@example.com")
    st, r = o.step(bid, "move_address")
    check("unknown target is a problem", st == 200 and any("neither a user nor a group" in x for x in r["result"]["plan"]["problems"]), r)
    st, r = o.step(bid, "move_address", False)
    check("real run with a problem -> 400, step stays pending, nothing renamed", st == 400 and view(bid)["steps"]["move_address"]["status"] == "pending" and
          "ben@example.com" in o.dirstate()["users"], (st, r))
    set_dir(users=dict(o.dirstate()["users"], **{"fe-cat@example.com": o.U("u-clash")}))
    cid = ready_case("cat", prefix="fe-")
    st, r = o.step(cid, "move_address")
    check("renamed address already taken is a problem", any("already used" in x for x in r["result"]["plan"]["problems"]), r)
    did = ready_case("dan", target="jane@example.com")    # an alias of nobody yet: jane@ is a user
    st, r = o.step(did, "move_address")
    check("target may be another user", not r["result"]["plan"]["problems"], r)

    print("\n[move] jane@ -> fe-jane@, jane@ goes to sam@")
    n0 = len(t.mock_log())
    st, r = o.step(jid, "move_address", False)
    check("real run finishes inline when Google cooperates", st == 200 and r["case"]["steps"]["move_address"]["status"] == "done", (st, r))
    ds = o.dirstate()
    check("account renamed, same id", ds["users"].get("fe-jane@example.com", {}).get("id") == "u-jane" and "jane@example.com" not in ds["users"], list(ds["users"]))
    check("jane@ removed from the renamed account", "jane@example.com" not in (ds["users"]["fe-jane@example.com"].get("aliases") or []), ds["users"]["fe-jane@example.com"])
    check("jane@ is an alias on sam@", "jane@example.com" in (ds["users"]["sam@example.com"].get("aliases") or []), ds["users"]["sam@example.com"])
    order = [(x["m"], urllib.parse.unquote(x["path"].split("/directory/v1/")[-1])) for x in o.writes_since(n0)]
    check("rename, remove alias, add alias -- in that order", order == [("PUT", "users/u-jane"), ("DELETE", "users/u-jane/aliases/jane@example.com"),
                                                                       ("POST", "users/sam@example.com/aliases")], order)
    v = view(jid)
    check("case shows the current address", v["currentEmail"] == "fe-jane@example.com" and v["userEmail"] == "jane@example.com", v)
    st, s = t.api("GET", "/gws/offboarding/settings")
    check("the prefix used becomes the default", s["renamePrefix"] == "fe-", s)
    st, r = o.step(jid, "move_address", False)
    check("running it again is refused", st == 409 and "already been moved" in r["message"] and view(jid)["steps"]["move_address"]["status"] == "done", (st, r))

    print("\n[after the move] later steps act on the renamed account")
    o.post("/gws/offboarding/case/update", {"id": jid, "options": {"handover": {"autoReply": {"enabled": True}, "forwardTo": "sam@example.com", "delegateTo": "sam@example.com"}}})
    st, r = o.step(jid, "handover")
    check("handover preview: auto-reply and forwarding are not needed any more", st == 200 and [p["action"] for p in r["result"]["plan"]] == ["delegate"] and
          len(r["result"]["notNeeded"]) == 2, r["result"])
    n0 = len(t.mock_log())
    st, r = o.step(jid, "handover", False)
    w = o.writes_since(n0)
    check("delegation is set on the renamed mailbox", st == 200 and [urllib.parse.unquote(x["path"]) for x in w] == ["/gmail/v1/users/fe-jane@example.com/settings/delegates"], [x["path"] for x in w])
    st, r = o.step(jid, "groups")
    check("groups found under the new address", st == 200 and len(r["result"]["plan"]) >= 3, r["result"])
    for s2 in ("archive_mail", "transfer"):
        o.post("/gws/offboarding/step", {"id": jid, "step": s2, "skip": True})
    st, r = o.step(jid, "suspend", False)
    check("suspend acts on the renamed account", st == 200 and o.dirstate()["users"]["fe-jane@example.com"]["suspended"] is True, (st, r))
    st, r = o.post("/gws/offboarding/schedule-close", {"id": jid, "confirmEmail": "fe-jane@example.com",
                                                       "closeAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 86400))})
    check("deletion can be confirmed with the new address too, plain delete", st == 200 and r["case"]["closeAction"] == "delete", (st, r))

    print("\n[Google is slow] the old address appears on the renamed account late")
    set_dir(rename_alias_delay_gets=3)
    eid = ready_case("eve", target="sales@example.com")
    st, r = o.step(eid, "move_address", False)
    check("inline run waits for the alias to appear", st == 200 and r["case"]["steps"]["move_address"]["status"] == "running", r["case"]["steps"]["move_address"])
    pull_forward(eid, nextAt=0)
    ve = wait_move(eid)
    ds = o.dirstate()
    check("then removed from the renamed account and added to the group", ve and ve["steps"]["move_address"]["status"] == "done" and
          "eve@example.com" in (ds["groups"]["sales"].get("aliases") or []) and
          "eve@example.com" not in (ds["users"][ve["currentEmail"]].get("aliases") or []) and ve["currentEmail"] == "fe-eve@example.com", ve and ve["steps"]["move_address"])
    set_dir(rename_alias_delay_gets=0, rename_no_auto_alias=True)
    fid = ready_case("fay")
    o.step(fid, "move_address", False)
    pull_forward(fid, nextAt=0, phaseSince=0)          # pretend the 3 minutes have passed
    vf = wait_move(fid)
    check("alias never appears: carries on and adds it to the target", vf and vf["steps"]["move_address"]["status"] == "done" and
          "fay@example.com" in (o.dirstate()["users"]["sam@example.com"].get("aliases") or []), vf and vf["steps"]["move_address"])
    set_dir(rename_no_auto_alias=False)

    print("\n[transient failure] rename fails, is retried")
    set_dir(rename_fail=True)
    gid = ready_case("gus")
    st, r = o.step(gid, "move_address", False)
    mv = r["case"]["steps"]["move_address"]
    check("rename error -> running, waiting, says why", st == 200 and mv["status"] == "running" and "Waiting for Google" in mv["error"], mv)
    check("not renamed yet", "gus@example.com" in o.dirstate()["users"])
    set_dir(rename_fail=False)
    pull_forward(gid, nextAt=0)
    vg = wait_move(gid)
    check("retry renamed and moved the address", vg and vg["steps"]["move_address"]["status"] == "done" and "fe-gus@example.com" in o.dirstate()["users"], vg and vg["steps"]["move_address"])
    pull_forward(gid, startedAt=0)    # a give-up check: a finished move is not touched again
    check("finished move is left alone", view(gid)["steps"]["move_address"]["status"] == "done")

    print("\n[old finished case] suspended before this step existed: the move still runs")
    hid = ready_case("hal")
    for s2 in ("archive_mail", "transfer"):
        o.post("/gws/offboarding/step", {"id": hid, "step": s2, "skip": True})
    steps = json.loads(dbq("select steps from offboardingCases where id=?", (hid,))[0][0])
    steps["suspend"] = {"status": "done"}; steps["move_address"] = {"status": "pending"}
    dbq("update offboardingCases set steps=?, status='done' where id=?", (json.dumps(steps), hid))
    st, r = o.step(hid, "move_address", False)
    check("allowed on a finished case whose account still exists", st == 200 and r["case"]["steps"]["move_address"]["status"] == "done", (st, r))
    check("and the case is finished again", view(hid)["status"] in ("done", "in_progress"), view(hid)["status"])
    t.wait_for(lambda: view(hid)["status"] == "done" or None, 90, 3)
    check("worker puts it back to finished", view(hid)["status"] == "done", view(hid)["status"])

    print("\n[recovery] a case deleted under the old flow, waiting for the alias")
    st, c = o.new_case("lee@example.com"); lid = c["id"]
    o.step(lid, "inventory")
    for s2 in ("move_address", "archive_mail", "transfer"):
        o.post("/gws/offboarding/step", {"id": lid, "step": s2, "skip": True})
    o.step(lid, "suspend", False)
    st, r = o.post(p, {"id": lid})
    check("recovery refused for a case that is not stuck", st == 409, (st, r))
    steps = json.loads(dbq("select steps from offboardingCases where id=?", (lid,))[0][0])
    steps["close"] = {"status": "running", "result": {"deleted": True, "aliasPending": True, "attempts": 3, "aliasKind": "user"},
                      "error": "Alias not added yet (attempt 3 of 7): Entity already exists."}
    dbq("update offboardingCases set steps=?, status='waiting_close', closeAction='delete_and_alias', aliasTarget='sam@example.com' where id=?",
        (json.dumps(steps), lid))
    users = o.dirstate()["users"]; users["lee@example.com"]["deleted"] = True
    set_dir(users=users)
    check("while deleted, Google refuses lee@ as an alias (the stuck state)",
          t.http("POST", t.MOCK + "/admin/directory/v1/users/sam@example.com/aliases", {"alias": "lee@example.com"},
                 "admin@example.com|https://www.googleapis.com/auth/admin.directory.user")[0] == 409)
    st, r = o.post(p, {"id": lid, "prefix": "Bad Prefix"})
    check("recovery with an invalid prefix -> 400, nothing restored", st == 400 and o.dirstate()["users"]["lee@example.com"]["deleted"] is True, (st, r))
    set_dir(undelete_fail=True)
    st, r = o.post(p, {"id": lid, "prefix": "fe-"})
    check("Google refuses the restore -> 502 with the reason", st == 502 and "20 days" in r["message"], (st, r))
    set_dir(undelete_fail=False)
    n0 = len(t.mock_log())
    st, r = o.post(p, {"id": lid, "prefix": "fe-"})
    check("recovery accepted", st == 200, (st, r))
    vr = t.wait_for(lambda: (lambda v: v if v["steps"]["close"]["status"] == "done" else None)(view(lid)), 200, 4)
    ds = o.dirstate()
    order = [(x["m"], urllib.parse.unquote(x["path"].split("/directory/v1/")[-1])) for x in o.writes_since(n0)]
    check("restored, suspended, renamed, alias moved, deleted again -- in that order",
          order[:6] == [("POST", "users/u-lee/undelete"), ("PUT", "users/u-lee"), ("PUT", "users/u-lee"),
                        ("DELETE", "users/u-lee/aliases/lee@example.com"), ("POST", "users/sam@example.com/aliases"), ("DELETE", "users/u-lee")], order)
    check("lee@ now delivers to sam@, renamed account deleted, case done",
          bool(vr) and "lee@example.com" in (ds["users"]["sam@example.com"].get("aliases") or []) and
          ds["users"].get("fe-lee@example.com", {}).get("deleted") is True and vr["status"] == "done", vr and vr["steps"])
    st, lg = t.api("GET", "/gws/offboarding/log?id=" + lid)
    acts = [x["action"] for x in lg["log"]]
    check("recovery logged", all(a in acts for a in ("restore", "moveStart", "rename", "addAlias", "close")), acts)


def main():
    mock_google.serve(t.MOCK_PORT)
    try:
        t.setup()
        run()
    finally:
        t.SERVER.stop()
    print("\n%d passed, %d failed" % (len(t.PASSES), len(t.FAILS)))
    for f in t.FAILS:
        print("  FAILED: " + f)
    sys.exit(1 if t.FAILS else 0)


if __name__ == "__main__":
    main()
