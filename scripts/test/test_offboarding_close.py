#!/usr/bin/env python3
"""Offboarding Phase 3: scheduled close (deletion + alias).

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_offboarding_close.py

The worker is a once-a-minute cron, so a due deletion happens within a minute or two.
"""
import json, os, sqlite3, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8093")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-offb-close-data")
os.environ.setdefault("MOCK_PORT", "9999")
import mock_google
import test_drive_exposure as t
import test_offboarding as o

check = t.check
PAST = "2020-01-01 00:00:00.000Z"


def db_exec(sql, args=()):
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    db.execute(sql, args); db.commit(); db.close()


def suspended_case(user, **extra):
    """A case taken to 'suspended' the quickest legal way."""
    st, c = o.new_case(user, "sam@example.com", archive="archive@example.com")
    assert st == 200, c
    cid = c["id"]
    o.step(cid, "inventory")
    for s in ("archive_mail", "transfer"):
        r = o.post("/gws/offboarding/step", {"id": cid, "step": s, "skip": True})
        assert r[0] == 200, r
    st, r = o.step(cid, "suspend", False)
    assert st == 200 and r["case"]["status"] == "done", (st, r)
    return cid


def schedule(cid, **kw):
    b = {"id": cid, "confirmEmail": kw.pop("confirm", None), "closeAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 86400 * 30))}
    b.update(kw)
    return o.post("/gws/offboarding/schedule-close", b)


def view(cid):
    return t.api("GET", "/gws/offboarding/case?id=" + cid)[1]


def run():
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    db.execute("UPDATE users SET webhookUrl=? WHERE email=?", (t.MOCK + "/hook", t.ADMIN_EMAIL)); db.commit(); db.close()
    t.mock_config(o.fixture())

    print("\n[access]")
    for m, p, b in [("POST", "/gws/offboarding/schedule-close", {}), ("POST", "/gws/offboarding/cancel-close", {})]:
        check("helpdesk 403 %s" % p, t.http(m, t.PB + p, b, t.TOK["help"])[0] == 403)
        check("anonymous 401 %s" % p, t.http(m, t.PB + p, b, None)[0] == 401)
        check("admin reachable %s" % p, t.http(m, t.PB + p, b, t.TOK["admin"])[0] not in (401, 403))

    print("\n[validation] (12)")
    st, c = o.new_case("lee@example.com"); lid = c["id"]
    st, r = schedule(lid, confirm="lee@example.com")
    check("refused until the account is suspended", st == 409 and "Suspend" in r["message"], (st, r))
    jid = suspended_case("jane@example.com")
    st, r = schedule(jid, confirm="someone@else.com")
    check("wrong confirmation -> 400", st == 400 and r["error"] == "confirmation_mismatch", (st, r))
    st, r = schedule(jid)
    check("missing confirmation -> 400", st == 400, (st, r))
    st, r = schedule(jid, confirm="jane@example.com", closeAt="2020-01-01T00:00:00Z")
    check("a date in the past -> 400", st == 400, (st, r))
    st, r = schedule(jid, confirm="jane@example.com", closeAction="burn_it")
    check("unknown action -> 400", st == 400, (st, r))
    st, r = schedule(jid, confirm="jane@example.com", aliasTarget="nobody@example.com")
    check("alias target that is neither a user nor a group -> 400", st == 400, (st, r))
    st, r = schedule(jid, confirm="JANE@example.com")
    check("typed confirmation is case-insensitive; case goes to waiting_close", st == 200 and r["case"]["status"] == "waiting_close" and
          r["case"]["steps"]["close"]["status"] == "scheduled" and r["case"]["aliasTarget"] == "sam@example.com", (st, r))
    check("nothing deleted at scheduling time", o.dirstate()["users"]["jane@example.com"].get("deleted") is None)

    print("\n[cancel] (12)")
    st, r = o.post("/gws/offboarding/cancel-close", {"id": jid})
    check("cancel returns the case to done, step pending", st == 200 and r["case"]["status"] == "done" and r["case"]["steps"]["close"]["status"] == "pending", (st, r))
    st, r = o.post("/gws/offboarding/cancel-close", {"id": jid})
    check("cancelling again -> 409", st == 409, (st, r))
    db_exec("UPDATE offboardingCases SET closeAt=? WHERE id=?", (PAST, jid))

    print("\n[schedule four cases and make them due]")
    kid = suspended_case("kate@example.com")
    st, rk = schedule(kid, confirm="kate@example.com", aliasTarget="sales@example.com")        # a GROUP alias target
    check("group alias target accepted", st == 200 and rk["case"]["aliasTarget"] == "sales@example.com", (st, rk))
    o.step(lid, "inventory")
    for s in ("archive_mail", "transfer"):
        o.post("/gws/offboarding/step", {"id": lid, "step": s, "skip": True})
    o.step(lid, "suspend", False)
    st, rl = schedule(lid, confirm="lee@example.com", closeAction="delete_only")
    check("delete_only scheduled", st == 200 and rl["case"]["closeAction"] == "delete_only", (st, rl))
    # make Jane's first case (cancelled close) schedulable again, with a failing alias
    d = o.dirstate(); d["alias_fail_count"] = 1
    t.http("POST", t.MOCK + "/__config", dict(t.http("GET", t.MOCK + "/__state")[1], dir=d))
    st, rj = schedule(jid, confirm="jane@example.com")
    check("re-scheduled after a cancel", st == 200, (st, rj))
    db_exec("UPDATE offboardingCases SET closeAt=? WHERE id IN (?,?,?)", (PAST, jid, kid, lid))

    print("\n[worker] due deletions run (12)")
    done = t.wait_for(lambda: (lambda v: v if v["steps"]["close"]["status"] in ("done", "failed", "running") else None)(view(kid)), 200, 4)
    check("Kate's account deleted", o.dirstate()["users"]["kate@example.com"].get("deleted") is True, o.dirstate()["users"]["kate@example.com"].get("deleted"))
    check("group alias added to the group", "kate@example.com" in (o.dirstate()["groups"]["sales"].get("aliases") or []), o.dirstate()["groups"]["sales"])
    vk = t.wait_for(lambda: (lambda v: v if v["status"] == "done" and v["steps"]["close"]["status"] == "done" else None)(view(kid)), 120, 4)
    check("Kate's case finished", bool(vk), view(kid)["steps"]["close"])
    vl = t.wait_for(lambda: (lambda v: v if v["steps"]["close"]["status"] == "done" else None)(view(lid)), 120, 4)
    check("delete_only deleted Lee and added no alias", bool(vl) and o.dirstate()["users"]["lee@example.com"].get("deleted") is True and
          not o.dirstate()["users"]["sam@example.com"].get("aliases"), view(lid)["steps"]["close"])
    check("Jane deleted even though her alias failed first", o.dirstate()["users"]["jane@example.com"].get("deleted") is True)
    vj = view(jid)
    check("alias failure: case still waiting, step running with the reason", vj["status"] == "waiting_close" and vj["steps"]["close"]["status"] == "running" and
          "Alias not added" in vj["steps"]["close"]["error"], vj["steps"]["close"])
    check("alias was NOT added yet", "jane@example.com" not in (o.dirstate()["users"]["sam@example.com"].get("aliases") or []))
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    steps = json.loads(db.execute("select steps from offboardingCases where id=?", (jid,)).fetchone()[0])
    steps["close"]["result"]["nextAttemptAt"] = "2020-01-01T00:00:00.000Z"
    db.execute("update offboardingCases set steps=? where id=?", (json.dumps(steps), jid)); db.commit(); db.close()
    vj = t.wait_for(lambda: (lambda v: v if v["steps"]["close"]["status"] == "done" else None)(view(jid)), 150, 4)
    check("retry succeeded: alias added to the successor, case done", bool(vj) and "jane@example.com" in (o.dirstate()["users"]["sam@example.com"].get("aliases") or []) and vj["status"] == "done", vj and vj["steps"]["close"])
    st, lg = t.api("GET", "/gws/offboarding/log?id=" + jid)
    acts = [x["action"] for x in lg["log"]]
    check("the retry was logged", "aliasRetry" in acts and "close" in acts and "scheduleClose" in acts and "cancelClose" in acts, acts)

    print("\n[prerequisite broken before it runs] aborts")
    d = o.dirstate(); d["users"]["zed@example.com"] = o.U("u-zed")
    t.http("POST", t.MOCK + "/__config", dict(t.http("GET", t.MOCK + "/__state")[1], dir=d))
    zid = suspended_case("zed@example.com")
    st, rz = schedule(zid, confirm="zed@example.com")
    check("scheduled", st == 200, (st, rz))
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    steps = json.loads(db.execute("select steps from offboardingCases where id=?", (zid,)).fetchone()[0])
    steps["archive_mail"] = {"status": "pending"}
    db.execute("update offboardingCases set steps=?, closeAt=? where id=?", (json.dumps(steps), PAST, zid)); db.commit(); db.close()
    vz = t.wait_for(lambda: (lambda v: v if v["steps"]["close"]["status"] == "failed" else None)(view(zid)), 150, 4)
    check("deletion was NOT carried out and says why", bool(vz) and not o.dirstate()["users"]["zed@example.com"].get("deleted") and "mail archive" in vz["steps"]["close"]["error"], vz and vz["steps"]["close"])
    check("the case is back in progress", vz and vz["status"] == "in_progress", vz and vz["status"])
    hooks = " ".join(t.http("GET", t.MOCK + "/__hooks")[1]["hooks"])
    check("webhook carries the scheduling and deletion events", "Offboarding: Deletion Scheduled" in hooks and "Offboarding: User Deleted" in hooks, hooks[-300:])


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
