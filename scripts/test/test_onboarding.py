#!/usr/bin/env python3
"""Onboarding end to end (docs/ONBOARDING_PLAN.md).

Real PocketBase against the Google stand-in (scripts/test/mock_google.py).

  PB_BIN=/path/to/pocketbase python3 scripts/test/test_onboarding.py

Scheduled creation, mailbox retries and activation are done by the once-a-minute worker,
so the run takes several minutes.
"""
import base64, datetime, json, os, re, sqlite3, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("PB_PORT", "8092")
os.environ.setdefault("TEST_DATA_DIR", "/tmp/gws-onb-data")
os.environ.setdefault("MOCK_PORT", "9944")
import mock_google
import test_drive_exposure as t
import test_offboarding as o

check = t.check
PAST = "2020-01-01 00:00:00.000Z"
TPL_BODY = None


def db_exec(sql, args=()):
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    db.execute(sql, args); db.commit(); db.close()


def db_one(sql, args=()):
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    r = db.execute(sql, args).fetchone(); db.close()
    return r[0] if r else None


def api(m, p, b=None, who="admin"):
    return t.api(m, p, b, who)


def state():
    return t.http("GET", t.MOCK + "/__state")[1]["dir"]


def set_dir(**kw):
    cfg = t.http("GET", t.MOCK + "/__state")[1]
    cfg["dir"].update(kw)
    t.http("POST", t.MOCK + "/__config", cfg)
    return cfg


def top(**kw):
    cfg = t.http("GET", t.MOCK + "/__state")[1]
    cfg.update(kw)
    t.http("POST", t.MOCK + "/__config", cfg)


def ymd(days):
    return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=days)).strftime("%Y-%m-%d")


def at(days, hh=0, mm=0):
    d = datetime.datetime.now(datetime.timezone.utc).replace(hour=hh, minute=mm, second=0, microsecond=0) + datetime.timedelta(days=days)
    return d.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def writes_since(n):
    return [l for l in t.mock_log()[n:] if l["m"] in ("POST", "PUT", "DELETE", "PATCH") and not l["path"].startswith("/token")]


def case(cid):
    return api("GET", "/gws/onboarding/case?id=" + cid)[1]


def step(cid, name, dry=None, **kw):
    b = {"id": cid, "step": name}
    if dry is not None:
        b["dryRun"] = dry
    b.update(kw)
    return api("POST", "/gws/onboarding/step", b)


def disk_has(secret):
    """Is `secret` anywhere in the database, its WAL or the PocketBase log?"""
    s = secret.encode()
    for f in ("data.db", "data.db-wal", "auxiliary.db", "auxiliary.db-wal"):
        p = os.path.join(t.DATA, f)
        if os.path.exists(p) and s in open(p, "rb").read():
            return f
    lp = "/tmp/gws-drive-test-pb.log"
    if os.path.exists(lp) and s in open(lp, "rb").read():
        return "pocketbase log"
    return ""


def hire(first, last, **kw):
    b = {"firstName": first, "lastName": last, "templateId": TPL["id"], "personalEmail": "%s.%s@gmail.com" % (first.lower(), last.lower()),
         "managerEmail": "boss@example.com", "title": "Account Executive", "department": "Sales", "startDate": ymd(10),
         "phone": "+1 555 0100"}
    b.update(kw)
    return api("POST", "/gws/onboarding/cases", b)


TPL = {}


def run():
    su = t.TOK["su"]
    db_exec("UPDATE users SET webhookUrl=? WHERE email=?", (t.MOCK + "/hook", t.ADMIN_EMAIL))
    fx = o.fixture()
    d = fx["dir"]
    for em in ("boss@example.com", "it@example.com", "ana.lopez@example.com", "pat@example.com"):
        d["users"][em] = o.U("u-" + em.split("@")[0])
    d["groups"]["sales"] = o.g("sales", "Sales", [("boss@example.com", "OWNER")])
    d["groups"]["team"] = o.g("team", "Team", [("boss@example.com", "OWNER")])
    fx["drives"] = [{"id": "DRV1", "name": "Sales drive", "members": [], "files": []}]
    d["calendars_missing"] = ["cal-missing@group.calendar.google.com"]
    t.mock_config(fx)
    st, sig = t.http("POST", t.PB + "/api/collections/signatureTemplates/records", {"name": "Sales sig", "html": "<p>{{name}}</p><p>{{title}} · {{department}}</p><p>{{email}}</p>"}, su)
    assert st == 200, sig

    print("\n[access] role guard, REST closed, token API (12)")
    routes = [("GET", "/gws/onboarding/templates", None), ("POST", "/gws/onboarding/templates", {}), ("POST", "/gws/onboarding/templates/update", {"id": "x"}),
              ("POST", "/gws/onboarding/templates/delete", {"id": "x"}), ("POST", "/gws/onboarding/resolve-address", {}), ("GET", "/gws/onboarding/cases", None),
              ("POST", "/gws/onboarding/cases", {}), ("GET", "/gws/onboarding/case?id=x", None), ("POST", "/gws/onboarding/case/update", {"id": "x"}),
              ("POST", "/gws/onboarding/refresh-from-template", {"id": "x"}), ("POST", "/gws/onboarding/step", {"id": "x"}), ("POST", "/gws/onboarding/cancel", {"id": "x"}),
              ("GET", "/gws/onboarding/log?id=x", None), ("GET", "/gws/onboarding/settings", None), ("POST", "/gws/onboarding/settings", {}), ("GET", "/gws/onboarding/drives", None), ("GET", "/gws/onboarding/orgunits", None), ("GET", "/gws/onboarding/domains", None), ("GET", "/gws/onboarding/calendars", None),
              ("POST", "/gws/onboarding/import", {"rows": []}), ("GET", "/gws/onboarding/api-tokens", None), ("POST", "/gws/onboarding/api-tokens", {}),
              ("POST", "/gws/onboarding/api-tokens/revoke", {"id": "x"})]
    for m, p, b in routes:
        check("helpdesk 403 %s %s" % (m, p), t.http(m, t.PB + p, b, t.TOK["help"])[0] == 403)
        check("anonymous 401 %s %s" % (m, p), t.http(m, t.PB + p, b, None)[0] == 401)
        check("admin reachable %s %s" % (m, p), t.http(m, t.PB + p, b, t.TOK["admin"])[0] not in (401, 403))
    for c in ("onboardingTemplates", "onboardingCases", "onboardingLog", "onboardingApiTokens"):
        for who in ("help", "admin"):
            check("%s REST list blocked for %s" % (c, who), t.http("GET", t.PB + "/api/collections/%s/records" % c, None, t.TOK[who])[0] in (403, 404))

    print("\n[settings]")
    st, s = api("GET", "/gws/onboarding/settings")
    check("defaults: create 1 day before 17:00, activate on the start date 08:00",
          s["createDefault"] == {"mode": "scheduled", "daysBeforeStart": 1, "time": "17:00"} and s["activateDefault"]["time"] == "08:00", s)
    check("bad rule rejected", api("POST", "/gws/onboarding/settings", {"createDefault": {"mode": "scheduled", "daysBeforeStart": 1, "time": "25:00"}})[0] == 400)
    check("sender outside the domain rejected", api("POST", "/gws/onboarding/settings", {"senderEmail": "it@evil.org"})[0] == 400)
    check("bad tz rejected", api("POST", "/gws/onboarding/settings", {"tzOffsetMinutes": 5000})[0] == 400)
    st, s = api("POST", "/gws/onboarding/settings", {"senderEmail": "it@example.com", "tzOffsetMinutes": 0, "mailboxWaitHours": 24})
    check("settings saved", st == 200 and s["senderEmail"] == "it@example.com", s)

    print("\n[pickers] the template editor lists real groups, Shared Drives and calendars")
    set_dir(calendars={t.ADMIN_EMAIL: ["cal-sales@group.calendar.google.com", "cal-missing@group.calendar.google.com"]})
    st, r = api("GET", "/gws/onboarding/drives")
    check("Shared Drives listed as the admin", st == 200 and r["drives"] == [{"id": "DRV1", "name": "Sales drive"}], (st, r))
    st, r = api("GET", "/gws/onboarding/calendars")
    check("the admin's shared calendars listed with names", st == 200 and sorted(c["id"] for c in r["calendars"]) == ["cal-missing@group.calendar.google.com", "cal-sales@group.calendar.google.com"] and
          all(c["name"] for c in r["calendars"]), (st, r))
    st, r = api("GET", "/gws/onboarding/orgunits")
    check("org units listed, with the top level first", st == 200 and [o["path"] for o in r["orgUnits"]] == ["/", "/Sales", "/Support"], (st, r))
    st, r = api("GET", "/gws/onboarding/domains")
    check("known domains listed", st == 200 and isinstance(r["domains"], list) and len(r["domains"]) >= 1, (st, r))
    top(dwd_missing=["https://www.googleapis.com/auth/admin.directory.orgunit.readonly"])
    st, r = api("GET", "/gws/onboarding/orgunits")
    check("a missing org unit scope is named", st == 400 and r["needsScope"].endswith("admin.directory.orgunit.readonly"), (st, r))
    top(dwd_missing=["https://www.googleapis.com/auth/drive.readonly"])
    st, r = api("GET", "/gws/onboarding/drives")
    check("a missing scope names it, so the editor can say why the list is empty", st == 400 and r["needsScope"] == "https://www.googleapis.com/auth/drive.readonly", (st, r))
    top(dwd_missing=[])

    print("\n[templates]")
    tpl = {"name": "Sales", "orgUnitPath": "/Sales", "domain": "example.com", "addressPattern": "{first}.{last}", "aliases": ["{first}"],
           "groups": [{"email": "sales@example.com", "role": "MEMBER"}, {"email": "team@example.com", "role": "MANAGER"}],
           "sharedDrives": [{"driveId": "DRV1", "name": "Sales drive", "role": "writer"}],
           "calendars": ["cal-sales@group.calendar.google.com", "cal-missing@group.calendar.google.com"], "signatureTemplateId": sig["id"],
           "sendAs": [{"address": "sales@example.com", "kind": "group", "displayName": "Sales Team", "makeDefault": True}],
           "welcome": {"deliverTo": "personal", "notifyManager": True}}
    st, r = api("POST", "/gws/onboarding/templates", dict(tpl, addressPattern="{x}"))
    check("bad address pattern rejected", st == 400, (st, r))
    st, r = api("POST", "/gws/onboarding/templates", dict(tpl, orgUnitPath="Sales"))
    check("org unit path must start with /", st == 400)
    st, r = api("POST", "/gws/onboarding/templates", tpl)
    check("template created", st == 200 and r["name"] == "Sales", (st, r))
    TPL.update(r)
    check("duplicate name -> 409", api("POST", "/gws/onboarding/templates", tpl)[0] == 409)
    st, r = api("POST", "/gws/onboarding/templates", dict(tpl, name="Ops", groups=[{"email": "sales@example.com", "role": "MEMBER"}, {"email": "nogroup@example.com", "role": "MEMBER"}],
                                                          aliases=["{first}"], calendars=[], sendAs=[], signatureTemplateId=""))
    OPS = r

    print("\n[1] address resolution")
    def res(first, last, **kw):
        b = {"firstName": first, "lastName": last, "templateId": TPL["id"]}; b.update(kw)
        return api("POST", "/gws/onboarding/resolve-address", b)[1]
    check("accents stripped: José Núñez -> jose.nunez", res("José", "Núñez")["email"] == "jose.nunez@example.com", res("José", "Núñez"))
    check("tokens {f}.{last}; spaces in the family name removed", res("María", "De La Cruz", pattern="{f}.{last}")["email"] == "m.delacruz@example.com")
    check("{l} and {first} work", res("Ana", "Ruiz", pattern="{first}{l}")["email"] == "anar@example.com")
    r = res("Ana", "López")
    check("collision: ana.lopez is taken -> ana.lopez2, and says what was taken", r["email"] == "ana.lopez2@example.com" and r["taken"] == ["ana.lopez@example.com"], r)
    check("characters Google rejects are dropped", res("D'Arcy", "O Brien", pattern="{first}.{last}")["email"] == "d'arcy.obrien@example.com")

    print("\n[validation] one rule at a time (4, 8)")
    def err_fields(st_r):
        st, r = st_r
        return st, sorted(e["field"] for e in r.get("errors", []))
    check("names required", "firstName" in err_fields(hire("", "X"))[1])
    api("POST", "/gws/onboarding/templates/update", {"id": OPS["id"], "active": False})
    check("an inactive template cannot be picked", "templateId" in err_fields(hire("Ina", "Active", templateId=OPS["id"]))[1])
    api("POST", "/gws/onboarding/templates/update", {"id": OPS["id"], "active": True})
    check("manager must exist", "managerEmail" in err_fields(hire("Mia", "Nomanager", managerEmail="ghost@example.com"))[1])
    check("manager must be internal", "managerEmail" in err_fields(hire("Mia", "External", managerEmail="boss@gmail.com"))[1])
    check("personal email must be outside the organisation", "personalEmail" in err_fields(hire("Per", "Internal", personalEmail="per@example.com"))[1])
    check("personal email required when the welcome goes to it", "personalEmail" in err_fields(hire("Per", "None", personalEmail=""))[1])
    check("create time must be in the future", "createAt" in err_fields(hire("Pas", "T", createMode="scheduled", createAt="2020-01-01T00:00:00Z", activateMode="manual"))[1])
    check("activate before create refused", "activateAt" in err_fields(hire("Rev", "Order", createMode="scheduled", createAt=at(3, 10), activateMode="scheduled", activateAt=at(2, 10)))[1])
    check("show_once with a scheduled activation refused", "deliverTo" in err_fields(hire("Show", "Once", deliverTo="show_once", createMode="manual", activateMode="scheduled", activateAt=at(3, 8)))[1])
    check("default rule needs a start date", "createAt" in err_fields(hire("No", "Start", startDate=""))[1])
    check("address typed by hand must be free", "email" in err_fields(hire("Han", "Typed", email="ana.lopez@example.com"))[1])
    check("address typed by hand must be on the template's domain", "email" in err_fields(hire("Han", "Domain", email="han@other.org"))[1])

    print("\n[pending] a hire makes no Google write until it is due (2)")
    n0 = len(t.mock_log())
    start = ymd(10)
    st, A = hire("Ana", "López", externalRef="hr-A")
    check("hire created pending, address auto-resolved past the collision", st == 200 and A["status"] == "pending" and A["email"] == "ana.lopez2@example.com", (st, A))
    exp_create = "%sT17:00:00.000Z" % ymd(9); exp_act = "%sT08:00:00.000Z" % start
    check("times come from the org defaults and the start date", A["createAt"] == exp_create and A["activateAt"] == exp_act, (A["createAt"], A["activateAt"]))
    check("scheduled modes", A["createMode"] == "scheduled" and A["activateMode"] == "scheduled")
    check("nothing was written to Google", not writes_since(n0), writes_since(n0))
    check("same address twice is refused while the first is open", "email" in err_fields(hire("Ana", "López", email="ana.lopez2@example.com"))[1])
    check("duplicate externalRef refused", hire("Ana", "Other", externalRef="hr-A")[0] == 409)
    check("plan is a snapshot of the template", A["plan"]["orgUnitPath"] == "/Sales" and len(A["plan"]["groups"]) == 2 and "Sales sig" not in json.dumps(A["plan"]) and "{{name}}" in A["plan"]["signatureHtml"], A["plan"].keys())

    print("\n[8] times are editable until they fire")
    st, r = api("POST", "/gws/onboarding/case/update", {"id": A["id"], "createAt": at(5, 18), "activateAt": at(3, 8)})
    check("activate before create refused on edit", st == 400, (st, r))
    st, r = api("POST", "/gws/onboarding/case/update", {"id": A["id"], "createAt": at(2, 18), "activateAt": at(3, 8)})
    check("times changed while pending", st == 200 and r["createAt"] == at(2, 18) and r["activateAt"] == at(3, 8), (st, r.get("createAt")))
    check("a past time can't be saved", api("POST", "/gws/onboarding/case/update", {"id": A["id"], "createAt": "2020-01-01T00:00:00Z"})[0] == 400)
    st, lg = api("GET", "/gws/onboarding/log?id=" + A["id"])
    check("changing times is logged", any(x["action"] == "changeTimes" for x in lg["log"]), [x["action"] for x in lg["log"]])

    print("\n[11] template edit does not change an existing hire; refresh does (pending only)")
    api("POST", "/gws/onboarding/templates/update", {"id": TPL["id"], "groups": tpl["groups"] + [{"email": "extra@example.com", "role": "MEMBER"}]})
    check("existing hire keeps its snapshot", len(case(A["id"])["plan"]["groups"]) == 2)
    st, r = api("POST", "/gws/onboarding/refresh-from-template", {"id": A["id"]})
    check("refresh picks up the template (pending only)", st == 200 and len(r["plan"]["groups"]) == 3, (st, len(r.get("plan", {}).get("groups", []))))
    api("POST", "/gws/onboarding/templates/update", {"id": TPL["id"], "groups": tpl["groups"]})
    api("POST", "/gws/onboarding/refresh-from-template", {"id": A["id"]})
    check("template with pending hires is deactivated, not deleted", api("POST", "/gws/onboarding/templates/delete", {"id": TPL["id"]})[1].get("deactivated") is True)
    api("POST", "/gws/onboarding/templates/update", {"id": TPL["id"], "active": True})

    print("\n[more hires] B (scheduled, due), M (manual), G (never ready), P (partial failures)")
    # B: scheduled create + activate, mailbox not ready for the first 3 calls
    st, B = hire("Bea", "Gómez", externalRef="hr-B", personalEmail="bea.personal@gmail.com", createMode="scheduled", createAt=at(4, 10), activateMode="scheduled", activateAt=at(4, 11))
    check("hire B created", st == 200 and B["email"] == "bea.gomez@example.com", (st, B))
    set_dir(not_ready={"bea.gomez@example.com": 3})
    # M: manual create and activate, password shown once
    st, M = hire("Max", "Manual", createMode="manual", activateMode="manual", deliverTo="show_once", personalEmail="")
    check("hire M created (manual, show once, no personal email needed)", st == 200 and M["createAt"] is None and M["activateAt"] is None, (st, M))
    # G: mailbox never ready
    st, G = hire("Gus", "Never", createMode="scheduled", createAt=at(4, 10), activateMode="manual")
    set_dir(not_ready={"bea.gomez@example.com": 3, "gus.never@example.com": 999})
    # P: Ops template: one good group, one missing group, alias already taken
    st, P = hire("Pat", "Ops", templateId=OPS["id"], createMode="manual", activateMode="manual")
    check("hire P created from the Ops template", st == 200 and P["email"] == "pat.ops@example.com", (st, P))

    print("\n[manual] preview first, confirmation required, nothing automatic (3)")
    n0 = len(t.mock_log())
    st, r = step(M["id"], "create")
    check("step is a preview by default and writes nothing", st == 200 and r["dryRun"] and "password" in r["result"]["request"] and r["result"]["request"]["password"].startswith("(random") and not writes_since(n0), (st, r))
    st, r = step(M["id"], "create", False)
    check("a real create needs confirm:true", st == 400 and r["error"] == "confirm_required", (st, r))
    st, r = step(P["id"], "create", False, confirm=True)
    check("Create now works for manual hire P", st == 200 and r["case"]["status"] == "created", (st, r.get("error"), r.get("message")))
    cb = state()["users"]["pat.ops@example.com"]["created"]
    check("P: alias pattern {first}=pat is taken (pat@example.com exists) so it is skipped, not fatal", case(P["id"])["steps"]["aliases"]["status"] == "done" and
          any(x.get("skipped") for x in case(P["id"])["steps"]["aliases"]["result"]["results"]), case(P["id"])["steps"]["aliases"])
    stp = case(P["id"])["steps"]["groups"]
    check("P: one missing group fails but the good one still succeeded", stp["status"] == "failed" and [x["ok"] for x in stp["result"]["results"]] == [True, False], stp)
    check("P: a hire with a failed step is still 'created' and not blocked", case(P["id"])["status"] == "created")
    st, r = step(P["id"], "groups", False)
    check("re-running an idempotent step: already a member counts as success for the good group", [x["ok"] for x in r["result"]["results"]][0] is True, r)

    print("\n[3] scheduled create fires within a tick; manual never does; M/A untouched (2, 3)")
    n_before = len(t.mock_log())
    db_exec("UPDATE onboardingCases SET createAt=?, activateAt=? WHERE id=?", (PAST, PAST, B["id"]))
    db_exec("UPDATE onboardingCases SET createAt=? WHERE id=?", (PAST, G["id"]))
    fired = t.wait_for(lambda: (lambda c: c if c["status"] in ("created", "active") else None)(case(B["id"])), 150, 4)
    check("scheduled hire B was created by the worker", bool(fired), case(B["id"])["status"])
    check("B is created or already activated (activation was also due)", case(B["id"])["status"] in ("created", "active"))
    check("hire A (future) was not touched", case(A["id"])["status"] == "pending" and not any("ana.lopez2" in json.dumps(l) for l in t.mock_log()[n_before:] if l["m"] in ("POST", "PUT")))
    check("manual hire M never fires on its own", case(M["id"])["status"] == "pending")

    print("\n[4] create body is exactly what the plan says")
    cb = state()["users"]["bea.gomez@example.com"]["created"]
    pw0 = cb.get("password", "")
    check("body: name, OU, organisation, manager, recovery email, phone, change-at-next-login",
          cb["primaryEmail"] == "bea.gomez@example.com" and cb["name"] == {"givenName": "Bea", "familyName": "Gómez"} and cb["orgUnitPath"] == "/Sales" and
          cb["organizations"] == [{"title": "Account Executive", "department": "Sales", "primary": True}] and cb["relations"] == [{"type": "manager", "value": "boss@example.com"}] and
          cb["recoveryEmail"] == "bea.personal@gmail.com" and cb["phones"] == [{"type": "work", "value": "+1 555 0100"}] and cb["changePasswordAtNextLogin"] is True, cb)
    check("a random 32+ character password was sent to Google", len(pw0) >= 32, len(pw0))
    check("the creation password is not in the database or the log", not disk_has(pw0), disk_has(pw0))

    print("\n[5] aliases, groups, drives")
    cB = case(B["id"])
    check("alias added (ana@... style: bea@example.com)", "bea@example.com" in (state()["users"]["bea.gomez@example.com"].get("aliases") or []), state()["users"]["bea.gomez@example.com"].get("aliases"))
    mem = lambda g: [m["email"] for m in state()["groups"][g]["members"]]
    check("added to both groups with their roles", "bea.gomez@example.com" in mem("sales") and "bea.gomez@example.com" in mem("team") and
          [m["role"] for m in state()["groups"]["team"]["members"] if m["email"] == "bea.gomez@example.com"] == ["MANAGER"], state()["groups"]["team"]["members"])
    added = [x for x in [x for x in top_drives() if x["id"] == "DRV1"][0].get("added", []) if x["emailAddress"] == "bea.gomez@example.com"]
    check("Shared Drive member added as the admin with domain-admin access and no notification", added and added[0]["emailAddress"] == "bea.gomez@example.com" and added[0]["role"] == "writer" and
          added[0]["q"].get("useDomainAdminAccess") == "true" and added[0]["q"].get("sendNotificationEmail") == "false" and added[0]["q"].get("supportsAllDrives") == "true" and added[0]["sub"] == t.ADMIN_EMAIL, added)

    print("\n[6] mailbox not ready for 3 attempts -> waits, then succeeds; a hire that never gets a mailbox fails with the reason")
    # the case turns 'created' before the worker has gone through the later steps
    t.wait_for(lambda: all(case(B["id"])["steps"][n]["status"] != "pending" for n in ("calendars", "signature", "sendas")), 90, 2)
    s = case(B["id"])["steps"]
    check("signature, send-as and calendars are waiting (not failed)", all(s[n]["status"] == "waiting" and s[n]["attempts"] == 1 and s[n]["nextAt"] > time.time() * 1000 for n in ("calendars", "signature", "sendas")), {n: s[n]["status"] for n in ("calendars", "signature", "sendas")})
    check("the case is still created: waiting steps don't block", case(B["id"])["status"] in ("created", "active"))
    for sid in (B["id"],):
        db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
        st_ = json.loads(db.execute("select steps from onboardingCases where id=?", (sid,)).fetchone()[0])
        for n in ("calendars", "signature", "sendas"):
            st_[n]["nextAt"] = 1
        db.execute("update onboardingCases set steps=? where id=?", (json.dumps(st_), sid)); db.commit(); db.close()
    ok = t.wait_for(lambda: (lambda c: c if all(c["steps"][n]["status"] in ("done", "failed") for n in ("calendars", "signature", "sendas")) else None)(case(B["id"])), 150, 4)
    check("after the retry time the mailbox steps ran", bool(ok), {n: case(B["id"])["steps"][n]["status"] for n in ("calendars", "signature", "sendas")})
    s = case(B["id"])["steps"]
    check("signature applied, rendered with the hire's details", s["signature"]["status"] == "done", s["signature"])
    sas = state()["gmail"]["bea.gomez@example.com"]["sendAs"]
    check("signature text rendered from the snapshot", "Bea Gómez" in sas[0]["signature"] and "Account Executive" in sas[0]["signature"] and "{{" not in sas[0]["signature"], sas[0]["signature"])
    grp = [x for x in sas if x["sendAsEmail"] == "sales@example.com"]
    check("group send-as added with treatAsAlias and made the default", grp and grp[0]["treatAsAlias"] is True and grp[0]["isDefault"] is True and sas[0]["isDefault"] is False, sas)
    check("calendar added; the unshared one is reported, not fatal", state()["calendars"]["bea.gomez@example.com"] == ["cal-sales@group.calendar.google.com"] and
          s["calendars"]["status"] == "failed" and "not found" in s["calendars"]["error"] and s["calendars"]["result"]["results"][0]["ok"] is True, s["calendars"])
    # G: never ready; push it past the give-up time
    sG = case(G["id"])["steps"]
    check("G: waiting with attempts", all(sG[n]["status"] == "waiting" for n in ("calendars", "signature", "sendas")), {n: sG[n]["status"] for n in ("calendars", "signature", "sendas")})
    db = sqlite3.connect(os.path.join(t.DATA, "data.db"))
    st_ = json.loads(db.execute("select steps from onboardingCases where id=?", (G["id"],)).fetchone()[0])
    for n in ("calendars", "signature", "sendas"):
        st_[n]["nextAt"] = 1; st_[n]["giveUpAt"] = 1
    db.execute("update onboardingCases set steps=? where id=?", (json.dumps(st_), G["id"])); db.commit(); db.close()
    gf = t.wait_for(lambda: (lambda c: c if c["steps"]["signature"]["status"] == "failed" else None)(case(G["id"])), 150, 4)
    check("G: past mailboxWaitHours the step fails with a clear message", bool(gf) and "hours" in gf["steps"]["signature"]["error"] and "licence" in gf["steps"]["signature"]["error"], gf and gf["steps"]["signature"])

    print("\n[7] activation: password set and delivered, manager told without it, show_once only manual (7)")
    cb2 = case(B["id"])
    act = t.wait_for(lambda: (lambda c: c if c["status"] == "active" else None)(case(B["id"])), 150, 4)
    check("B was activated by the worker at activateAt", bool(act), case(B["id"])["status"])
    u = state()["users"]["bea.gomez@example.com"]
    pw1 = u.get("password", "")
    check("a NEW password was set with changePasswordAtNextLogin", pw1 and pw1 != pw0 and u["changePasswordAtNextLogin"] is True, (len(pw1), pw1 == pw0))
    sent = state().get("sent", [])
    to_personal = [m for m in sent if "To: bea.personal@gmail.com" in m["raw"]]
    mgr = [m for m in sent if "To: boss@example.com" in m["raw"]]
    dec = lambda m: _body_text(m["raw"])
    check("welcome sent from the sender mailbox to the PERSONAL email, containing the password", len(to_personal) == 1 and to_personal[0]["from"] == "it@example.com" and pw1 in dec(to_personal[0]), [m["raw"][:200] for m in sent])
    check("manager notified in a separate message that does NOT contain the password", len(mgr) == 1 and pw1 not in mgr[0]["raw"] and pw1 not in dec(mgr[0]) and "bea.gomez@example.com" in dec(mgr[0]), [m["raw"][:300] for m in mgr])
    check("the welcome has a text and an HTML part", "text/plain" in to_personal[0]["raw"] and "text/html" in to_personal[0]["raw"])
    hooks = " ".join(t.http("GET", t.MOCK + "/__hooks")[1]["hooks"])
    check("the new password appears NOWHERE on disk, in the log or in the webhook", not disk_has(pw1) and pw1 not in hooks and pw0 not in hooks, (disk_has(pw1), pw1 in hooks))
    check("...nor in the case or its log", pw1 not in json.dumps(case(B["id"])) and pw1 not in json.dumps(api("GET", "/gws/onboarding/log?id=" + B["id"])[1]))
    check("webhook labels are readable", "Onboarding: Account Created" in hooks or "onboarding.create" in hooks, hooks[:200])

    print("\n[7b] manual activation with show_once")
    step(M["id"], "create", False, confirm=True)
    st, r = step(M["id"], "activate")
    check("preview of activation shows the plan", st == 200 and r["result"]["plan"]["deliverTo"] == "show_once", (st, r))
    st, r = step(M["id"], "activate", False)
    check("real activation needs confirm:true", st == 400, (st, r))
    st, r = step(M["id"], "activate", False, confirm=True)
    pwm = r.get("oneTimePassword", "")
    check("the password is returned ONCE in the response and is not sent by mail", st == 200 and len(pwm) >= 32 and not any(pwm in json.dumps(m) for m in state().get("sent", [])), (st, r.get("message")))
    check("the password is not in the case, the log, the database or the PocketBase log", pwm not in json.dumps(case(M["id"])) and not disk_has(pwm) and pwm not in json.dumps(api("GET", "/gws/onboarding/log?id=" + M["id"])[1]), disk_has(pwm))
    check("asking again does not show it", "oneTimePassword" not in step(M["id"], "activate")[1] and "oneTimePassword" not in case(M["id"]))
    check("the account's password really is that one", state()["users"]["max.manual@example.com"]["password"] == pwm)

    print("\n[8b] after create only the activation time can change")
    st, r = api("POST", "/gws/onboarding/case/update", {"id": P["id"], "firstName": "Changed"})
    check("identity is locked once created", st == 409, (st, r))
    st, r = api("POST", "/gws/onboarding/case/update", {"id": P["id"], "activateAt": at(6, 8)})
    check("activation time can still be set", st == 200 and r["activateAt"] == at(6, 8) and r["activateMode"] == "scheduled", (st, r))

    print("\n[13] cancel: pending just cancels; created never deletes; active refused")
    st, r = hire("Can", "Celled", createMode="manual", activateMode="manual")
    n0 = len(t.mock_log())
    st, r = api("POST", "/gws/onboarding/cancel", {"id": r["id"]})
    check("cancelling a pending hire touches nothing in Google", st == 200 and r["status"] == "cancelled" and not writes_since(n0), (st, r))
    st, r = api("POST", "/gws/onboarding/cancel", {"id": P["id"]})
    check("cancelling a created hire says the account exists and does not delete it", st == 200 and "NOT deleted" in r.get("notice", "") and not state()["users"]["pat.ops@example.com"].get("deleted"), (st, r.get("notice")))
    check("an active hire cannot be cancelled", api("POST", "/gws/onboarding/cancel", {"id": B["id"]})[0] == 409)
    check("a cancelled hire accepts no more steps", step(P["id"], "groups", False)[0] == 409)

    print("\n[9] CSV import: dry run report, real run makes pending cases only (9)")
    rows = [
        {"firstName": "Cy", "lastName": "Good", "templateName": "Sales", "personalEmail": "cy@gmail.com", "managerEmail": "boss@example.com", "startDate": ymd(12), "externalRef": "csv-1"},
        {"firstName": "Di", "lastName": "Nomgr", "templateName": "Sales", "personalEmail": "di@gmail.com", "managerEmail": "ghost@example.com", "startDate": ymd(12)},
        {"firstName": "Ed", "lastName": "Samemail", "templateName": "Sales", "personalEmail": "ed@gmail.com", "managerEmail": "boss@example.com", "startDate": ymd(12), "email": "cy.good@example.com"},
        {"firstName": "Flo", "lastName": "Internal", "templateName": "Sales", "personalEmail": "flo@example.com", "managerEmail": "boss@example.com", "startDate": ymd(12)},
        {"firstName": "Gil", "lastName": "Notpl", "templateName": "Nope", "personalEmail": "gil@gmail.com", "managerEmail": "boss@example.com", "startDate": ymd(12)},
        {"firstName": "Cy", "lastName": "Good", "templateName": "Sales", "personalEmail": "cy2@gmail.com", "managerEmail": "boss@example.com", "startDate": ymd(12), "externalRef": "csv-2"},
    ]
    n0 = len(t.mock_log())
    st, rep = api("POST", "/gws/onboarding/import", {"rows": rows})
    check("dry run is the default and reports per row", st == 200 and rep["dryRun"] is True and len(rep["rows"]) == 6, (st, rep.get("message")))
    rr = rep["rows"]
    check("row 1 ok; row 2 bad manager; row 3 address taken by row 1; row 4 internal personal address; row 5 unknown template",
          rr[0]["ok"] and not rr[1]["ok"] and "managerEmail" in [e["field"] for e in rr[1]["errors"]] and not rr[2]["ok"] and "email" in [e["field"] for e in rr[2]["errors"]] and
          not rr[3]["ok"] and "personalEmail" in [e["field"] for e in rr[3]["errors"]] and not rr[4]["ok"] and "templateId" in [e["field"] for e in rr[4]["errors"]], [(r["row"], r["ok"], [e["field"] for e in r["errors"]]) for r in rr])
    check("two people with the same name get different addresses, with a warning", rr[5]["ok"] and rr[5]["email"] == "cy.good2@example.com" and rr[5]["warnings"], rr[5])
    check("the dry run created nothing", rep["created"] == 0 and not any(c["source"] == "csv" for c in api("GET", "/gws/onboarding/cases")[1]["cases"]))
    before = len(api("GET", "/gws/onboarding/cases")[1]["cases"])
    st, rep = api("POST", "/gws/onboarding/import", {"rows": rows, "dryRun": False})
    after = api("GET", "/gws/onboarding/cases")[1]["cases"]
    check("the real run created the 2 valid rows as PENDING cases", rep["created"] == 2 and len(after) == before + 2 and all(c["status"] == "pending" for c in after if c["source"] == "csv"), (rep["created"], before, len(after)))
    check("importing never writes to Google", not writes_since(n0), writes_since(n0))
    st, rep = api("POST", "/gws/onboarding/import", {"rows": rows[:1], "dryRun": True})
    check("the same externalRef again is reported, not duplicated", not rep["rows"][0]["ok"] and "Already imported" in rep["rows"][0]["errors"][0]["message"], rep["rows"][0])

    print("\n[10] token API")
    url = "/gws/onboarding/api/hires"
    body = {"firstName": "Tom", "lastName": "Token", "templateName": "Sales", "personalEmail": "tom@gmail.com", "managerEmail": "boss@example.com", "startDate": ymd(14), "externalRef": "api-1"}
    check("no token -> 401", t.http("POST", t.PB + url, body, None)[0] == 401)
    check("a session token is NOT accepted (only API tokens)", t.http("POST", t.PB + url, body, t.TOK["admin"])[0] == 401)
    check("garbage token -> 401", t.http("POST", t.PB + url, body, "onb_nope")[0] == 401)
    st, tk = api("POST", "/gws/onboarding/api-tokens", {"name": "HR system"})
    token = tk["token"]
    check("token is shown once and its hash only is stored", st == 200 and token.startswith("onb_") and not disk_has(token), (st, disk_has(token)))
    st, listed = api("GET", "/gws/onboarding/api-tokens")
    check("listing never returns the token", token not in json.dumps(listed) and "tokenHash" not in json.dumps(listed))
    n0 = len(t.mock_log())
    st, r1 = t.http("POST", t.PB + url, body, token)
    check("a valid token creates a pending case", st == 200 and r1["existing"] is False and r1["email"] == "tom.token@example.com" and r1["createAt"], (st, r1))
    check("...which is source=api and made no Google write", case(r1["caseId"])["source"] == "api" and case(r1["caseId"])["status"] == "pending" and not writes_since(n0))
    st, r2 = t.http("POST", t.PB + url, body, token)
    check("the same externalRef returns the same case (idempotent)", st == 200 and r2["existing"] is True and r2["caseId"] == r1["caseId"], (st, r2))
    check("validation errors come back as 400", t.http("POST", t.PB + url, dict(body, externalRef="api-2", managerEmail="ghost@example.com"), token)[0] == 400)
    st, _ = api("POST", "/gws/onboarding/api-tokens/revoke", {"id": tk["id"]})
    check("revoked token -> 401", t.http("POST", t.PB + url, dict(body, externalRef="api-3"), token)[0] == 401)
    st, tk2 = api("POST", "/gws/onboarding/api-tokens", {"name": "limit test"})
    codes = [t.http("POST", t.PB + url, {}, tk2["token"])[0] for _ in range(62)]
    check("rate limit: 60 a minute per token, then 429", codes[:60].count(429) == 0 and codes[60] == 429 and codes[61] == 429, (codes[59], codes[60]))

    print("\n[log] everything real is logged and webhooked, previews are marked")
    st, lg = api("GET", "/gws/onboarding/log?id=" + B["id"])
    acts = [(x["action"], x["dryRun"]) for x in lg["log"]]
    check("log has create, aliases, groups, drives, the mailbox steps and activate", all((a, False) in acts for a in ("createCase", "create", "aliases", "groups", "drives", "calendars", "signature", "sendas", "activate")), acts)
    st, lm = api("GET", "/gws/onboarding/log?id=" + M["id"])
    check("previews are logged as previews", ("create", True) in [(x["action"], x["dryRun"]) for x in lm["log"]])


def top_drives():
    return t.http("GET", t.MOCK + "/__state")[1].get("drives", [])


def _body_text(raw):
    """Decode the base64 text/plain part of a mock-captured message."""
    out = []
    for part in re.split(r"\r\n--gws_[A-Za-z0-9]+", raw):
        if "Content-Type: text/plain" in part:
            b = part.split("\r\n\r\n", 1)[1] if "\r\n\r\n" in part else ""
            out.append(base64.b64decode("".join(b.split())).decode("utf-8", "replace"))
    return "\n".join(out)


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
