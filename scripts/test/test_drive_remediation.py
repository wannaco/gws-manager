#!/usr/bin/env python3
"""Drive exposure Phase 2: remediation with dry run and undo.

Same harness as test_drive_exposure.py (real PocketBase + the Google stand-in).
Exposure rows are seeded directly, so only the >25-file bulk job needs the
once-a-minute cron.

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_drive_remediation.py
"""
import json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8097")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-drive-rem-data")
os.environ.setdefault("MOCK_PORT", "9933")
import mock_google
import test_drive_exposure as t

check = t.check
FULL = "https://www.googleapis.com/auth/drive"
ALICE = "alice@example.com"


def perm(i, typ, role="reader", **kw):
    d = {"id": i, "type": typ, "role": role}
    d.update(kw)
    return d


def file_perms(extra=()):
    base = [perm("own", "user", "owner", emailAddress=ALICE),
            perm("ua", "user", emailAddress="a@gmail.com"),
            perm("ub", "user", emailAddress="b@outlook.com"),
            perm("uint", "user", emailAddress="frank@example.com"),
            perm("dp", "domain", domain="partner.org"),
            perm("anyoneWithLink", "anyone", "writer", allowFileDiscovery=False),
            dict(perm("uc", "user", emailAddress="c@gmail.com"), permissionDetails=[{"inherited": True}])]
    return base + list(extra)


def mkfile(fid, perms=None, **kw):
    f = {"id": fid, "name": "File " + fid, "shared": True, "permissions": perms if perms is not None else file_perms()}
    f.update(kw)
    return f


def fixture(files):
    return {"admin": t.ADMIN_EMAIL, "users": {ALICE: {"files": files}}, "drives": []}


def state_perms(fid):
    st = t.http("GET", t.MOCK + "/__state")[1]
    f = next(x for x in st["users"][ALICE]["files"] if x["id"] == fid)
    return f.get("perm_objects", f["permissions"])


def ids_of(fid):
    return sorted(p["id"] for p in state_perms(fid))


def seed(scan_id, fid, name=None, **kw):
    d = {"scanId": scan_id, "fileId": fid, "name": name or "File " + fid, "mimeType": "text/plain",
         "webViewLink": "https://drive.google.com/file/d/%s/view" % fid, "location": "my_drive",
         "ownerEmail": ALICE, "driveId": "", "driveName": "", "actingAs": ALICE, "classes": ["external_user"],
         "externalEmails": ["a@gmail.com"], "externalDomains": ["gmail.com"], "permissions": [],
         "isPublic": False, "hasLink": True, "hasExternalUser": True, "hasExternalDomain": True,
         "isFolder": False, "isMembership": False, "remediated": False}
    d.update(kw)
    st, r = t.http("POST", t.PB + "/api/collections/driveExposures/records", d, t.TOK["su"])
    assert st == 200, r
    return r["id"]


def remediate(ids, action, dry=None, **extra):
    body = {"exposureIds": ids, "action": action}
    if dry is not None:
        body["dryRun"] = dry
    body.update(extra)
    return t.api("POST", "/gws/drive/remediate", body)


def writes():
    return [l for l in t.mock_log() if l["m"] in ("DELETE", "POST") and "/permissions" in l["path"]]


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


def run():
    su = t.TOK["su"]
    st, scan = t.http("POST", t.PB + "/api/collections/driveScans/records", {
        "kind": "scan", "status": "done", "createdBy": "x", "phase": "done", "emails": [], "drives": [], "failed": [],
        "internalDomains": ["example.com"], "startedAt": "2026-11-29 10:00:00.000Z"}, su)
    sid = scan["id"]
    names = ["A", "B", "C", "D", "E", "G", "H", "I", "M"]
    files = [mkfile(n) for n in names]
    files[1]["permissions"] = file_perms([perm("ux", "user", emailAddress="x@partner.org")])        # B
    files[7]["permissions"] = [perm("own", "user", "owner", emailAddress=ALICE),                   # I: already clean
                               perm("uint", "user", emailAddress="frank@example.com")]
    files[5]["block_create"] = True                                                                 # G: Google will refuse the undo
    t.mock_config(fixture(files))
    E = {n: seed(sid, n) for n in names}

    print("\n[access] new routes")
    for m, p, b in [("POST", "/gws/drive/remediate", {}), ("GET", "/gws/drive/remediations", None),
                    ("POST", "/gws/drive/remediations/undo", {})]:
        check("helpdesk 403 %s %s" % (m, p), t.http(m, t.PB + p, b, t.TOK["help"])[0] == 403)
        check("anonymous 401 %s %s" % (m, p), t.http(m, t.PB + p, b, None)[0] == 401)
        check("admin reachable %s %s" % (m, p), t.http(m, t.PB + p, b, t.TOK["admin"])[0] not in (401, 403))

    print("\n[validation]")
    st, r = remediate([E["A"]], "nope")
    check("unknown action -> 400", st == 400, (st, r))
    st, r = remediate([E["A"]], "remove_external_domain", options={"domain": "example.com"})
    check("cannot remove your own domain -> 400", st == 400, (st, r))
    st, r = remediate([E["A"]], "remove_external_domain", options={})
    check("domain required -> 400", st == 400, (st, r))
    st, r = remediate([E["A"]], "restrict_link", options={"linkTo": "everyone"})
    check("bad linkTo -> 400", st == 400, (st, r))
    st, r = remediate([], "remove_external_users")
    check("no files -> 400", st == 400, (st, r))

    print("\n[dry run] default, writes nothing (12)")
    t.mock_config(fixture(files))      # also resets the request log
    st, r = remediate([E["A"]], "remove_external_users")                # dryRun omitted
    check("dryRun omitted behaves as dry run", st == 200 and r["dryRun"] is True, (st, r))
    check("plan lists the 2 external users; the inherited one is skipped, not planned", r["results"][0]["removed"] == 2 and
          r["results"][0]["skipped"] == [{"permissionId": "uc", "reason": "inherited"}], r["results"])
    check("dry run made ZERO write calls", not writes(), writes())
    check("permissions untouched", ids_of("A") == sorted(p["id"] for p in file_perms()))
    st, h_ = t.api("GET", "/gws/drive/remediations?batchId=" + r["batchId"])
    check("dry run is in history, marked dryRun, not undoable", h_["total"] == 1 and h_["remediations"][0]["dryRun"] and
          not h_["remediations"][0]["canUndo"], h_)

    print("\n[real runs] exact ids removed")
    st, rA = remediate([E["A"]], "remove_external_users", False)
    check("A: removed exactly the external users", st == 200 and rA["results"][0]["status"] == "done" and
          ids_of("A") == sorted(["own", "uint", "dp", "anyoneWithLink", "uc"]), (st, ids_of("A")))
    st, rB = remediate([E["B"]], "remove_external_domain", False, options={"domain": "partner.org"})
    check("B: removed the domain grant and a user of that domain, nothing else",
          ids_of("B") == sorted(["own", "ua", "ub", "uint", "anyoneWithLink", "uc"]), ids_of("B"))
    st, rC = remediate([E["C"]], "restrict_link", False, options={"linkTo": "domain"})
    pc = {p["id"]: p for p in state_perms("C")}
    dom = [p for p in pc.values() if p["type"] == "domain" and p["domain"] == "example.com"]
    check("C: link removed, domain-only grant added with the SAME role",
          "anyoneWithLink" not in pc and len(dom) == 1 and dom[0]["role"] == "writer" and dom[0]["allowFileDiscovery"] is False, pc)
    st, rD = remediate([E["D"]], "restrict_link", False, options={"linkTo": "restricted"})
    check("D: link removed, nothing added", "anyoneWithLink" not in ids_of("D") and
          not any(p["id"].startswith("new") for p in state_perms("D")), ids_of("D"))
    st, rE = remediate([E["E"]], "remove_all_external", False)
    check("E: every external permission gone, inherited one skipped and recorded",
          ids_of("E") == sorted(["own", "uint", "uc"]) and rE["results"][0]["skipped"] == [{"permissionId": "uc", "reason": "inherited"}],
          (ids_of("E"), rE["results"][0]["skipped"]))
    ex = t.http("GET", t.PB + "/api/collections/driveExposures/records/" + E["E"], None, su)[1]
    check("E: marked remediated (only an inherited grant remains)", ex.get("remediated") is True, ex.get("remediated"))
    ex = t.http("GET", t.PB + "/api/collections/driveExposures/records/" + E["A"], None, su)[1]
    check("A: NOT remediated (domain and link grants remain)", ex.get("remediated") is False)
    check("every change used sendNotificationEmail=false on creates", all(
        l["q"].get("sendNotificationEmail") == "false" for l in writes() if l["m"] == "POST"))
    check("all writes used supportsAllDrives=true", all(l["q"].get("supportsAllDrives") == "true" for l in writes()))

    print("\n[current state wins] file changed since the scan")
    t.mock_log()
    n0 = len(writes())
    st, rI = remediate([E["I"]], "remove_external_users", False)
    check("I: already clean -> skipped, no write calls", rI["results"][0]["status"] == "skipped" and len(writes()) == n0, rI["results"])
    ex = t.http("GET", t.PB + "/api/collections/driveExposures/records/" + E["I"], None, su)[1]
    check("I: marked remediated", ex.get("remediated") is True)
    mem = seed(sid, "D9", name="(Shared Drive membership)", isMembership=True, location="shared_drive", actingAs="")
    st, rM = remediate([mem], "remove_all_external", False)
    check("membership rows are never changed", rM["results"][0]["status"] == "skipped", rM["results"])

    print("\n[undo] (12)")
    st, u1 = t.api("POST", "/gws/drive/remediations/undo", {"ids": [rA["results"][0]["id"]]})
    check("A: undo reports undone", st == 200 and u1["results"][0]["status"] == "undone", (st, u1))
    mails = sorted(p.get("emailAddress", "") for p in state_perms("A") if p["type"] == "user")
    check("A: external users re-created", "a@gmail.com" in mails and "b@outlook.com" in mails, mails)
    posts = [l for l in writes() if l["m"] == "POST" and l["path"].endswith("/A/permissions")]
    check("undo creates sent sendNotificationEmail=false", posts and all(l["q"].get("sendNotificationEmail") == "false" for l in posts), posts)
    st, u2 = t.api("POST", "/gws/drive/remediations/undo", {"ids": [rC["results"][0]["id"]]})
    pc = state_perms("C")
    check("C: replacement domain grant deleted and the public link restored",
          not [p for p in pc if p["type"] == "domain" and p["domain"] == "example.com"] and
          any(p["type"] == "anyone" and p["role"] == "writer" for p in pc), pc)
    st, u3 = t.api("POST", "/gws/drive/remediations/undo", {"ids": [rA["results"][0]["id"]]})
    check("undoing twice is a no-op", u3["results"][0].get("note") == "already undone", u3)
    ex = t.http("GET", t.PB + "/api/collections/driveExposures/records/" + E["E"], None, su)[1]
    st, uE = t.api("POST", "/gws/drive/remediations/undo", {"ids": [rE["results"][0]["id"]]})
    ex = t.http("GET", t.PB + "/api/collections/driveExposures/records/" + E["E"], None, su)[1]
    check("undo clears the remediated flag", ex.get("remediated") is False)
    st, ud = t.api("POST", "/gws/drive/remediations/undo", {"ids": [h_["remediations"][0]["id"]]})
    check("undo of a dry run is a no-op", ud["results"][0].get("note", "").startswith("dry run"), ud)

    print("\n[undo refused by Google] others still undone")
    st, rb = remediate([E["H"], E["G"]], "remove_external_users", False)
    check("batch of two applied", st == 200 and rb["filesChanged"] == 2, rb)
    st, ub = t.api("POST", "/gws/drive/remediations/undo", {"batchId": rb["batchId"]})
    by = {x["fileId"]: x for x in ub["results"]}
    check("G (Google refuses) -> undo_failed with the error", by["G"]["status"] == "undo_failed" and by["G"]["error"], ub)
    check("H still undone despite G failing", by["H"]["status"] == "undone", ub)
    st, hh = t.api("GET", "/gws/drive/remediations?batchId=" + rb["batchId"])
    check("history shows undone and undo_failed", sorted(x["status"] for x in hh["remediations"]) == ["undo_failed", "undone"], hh)

    print("\n[filter selection]")
    st, rf = t.api("POST", "/gws/drive/remediate", {"filter": {"scanId": sid, "owner": ALICE}, "action": "remove_all_external"})
    check("filter resolves ids server-side (dry run)", st == 200 and rf["dryRun"] and rf["files"] >= 5, (st, rf))

    print("\n[bulk job] more than 25 files (11)")
    t.mock_config(fixture([mkfile("N%d" % i) for i in range(30)]))
    bulk = [seed(sid, "N%d" % i) for i in range(30)]
    st, r = remediate(bulk, "remove_external_users", False)
    check("real run of 30 without confirmation -> 400", st == 400 and r["error"] == "confirm_required", (st, r))
    st, r = remediate(bulk, "remove_external_users", False, confirmCount=29)
    check("wrong confirmation number -> 400", st == 400, (st, r))
    st, r = remediate(bulk, "remove_external_users", False, confirmCount=30)
    check("confirmed -> queued as a job", st == 200 and r.get("job") and r.get("jobId"), (st, r))
    jid = r.get("jobId")
    st, r2 = remediate(bulk, "remove_external_users", False, confirmCount=30)
    check("second job while one is active -> 409", st == 409, (st, r2))
    job = t.wait_for(lambda: (lambda s: s if s[0] == 200 and s[1]["status"] in ("done", "failed", "cancelled") else None)(
        t.api("GET", "/gws/drive/scan/status?id=" + jid)), 300, 3)
    check("job finished done", bool(job) and job[1]["status"] == "done", job)
    if job:
        check("job counted every file", job[1]["done"] == 30 and job[1]["total"] == 30, job[1])
        check("all 30 files lost exactly the external users", all(
            ids_of("N%d" % i) == sorted(["own", "uint", "dp", "anyoneWithLink", "uc"]) for i in range(30)))
        st, hb = t.api("GET", "/gws/drive/remediations?batchId=" + jid + "&perPage=100")
        check("30 history rows under the job id", hb["total"] == 30, hb["total"])
        st, ub = t.api("POST", "/gws/drive/remediations/undo", {"batchId": jid})
        check("batch undo is capped per call and reports what remains", ub["undone"] == 30 or ub["remaining"] > 0, ub)

    print("\n[write scope missing] (13)")
    fx = fixture([mkfile("W")])
    fx["dwd_write_fail"] = True
    t.mock_config(fx)
    w = seed(sid, "W")
    st, r = remediate([w], "remove_external_users", False)
    check("missing drive scope -> clear error naming the scope", st == 400 and r["error"] == "scope_not_authorised" and
          r["needsScope"] == FULL, (st, r))
    check("nothing changed", not writes())


if __name__ == "__main__":
    main()
