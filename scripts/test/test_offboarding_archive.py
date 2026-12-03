#!/usr/bin/env python3
"""Offboarding Phase 2: the mail archive, through the REAL Go sidecar.

  SIDECAR_BIN=/path/to/signer PB_BIN=/path/to/pocketbase \
    python3 scripts/test/test_offboarding_archive.py

Build the sidecar for this machine with:  (cd sidecar && go build -o /tmp/signer .)
The archive is worked by the once-a-minute cron, and the SIGKILL scenario waits out
the 4 minute lock a killed tick leaves, so this takes about ten minutes.
"""
import base64, json, os, signal, sqlite3, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8094")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-offb-arch-data")
os.environ.setdefault("MOCK_PORT", "9988")
SIDECAR_PORT = int(os.environ.get("SIDECAR_PORT", "9987"))
os.environ["GWS_COPY_URL"] = "http://127.0.0.1:%d/gmail/copy" % SIDECAR_PORT
import mock_google
import test_drive_exposure as t
import test_offboarding as o

check = t.check
SIDECAR_BIN = os.environ.get("SIDECAR_BIN", "/tmp/signer")
ARCHIVE = "archive@example.com"
SIDECAR = None


def b64u(b):
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def raw_for(owner, i):
    # deliberately not valid UTF-8: the archive must be byte for byte
    return (("From: x@y.com\r\nDate: Mon, 02 Jan 2023 10:%02d:00 +0000\r\nSubject: %s msg %d\r\n\r\n" % (i % 60, owner, i)).encode() +
            bytes(range(256)) * 3 + b"\x00\xff\xfe" + owner.encode())


def mailbox(owner, n, spam=0):
    labels = [{"id": x, "name": x, "type": "system"} for x in ("INBOX", "SENT", "DRAFT", "UNREAD", "STARRED", "SPAM", "TRASH", "IMPORTANT", "CATEGORY_PROMOTIONS")]
    labels += [{"id": "Label_10", "name": "Clients", "type": "user"}, {"id": "Label_11", "name": "Projects/2025", "type": "user"}]
    msgs = []
    for i in range(n):
        ls = ["INBOX"] if i % 3 == 0 else (["SENT"] if i % 3 == 1 else [])
        if i % 50 == 0: ls.append("DRAFT")
        if i % 7 == 0: ls.append("Label_10")
        if i % 11 == 0: ls.append("Label_11")
        if i % 5 == 0: ls.append("UNREAD")
        if i % 13 == 0: ls.append("STARRED")
        if i % 17 == 0: ls.append("CATEGORY_PROMOTIONS")        # not mapped: must be dropped
        msgs.append({"id": "%s-%d" % (owner, i), "labelIds": ls, "raw": b64u(raw_for(owner, i))})
    for j in range(spam):
        msgs.append({"id": "%s-spam%d" % (owner, j), "labelIds": ["SPAM"], "raw": b64u(raw_for(owner, 90000 + j))})
    return {"messages": msgs, "labels": labels, "inserted": []}


def fixture(sizes, spam=0, **dirkw):
    fx = o.fixture()
    d = fx["dir"]
    d["mailbox"] = {}
    for who, n in sizes.items():
        if who not in d["users"]:
            d["users"][who] = o.U("u-" + who.split("@")[0])
        d["mailbox"][who] = mailbox(who.split("@")[0], n, spam if who.startswith("jane") else 0)
    for k, v in dirkw.items():
        d[k] = v
    fx["users"].update({w: {"files": []} for w in sizes})
    return fx


def state():
    return t.http("GET", t.MOCK + "/__state")[1]["dir"]


def start_sidecar():
    global SIDECAR
    env = dict(os.environ)
    env["SIGNER_ADDR"] = "127.0.0.1:%d" % SIDECAR_PORT
    env["GWS_API_BASE"] = t.MOCK
    SIDECAR = subprocess.Popen([SIDECAR_BIN], env=env, stdout=open("/tmp/gws-sidecar-test.log", "ab"), stderr=subprocess.STDOUT)
    for _ in range(50):
        try:
            import socket
            socket.create_connection(("127.0.0.1", SIDECAR_PORT), 1).close()
            return
        except OSError:
            time.sleep(0.2)
    raise SystemExit("sidecar did not start")


def case(user, archive=ARCHIVE, **opts):
    st, c = o.new_case(user, "sam@example.com", archive=archive, **opts)
    assert st == 200, c
    return c["id"]


def view(cid):
    return t.api("GET", "/gws/offboarding/case?id=" + cid)[1]


def wait_step(cid, timeout=420):
    return t.wait_for(lambda: (lambda v: v if v["steps"]["archive_mail"]["status"] in ("done", "failed") else None)(view(cid)), timeout, 4)


def count_rows(cid):
    r = t.http("GET", t.PB + "/api/collections/offboardingArchived/records?perPage=1&filter=" + "caseId%3D%22" + cid + "%22", None, t.TOK["su"])[1]
    return r.get("totalItems")


def run():
    su = t.TOK["su"]
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    db.execute("UPDATE users SET webhookUrl=? WHERE email=?", (t.MOCK + "/hook", t.ADMIN_EMAIL)); db.commit(); db.close()
    t.mock_config(fixture({"jane@example.com": 1234, "kate@example.com": 300, "lee@example.com": 0, "pat@example.com": 5, ARCHIVE: 0},
                          spam=12, insert_delay=0.06, rate_limit_after=None))
    st, _ = t.http("GET", t.MOCK + "/__state")

    print("\n[preview] nothing is written")
    jid = case("jane@example.com")
    kid = case("kate@example.com")
    n0 = len(t.mock_log())
    st, r = o.step(jid, "archive_mail")
    plan = r["result"]["plan"]
    check("preview plans the parent label", st == 200 and r["dryRun"] and plan["parentLabel"].startswith("Offboarded/jane@example.com ("), (st, r))
    check("preview made no write call", not o.writes_since(n0))
    check("archive step not started by a preview", view(jid)["steps"]["archive_mail"]["status"] == "pending")

    print("\n[archive] 1,234 messages (5), two cases on one archive account (8), rate limit (6)")
    # rate limit once, inside Kate's run
    d = state()
    d["rate_limit_after"] = 1234 + 100
    t.http("POST", t.MOCK + "/__config", dict(t.http("GET", t.MOCK + "/__state")[1], dir=d))
    st, r = o.step(jid, "archive_mail", False)
    check("run starts and returns at once", st == 200 and r["case"]["steps"]["archive_mail"]["status"] == "running", (st, r))
    st, r = o.step(kid, "archive_mail", False)
    check("second case on the same archive account also starts", st == 200)
    seen = set()
    vj = None
    t0 = time.time()
    while time.time() - t0 < 420:
        vj = view(jid)
        c = vj["archive"]["copied"]
        if 0 < c < 1234:
            seen.add(c)
        if vj["steps"]["archive_mail"]["status"] in ("done", "failed"):
            break
        time.sleep(2)
    check("progress is visible while it runs (counters update mid-copy, not only at the end)", len(seen) >= 3, sorted(seen)[:10])
    check("Jane's archive finished done", bool(vj) and vj["steps"]["archive_mail"]["status"] == "done", vj and vj["steps"]["archive_mail"])
    saw_pause = False
    vk = None
    t0 = time.time()
    while time.time() - t0 < 420:
        vk = view(kid)
        if vk["archive"]["pausedUntil"]:
            saw_pause = True
        if vk["steps"]["archive_mail"]["status"] in ("done", "failed"):
            break
        time.sleep(3)
    check("Kate's archive finished done after the rate limit", vk["steps"]["archive_mail"]["status"] == "done", vk["steps"]["archive_mail"])
    saw_pause = {"v": saw_pause}

    d = state()
    ins = d["mailbox"][ARCHIVE]["inserted"]
    src_j = [m for m in d["mailbox"]["jane@example.com"]["messages"] if "SPAM" not in m["labelIds"]]
    src_k = d["mailbox"]["kate@example.com"]["messages"]
    jane_ins = [x for x in ins if base64.b64decode(x["raw"]).endswith(b"jane")]
    kate_ins = [x for x in ins if base64.b64decode(x["raw"]).endswith(b"kate")]
    check("Jane: exactly 1,234 inserts (the 12 spam are excluded by default)", len(jane_ins) == 1234, len(jane_ins))
    dec_src = [base64.urlsafe_b64decode(m["raw"] + "=" * (-len(m["raw"]) % 4)) for m in src_j]
    dec_ins = [base64.b64decode(x["raw"]) for x in jane_ins]
    check("Jane: every message's bytes identical to the source (incl. non-UTF-8), in order", dec_ins == dec_src)
    check("Kate: exactly 300 inserts, no duplicates after the rate limit", len(kate_ins) == 300 and len(set(x["raw"] for x in kate_ins)) == 300, len(kate_ins))
    check("rate limit was hit and the case was paused (not failed)", d.get("rate_limit_fired") is True and saw_pause["v"] is True, (d.get("rate_limit_fired"), saw_pause))
    check("one case at a time: all of Jane's copies come before any of Kate's", all(base64.b64decode(x["raw"]).endswith(b"jane") for x in ins[:1234]) and
          all(base64.b64decode(x["raw"]).endswith(b"kate") for x in ins[1234:]), None)
    check("internalDateSource=dateHeader and multipart upload on every insert", all(x["internalDateSource"] == "dateHeader" and x["uploadType"] == "multipart" for x in ins))

    labs = {l["id"]: l["name"] for l in d["mailbox"][ARCHIVE]["labels"]}
    parent = [l["name"] for l in d["mailbox"][ARCHIVE]["labels"] if l["name"].startswith("Offboarded/jane@example.com (")][0]
    by_name = {v: k for k, v in labs.items()}
    check("sublabels created: Inbox, Sent, Drafts, Clients, Projects/2025", all((parent + "/" + n) in by_name for n in ("Inbox", "Sent", "Drafts", "Clients", "Projects/2025")), sorted(by_name))
    bad_ids = {"INBOX", "SENT", "DRAFT", "SPAM", "TRASH", "IMPORTANT", "CATEGORY_PROMOTIONS"}
    check("the archive account's own INBOX/SENT/DRAFT are never applied", all(not (set(x["labelIds"]) & bad_ids) for x in ins), [x["labelIds"] for x in ins if set(x["labelIds"]) & bad_ids][:2])
    check("every message is filed under the parent label", all(by_name[parent] in x["labelIds"] for x in jane_ins))
    ok_labels = True
    for i, (m, x) in enumerate(zip(src_j, jane_ins)):
        want = set(m["labelIds"]) & {"UNREAD", "STARRED"}
        got = set(x["labelIds"]) & {"UNREAD", "STARRED"}
        if want != got:
            ok_labels = False
        if ("INBOX" in m["labelIds"]) != ((parent + "/Inbox") in [labs[l] for l in x["labelIds"] if l in labs]):
            ok_labels = False
        if ("Label_10" in m["labelIds"]) != ((parent + "/Clients") in [labs[l] for l in x["labelIds"] if l in labs]):
            ok_labels = False
    check("read and starred state and label mapping preserved for every message", ok_labels)
    check("the archive account's own mailbox was not touched", d["mailbox"][ARCHIVE]["messages"] == [])
    check("the case counters match", vj["archive"]["listed"] == 1234 and vj["archive"]["copied"] == 1234 and vk["archive"]["copied"] == 300, (vj["archive"], vk["archive"]))
    check("one dedupe row per message", count_rows(jid) == 1234 and count_rows(kid) == 300, (count_rows(jid), count_rows(kid)))
    hooks = " ".join(t.http("GET", t.MOCK + "/__hooks")[1]["hooks"])
    check("the webhook was told when each archive started and when it finished", hooks.count("Offboarding: Mail Archive Started") == 2 and hooks.count("Offboarding: Mail Archived") == 2, (hooks.count("Started"), hooks.count("Mail Archived")))

    print("\n[suspend gate] archive done -> suspend no longer blocked by it")
    o.post("/gws/offboarding/step", {"id": jid, "step": "move_address", "skip": True})
    st, r = o.step(jid, "suspend", False)
    check("suspend still waits for the transfer, not the archive", st == 409 and "Transfer" in r["message"], (st, r))

    print("\n[missing scope] (15)")
    t.http("POST", t.MOCK + "/__config", dict(t.http("GET", t.MOCK + "/__state")[1], dwd_missing=["https://www.googleapis.com/auth/gmail.insert"]))
    pid = case("pat@example.com")
    o.step(pid, "archive_mail", False)
    vp = wait_step(pid, 150)
    check("archive fails naming the scopes to add", bool(vp) and vp["steps"]["archive_mail"]["status"] == "failed" and
          "gmail.insert" in vp["steps"]["archive_mail"]["error"], vp and vp["steps"]["archive_mail"])
    t.http("POST", t.MOCK + "/__config", dict(t.http("GET", t.MOCK + "/__state")[1], dwd_missing=[]))

    print("\n[SIGKILL] mid-copy, restart, resume with no duplicates (7)")
    d = state(); d["insert_delay"] = 0.08
    d["mailbox"]["lee@example.com"] = mailbox("lee", 600)
    d["mailbox"][ARCHIVE]["inserted"] = []
    t.http("POST", t.MOCK + "/__config", dict(t.http("GET", t.MOCK + "/__state")[1], dir=d))
    lid = case("lee@example.com")
    o.step(lid, "archive_mail", False)
    ok = t.wait_for(lambda: len(state()["mailbox"][ARCHIVE]["inserted"]) >= 120, 200, 1)
    check("copying under way", bool(ok))
    t.SERVER.kill9()
    n_before = len(state()["mailbox"][ARCHIVE]["inserted"])
    print("  killed after %d inserts; restarting" % n_before)
    t.SERVER.start()
    t.TOK.clear()
    for who, em, pw in [("admin", t.ADMIN_EMAIL, t.ADMIN_PASS), ("help", t.HELP_EMAIL, t.HELP_PASS)]:
        t.TOK[who] = t.http("POST", t.PB + "/api/collections/users/auth-with-password", {"identity": em, "password": pw})[1]["token"]
    t.TOK["su"] = t.http("POST", t.PB + "/api/collections/_superusers/auth-with-password", {"identity": t.SU_EMAIL, "password": t.SU_PASS})[1]["token"]
    vl = wait_step(lid, 480)
    check("archive finished after the restart", bool(vl) and vl["steps"]["archive_mail"]["status"] == "done", vl and vl["steps"]["archive_mail"])
    ins = state()["mailbox"][ARCHIVE]["inserted"]
    lee = [x for x in ins if base64.b64decode(x["raw"]).endswith(b"lee")]
    uniq = len(set(x["raw"] for x in lee))
    check("every message arrived exactly once (600 distinct)", uniq == 600, (len(lee), uniq))
    check("at most the one message in flight at the kill was copied twice", len(lee) - uniq <= 1, (len(lee), uniq))
    check("dedupe rows cover all 600", count_rows(lid) == 600, count_rows(lid))


def main():
    mock_google.serve(t.MOCK_PORT)
    start_sidecar()
    try:
        t.setup()
        run()
    finally:
        t.SERVER.stop()
        if SIDECAR:
            SIDECAR.terminate()
    print("\n%d passed, %d failed" % (len(t.PASSES), len(t.FAILS)))
    for f in t.FAILS:
        print("  FAILED: " + f)
    sys.exit(1 if t.FAILS else 0)


if __name__ == "__main__":
    main()
