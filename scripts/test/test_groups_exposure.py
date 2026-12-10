#!/usr/bin/env python3
"""End-to-end test for Groups exposure Phase 1 (docs/GROUPS_EXPOSURE_PLAN.md).

Runs the REAL PocketBase against a local stand-in for Google
(scripts/test/mock_google.py). Uses a throwaway data dir; never touches a real
deployment. Structure mirrors scripts/test/test_drive_exposure.py.

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_groups_exposure.py [scenario ...]

Scenarios: main dwd cancel kill   (default: all).
"""
import json, os, shutil, signal, subprocess, sys, time, urllib.request, urllib.error, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mock_google  # noqa: E402

REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
PB_BIN = os.environ.get("PB_BIN", "./pocketbase")
DATA = os.environ.get("TEST_DATA_DIR", "/tmp/gws-groups-test-data")
PB_PORT = int(os.environ.get("PB_PORT", "8098"))
MOCK_PORT = int(os.environ.get("MOCK_PORT", "9912"))
PB = "http://127.0.0.1:%d" % PB_PORT
MOCK = "http://127.0.0.1:%d" % MOCK_PORT
SU_EMAIL, SU_PASS = "su@example.com", "superuser-pass-1"
ADMIN_EMAIL, ADMIN_PASS = "admin@example.com", "admin-pass-12345"
HELP_EMAIL, HELP_PASS = "help@example.com", "help-pass-12345"

FAILS = []
PASSES = []


def check(name, cond, detail=""):
    (PASSES if cond else FAILS).append(name)
    print(("  PASS  " if cond else "  FAIL  ") + name + ("" if cond else "   -> " + str(detail)))


# ── plumbing ─────────────────────────────────────────────────────────────────
def http(method, url, body=None, token=None, raw=False):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            txt = r.read().decode()
            return r.status, (txt if raw else (json.loads(txt) if txt else {}))
    except urllib.error.HTTPError as e:
        txt = e.read().decode()
        try:
            return e.code, (txt if raw else json.loads(txt))
        except Exception:
            return e.code, txt


class Server:
    proc = None

    def start(self):
        try:
            http("GET", PB + "/api/health")
            raise SystemExit("port %d is already serving something; stop it first" % PB_PORT)
        except (urllib.error.URLError, ConnectionError, OSError):
            pass
        env = dict(os.environ)
        env.update({"GWS_API_BASE": MOCK, "GWS_TOKEN_URL": MOCK + "/token",
                    "GWS_SIGNER_URL": MOCK + "/sign"})
        env.pop("ENCRYPTION_KEY", None)
        self.proc = subprocess.Popen(
            [PB_BIN, "serve", "--http=127.0.0.1:%d" % PB_PORT, "--dir=" + DATA,
             "--hooksDir=" + os.path.join(REPO, "hooks"),
             "--migrationsDir=" + os.path.join(REPO, "backend"), "--automigrate=false",   # never write stray migration files into the repo
             "--publicDir=" + os.path.join(REPO, "frontend")],
            cwd=REPO, env=env, stdout=open("/tmp/gws-groups-test-pb.log", "ab"), stderr=subprocess.STDOUT)
        for _ in range(100):
            try:
                if http("GET", PB + "/api/health")[0] == 200:
                    return
            except Exception:
                pass
            time.sleep(0.3)
        raise SystemExit("PocketBase did not start; see /tmp/gws-groups-test-pb.log")

    def kill9(self):
        self.proc.send_signal(signal.SIGKILL)
        self.proc.wait()

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except Exception:
                self.proc.kill()


SERVER = Server()
TOK = {}


def mock_config(cfg):
    st, _ = http("POST", MOCK + "/__config", cfg)
    assert st == 200


def mock_log():
    return http("GET", MOCK + "/__log")[1]["log"]


def wait_for(pred, timeout, every=1.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = pred()
        if v:
            return v
        time.sleep(every)
    return None


def api(method, path, body=None, who="admin"):
    return http(method, PB + path, body, TOK.get(who))


def t_status(token, coll):
    return http("GET", PB + "/api/collections/%s" % coll, None, token)[0]


def setup():
    shutil.rmtree(DATA, ignore_errors=True)
    os.makedirs(DATA)
    subprocess.run([PB_BIN, "superuser", "upsert", SU_EMAIL, SU_PASS, "--dir=" + DATA,
                    "--migrationsDir=" + os.path.join(REPO, "backend"), "--automigrate=false"],
                   cwd=REPO, check=True, capture_output=True)
    SERVER.start()
    st, r = http("POST", PB + "/api/collections/_superusers/auth-with-password",
                 {"identity": SU_EMAIL, "password": SU_PASS})
    assert st == 200, r
    su = r["token"]
    TOK["su"] = su
    # internalDomainList() falls back to the domainUsers cache + adminEmail/domain
    # when driveInternalDomains is unset -- same mechanism Drive exposure uses.
    if t_status(su, "domainUsers") != 200:
        st, r = http("POST", PB + "/api/collections", {"name": "domainUsers", "type": "base", "fields": [
            {"name": "primaryEmail", "type": "text", "required": True, "unique": True}, {"name": "name", "type": "text"}]}, su)
        assert st == 200, r
    for em in ["alice", "bob", "carol", "dave", "admin"]:
        st, r = http("POST", PB + "/api/collections/domainUsers/records",
                     {"primaryEmail": em + "@example.com", "name": em}, su)
        assert st == 200, r
    ids = {}
    for who, em, pw, role in [("admin", ADMIN_EMAIL, ADMIN_PASS, "admin"), ("help", HELP_EMAIL, HELP_PASS, "user")]:
        st, r = http("POST", PB + "/api/collections/users/records",
                     {"email": em, "password": pw, "passwordConfirm": pw, "role": role,
                      "emailVisibility": True}, su)
        assert st == 200, r
        ids[who] = r["id"]
        st, r = http("POST", PB + "/api/collections/users/auth-with-password", {"identity": em, "password": pw})
        assert st == 200, r
        TOK[who] = r["token"]
    import sqlite3
    db = sqlite3.connect(os.path.join(DATA, "data.db"))
    db.execute("UPDATE users SET domain=?, adminEmail=?, serviceAccountKey=? WHERE id=?",
               ("example.com", ADMIN_EMAIL,
                json.dumps({"client_email": "sa@proj.iam.gserviceaccount.com", "private_key": "x"}), ids["admin"]))
    db.commit()
    db.close()


# ── fixtures ─────────────────────────────────────────────────────────────────
def M(email, role="MEMBER", typ="USER"):
    return {"email": email, "role": role, "type": typ}


def G(gid, email, name, members, settings=None, deleted=False):
    g = {"id": gid, "email": email, "name": name, "members": members}
    if settings:
        g["settings"] = settings
    if deleted:
        g["deleted"] = True
    return g


LOCKED = {}  # defaults are already locked down / safe, see mock_google's _GROUPS_SETTINGS_DEFAULTS


def main_fixture():
    groups = {}

    # 220 clean groups -- forces groups.list past the mock's 200-per-page default,
    # and none of them should ever show up in a report.
    for i in range(220):
        groups["gc%d" % i] = G("gc%d" % i, "clean%d@example.com" % i, "clean-%d" % i,
                                [M("admin@example.com", "OWNER")])

    groups["g-shadow"] = G("g-shadow", "shadow-group@example.com", "Shadow Group",
                            [M("alice@example.com", "OWNER"), M("x@gmail.com")],
                            {"whoCanJoin": "ANYONE_CAN_JOIN", "includeInGlobalAddressList": "false"})
    groups["g-public"] = G("g-public", "public-content@example.com", "Public Content",
                            [M("alice@example.com", "OWNER")],
                            {"whoCanViewGroup": "ANYONE_CAN_VIEW"})
    groups["g-extpresent"] = G("g-extpresent", "ext-present@example.com", "External Present",
                                [M("bob@example.com", "OWNER"), M("partner@partner.org"), M("partner2@partner.org")])
    groups["g-extallowed"] = G("g-extallowed", "ext-allowed@example.com", "External Allowed",
                                [M("bob@example.com", "OWNER")],
                                {"allowExternalMembers": "true"})
    groups["g-hidden"] = G("g-hidden", "hidden-clean@example.com", "Hidden Clean",
                            [M("carol@example.com", "OWNER")],
                            {"includeInGlobalAddressList": "false"})
    groups["g-orphan"] = G("g-orphan", "orphaned@example.com", "Orphaned",
                            [M("alice@example.com", "MEMBER"), M("bob@example.com", "MEMBER")])
    groups["g-contra"] = G("g-contra", "contradictory@example.com", "Contradictory",
                            [M("dave@example.com", "OWNER"), M("someone@partner.org")],
                            {"allowExternalMembers": "false"})
    groups["g-deleted"] = G("g-deleted", "deleted-midscan@example.com", "Deleted Mid-scan",
                             [M("admin@example.com", "OWNER")], deleted=True)
    groups["g-rl"] = G("g-rl", "rate-limited@example.com", "Rate Limited",
                        [M("admin@example.com", "OWNER")])

    return {
        "admin": ADMIN_EMAIL,
        "dir": {"groups": groups, "users": {}},
        "rate_limit_group_settings": "rate-limited@example.com",
    }


def filler_fixture(n, delay):
    groups = {"g%d" % i: G("g%d" % i, "g%d@example.com" % i, "g-%d" % i,
                           [M("admin@example.com", "OWNER")]) for i in range(n)}
    return {"admin": ADMIN_EMAIL, "dir": {"groups": groups, "users": {}}, "group_delay": delay}


def wait_scan(scan_id, states, timeout=240):
    def pred():
        st, s = api("GET", "/gws/groups/scan/status?id=" + scan_id)
        return s if st == 200 and s["status"] in states else None
    return wait_for(pred, timeout, 2)


def reset_scans():
    su = TOK["su"]
    for coll in ("groupScans", "groupExposures"):
        st, r = http("GET", PB + "/api/collections/%s/records?perPage=500" % coll, None, su)
        for rec in r.get("items", []):
            http("DELETE", PB + "/api/collections/%s/records/%s" % (coll, rec["id"]), None, su)


# ── scenarios ────────────────────────────────────────────────────────────────
ROUTES = [
    ("POST", "/gws/groups/scan/start", {}), ("POST", "/gws/groups/scan/cancel", {"id": "x"}),
    ("GET", "/gws/groups/scan/status?id=x", None), ("GET", "/gws/groups/scans", None),
    ("GET", "/gws/groups/exposure/summary", None), ("GET", "/gws/groups/exposure/groups", None),
    ("GET", "/gws/groups/exposure/domains", None), ("GET", "/gws/groups/exposure/export.csv", None),
]


def scenario_access():
    print("\n[access] role guard + PocketBase API rules")
    for m, p, b in ROUTES:
        st, _ = http(m, PB + p, b, TOK["help"])
        check("helpdesk 403  %s %s" % (m, p), st == 403, st)
        st, _ = http(m, PB + p, b, None)
        check("anonymous 401 %s %s" % (m, p), st == 401, st)
        st, _ = http(m, PB + p, b, TOK["admin"])
        check("admin reachable %s %s" % (m, p), st not in (401, 403), st)
    for coll in ("groupScans", "groupExposures"):
        for who in ("help", "admin"):
            st, _ = http("GET", PB + "/api/collections/%s/records" % coll, None, TOK[who])
            check("%s REST list blocked for %s token" % (coll, who), st in (403, 404), st)
        st, _ = http("GET", PB + "/api/collections/%s/records" % coll, None, None)
        check("%s REST list blocked anonymous" % coll, st in (401, 403, 404), st)


def scenario_main():
    print("\n[main] classification + multi-page listing + reports + CSV")
    reset_scans()
    mock_config(main_fixture())
    st, r = api("POST", "/gws/groups/scan/start", {})
    check("scan start 200", st == 200 and r.get("scanId"), (st, r))
    sid = r["scanId"]
    st2, r2 = api("POST", "/gws/groups/scan/start", {})
    check("second start while running -> 409", st2 == 409, (st2, r2))
    s = wait_scan(sid, ("done", "failed", "cancelled"), 240)
    check("scan finished done", bool(s) and s["status"] == "done", s)
    if not s:
        return
    check("groupsSeen exact (228: 229 groups - 1 deleted)", s["groupsSeen"] == 228, s["groupsSeen"])
    check("totalGroups 229", s["totalGroups"] == 229, s["totalGroups"])
    check("exactly 1 failed (the deleted group)", len(s["failed"]) == 1 and
          s["failed"][0]["target"] == "deleted-midscan@example.com", s["failed"])
    check("rate limited and retried", s["rateLimited"] > 0 and s["retries"] > 0, s)
    check("pct 100", s["pct"] == 100, s["pct"])

    log = mock_log()
    list_calls = [l for l in log if l.get("path", "").endswith("/groups") and l["m"] == "GET"]
    check("groups.list paged past 200 (multi-page listing)", any(l["q"].get("pageToken") for l in list_calls), list_calls)

    st, sm = api("GET", "/gws/groups/exposure/summary?scanId=" + sid)
    check("summary shadow 1", sm.get("shadowGroups") == 1, sm)
    check("summary public joinable 1", sm.get("publicJoinable") == 1, sm)
    check("summary public content 1", sm.get("publicContent") == 1, sm)
    check("summary external members present 3 (shadow has x@gmail.com, ext-present, contradictory)",
          sm.get("externalMembersPresent") == 3, sm)
    check("summary external members allowed 1 (ext-allowed)", sm.get("externalMembersAllowed") == 1, sm)
    check("summary hidden from GAL 2 (shadow + hidden-clean)", sm.get("hiddenFromGal") == 2, sm)
    check("summary orphaned 1", sm.get("orphaned") == 1, sm)
    check("summary external domains 2 (partner.org, gmail.com)", sm.get("externalDomains") == 2, sm)
    check("summary totalFlagged excludes the 220 clean, the rate-limited-but-clean, and the deleted group",
          sm.get("totalFlagged") == 7, sm)

    st, gs = api("GET", "/gws/groups/exposure/groups?scanId=" + sid)
    byemail = {g["groupEmail"]: g for g in gs["groups"]}
    check("shadow group classified", byemail["shadow-group@example.com"]["isShadowGroup"], byemail.get("shadow-group@example.com"))
    check("hidden-clean group NOT a shadow group (locked down, no risk)",
          not byemail["hidden-clean@example.com"]["isShadowGroup"] and byemail["hidden-clean@example.com"]["hiddenFromGal"],
          byemail.get("hidden-clean@example.com"))
    check("orphaned group flagged, no owners", byemail["orphaned@example.com"]["orphaned"] and
          byemail["orphaned@example.com"]["owners"] == [], byemail.get("orphaned@example.com"))
    check("contradictory: external member present despite allowExternalMembers=false",
          byemail["contradictory@example.com"]["hasExternalMembers"] and
          not byemail["contradictory@example.com"]["externalMembersAllowed"], byemail.get("contradictory@example.com"))
    check("ext-present external domain recorded", byemail["ext-present@example.com"]["externalDomains"] == ["partner.org"],
          byemail.get("ext-present@example.com"))
    check("clean groups never stored", "clean0@example.com" not in byemail)
    check("deleted group never stored (it never classified)", "deleted-midscan@example.com" not in byemail)

    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&class=shadow" % sid)
    check("class=shadow filter", gf["total"] == 1 and gf["groups"][0]["groupEmail"] == "shadow-group@example.com", gf)
    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&hiddenFromGal=1" % sid)
    check("hiddenFromGal filter -> 2", gf["total"] == 2, gf["total"])
    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&orphaned=1" % sid)
    check("orphaned filter -> 1", gf["total"] == 1, gf["total"])
    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&domain=partner.org" % sid)
    check("domain filter -> 2 (ext-present, contradictory)", gf["total"] == 2, gf["total"])
    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&q=shadow" % sid)
    check("search filter", gf["total"] == 1, gf["total"])
    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&perPage=3&page=1" % sid)
    check("pagination", gf["total"] == 7 and len(gf["groups"]) == 3, (gf["total"], len(gf["groups"])))

    st, dm = api("GET", "/gws/groups/exposure/domains?scanId=" + sid)
    check("domains report: partner.org (2 groups), gmail.com (1, from the shadow group)",
          dm["domains"] == [{"domain": "partner.org", "groups": 2}, {"domain": "gmail.com", "groups": 1}], dm)

    st, csv = http("GET", PB + "/gws/groups/exposure/export.csv?scanId=%s" % sid, None, TOK["admin"], raw=True)
    check("CSV 200", st == 200, st)
    check("CSV header", csv.lstrip("﻿").startswith(
        "group_email,group_name,classes,shadow_group,hidden_from_gal,external_members_allowed,orphaned,external_members,external_domains,owners,member_count"),
        csv[:140])
    check("CSV has the shadow group", "shadow-group@example.com" in csv, csv[:400])

    st, sc = api("GET", "/gws/groups/scans")
    check("scans list", st == 200 and sc["scans"][0]["id"] == sid, sc)


def scenario_dwd():
    print("\n[dwd] both Groups scopes")
    for missing, label in [("admin.directory.group.readonly", "GROUPS_READ"), ("apps.groups.settings", "GROUPS_SETTINGS")]:
        reset_scans()
        fx = main_fixture()
        fx["dwd_missing"] = [missing]
        mock_config(fx)
        st, r = api("POST", "/gws/groups/scan/start", {})
        s = wait_scan(r["scanId"], ("done", "failed", "cancelled"), 180)
        check("%s missing -> scan fails" % label, bool(s) and s["status"] == "failed", s)
        check("%s missing -> DWD message" % label, bool(s) and s["lastError"] == (
            "Groups scope not authorised for domain-wide delegation. "
            "Add it in Admin console → Security → API controls."), s and s.get("lastError"))
        check("%s missing -> UI gets both scopes to add" % label, bool(s) and s["needsScope"] ==
              "https://www.googleapis.com/auth/admin.directory.group.readonly,https://www.googleapis.com/auth/apps.groups.settings",
              s and s.get("needsScope"))


def scenario_cancel():
    print("\n[cancel] cancel mid-scan")
    reset_scans()
    mock_config(filler_fixture(60, 0.5))
    st, r = api("POST", "/gws/groups/scan/start", {})
    sid = r["scanId"]
    settings_calls = lambda: [l for l in mock_log() if l["path"].startswith("/groups/v1/groups/")]
    ok = wait_for(lambda: len(settings_calls()) >= 3, 150, 0.3)
    check("scan started", bool(ok))
    api("POST", "/gws/groups/scan/cancel", {"id": sid})
    n0 = len(settings_calls())
    time.sleep(4)
    n1 = len(settings_calls())
    s = api("GET", "/gws/groups/scan/status?id=" + sid)[1]
    check("status cancelled", s["status"] == "cancelled", s["status"])
    check("stops promptly after cancel", n1 - n0 <= 4, (n0, n1))
    time.sleep(65)   # a further cron tick must not pick it up
    check("no further requests after a tick", len(settings_calls()) == n1, (n1, len(settings_calls())))
    check("still cancelled, not resurrected", api("GET", "/gws/groups/scan/status?id=" + sid)[1]["status"] == "cancelled")
    st, r2 = api("POST", "/gws/groups/scan/start", {})
    check("new scan allowed after cancel", st == 200, (st, r2))
    api("POST", "/gws/groups/scan/cancel", {"id": r2.get("scanId")})


def scenario_kill():
    print("\n[kill] SIGKILL mid-scan, resume with no duplicate rows (waits out the 4 minute tick lock)")
    reset_scans()
    groups = {"g%d" % i: G("g%d" % i, "g%d@example.com" % i, "g-%d" % i,
                           [M("admin@example.com", "OWNER"), M("x%d@gmail.com" % i)]) for i in range(40)}
    mock_config({"admin": ADMIN_EMAIL, "dir": {"groups": groups, "users": {}}, "group_delay": 0.4})
    st, r = api("POST", "/gws/groups/scan/start", {})
    sid = r["scanId"]
    settings_calls = lambda: [l for l in mock_log() if l["path"].startswith("/groups/v1/groups/")]
    ok = wait_for(lambda: len(settings_calls()) >= 8, 150, 0.2)
    check("scan running", bool(ok))
    SERVER.kill9()
    before = len(settings_calls())
    print("  killed PocketBase after %d group-settings requests; restarting" % before)
    SERVER.start()
    TOK.clear()
    for who, em, pw in [("admin", ADMIN_EMAIL, ADMIN_PASS), ("help", HELP_EMAIL, HELP_PASS)]:
        TOK[who] = http("POST", PB + "/api/collections/users/auth-with-password", {"identity": em, "password": pw})[1]["token"]
    TOK["su"] = http("POST", PB + "/api/collections/_superusers/auth-with-password", {"identity": SU_EMAIL, "password": SU_PASS})[1]["token"]
    s0 = api("GET", "/gws/groups/scan/status?id=" + sid)[1]
    check("cursor survived the kill (some groups already seen)", s0["groupsSeen"] >= 5, s0)
    s = wait_scan(sid, ("done", "failed"), 420)
    check("scan finished after restart", bool(s) and s["status"] == "done", s)
    check("groupsSeen exact, no double counting", s["groupsSeen"] == 40, s["groupsSeen"])
    st, gf = api("GET", "/gws/groups/exposure/groups?scanId=%s&perPage=200" % sid)
    ids = [g["groupEmail"] for g in gf["groups"]]
    check("40 flagged rows (every group has an external member), no duplicate (scanId, groupEmail)",
          gf["total"] == 40 and len(ids) == len(set(ids)), (gf["total"], len(ids), len(set(ids))))


SCENARIOS = {"main": scenario_main, "dwd": scenario_dwd, "cancel": scenario_cancel, "kill": scenario_kill}

if __name__ == "__main__":
    want = sys.argv[1:] or list(SCENARIOS)
    mock_google.serve(MOCK_PORT)
    try:
        setup()
        scenario_access()
        for name in want:
            SCENARIOS[name]()
    finally:
        SERVER.stop()
    print("\n%d passed, %d failed" % (len(PASSES), len(FAILS)))
    for f in FAILS:
        print("  FAILED: " + f)
    sys.exit(1 if FAILS else 0)
