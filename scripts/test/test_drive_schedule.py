#!/usr/bin/env python3
"""Drive exposure Phase 3: scheduled scans, newly exposed, webhook alert.

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_drive_schedule.py

Each scan waits for the once-a-minute cron, so this takes several minutes.
"""
import json, os, sqlite3, sys, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8096")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-drive-sched-data")
os.environ.setdefault("MOCK_PORT", "9955")
import mock_google
import test_drive_exposure as t
import test_drive_remediation as r

check = t.check
ALICE = "alice@example.com"


def db_exec(sql, args=()):
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    db.execute(sql, args)
    db.commit()
    db.close()


def files(n_extra=0):
    fs = []
    for i in range(5):
        fs.append(r.mkfile("s%d" % i, [r.perm("own", "user", "owner", emailAddress=ALICE)], shared=False))
    fs[0] = r.mkfile("s0", [r.perm("own", "user", "owner", emailAddress=ALICE), r.perm("anyoneWithLink", "anyone", allowFileDiscovery=True)])
    fs[1] = r.mkfile("s1", [r.perm("own", "user", "owner", emailAddress=ALICE), r.perm("ux", "user", emailAddress="x@gmail.com")])
    for i in range(n_extra):
        fs.append(r.mkfile("new%d" % i, [r.perm("own", "user", "owner", emailAddress=ALICE),
                                         r.perm("u%d" % i, "user", emailAddress="n%d@gmail.com" % i)]))
    return fs


def hooks():
    return t.http("GET", t.MOCK + "/__hooks")[1]["hooks"]


def sched(**kw):
    body = {"enabled": False, "freq": "weekly", "time": "07:00", "weekdays": [1], "includeMyDrive": True,
            "includeSharedDrives": False, "tzOffsetMinutes": 0}
    body.update(kw)
    return t.api("POST", "/gws/drive/schedule", body)


def wait_done(sid, timeout=300):
    return t.wait_for(lambda: (lambda s: s[1] if s[0] == 200 and s[1]["status"] in ("done", "failed", "cancelled") else None)(
        t.api("GET", "/gws/drive/scan/status?id=" + sid)), timeout, 3)


def run():
    admin_id = sqlite3.connect(os.path.join(t.DATA, "data.db")).execute("select id from users where email=?", (t.ADMIN_EMAIL,)).fetchone()[0]
    db_exec("UPDATE users SET webhookUrl=? WHERE id=?", (t.MOCK + "/hook", admin_id))
    t.mock_config(r.fixture(files()))
    # the directory has other users with no Drive mock; keep the scan to alice only
    t.set_domain_users([ALICE])

    print("\n[access + validation]")
    for m, p, b in [("GET", "/gws/drive/schedule", None), ("POST", "/gws/drive/schedule", {})]:
        check("helpdesk 403 %s" % p, t.http(m, t.PB + p, b, t.TOK["help"])[0] == 403)
        check("anonymous 401 %s" % p, t.http(m, t.PB + p, b, None)[0] == 401)
    st, d0 = t.api("GET", "/gws/drive/schedule")
    check("default schedule: off, weekly", st == 200 and d0["enabled"] is False and d0["exists"] is False, d0)
    check("bad freq -> 400", sched(freq="hourly")[0] == 400)
    check("bad time -> 400", sched(time="25:99")[0] == 400)
    check("weekly without a weekday -> 400", sched(weekdays=[])[0] == 400)
    check("no scope -> 400", sched(includeMyDrive=False, includeSharedDrives=False)[0] == 400)
    st, s1 = sched(enabled=True)
    nxt = time.mktime(time.strptime(s1["nextRunAt"][:19], "%Y-%m-%dT%H:%M:%S")) if s1.get("nextRunAt") else 0
    check("enabled weekly schedule gets a next run within 7 days", st == 200 and s1["enabled"] and 0 < nxt - time.time() + time.timezone <= 8 * 86400, s1)
    st, s2 = sched(enabled=False)
    check("disabled schedule has no next run", s2["nextRunAt"] is None and s2["enabled"] is False, s2)

    print("\n[run now] baseline scan: nothing to compare, no alert")
    st, r1 = sched(enabled=False, runNow=True)
    check("run now starts a scan without enabling the schedule", st == 200 and r1.get("startedScanId") and r1["enabled"] is False and r1["nextRunAt"] is None, (st, r1))
    st, again = sched(enabled=False, runNow=True)
    check("run now while a scan is running -> 409", st == 409, (st, again))
    s = wait_done(r1.get("startedScanId"))
    check("first scan done, 2 exposed", bool(s) and s["status"] == "done" and s["exposedFiles"] == 2, s)
    st, sm = t.api("GET", "/gws/drive/exposure/summary?scanId=" + r1["startedScanId"])
    check("no baseline -> newSincePrevious is null", sm["newSincePrevious"] is None, sm)
    st, f = t.api("GET", "/gws/drive/exposure/files?onlyNew=1&scanId=" + r1["startedScanId"])
    check("onlyNew with no baseline returns nothing", f["total"] == 0, f["total"])
    time.sleep(3)
    check("no webhook alert without a baseline", len(hooks()) == 0, hooks())
    st, sv = t.api("GET", "/gws/drive/schedule")
    check("schedule recorded the run: done, no baseline", sv["lastStatus"] == "done" and sv["lastNewlyExposed"] == -1, sv)

    print("\n[cron] due schedule starts a scan; 2 files become exposed")
    t.mock_config(r.fixture(files(n_extra=2)))
    sched(enabled=True)
    db_exec("UPDATE driveScanSchedules SET nextRunAt='2020-01-01 00:00:00.000Z'")
    started = t.wait_for(lambda: (lambda x: x if x["lastStatus"] in ("queued", "done") and x["lastScanId"] not in ("", r1["startedScanId"]) else None)(
        t.api("GET", "/gws/drive/schedule")[1]), 150, 3)
    check("the scheduler turned the due schedule into a scan", bool(started), started)
    sid2 = started["lastScanId"] if started else ""
    check("next run moved into the future", bool(started) and started["nextRunAt"] and started["nextRunAt"] > "2026", started)
    s2 = wait_done(sid2)
    check("scheduled scan done with 4 exposed", bool(s2) and s2["status"] == "done" and s2["exposedFiles"] == 4, s2)
    st, sm = t.api("GET", "/gws/drive/exposure/summary?scanId=" + sid2)
    check("exactly 2 newly exposed vs the previous scan", sm["newSincePrevious"] and sm["newSincePrevious"]["files"] == 2, sm.get("newSincePrevious"))
    st, f = t.api("GET", "/gws/drive/exposure/files?onlyNew=1&scanId=" + sid2)
    check("onlyNew lists exactly those 2", f["total"] == 2 and sorted(x["fileId"] for x in f["files"]) == ["new0", "new1"], [x["fileId"] for x in f["files"]])
    st, csv = t.http("GET", t.PB + "/gws/drive/exposure/export.csv?onlyNew=1&scanId=" + sid2, None, t.TOK["admin"], raw=True)
    check("CSV honours onlyNew", csv.count("\n") == 3 and "File new0" in csv and "File s0" not in csv, csv[:300])
    time.sleep(4)
    hk = hooks()
    check("one webhook alert with the new count", len(hk) == 1 and "Drive Exposure Alert" in hk[0] and "newlyExposed:* 2" in hk[0], hk)
    st, sv = t.api("GET", "/gws/drive/schedule")
    check("schedule shows 2 newly exposed", sv["lastNewlyExposed"] == 2 and sv["lastStatus"] == "done", sv)

    print("\n[no change] no alert")
    st, r3 = sched(enabled=False, runNow=True)
    s3 = wait_done(r3.get("startedScanId"))
    st, sm = t.api("GET", "/gws/drive/exposure/summary?scanId=" + r3["startedScanId"])
    check("nothing new this time", sm["newSincePrevious"]["files"] == 0, sm["newSincePrevious"])
    time.sleep(4)
    check("no extra alert", len(hooks()) == 1, hooks())

    print("\n[failed scheduled scan] alerts")
    fx = r.fixture(files(n_extra=2))
    fx["dwd_fail"] = True
    t.mock_config(fx)
    st, r4 = sched(enabled=False, runNow=True)
    s4 = wait_done(r4.get("startedScanId"))
    check("scan failed on missing scope", bool(s4) and s4["status"] == "failed", s4)
    time.sleep(4)
    hk = hooks()
    check("failure alert sent", len(hk) == 2 and "failed" in hk[1], hk)
    st, sv = t.api("GET", "/gws/drive/schedule")
    check("schedule records the failure", sv["lastStatus"] == "failed", sv)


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
