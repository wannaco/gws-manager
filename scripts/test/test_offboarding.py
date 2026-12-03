#!/usr/bin/env python3
"""Offboarding Phase 1 end to end (docs/OFFBOARDING_PLAN.md).

Real PocketBase against the Google stand-in (scripts/test/mock_google.py).

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_offboarding.py

The Drive/Calendar transfer is polled by the once-a-minute worker, so the run
takes a couple of minutes.
"""
import json, os, sqlite3, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8095")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-offb-data")
os.environ.setdefault("MOCK_PORT", "9966")
import mock_google
import test_drive_exposure as t

check = t.check
GB = 1024 ** 3
DRIVE_ID, CAL_ID = "55656082996", "435070579839"


def U(i, **kw):
    d = {"id": i, "isAdmin": False, "isDelegatedAdmin": False, "suspended": False, "archived": False,
         "orgUnitPath": "/", "tokens": [], "asps": [], "messages": 0}
    d.update(kw)
    return d


def g(gid, name, members):
    return {"id": gid, "email": gid + "@example.com", "name": name,
            "members": [{"email": e, "role": r} for e, r in members]}


def small_mailbox(n, size):
    import base64
    msgs = [{"id": "m%d" % i, "labelIds": ["INBOX"], "raw": base64.urlsafe_b64encode(b"x" * size).decode().rstrip("=")} for i in range(n)]
    labels = [{"id": x, "name": x, "type": "system"} for x in ("INBOX", "SENT", "DRAFT", "UNREAD", "STARRED", "SPAM", "TRASH")]
    return {"messages": msgs, "labels": labels, "inserted": []}


def fixture():
    jane_tokens = [
        {"clientId": "c-crm", "displayText": "CRM Sync", "scopes": ["https://mail.google.com/"], "nativeApp": False, "anonymous": False},
        {"clientId": "c-drv", "displayText": "Backup tool", "scopes": ["https://www.googleapis.com/auth/drive"]},
        {"clientId": "c-sso", "displayText": "Slack", "scopes": ["openid", "email", "profile"]},
    ]
    files = [{"id": "j%d" % i, "name": "doc %d" % i, "shared": False, "permissions": []} for i in range(29)]
    files.append({"id": "scr1", "name": "Invoice automation", "mimeType": "application/vnd.google-apps.script", "shared": False, "permissions": []})
    users = {
        "jane@example.com": U("u-jane", tokens=jane_tokens, asps=[{"codeId": 1, "name": "Thunderbird"}], messages=40),
        "sam@example.com": U("u-sam"),
        "archive@example.com": U("u-arch"),
        "root@example.com": U("u-root", isAdmin=True),
        "gone@example.com": U("u-gone", suspended=True),
        "kate@example.com": U("u-kate"),
        "lee@example.com": U("u-lee"),
        "admin@example.com": U("u-admin", isAdmin=True),
    }
    groups = {x["id"]: x for x in [
        g("sales", "Sales", [("jane@example.com", "OWNER"), ("bob@example.com", "MEMBER")]),
        g("team", "Team", [("jane@example.com", "OWNER"), ("pat@example.com", "OWNER")]),
        g("announce", "Announce", [("jane@example.com", "MEMBER"), ("sam@example.com", "OWNER")]),
        g("ops", "Ops", [("jane@example.com", "OWNER"), ("sam@example.com", "MEMBER")]),
        g("kg", "Kate group", [("kate@example.com", "OWNER")]),
    ]}
    return {
        "admin": t.ADMIN_EMAIL,
        "users": {"jane@example.com": {"files": files}, "kate@example.com": {"files": []}, "lee@example.com": {"files": []},
                  "archive@example.com": {"files": []}},
        "drives": [],
        "dir": {"users": users, "groups": groups, "mailbox": {"jane@example.com": small_mailbox(40, 1000)},
                "apps": [{"id": DRIVE_ID, "name": "Drive and Docs"}, {"id": CAL_ID, "name": "Calendar"}, {"id": "1", "name": "Gmail"}],
                "storage": {
                    "jane@example.com": {"limit": "15000000000", "usage": str(5 * GB), "usageInDrive": str(3 * GB), "usageInDriveTrash": str(GB // 2)},
                    "archive@example.com": {"limit": "2000000", "usage": "1990000", "usageInDrive": "0", "usageInDriveTrash": "0"},
                    "sam@example.com": {"limit": str(100 * GB), "usage": "0", "usageInDrive": "0", "usageInDriveTrash": "0"}},
                "transfer_polls": 2},
    }


def dirstate():
    return t.http("GET", t.MOCK + "/__state")[1]["dir"]


def log():
    return t.mock_log()


def post(path, body, who="admin"):
    return t.api("POST", path, body, who)


def step(cid, name, dry=None, **kw):
    b = {"id": cid, "step": name}
    if dry is not None:
        b["dryRun"] = dry
    b.update(kw)
    return post("/gws/offboarding/step", b)


def new_case(user, succ="sam@example.com", archive=None, **opts):
    b = {"userEmail": user, "successorEmail": succ}
    if archive:
        b["archiveEmail"] = archive
    if opts:
        b["options"] = opts
    return post("/gws/offboarding/cases", b)


def writes_since(n):
    return [l for l in log()[n:] if l["m"] in ("PUT", "POST", "DELETE", "PATCH")]


def run():
    su = t.TOK["su"]
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    aid = db.execute("select id from users where email=?", (t.ADMIN_EMAIL,)).fetchone()[0]
    db.execute("UPDATE users SET webhookUrl=? WHERE id=?", (t.MOCK + "/hook", aid)); db.commit(); db.close()
    t.mock_config(fixture())

    print("\n[access] role guard, REST closed")
    routes = [("GET", "/gws/offboarding/cases", None), ("POST", "/gws/offboarding/cases", {}), ("GET", "/gws/offboarding/case?id=x", None),
              ("POST", "/gws/offboarding/case/update", {"id": "x"}), ("POST", "/gws/offboarding/step", {"id": "x"}),
              ("POST", "/gws/offboarding/cancel", {"id": "x"}), ("GET", "/gws/offboarding/log?id=x", None),
              ("GET", "/gws/offboarding/settings", None), ("POST", "/gws/offboarding/settings", {})]
    for m, p, b in routes:
        check("helpdesk 403 %s %s" % (m, p), t.http(m, t.PB + p, b, t.TOK["help"])[0] == 403)
        check("anonymous 401 %s %s" % (m, p), t.http(m, t.PB + p, b, None)[0] == 401)
        check("admin reachable %s %s" % (m, p), t.http(m, t.PB + p, b, t.TOK["admin"])[0] not in (401, 403))
    for c in ("offboardingCases", "offboardingLog", "offboardingArchived"):
        for who in ("help", "admin"):
            check("%s REST list blocked for %s" % (c, who), t.http("GET", t.PB + "/api/collections/%s/records" % c, None, t.TOK[who])[0] in (403, 404))

    print("\n[create case] validation (1)")
    check("super admin refused", new_case("root@example.com")[0] == 400)
    st, r = new_case("root@example.com"); check("  ...with the lock-out reason", "Super admins" in str(r), r)
    check("the tenant admin account refused", new_case("admin@example.com")[0] == 400)
    check("unknown user refused", new_case("nobody@example.com")[0] == 400)
    check("successor = user refused", new_case("jane@example.com", "jane@example.com")[0] == 400)
    check("archive = user refused", new_case("jane@example.com", archive="jane@example.com")[0] == 400)
    check("suspended successor refused", new_case("jane@example.com", "gone@example.com")[0] == 400)
    check("unknown successor refused", new_case("jane@example.com", "ghost@example.com")[0] == 400)
    st, case = new_case("jane@example.com", archive="archive@example.com",
                        handover={"autoReply": {"enabled": True}, "forwardTo": "sam@example.com", "delegateTo": "sam@example.com"})
    check("valid case created as draft", st == 200 and case["status"] == "draft" and case["archiveEmail"] == "archive@example.com", (st, case))
    cid = case["id"]
    st, dup = new_case("jane@example.com")
    check("second open case for the same user -> 409", st == 409, (st, dup))

    print("\n[inventory] (2)")
    n0 = len(log())
    st, r = step(cid, "inventory")
    inv = r["case"]["inventory"] if st == 200 else {}
    check("inventory runs without changing anything", st == 200 and not writes_since(n0), (st, writes_since(n0)))
    check("risky apps flagged by scope (mail + drive, not SSO-only)", inv.get("riskyApps") == 2 and
          sorted(a["name"] for a in inv["apps"] if a["risky"]) == ["Backup tool", "CRM Sync"], inv.get("apps"))
    check("app password counted", [p["name"] for p in inv["appPasswords"]] == ["Thunderbird"])
    so = sorted(x["email"] for x in inv["groups"] if x["soleOwner"])
    check("sole-owner groups flagged (not the co-owned one)", so == ["ops@example.com", "sales@example.com"], so)
    check("Apps Script project listed", [s["name"] for s in inv["scripts"]] == ["Invoice automation"], inv.get("scripts"))
    check("owned files counted", inv["drive"]["count"] == 30, inv.get("drive"))
    check("mail size is measured from the messages (40 x 1000 bytes), not from account storage", inv["mailSize"]["source"] == "sample" and
          inv["mailSize"]["exact"] is True and inv["mailSize"]["bytes"] == 40000, inv.get("mailSize"))
    check("the old storage-based figure (1.5 GB) is not what is reported", inv["mailSize"]["bytes"] < GB, inv.get("mailSize"))
    check("mail count from the profile", inv["mailCount"]["messages"] == 40, inv.get("mailCount"))
    check("low archive space warns", inv["archiveSpace"]["enough"] is False, inv.get("archiveSpace"))
    kinds = sorted(set(x["kind"] for x in inv["moveFirst"]))
    check("'Move these first' lists apps, scripts and groups", kinds == ["app", "group", "script"], kinds)
    check("Drive exposure noted as not scanned", inv["exposure"]["scanned"] is False, inv.get("exposure"))

    print("\n[cut access] gate + order + secrecy (3)")
    st, r = step(cid, "cut_access", False)
    check("refused until the apps are reviewed", st == 409 and r["error"] == "locked", (st, r))
    n0 = len(log())
    st, r = step(cid, "cut_access")                                           # dryRun omitted
    check("preview lists apps and app passwords", st == 200 and r["dryRun"] and r["result"]["plan"]["revokeApps"] == ["CRM Sync", "Backup tool", "Slack"] and
          r["result"]["plan"]["deleteAppPasswords"] == ["Thunderbird"], r)
    check("preview made no write call", not writes_since(n0), writes_since(n0))
    check("review checkbox saved", post("/gws/offboarding/case/update", {"id": cid, "appsReviewed": True})[1]["appsReviewed"] is True)
    n0 = len(log())
    st, r = step(cid, "cut_access", False)
    import urllib.parse as up
    seq = [(l["m"], up.unquote(l["path"].split("/v1/")[1])) for l in writes_since(n0)]
    # by the immutable Directory id: the address may be renamed later in the process
    exp = [("PUT", "users/u-jane"), ("DELETE", "users/u-jane/tokens/c-crm"), ("DELETE", "users/u-jane/tokens/c-drv"),
           ("DELETE", "users/u-jane/tokens/c-sso"), ("DELETE", "users/u-jane/asps/1"),
           ("POST", "users/u-jane/verificationCodes/invalidate"), ("POST", "users/u-jane/signOut")]
    check("real run: password, apps, app passwords, backup codes, sign out, in that order", seq == exp, seq)
    d = dirstate()["users"]["jane@example.com"]
    check("everything revoked", st == 200 and d["tokens"] == [] and d["asps"] == [] and d["signed_out"] and d["codes_invalidated"], d)
    pw = d.get("password", "")
    check("a random password of 32+ chars was set", len(pw) >= 32 and d.get("changePasswordAtNextLogin") is False)
    rec = t.http("GET", t.PB + "/api/collections/offboardingCases/records/" + cid, None, su)[1]
    logs = json.dumps(t.http("GET", t.PB + "/api/collections/offboardingLog/records?perPage=200", None, su)[1])
    hooks = json.dumps(t.http("GET", t.MOCK + "/__hooks")[1])
    check("the password is not in the response, the case, the log or the webhook",
          pw not in json.dumps(r) and pw not in json.dumps(rec) and pw not in logs and pw not in hooks)
    check("cut_access marked done", r["case"]["steps"]["cut_access"]["status"] == "done" and r["case"]["status"] == "in_progress", r["case"]["steps"])

    print("\n[handover] (4)")
    n0 = len(log())
    st, r = step(cid, "handover")
    check("handover preview plans 3 things, changes nothing", len(r["result"]["plan"]) == 3 and not writes_since(n0), r)
    st, r = step(cid, "handover", False)
    gm = dirstate()["gmail"]["jane@example.com"]
    check("auto-reply set with the successor in the text", gm["vacation"].get("enableAutoReply") is True and "sam@example.com" in gm["vacation"]["responseBodyHtml"], gm["vacation"])
    check("forwarding address created, then auto-forward enabled (leave in inbox)", gm["auto"].get("enabled") and gm["auto"]["emailAddress"] == "sam@example.com" and
          gm["auto"]["disposition"] == "leaveInInbox", gm["auto"])
    check("successor delegated", gm["delegates"] == ["sam@example.com"], gm["delegates"])
    st, r = step(cid, "handover", False)
    check("re-running handover is safe (already-exists is fine)", st == 200 and r["case"]["steps"]["handover"]["status"] == "done", (st, r.get("case", {}).get("steps", {}).get("handover")))
    check("options for a step that ran are locked", post("/gws/offboarding/case/update", {"id": cid, "options": {"handover": {}}})[0] == 409)

    print("\n[groups] (10)")
    n0 = len(log())
    st, r = step(cid, "groups")
    plan = {p["group"]: p for p in r["result"]["plan"]}
    check("preview: successor to own the sole-owner groups only", plan["sales@example.com"]["makeSuccessorOwner"] and plan["ops@example.com"]["makeSuccessorOwner"] and
          not plan["team@example.com"]["makeSuccessorOwner"] and not plan["announce@example.com"]["makeSuccessorOwner"], plan)
    check("preview changes nothing", not writes_since(n0))
    dd = dirstate(); dd["group_delete_fail"] = None
    st, r = step(cid, "groups", False)
    gs = dirstate()["groups"]
    role = lambda gid, e: next((m["role"] for m in gs[gid]["members"] if m["email"] == e), None)
    check("sam is OWNER of Sales (added) and Ops (promoted from member)", role("sales", "sam@example.com") == "OWNER" and role("ops", "sam@example.com") == "OWNER", gs["sales"]["members"])
    check("Team keeps its other owner, Announce unchanged", role("team", "pat@example.com") == "OWNER" and role("announce", "sam@example.com") == "OWNER")
    check("jane removed from every group", all(role(x, "jane@example.com") is None for x in ("sales", "team", "announce", "ops")), gs)
    check("groups step done", r["case"]["steps"]["groups"]["status"] == "done", r["case"]["steps"]["groups"])

    print("\n[transfer] request exact, worker polls (9)")
    st, r = step(cid, "transfer")
    exp_body = {"oldOwnerUserId": "u-jane", "newOwnerUserId": "u-sam", "applicationDataTransfers": [
        {"applicationId": DRIVE_ID, "applicationTransferParams": [{"key": "PRIVACY_LEVEL", "value": ["PRIVATE", "SHARED"]}]},
        {"applicationId": CAL_ID, "applicationTransferParams": [{"key": "RELEASE_RESOURCES", "value": ["TRUE"]}]}]}
    check("preview shows the exact request", r["result"]["request"] == exp_body, r["result"].get("request"))
    n0 = len(log())
    st, r = step(cid, "transfer", False)
    posts = [l for l in writes_since(n0) if l["path"].endswith("/transfers")]
    check("real run POSTs exactly that body, once", len(posts) == 1 and posts[0]["body"] == exp_body, posts)
    check("step is running, returns at once", r["case"]["steps"]["transfer"]["status"] == "running" and r["result"]["transferId"], r["case"]["steps"]["transfer"])
    st, again = step(cid, "transfer", False)
    check("cannot start it twice", st == 409, (st, again))

    print("\n[suspend gate] (11) while transfer runs and archive is neither done nor skipped")
    st, r = step(cid, "suspend", False)
    check("suspend locked (address not moved or skipped)", st == 409 and "Move the address" in r["message"], (st, r))
    st, r = post("/gws/offboarding/step", {"id": cid, "step": "move_address", "skip": True})
    check("moving the address can be skipped explicitly", st == 200 and r["case"]["steps"]["move_address"]["status"] == "skipped", (st, r))
    st, r = step(cid, "suspend", False)
    check("suspend locked (archive not done or skipped)", st == 409 and "Archive" in r["message"], (st, r))
    st, r = step(cid, "archive_mail", False, skip=True) if False else post("/gws/offboarding/step", {"id": cid, "step": "archive_mail", "skip": True})
    check("archive can be skipped explicitly", st == 200 and r["case"]["steps"]["archive_mail"]["status"] == "skipped", (st, r))
    st, r = step(cid, "suspend", False)
    check("suspend still locked while the transfer runs", st == 409 and "Transfer" in r["message"], (st, r))

    print("\n[second case] keepMemberships + failure keeps an owner")
    st, k = new_case("kate@example.com", groups={"keepMemberships": True})
    kid = k["id"]
    step(kid, "inventory")
    st, r = step(kid, "groups", False)
    kg = dirstate()["groups"]["kg"]["members"]
    check("keepMemberships: kate stays in her group", any(m["email"] == "kate@example.com" for m in kg), kg)
    check("...but sam became owner so it has a successor owner", any(m["email"] == "sam@example.com" and m["role"] == "OWNER" for m in kg), kg)

    print("\n[missing scope] (15)")
    fx = fixture(); fx["dir"]["users"]["lee@example.com"]["tokens"] = []
    # keep state of the running first case: only add the missing-scope flag
    cfgd = t.http("GET", t.MOCK + "/__state")[1]
    cfgd["dwd_missing"] = ["https://www.googleapis.com/auth/admin.datatransfer"]
    st0, _ = t.http("POST", t.MOCK + "/__config", cfgd)
    st, l = new_case("lee@example.com")
    lid = l["id"]
    step(lid, "inventory")
    st, r = step(lid, "transfer", False)
    check("transfer without the scope -> exact scope in the error", st == 400 and r["error"] == "scope_not_authorised" and
          r["needsScope"] == "https://www.googleapis.com/auth/admin.datatransfer", (st, r))
    rec = t.http("GET", t.PB + "/api/collections/offboardingCases/records/" + lid, None, su)[1]
    check("the step is marked failed with the reason", json.loads(json.dumps(rec["steps"]))["transfer"]["status"] == "failed", rec["steps"])
    cfgd["dwd_missing"] = ["https://www.googleapis.com/auth/gmail.metadata"]
    t.http("POST", t.MOCK + "/__config", cfgd)
    st, r = step(lid, "inventory")
    inv2 = r["case"]["inventory"]
    check("a missing scope on one item does not stop the inventory", st == 200 and any(e["item"] == "mail count" and "gmail.metadata" in e["needsScope"] for e in inv2["errors"]) and
          inv2["drive"] is not None, inv2.get("errors"))
    check("without sampling, mail size falls back to a labelled UPPER BOUND", inv2["mailSize"]["source"] == "storage" and inv2["mailSize"]["upperBound"] is True, inv2.get("mailSize"))
    cfgd["dwd_missing"] = []
    t.http("POST", t.MOCK + "/__config", cfgd)
    post("/gws/offboarding/cancel", {"id": lid})
    st, r = step(lid, "inventory")
    check("a cancelled case accepts no more steps", st == 409, (st, r))

    print("\n[worker] transfer completes (9)")
    done = t.wait_for(lambda: (lambda s: s if s[0] == 200 and s[1]["steps"]["transfer"]["status"] in ("done", "failed") else None)(
        t.api("GET", "/gws/offboarding/case?id=" + cid)), 240, 4)
    check("the worker moved the transfer to done", bool(done) and done[1]["steps"]["transfer"]["status"] == "done", done and done[1]["steps"]["transfer"])

    print("\n[suspend] last")
    st, r = step(cid, "suspend")
    check("preview changes nothing", st == 200 and r["dryRun"] and dirstate()["users"]["jane@example.com"]["suspended"] is False)
    st, r = step(cid, "suspend", False)
    check("suspended", st == 200 and dirstate()["users"]["jane@example.com"]["suspended"] is True, (st, r))
    check("case finished", r["case"]["status"] == "done", r["case"]["status"])
    check("a finished case is closed to further steps", step(cid, "cut_access", False)[0] == 409)

    print("\n[log + webhook] (3)")
    st, lg = t.api("GET", "/gws/offboarding/log?id=" + cid)
    acts = [(x["action"], x["dryRun"]) for x in lg["log"]]
    check("log has the case and every real step", all((a, False) in acts for a in ("createCase", "cutAccess", "handover", "groups", "transfer", "suspend", "skip")), acts)
    check("previews are logged as previews", ("cutAccess", True) in acts and ("handover", True) in acts)
    hk = json.loads(json.dumps(t.http("GET", t.MOCK + "/__hooks")[1]["hooks"]))
    text = " ".join(hk)
    check("webhook fired for real runs with readable labels", "Offboarding: Access Cut" in text and "Offboarding: User Suspended" in text and "Offboarding Case Opened" in text, text[:300])
    check("webhook did NOT fire for previews or the read-only inventory", "Inventory" not in text, text[:200])

    print("\n[settings]")
    st, s = t.api("GET", "/gws/offboarding/settings")
    check("defaults", s["closeDelayDays"] == 30 and s["archiveRetentionDays"] == 90, s)
    check("invalid delay rejected", post("/gws/offboarding/settings", {"closeDelayDays": 0})[0] == 400)
    st, s = post("/gws/offboarding/settings", {"closeDelayDays": 14, "defaultArchiveEmail": "archive@example.com"})
    check("settings saved", st == 200 and s["closeDelayDays"] == 14 and s["defaultArchiveEmail"] == "archive@example.com", s)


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
