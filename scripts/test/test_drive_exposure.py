#!/usr/bin/env python3
"""End-to-end test for Drive exposure Phase 1 (docs/DRIVE_EXPOSURE_PLAN.md).

Runs the REAL PocketBase against a local stand-in for Google
(scripts/test/mock_google.py). Uses a throwaway data dir; never touches a real
deployment.

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_drive_exposure.py [scenario ...]

Scenarios: main dwd cancel kill   (default: all). The worker is a once-a-minute
cron, so each scan takes a minute or two; `kill` waits out the 4 minute lock a
killed tick leaves behind.
"""
import json, os, shutil, signal, subprocess, sys, time, urllib.request, urllib.error, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mock_google  # noqa: E402

REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
PB_BIN = os.environ.get("PB_BIN", "./pocketbase")
DATA = os.environ.get("TEST_DATA_DIR", "/tmp/gws-drive-test-data")
PB_PORT = int(os.environ.get("PB_PORT", "8099"))
MOCK_PORT = int(os.environ.get("MOCK_PORT", "9911"))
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
            cwd=REPO, env=env, stdout=open("/tmp/gws-drive-test-pb.log", "ab"), stderr=subprocess.STDOUT)
        for _ in range(100):
            try:
                if http("GET", PB + "/api/health")[0] == 200:
                    return
            except Exception:
                pass
            time.sleep(0.3)
        raise SystemExit("PocketBase did not start; see /tmp/gws-drive-test-pb.log")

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
    # The directory cache is created by the first Users sync in a real install. A fresh
    # test database has none, so create it the way the sync does when it is missing.
    if t_status(su, "domainUsers") != 200:
        st, r = http("POST", PB + "/api/collections", {"name": "domainUsers", "type": "base", "fields": [
            {"name": "primaryEmail", "type": "text", "required": True, "unique": True}, {"name": "name", "type": "text"}]}, su)
        assert st == 200, r
    for em in ["alice", "bob", "carol", "dave", "erin", "frank", "admin"]:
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
    # Seeded straight into SQLite: the REST PATCH of a users record is a no-op
    # here because the role-guard hook (hooks/main.pb.js) never calls e.next().
    import sqlite3
    db = sqlite3.connect(os.path.join(DATA, "data.db"))
    db.execute("UPDATE users SET domain=?, adminEmail=?, serviceAccountKey=? WHERE id=?",
               ("example.com", ADMIN_EMAIL,
                json.dumps({"client_email": "sa@proj.iam.gserviceaccount.com", "private_key": "x"}), ids["admin"]))
    db.commit()
    db.close()


# ── fixtures ─────────────────────────────────────────────────────────────────
def P(i, typ, role="reader", **kw):
    d = {"id": i, "type": typ, "role": role}
    d.update(kw)
    return d


OWNER = lambda e: P("own", "user", "owner", emailAddress=e)
PUB = P("anyoneWithLink", "anyone", allowFileDiscovery=True)
LNK = P("anyoneWithLink", "anyone", allowFileDiscovery=False)
EXT = lambda e: P("u" + e, "user", emailAddress=e)
XDOM = P("dpartner", "domain", domain="partner.org")
INT = P("uint", "user", emailAddress="frank@example.com")
IDOM = P("dint", "domain", domain="example.com")


def mkfile(fid, name, shared, perms, mime="text/plain"):
    return {"id": fid, "name": name, "mimeType": mime, "shared": shared, "permissions": perms}


def alice_files():
    fs = []
    for i in range(2500):
        o = OWNER("alice@example.com")
        if i < 40:
            f = mkfile("a%d" % i, "alice-%d.txt" % i, True, [o, PUB])
        elif i < 80:
            f = mkfile("a%d" % i, "alice-%d.txt" % i, True, [o, LNK])
        elif i < 120:
            f = mkfile("a%d" % i, "alice-%d.txt" % i, True, [o, EXT("a@gmail.com" if i % 2 else "b@outlook.com")])
        elif i < 160:
            f = mkfile("a%d" % i, "alice-%d.txt" % i, True, [o, XDOM])
        elif i < 260:
            f = mkfile("a%d" % i, "alice-%d.txt" % i, True, [o, INT, IDOM])
        elif i < 400:
            # trap: shared=false but carrying a public permission. Never inspected.
            f = mkfile("a%d" % i, "alice-%d.txt" % i, False, [o, PUB])
        else:
            f = mkfile("a%d" % i, "alice-%d.txt" % i, False, [o])
        fs.append(f)
    fs[5]["name"] = '=HYPERLINK("x")'                      # CSV formula injection
    fs[0]["mimeType"] = "application/vnd.google-apps.folder"
    fs.append(mkfile("a-short", "shortcut", True, [OWNER("alice@example.com"), PUB],
                     "application/vnd.google-apps.shortcut"))
    return fs


def bob_files():
    fs = [mkfile("b%d" % i, "bob-%d" % i, False, []) for i in range(1500)]
    for i in range(2):
        fs[i] = mkfile("b%d" % i, "bob-%d" % i, True, [OWNER("bob@example.com"), PUB])
    for i in range(2, 5):
        fs[i] = mkfile("b%d" % i, "bob-%d" % i, True, [OWNER("bob@example.com"), EXT("c@gmail.com")])
    return fs


def main_fixture():
    mem = lambda i, typ, role, **kw: dict(P(i, typ, role, **kw), permissionDetails=[{"inherited": True}])
    d1m = [mem("m1", "user", "organizer", emailAddress="frank@example.com"),
           mem("m2", "user", "reader", emailAddress="x@gmail.com"),
           mem("m3", "user", "writer", emailAddress="dave@example.com")]
    d1 = {"id": "D1", "name": "Marketing", "members": [dict(m) for m in d1m], "files": [
        {"id": "d1f1", "name": "all-members", "permissionIds": ["m1", "m2", "m3"], "perm_objects": d1m},
        {"id": "d1f2", "name": "direct-external", "permissionIds": ["m1", "p9"],
         "perm_objects": d1m + [dict(P("p9", "user", emailAddress="y@gmail.com"),
                                     permissionDetails=[{"inherited": False}])]},
        {"id": "d1f3", "name": "inherited-external", "permissionIds": ["m1", "p10"],
         "perm_objects": d1m + [dict(P("p10", "user", emailAddress="z@gmail.com"),
                                     permissionDetails=[{"inherited": True}])]},
        {"id": "d1f4", "name": "broken", "permissionIds": ["p11"], "perm_objects": [], "perm_error": 404},
    ]}
    d2 = {"id": "D2", "name": "Orphan", "files": [{"id": "d2f1", "name": "never-read", "permissionIds": ["z"],
                                                    "perm_objects": []}],
          "members": [P("m1", "user", "organizer", emailAddress="ghost@outside.com"),
                      P("m2", "user", "reader", emailAddress="x2@gmail.com")]}
    d3 = {"id": "D3", "name": "Empty", "files": [],
          "members": [P("m1", "user", "organizer", emailAddress="frank@example.com")]}
    dave = [mkfile("dv%d" % i, "dave-%d" % i, False, []) for i in range(10)]
    dave[0] = mkfile("dv0", "dave-0", True, [OWNER("dave@example.com"), PUB, EXT("d@gmail.com")])
    dave[1] = mkfile("dv1", "dave-1", True, [OWNER("dave@example.com"), XDOM])
    return {
        "admin": ADMIN_EMAIL, "token_fail": ["erin@example.com"],
        "users": {
            "alice@example.com": {"files": alice_files()},
            "bob@example.com": {"files": bob_files(), "rate_limit_page_token": "1000"},
            "carol@example.com": {"files": [], "forbidden": True},
            "dave@example.com": {"files": dave},
            "frank@example.com": {"files": []},
            ADMIN_EMAIL: {"files": []},
        },
        "drives": [d1, d2, d3],
    }


def filler_fixture(n, delay):
    users = {"u%d@example.com" % i: {"files": [mkfile("u%d-%d" % (i, k), "f", True,
                                                     [OWNER("u%d@example.com" % i), PUB]) for k in range(3)]}
             for i in range(n)}
    users[ADMIN_EMAIL] = {"files": []}
    return {"admin": ADMIN_EMAIL, "users": users, "drives": [], "page_delay": delay}


def set_domain_users(emails):
    su = TOK["su"]
    st, r = http("GET", PB + "/api/collections/domainUsers/records?perPage=500", None, su)
    for rec in r["items"]:
        http("DELETE", PB + "/api/collections/domainUsers/records/" + rec["id"], None, su)
    for e in emails:
        http("POST", PB + "/api/collections/domainUsers/records", {"primaryEmail": e}, su)


def wait_scan(scan_id, states, timeout=240):
    def pred():
        st, s = api("GET", "/gws/drive/scan/status?id=" + scan_id)
        return s if st == 200 and s["status"] in states else None
    return wait_for(pred, timeout, 2)


def reset_scans():
    su = TOK["su"]
    for coll in ("driveScans", "driveExposures"):
        st, r = http("GET", PB + "/api/collections/%s/records?perPage=500" % coll, None, su)
        for rec in r.get("items", []):
            http("DELETE", PB + "/api/collections/%s/records/%s" % (coll, rec["id"]), None, su)


# ── scenarios ────────────────────────────────────────────────────────────────
ROUTES = [
    ("POST", "/gws/drive/scan/start", {}), ("POST", "/gws/drive/scan/cancel", {"id": "x"}),
    ("GET", "/gws/drive/scan/status?id=x", None), ("GET", "/gws/drive/scans", None),
    ("GET", "/gws/drive/exposure/summary", None), ("GET", "/gws/drive/exposure/users", None),
    ("GET", "/gws/drive/exposure/drives", None), ("GET", "/gws/drive/exposure/domains", None),
    ("GET", "/gws/drive/exposure/files", None), ("GET", "/gws/drive/exposure/export.csv", None),
    ("GET", "/gws/drive/settings", None), ("POST", "/gws/drive/settings", {"retention": 5}),
]


def scenario_access():
    print("\n[access] role guard + PocketBase API rules (scenarios 11, 14)")
    for m, p, b in ROUTES:
        st, _ = http(m, PB + p, b, TOK["help"])
        check("helpdesk 403  %s %s" % (m, p), st == 403, st)
        st, _ = http(m, PB + p, b, None)
        check("anonymous 401 %s %s" % (m, p), st == 401, st)
        st, _ = http(m, PB + p, b, TOK["admin"])
        check("admin reachable %s %s" % (m, p), st not in (401, 403), st)
    for coll in ("driveScans", "driveExposures"):
        for who in ("help", "admin"):
            st, _ = http("GET", PB + "/api/collections/%s/records" % coll, None, TOK[who])
            check("%s REST list blocked for %s token" % (coll, who), st in (403, 404), st)
        st, _ = http("GET", PB + "/api/collections/%s/records" % coll, None, None)
        check("%s REST list blocked anonymous" % coll, st in (401, 403, 404), st)


def scenario_main():
    print("\n[main] scenarios 1-4, 6-8, 13")
    reset_scans()
    fx = main_fixture()
    mock_config(fx)
    st, r = api("POST", "/gws/drive/scan/start", {"includeMyDrive": True, "includeSharedDrives": True})
    check("scan start 200", st == 200 and r.get("scanId"), (st, r))
    sid = r["scanId"]
    st2, r2 = api("POST", "/gws/drive/scan/start", {})
    check("second start while running -> 409", st2 == 409, (st2, r2))
    s = wait_scan(sid, ("done", "failed", "cancelled"), 300)
    check("scan finished done", bool(s) and s["status"] == "done", s)
    if not s:
        return
    check("filesSeen exact (4015: 2501+1500+10+4)", s["filesSeen"] == 4015, s["filesSeen"])
    check("exposedFiles exact (168)", s["exposedFiles"] == 168, s["exposedFiles"])
    check("targetsDone 7", s["targetsDone"] == 7, s["targetsDone"])
    check("rate limited and retried (scenario 3)", s["rateLimited"] > 0 and s["retries"] > 0, s)
    fl = {f["target"]: f for f in s["failed"]}
    check("carol 403 in failed, scan continued (4)", "carol@example.com" in fl and fl["carol@example.com"]["kind"] == "user", fl)
    check("erin token failure in failed", "erin@example.com" in fl, fl)
    check("D2 no internal organizer in failed (7)", "D2" in fl and fl["D2"]["error"] == "no internal organizer", fl)
    check("exactly 3 failed", len(s["failed"]) == 3, len(s["failed"]))
    check("pct 100", s["pct"] == 100, s["pct"])

    st, sm = api("GET", "/gws/drive/exposure/summary?scanId=" + sid)
    check("summary public 43", sm.get("public") == 43, sm)
    check("summary link 40", sm.get("anyoneWithLink") == 40, sm)
    check("summary external people 45", sm.get("externalPeople") == 45, sm)
    check("summary external domain shares 41", sm.get("externalDomainShares") == 41, sm)
    check("summary external domains 3", sm.get("externalDomains") == 3, sm)
    check("summary users affected 3", sm.get("usersAffected") == 3, sm)
    check("summary drives with external members 2 (6)", sm.get("drivesWithExternalMembers") == 2, sm)

    st, us = api("GET", "/gws/drive/exposure/users?scanId=" + sid)
    u = {x["owner"]: x for x in us["users"]}
    check("alice: 160 total, 40 per class (1)", u["alice@example.com"]["total"] == 160 and
          u["alice@example.com"]["public"] == 40 and u["alice@example.com"]["anyoneWithLink"] == 40 and
          u["alice@example.com"]["externalPeople"] == 40 and u["alice@example.com"]["externalDomain"] == 40, u.get("alice@example.com"))
    check("bob 5, dave 2", u["bob@example.com"]["total"] == 5 and u["dave@example.com"]["total"] == 2, u)

    st, dm = api("GET", "/gws/drive/exposure/domains?scanId=" + sid)
    d = [(x["domain"], x["files"]) for x in dm["domains"]]
    check("top domains", d == [("partner.org", 41), ("gmail.com", 25), ("outlook.com", 20)], d)

    st, dr = api("GET", "/gws/drive/exposure/drives?scanId=" + sid)
    dd = {x["driveId"]: x for x in dr["drives"]}
    check("D1: 1 file, external member x@gmail.com", dd["D1"]["total"] == 1 and dd["D1"]["externalMembers"] == ["x@gmail.com"], dd.get("D1"))
    check("D2: skipped badge, external members stored", dd["D2"]["skipped"] == "no internal organizer" and
          sorted(dd["D2"]["externalMembers"]) == ["ghost@outside.com", "x2@gmail.com"], dd.get("D2"))

    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&class=public" % sid)
    check("files class=public 43", fl_["total"] == 43, fl_["total"])
    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&owner=alice@example.com&class=anyone_with_link&perPage=10&page=2" % sid)
    check("files paging", fl_["total"] == 40 and len(fl_["files"]) == 10 and fl_["page"] == 2, (fl_["total"], len(fl_["files"])))
    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&domain=partner.org" % sid)
    check("files domain filter 41", fl_["total"] == 41, fl_["total"])
    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&q=HYPERLINK" % sid)
    check("files search", fl_["total"] == 1, fl_["total"])
    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&driveId=D1" % sid)
    check("drive filter incl. membership row", fl_["total"] == 2 and any(f["isMembership"] for f in fl_["files"]), fl_["total"])
    folder = [f for f in api("GET", "/gws/drive/exposure/files?scanId=%s&owner=alice@example.com&class=public&perPage=200" % sid)[1]["files"] if f["isFolder"]]
    check("folder flagged", len(folder) == 1, folder)
    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&q=%%25%%27%%22" % sid)
    check("search with LIKE/quote chars does not error", st == 200, st)

    st, csv = http("GET", PB + "/gws/drive/exposure/export.csv?scanId=%s&q=HYPERLINK" % sid, None, TOK["admin"], raw=True)
    check("CSV formula-safe (13)", st == 200 and "\"'=HYPERLINK(\"\"x\"\")\"" in csv, csv)
    check("CSV header", csv.lstrip("﻿").startswith("name,location,owner_or_drive,classes,external_emails,external_domains,modified,link"), csv[:120])

    log = mock_log()
    perm_calls = [l for l in log if "/permissions" in l["path"] and l["sub"] != ADMIN_EMAIL]
    pf = sorted(set(l["path"].split("/")[4] for l in perm_calls))
    check("permissions.list only for D1 files with non-member ids (2, 8)", pf == ["d1f2", "d1f3", "d1f4"], pf)
    check("no permissions call for shared:false files / My Drive (2)", not any(l["path"].split("/")[4].startswith(("a", "b", "dv")) for l in perm_calls), pf)
    admin_perm = [l for l in log if "/permissions" in l["path"] and l["sub"] == ADMIN_EMAIL]
    check("drive members listed as admin w/ domain admin access", admin_perm and all(l["q"].get("useDomainAdminAccess") == "true" for l in admin_perm), admin_perm[:1])
    toks = [l for l in log if l["m"] == "TOKEN"]
    META, RO = "https://www.googleapis.com/auth/drive.metadata.readonly", "https://www.googleapis.com/auth/drive.readonly"
    check("drive.readonly is used only for the admin drives.list token", all(
        l["scope"] == META or (l["scope"] == RO and l["sub"] == ADMIN_EMAIL) for l in toks), toks[:3])
    check("shared drives were listed (drives.list accepted the scope)", any(l["path"] == "/drive/v3/drives" for l in log))
    check("never a write call in phase 1", not any(l["m"] in ("DELETE",) or (l["m"] == "POST" and "/permissions" in l["path"]) for l in log))
    org = [l for l in log if l["path"] == "/drive/v3/files" and l["q"].get("corpora") == "drive"]
    check("shared-drive files listed as the organizer, never the admin", org and all(l["sub"] == "frank@example.com" for l in org), org[:1])
    st, sc = api("GET", "/gws/drive/scans")
    check("scans list", st == 200 and sc["scans"][0]["id"] == sid, sc)


def scenario_dwd():
    print("\n[dwd] scenario 5")
    reset_scans()
    fx = main_fixture()
    fx["dwd_fail"] = True
    mock_config(fx)
    st, r = api("POST", "/gws/drive/scan/start", {})
    s = wait_scan(r["scanId"], ("done", "failed", "cancelled"), 240)
    check("scan fails at once", bool(s) and s["status"] == "failed", s)
    check("DWD message", bool(s) and s["lastError"].startswith("Drive scope not authorised for domain-wide delegation"), s and s["lastError"])
    check("UI gets the exact scope to add", bool(s) and s["needsScope"] == "https://www.googleapis.com/auth/drive.metadata.readonly,https://www.googleapis.com/auth/drive.readonly", s and s.get("needsScope"))
    check("only one target attempted", len([l for l in mock_log() if l["m"] == "TOKEN"]) <= 2, len(mock_log()))


def scenario_cancel():
    print("\n[cancel] scenario 10")
    reset_scans()
    set_domain_users(["u%d@example.com" % i for i in range(40)] + [ADMIN_EMAIL])
    mock_config(filler_fixture(40, 0.5))
    st, r = api("POST", "/gws/drive/scan/start", {"includeSharedDrives": False})
    sid = r["scanId"]
    files = lambda: [l for l in mock_log() if l["path"] == "/drive/v3/files"]
    ok = wait_for(lambda: len(files()) >= 3, 150, 0.3)
    check("scan started", bool(ok))
    api("POST", "/gws/drive/scan/cancel", {"id": sid})
    n0 = len(files())
    time.sleep(4)
    n1 = len(files())
    s = api("GET", "/gws/drive/scan/status?id=" + sid)[1]
    check("status cancelled", s["status"] == "cancelled", s["status"])
    check("stops within one page of cancel", n1 - n0 <= 2, (n0, n1))
    time.sleep(65)   # a further tick must not pick it up
    check("no further requests after a tick", len(files()) == n1, (n1, len(files())))
    check("still cancelled, not resurrected", api("GET", "/gws/drive/scan/status?id=" + sid)[1]["status"] == "cancelled")
    st, r2 = api("POST", "/gws/drive/scan/start", {"includeSharedDrives": False})
    check("new scan allowed after cancel", st == 200, (st, r2))
    api("POST", "/gws/drive/scan/cancel", {"id": r2.get("scanId")})


def scenario_kill():
    print("\n[kill] scenario 9 (waits out the 4 minute tick lock)")
    reset_scans()
    set_domain_users(["u%d@example.com" % i for i in range(40)] + [ADMIN_EMAIL])
    mock_config(filler_fixture(40, 0.4))
    st, r = api("POST", "/gws/drive/scan/start", {"includeSharedDrives": False})
    sid = r["scanId"]
    files = lambda: [l for l in mock_log() if l["path"] == "/drive/v3/files"]
    ok = wait_for(lambda: len(files()) >= 12, 150, 0.2)
    check("scan running", bool(ok))
    SERVER.kill9()
    before = [l["sub"] for l in files()]
    print("  killed PocketBase after %d file requests; restarting" % len(before))
    SERVER.start()
    TOK.clear()
    for who, em, pw in [("admin", ADMIN_EMAIL, ADMIN_PASS), ("help", HELP_EMAIL, HELP_PASS)]:
        TOK[who] = http("POST", PB + "/api/collections/users/auth-with-password", {"identity": em, "password": pw})[1]["token"]
    TOK["su"] = http("POST", PB + "/api/collections/_superusers/auth-with-password", {"identity": SU_EMAIL, "password": SU_PASS})[1]["token"]
    s0 = api("GET", "/gws/drive/scan/status?id=" + sid)[1]
    check("cursor survived the kill (targets already done)", s0["targetsDone"] >= 5, s0)
    s = wait_scan(sid, ("done", "failed"), 420)
    check("scan finished after restart", bool(s) and s["status"] == "done", s)
    after = [l["sub"] for l in files()]
    check("every user listed (41 incl. admin)", len(set(after)) == 41, len(set(after)))
    first_page = {}
    for sub in after:
        first_page[sub] = first_page.get(sub, 0) + 1
    # at most the user that was in flight is re-read; nobody else is
    dupes = [k for k, v in first_page.items() if v > 1]
    check("resumed from saved page: at most one user re-read", len(dupes) <= 1, dupes)
    check("filesSeen exact, no double counting of finished pages", s["filesSeen"] == 120, s["filesSeen"])
    st, fl_ = api("GET", "/gws/drive/exposure/files?scanId=%s&perPage=200" % sid)
    ids = [f["fileId"] for f in fl_["files"]]
    check("120 rows, no duplicate (scanId, fileId)", fl_["total"] == 120 and len(ids) == len(set(ids)), (fl_["total"], len(ids), len(set(ids))))
    check("exposedFiles equals the row count", s["exposedFiles"] == 120, s["exposedFiles"])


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
