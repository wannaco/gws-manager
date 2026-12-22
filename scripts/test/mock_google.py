#!/usr/bin/env python3
"""Stand-in for Google (signer + OAuth token + Drive v3) for local tests.

Point the app at it with:
  GWS_SIGNER_URL=http://127.0.0.1:PORT/sign
  GWS_TOKEN_URL=http://127.0.0.1:PORT/token
  GWS_API_BASE=http://127.0.0.1:PORT

State is replaced with POST /__config (JSON); every request is recorded and
returned by GET /__log. See scripts/test/test_drive_exposure.py for the fixture
shape.
"""
import base64, json, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STATE = {"config": {}, "log": [], "counters": {}}
LOCK = threading.Lock()


def b64(d):
    return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")


def unb64(s):
    return json.loads(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    # -- plumbing ----------------------------------------------------------
    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        self._raw = self.rfile.read(n) if n else b""
        return self._raw.decode("utf-8", "replace")

    def _send(self, code, obj, headers=None):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _err(self, code, reason, msg="error", headers=None):
        self._send(code, {"error": {"code": code, "message": msg,
                                    "errors": [{"reason": reason, "message": msg}]}}, headers)

    def _sub(self):
        tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
        parts = tok.split("|", 1)
        return parts[0], (parts[1] if len(parts) > 1 else "")

    # -- routing -----------------------------------------------------------
    def do_GET(self): self._route("GET")
    def do_POST(self): self._route("POST")
    def do_DELETE(self): self._route("DELETE")
    def do_PUT(self): self._route("PUT")
    def do_PATCH(self): self._route("PATCH")

    def _route(self, method):
        u = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query, keep_blank_values=True).items()}
        body = self._body()
        path = u.path
        cfg = STATE["config"]

        if path == "/__config" and method == "POST":
            with LOCK:
                STATE["config"] = json.loads(body or "{}")
                STATE["log"] = []
                STATE["counters"] = {}
            return self._send(200, {"ok": True})
        if path == "/hook" and method == "POST":
            STATE.setdefault("hooks", []).append(body)
            return self._send(200, {"ok": True})
        if path == "/__hooks":
            return self._send(200, {"hooks": STATE.get("hooks", [])})
        if path == "/__state":
            return self._send(200, STATE["config"])
        if path == "/__log":
            return self._send(200, {"log": STATE["log"]})
        if path == "/sign" and method == "POST":
            req = json.loads(body)
            return self._send(200, {"signedJwt": b64(req["claim"])})
        if path == "/token" and method == "POST":
            form = urllib.parse.parse_qs(body)
            claim = unb64(form["assertion"][0])
            sub = claim.get("sub", "")
            STATE["log"].append({"m": "TOKEN", "path": "/token", "sub": sub, "scope": claim.get("scope", "")})
            if any(m in claim.get("scope", "") for m in cfg.get("dwd_missing", [])):
                return self._send(401, {"error": "unauthorized_client"})
            if cfg.get("dwd_write_fail") and claim.get("scope", "") == "https://www.googleapis.com/auth/drive":
                return self._send(401, {"error": "unauthorized_client"})
            if cfg.get("dwd_fail"):
                return self._send(401, {"error": "unauthorized_client",
                                        "error_description": "Client is unauthorized to retrieve access tokens"})
            if sub in cfg.get("token_fail", []):
                return self._send(400, {"error": "invalid_grant"})
            return self._send(200, {"access_token": sub + "|" + claim.get("scope", ""), "expires_in": 3600})

        if path == "/v1/policies" and method == "GET":
            sub, scope = self._sub()
            with LOCK:
                STATE["log"].append({"m": method, "path": path, "q": q, "sub": sub})
            return self._policies(q)

        if path.startswith(("/admin/directory/v1/", "/admin/datatransfer/v1/", "/gmail/v1/", "/upload/gmail/v1/", "/calendar/v3/", "/groups/v1/")):
            return self._admin(method, path, q, body)

        if not path.startswith("/drive/v3/"):
            return self._err(404, "notFound", "no route " + path)

        sub, scope = self._sub()
        rec = {"m": method, "path": path, "q": q, "sub": sub}
        with LOCK:
            STATE["log"].append(rec)
        delay = cfg.get("page_delay", 0)
        if delay:
            time.sleep(delay)

        rest = path[len("/drive/v3/"):]
        parts = rest.split("/")
        if parts[0] == "drives" and len(parts) == 1 and method == "GET":
            return self._drives(sub, q, scope)
        if parts[0] == "about" and method == "GET":
            return self._about(sub)
        if parts[0] == "files" and len(parts) == 1 and method == "GET":
            return self._files(sub, q)
        if parts[0] == "files" and len(parts) >= 3 and parts[2] == "permissions":
            fid = urllib.parse.unquote(parts[1])
            pid = parts[3] if len(parts) > 3 else None
            return self._perms(method, sub, fid, pid, q, body)
        return self._err(404, "notFound", "no route " + path)


    # -- Directory, Data Transfer, Gmail settings (offboarding) --------------
    NEEDS = [  # (path fragment, required scope substring)
        ("/orgunits", "admin.directory.orgunit"), ("/upload/gmail/", "gmail.insert"), ("/messages/send", "gmail.send"), ("/calendar/", "auth/calendar"),
        ("/labels", "gmail."), ("/messages", "gmail."),
        ("/tokens", "admin.directory.user.security"), ("/asps", "admin.directory.user.security"),
        ("/verificationCodes", "admin.directory.user.security"), ("/signOut", "admin.directory.user.security"),
        ("/datatransfer/", "admin.datatransfer"), ("/members", "admin.directory.group"),
        ("/groups/v1/groups/", "apps.groups.settings"),  # Groups Settings API -- must beat the generic /groups match below
        ("/groups", "admin.directory.group"), ("/settings/delegates", "gmail.settings.sharing"),
        ("/settings/forwardingAddresses", "gmail.settings.sharing"), ("/settings/autoForwarding", "gmail.settings.sharing"),
        ("/settings/vacation", "gmail.settings.basic"), ("/settings/sendAs", "gmail.settings"), ("/profile", "gmail."),
        ("/users/", "admin.directory.user"), ("/directory/v1/users", "admin.directory.user"),
    ]

    def _policies(self, q):
        """Cloud Identity policies.list (read only). "policies" is the list to return;
        set "policies_page_size" to force pageToken paging."""
        cfg = STATE["config"]
        rows = list(cfg.get("policies") or [])
        size = int(cfg.get("policies_page_size") or 0)
        if size <= 0:
            return self._send(200, {"policies": rows})
        start = int(q.get("pageToken") or 0)
        out = {"policies": rows[start:start + size]}
        if start + size < len(rows):
            out["nextPageToken"] = str(start + size)
        return self._send(200, out)

    def _admin(self, method, path, q, body):
        cfg = STATE["config"]
        sub, scope = self._sub()
        try:
            data = json.loads(body) if body else None
        except Exception:
            data = None
        STATE["log"].append({"m": method, "path": path, "q": q, "sub": sub, "scope": scope, "body": data})
        # artificial per-call delay for Groups exposure kill/resume tests (Drive's
        # equivalent, page_delay, only applies to /drive/v3/ routes)
        gd = cfg.get("group_delay", 0)
        if gd and (path.startswith("/groups/v1/groups/") or ("/admin/directory/v1/groups" in path)):
            time.sleep(gd)
        for frag, need in self.NEEDS:
            if frag in path:
                if need not in scope:
                    return self._err(403, "insufficientPermissions", "Request had insufficient authentication scopes.")
                break
        d = cfg.setdefault("dir", {})
        users, groups = d.setdefault("users", {}), d.setdefault("groups", {})
        segs = path.split("/")
        # ---- Org units (onboarding picker)
        if segs[-1] == "orgunits" and method == "GET":
            ids = d.get("orgunit_ids") or {}
            return self._send(200, {"organizationUnits": [
                {"orgUnitId": ids.get(x, "id" + str(i)), "orgUnitPath": x, "name": x.strip("/")}
                for i, x in enumerate(d.get("orgunits", ["/Sales", "/Support"]))]})
        # orgunits.get accepts the orgUnitId: used when the list omits a unit
        # (the root org unit is not returned by type=all)
        if "/orgunits/" in path and method == "GET":
            oid = urllib.parse.unquote(segs[-1])
            by_id = d.get("orgunit_by_id") or {}
            if oid in by_id:
                return self._send(200, {"orgUnitId": oid, "orgUnitPath": by_id[oid], "name": by_id[oid].strip("/")})
            return self._err(404, "notFound", "org unit not found: " + oid)
        # ---- Data Transfer
        if "/datatransfer/v1/" in path:
            if segs[-1] == "applications":
                return self._send(200, {"applications": d.get("apps", [])})
            if segs[-1] == "transfers" and method == "POST":
                tid = "tr%d" % (len(d.setdefault("transfers", {})) + 1)
                d["transfers"][tid] = {"id": tid, "request": data, "polls": 0}
                return self._send(200, {"id": tid, "overallTransferStatusCode": "new"})
            if "transfers" in segs and method == "GET":
                tr = d.get("transfers", {}).get(segs[-1])
                if not tr:
                    return self._err(404, "notFound", "transfer")
                tr["polls"] += 1
                code = d.get("transfer_result", "completed") if tr["polls"] >= d.get("transfer_polls", 2) else "inProgress"
                return self._send(200, {"id": tr["id"], "overallTransferStatusCode": code})
        # ---- Calendar (onboarding): the person's calendar list
        if path.startswith("/calendar/v3/"):
            if self._not_ready(d, sub):
                return self._err(404, "notFound", "Not Found")
            cal = d.setdefault("calendars", {}).setdefault(sub, [])
            if segs[-1] == "calendarList" and method == "GET":
                names = d.get("calendar_names", {})
                return self._send(200, {"items": [{"id": c, "summary": names.get(c, c.split("@")[0])} for c in cal]})
            if segs[-1] == "calendarList" and method == "POST":
                cid = (data or {}).get("id", "")
                if cid in d.get("calendars_missing", []):
                    return self._err(404, "notFound", "Not Found")
                if cid in cal:
                    return self._err(409, "duplicate", "Already Exists")
                cal.append(cid)
                return self._send(200, {"id": cid})
            return self._err(404, "notFound", "no route " + path)
        # ---- Gmail: send a message (onboarding welcome)
        if path.startswith("/gmail/v1/users/") and segs[-2:] == ["messages", "send"] and method == "POST":
            import base64 as _b64
            who = urllib.parse.unquote(segs[4])
            raw = (data or {}).get("raw", "")
            msg = _b64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8", "replace")
            d.setdefault("sent", []).append({"from": who, "raw": msg})
            return self._send(200, {"id": "sent%d" % len(d["sent"]), "labelIds": ["SENT"]})
        # ---- Gmail: mailbox (list / raw get / labels / multipart insert)
        if path.startswith(("/gmail/v1/users/", "/upload/gmail/v1/users/")):
            mb_res = self._mailbox(method, path, q, d, segs)
            if mb_res is not None:
                return
        # ---- Gmail
        if path.startswith("/gmail/v1/users/"):
            who = urllib.parse.unquote(segs[4])
            g = d.setdefault("gmail", {}).setdefault(who, {"vacation": {}, "forwarding": [], "auto": {}, "delegates": []})
            tail = "/".join(segs[5:])
            if tail == "profile":
                return self._send(200, {"emailAddress": who, "messagesTotal": users.get(who, {}).get("messages", 0)})
            if tail.startswith("settings/sendAs"):
                if self._not_ready(d, who):
                    return self._err(400, "failedPrecondition", "Mail service not enabled")
                sas = g.setdefault("sendAs", [{"sendAsEmail": who, "isPrimary": True, "isDefault": True, "verificationStatus": "accepted", "signature": ""}])
                if tail == "settings/sendAs" and method == "GET":
                    return self._send(200, {"sendAs": sas})
                if tail == "settings/sendAs" and method == "POST":
                    if any(x["sendAsEmail"] == data["sendAsEmail"] for x in sas):
                        return self._err(409, "alreadyExists", "Duplicate")
                    item = {"sendAsEmail": data["sendAsEmail"], "displayName": data.get("displayName", ""), "treatAsAlias": data.get("treatAsAlias"),
                            "isPrimary": False, "isDefault": False, "verificationStatus": "accepted", "signature": ""}
                    sas.append(item)
                    return self._send(200, item)
                addr = urllib.parse.unquote(tail.split("/", 2)[2])
                item = next((x for x in sas if x["sendAsEmail"] == addr), None)
                if not item:
                    return self._err(404, "notFound", "Not Found")
                if method == "PATCH":
                    item.update({k: v for k, v in data.items() if k in ("signature", "displayName", "isDefault")})
                    if data.get("isDefault"):
                        for x in sas:
                            if x is not item:
                                x["isDefault"] = False
                    return self._send(200, item)
                return self._send(200, item)
            if tail == "settings/vacation":
                if method == "PUT":
                    g["vacation"] = data
                return self._send(200, g["vacation"] or {})
            if tail == "settings/forwardingAddresses" and method == "POST":
                if data["forwardingEmail"] in g["forwarding"]:
                    return self._err(409, "alreadyExists", "exists")
                g["forwarding"].append(data["forwardingEmail"])
                return self._send(200, {"forwardingEmail": data["forwardingEmail"], "verificationStatus": "accepted"})
            if tail == "settings/autoForwarding":
                if method == "PUT":
                    if data.get("emailAddress") not in g["forwarding"]:
                        return self._err(400, "failedPrecondition", "forwarding address not verified")
                    g["auto"] = data
                return self._send(200, g["auto"] or {"enabled": False})
            if tail == "settings/delegates":
                if method == "POST":
                    if data["delegateEmail"] in g["delegates"]:
                        return self._err(409, "alreadyExists", "exists")
                    g["delegates"].append(data["delegateEmail"])
                    return self._send(200, data)
                return self._send(200, {"delegates": [{"delegateEmail": x} for x in g["delegates"]]})
        # ---- Groups Settings API (Groups exposure): GET /groups/v1/groups/{groupEmail}?alt=json
        # Boolean-like fields come back as the STRING "true"/"false", per the real API (VERIFY-1).
        _GROUPS_SETTINGS_DEFAULTS = {
            "whoCanJoin": "INVITED_ONLY", "whoCanViewGroup": "ALL_MEMBERS_CAN_VIEW",
            "whoCanDiscoverGroup": "ALL_IN_DOMAIN_CAN_DISCOVER", "whoCanPostMessage": "ALL_MEMBERS_CAN_POST",
            "allowExternalMembers": "false", "includeInGlobalAddressList": "true", "isArchived": "false",
        }
        if path.startswith("/groups/v1/groups/") and method == "GET":
            gid = urllib.parse.unquote(path[len("/groups/v1/groups/"):])
            grp = groups.get(gid) or next((x for x in groups.values() if x["email"] == gid), None)
            if not grp or grp.get("deleted"):
                return self._err(404, "notFound", "group")
            # one-shot 429 on a chosen group's settings fetch, to exercise withRetry
            key = "rl:gsettings:" + grp["email"]
            if cfg.get("rate_limit_group_settings") == grp["email"] and not STATE["counters"].get(key):
                STATE["counters"][key] = 1
                return self._err(429, "rateLimitExceeded", "Rate Limit Exceeded", {"Retry-After": "1"})
            out = dict(_GROUPS_SETTINGS_DEFAULTS)
            out.update(grp.get("settings", {}))
            out["email"] = grp["email"]
            return self._send(200, out)
        # PATCH: Groups exposure Phase 2. Only known fields, string values, like the real API.
        if path.startswith("/groups/v1/groups/") and method == "PATCH":
            gid = urllib.parse.unquote(path[len("/groups/v1/groups/"):])
            grp = groups.get(gid) or next((x for x in groups.values() if x["email"] == gid), None)
            if not grp or grp.get("deleted"):
                return self._err(404, "notFound", "group")
            if cfg.get("settings_patch_fail") == grp["email"]:
                return self._err(400, "invalid", "Invalid value for field")
            for k, v in (data or {}).items():
                if k not in _GROUPS_SETTINGS_DEFAULTS or not isinstance(v, str):
                    return self._err(400, "invalid", "bad field " + k)
            grp.setdefault("settings", {}).update(data or {})
            out = dict(_GROUPS_SETTINGS_DEFAULTS)
            out.update(grp["settings"])
            out["email"] = grp["email"]
            return self._send(200, out)
        # ---- Directory: groups
        if "/groups" in path:
            if segs[-1] == "groups" and method == "GET":
                key = q.get("userKey", "")
                # no userKey: the whole domain's groups (customer=my_customer), like the real API
                mine = [x for x in groups.values() if not key or any(m["email"] == key for m in x["members"])]
                items = [{"id": x["id"], "email": x["email"], "name": x["name"]} for x in mine]
                return self._send(200, self._dirPage(items, q, "groups"))
            gid = urllib.parse.unquote(segs[segs.index("groups") + 1])
            grp = groups.get(gid) or next((x for x in groups.values() if x["email"] == gid), None)   # id or email, like the real API
            if not grp or grp.get("deleted"):
                return self._err(404, "notFound", "group")
            rest = segs[segs.index("groups") + 2:]
            if not rest and method == "GET":
                return self._send(200, {"id": grp["id"], "email": grp["email"], "name": grp["name"]})
            if rest[:1] == ["members"]:
                if len(rest) == 1 and method == "GET":
                    ms = grp["members"]
                    if q.get("roles"):
                        ms = [m for m in ms if m["role"] in q["roles"].split(",")]
                    return self._send(200, self._dirPage(ms, q, "members"))
                if len(rest) == 1 and method == "POST":
                    if any(m["email"] == data["email"] for m in grp["members"]):
                        return self._err(409, "duplicate", "already a member")
                    grp["members"].append({"email": data["email"], "role": data.get("role", "MEMBER"), "type": "USER"})
                    return self._send(200, data)
                email = urllib.parse.unquote(rest[1])
                m = next((x for x in grp["members"] if x["email"] == email), None)
                if method == "GET":
                    return self._send(200, m) if m else self._err(404, "notFound", "member")
                if not m:
                    return self._err(404, "notFound", "member")
                if method == "PATCH":
                    m["role"] = data["role"]
                    return self._send(200, m)
                if method == "DELETE":
                    if d.get("group_delete_fail") == grp["id"]:
                        return self._err(500, "backendError", "boom")
                    grp["members"].remove(m)
                    self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                    return
            if rest[:1] == ["aliases"] and method == "GET":
                return self._send(200, {"aliases": [{"alias": a} for a in grp.get("aliases", [])]})
            if rest[:1] == ["aliases"] and method == "POST":
                if d.get("alias_fail_count", 0) > 0:
                    d["alias_fail_count"] -= 1
                    return self._err(409, "duplicate", "Entity already exists (address still reserved)")
                if self._address_taken(users, groups, data["alias"]):
                    return self._err(409, "duplicate", "Entity already exists.")
                grp.setdefault("aliases", []).append(data["alias"])
                return self._send(200, data)
        # ---- Directory: list users (Users sync), like users.list with customer=my_customer
        if path.endswith("/directory/v1/users") and method == "GET":
            out = []
            for em, u in sorted(users.items()):
                if u.get("deleted"):
                    continue
                nm = u.get("name") or {}
                out.append({"id": u.get("id"), "primaryEmail": em, "name": nm, "isAdmin": u.get("isAdmin", False),
                            "suspended": u.get("suspended", False), "isMailboxSetup": True, "orgUnitPath": u.get("orgUnitPath", "/"),
                            "organizations": u.get("organizations", []), "phones": u.get("phones", [])})
            return self._send(200, {"users": out})
        # ---- Directory: create a user (409 when the address is taken, like the real API)
        if path.endswith("/directory/v1/users") and method == "POST":
            email = (data or {}).get("primaryEmail", "").lower()
            if self._address_taken(users, groups, email):
                return self._err(409, "duplicate", "Entity already exists.")
            rec = {"id": "u-new%d" % (len(users) + 1), "isAdmin": False, "isDelegatedAdmin": False, "suspended": False, "archived": False,
                   "orgUnitPath": data.get("orgUnitPath", "/"), "tokens": [], "asps": [], "messages": 0, "created": data,
                   "password": data.get("password"), "changePasswordAtNextLogin": data.get("changePasswordAtNextLogin")}
            users[email] = rec
            return self._send(200, {"id": rec["id"], "primaryEmail": email})
        # ---- Directory: users
        if "/directory/v1/users/" in path:
            i = segs.index("users")
            rest = segs[i + 2:]
            # Like the real API: a user is found by primary address, alias or id.
            # A deleted user is found only by id (that is how undelete addresses it).
            email, usr = self._find_user(users, urllib.parse.unquote(segs[i + 1]), by_id_only_if_deleted=True)
            if not usr:
                return self._err(404, "notFound", "Resource Not Found: userKey")
            if rest == ["undelete"] and method == "POST":
                if not usr.get("deleted"):
                    return self._err(400, "invalid", "User is not deleted")
                if d.get("undelete_fail"):
                    return self._err(404, "notFound", "Resource Not Found: userKey")
                usr["deleted"] = False
                usr["undeleted"] = True
                self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                return
            if usr.get("deleted"):
                return self._err(404, "notFound", "Resource Not Found: userKey")
            if not rest:
                if method == "GET":
                    pend = usr.get("_pending_alias")
                    if pend:   # Google attaches the old address a little after a rename
                        pend["left"] -= 1
                        if pend["left"] <= 0:
                            usr.setdefault("aliases", []).append(pend["alias"]); usr.pop("_pending_alias")
                    return self._send(200, {k: usr.get(k) for k in ("id", "primaryEmail", "name", "isAdmin", "isDelegatedAdmin", "suspended", "archived", "orgUnitPath")} |
                                      {"primaryEmail": email, "aliases": list(usr.get("aliases", []))})
                if method == "PUT":
                    new = (data or {}).get("primaryEmail")
                    if new and new != email:
                        if d.get("rename_fail"):
                            return self._err(500, "backendError", "rename failed")
                        if self._address_taken(users, groups, new, ignore_user=usr):
                            return self._err(409, "duplicate", "Entity already exists.")
                        self._rename_user(d, users, groups, email, new)
                        email = new
                    for k in ("suspended", "password", "changePasswordAtNextLogin"):
                        if k in data:
                            usr[k] = data[k]
                    return self._send(200, {"id": usr["id"], "primaryEmail": email})
                if method == "DELETE":
                    usr["deleted"] = True
                    self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                    return
            if rest == ["tokens"] and method == "GET":
                return self._send(200, {"items": usr.get("tokens", [])})
            if rest[:1] == ["tokens"] and method == "DELETE":
                before = len(usr.get("tokens", []))
                usr["tokens"] = [x for x in usr.get("tokens", []) if x["clientId"] != urllib.parse.unquote(rest[1])]
                if len(usr["tokens"]) == before:
                    return self._err(404, "notFound", "token")
                self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                return
            if rest == ["asps"] and method == "GET":
                return self._send(200, {"items": usr.get("asps", [])})
            if rest[:1] == ["asps"] and method == "DELETE":
                usr["asps"] = [x for x in usr.get("asps", []) if str(x["codeId"]) != rest[1]]
                self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                return
            if rest == ["verificationCodes", "invalidate"]:
                usr["codes_invalidated"] = True
                self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                return
            if rest == ["signOut"]:
                usr["signed_out"] = True
                self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                return
            if rest == ["aliases"] and method == "POST":
                if d.get("alias_fail_count", 0) > 0:
                    d["alias_fail_count"] -= 1
                    return self._err(409, "duplicate", "Entity already exists (address still reserved)")
                if self._address_taken(users, groups, data["alias"]):
                    return self._err(409, "duplicate", "Entity already exists.")
                usr.setdefault("aliases", []).append(data["alias"])
                return self._send(200, data)
            if rest[:1] == ["aliases"] and len(rest) == 2 and method == "DELETE":
                al = urllib.parse.unquote(rest[1])
                if al not in usr.get("aliases", []):
                    return self._err(404, "notFound", "alias")
                usr["aliases"].remove(al)
                self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
                return
        return self._err(404, "notFound", "no route " + path)

    # -- Directory helpers ----------------------------------------------------
    @staticmethod
    def _find_user(users, key, by_id_only_if_deleted=False):
        if key in users:
            u = users[key]
            if not (by_id_only_if_deleted and u.get("deleted")):
                return key, u
        for em, u in users.items():
            if u.get("id") == key:
                return em, u
        for em, u in users.items():
            if key in u.get("aliases", []) and not u.get("deleted"):
                return em, u
        return None, None

    @staticmethod
    def _address_taken(users, groups, addr, ignore_user=None):
        """An address is in use while any user (even a deleted one, which Google
        holds for 20 days) has it as primary, or any user or group has it as alias."""
        for em, u in users.items():
            if u is ignore_user:
                continue
            if em == addr or addr in u.get("aliases", []):
                return True
        for g in groups.values():
            if g.get("email") == addr or addr in g.get("aliases", []):
                return True
        return False

    @staticmethod
    def _rename_user(d, users, groups, old, new):
        u = users.pop(old)
        users[new] = u
        delay = d.get("rename_alias_delay_gets", 0)
        if d.get("rename_no_auto_alias"):
            pass
        elif delay:
            u["_pending_alias"] = {"alias": old, "left": delay}
        else:
            u.setdefault("aliases", []).append(old)
        u.setdefault("renames", []).append([old, new])
        for g in groups.values():          # memberships follow the account
            for m in g["members"]:
                if m["email"] == old:
                    m["email"] = new
        for k in ("mailbox", "gmail", "storage"):
            if old in d.get(k, {}):
                d[k][new] = d[k].pop(old)


    def _mailbox(self, method, path, q, d, segs):
        """Returns True when the request was answered here."""
        import base64
        who = urllib.parse.unquote(segs[4] if path.startswith("/gmail/") else segs[5])
        mb = d.setdefault("mailbox", {}).setdefault(who, {"messages": [], "labels": [
            {"id": "INBOX", "name": "INBOX", "type": "system"}, {"id": "SENT", "name": "SENT", "type": "system"},
            {"id": "DRAFT", "name": "DRAFT", "type": "system"}, {"id": "UNREAD", "name": "UNREAD", "type": "system"},
            {"id": "STARRED", "name": "STARRED", "type": "system"}, {"id": "SPAM", "name": "SPAM", "type": "system"},
            {"id": "TRASH", "name": "TRASH", "type": "system"}], "inserted": []})
        delay = d.get("insert_delay", 0)
        if path.startswith("/upload/") and method == "POST":
            if delay:
                time.sleep(delay)
            n = len(mb["inserted"])
            ra = d.get("rate_limit_after")
            if ra is not None and n >= ra and not d.get("rate_limit_fired"):
                d["rate_limit_fired"] = True
                self._err(429, "rateLimitExceeded", "Rate Limit Exceeded", {"Retry-After": "1"})
                return True
            ctype = self.headers.get("Content-Type", "")
            boundary = ctype.split("boundary=")[1].strip('"')
            raw = self._raw
            parts = raw.split(("--" + boundary).encode())
            bodies = []
            for part in parts:
                if b"\r\n\r\n" not in part:
                    continue
                hdr, body = part.split(b"\r\n\r\n", 1)
                if body.endswith(b"\r\n"):
                    body = body[:-2]
                bodies.append((hdr.decode("latin1"), body))
            meta = json.loads(bodies[0][1])
            mime = bodies[1]
            if "message/rfc822" not in mime[0]:
                self._err(400, "invalid", "second part must be message/rfc822")
                return True
            mid = "ins%d" % (n + 1)
            mb["inserted"].append({"id": mid, "labelIds": meta.get("labelIds", []), "raw": base64.b64encode(mime[1]).decode(),
                                   "internalDateSource": q.get("internalDateSource"), "uploadType": q.get("uploadType")})
            self._send(200, {"id": mid, "labelIds": meta.get("labelIds", [])})
            return True
        tail = "/".join(segs[5:])
        if tail == "labels":
            if method == "GET":
                self._send(200, {"labels": mb["labels"]})
                return True
            if method == "POST":
                data = json.loads(self._raw or b"{}")
                if any(l["name"] == data["name"] for l in mb["labels"]):
                    self._err(409, "alreadyExists", "Label name exists or conflicts")
                    return True
                lab = {"id": "Label_%d" % (len(mb["labels"]) + 1), "name": data["name"], "type": "user"}
                mb["labels"].append(lab)
                self._send(200, lab)
                return True
        if tail == "messages" and method == "GET":
            msgs = [m for m in mb["messages"] if q.get("includeSpamTrash") == "true" or not ({"SPAM", "TRASH"} & set(m["labelIds"]))]
            msgs = [m for m in msgs if not m.get("deleted")] + [m for m in msgs if m.get("deleted") and m.get("listed")]
            size = min(int(q.get("maxResults", 100)), 500)
            off = int(q.get("pageToken") or 0)
            chunk = msgs[off:off + size]
            out = {"messages": [{"id": m["id"], "threadId": m["id"]} for m in chunk], "resultSizeEstimate": len(msgs)}
            if off + size < len(msgs):
                out["nextPageToken"] = str(off + size)
            self._send(200, out)
            return True
        if tail.startswith("messages/") and method == "GET":
            mid = tail.split("/", 1)[1]
            m = next((x for x in mb["messages"] if x["id"] == mid), None)
            if not m or m.get("deleted"):
                self._err(404, "notFound", "Requested entity was not found.")
                return True
            if q.get("format") == "minimal":
                # sizeEstimate is what a real mailbox reports for each message
                self._send(200, {"id": m["id"], "labelIds": m["labelIds"], "sizeEstimate": len(base64.urlsafe_b64decode(m["raw"] + "=" * (-len(m["raw"]) % 4)))})
                return True
            self._send(200, {"id": m["id"], "labelIds": m["labelIds"], "raw": m["raw"]})
            return True
        return None

    def _not_ready(self, d, who):
        """A new mailbox is not usable for the first N calls (set d["not_ready"][email] = N)."""
        nr = d.setdefault("not_ready", {})
        if nr.get(who, 0) > 0:
            nr[who] -= 1
            return True
        return False

    def _about(self, sub):
        cfg = STATE["config"]
        st = cfg.get("dir", {}).get("storage", {}).get(sub)
        if st is None:
            return self._send(200, {"storageQuota": {"limit": "1000000000000", "usage": "0", "usageInDrive": "0", "usageInDriveTrash": "0"}})
        return self._send(200, {"storageQuota": st})

    # -- Directory API pagination (maxResults/pageToken, not Drive's pageSize) --
    def _dirPage(self, items, q, key):
        size = min(int(q.get("maxResults", 200)), int(STATE["config"].get("max_page", 1000)))
        off = int(q.get("pageToken") or 0)
        chunk = items[off:off + size]
        out = {key: chunk}
        if off + size < len(items):
            out["nextPageToken"] = str(off + size)
        return out

    # -- Drive -------------------------------------------------------------
    def _page(self, items, q, key):
        size = min(int(q.get("pageSize", 100)), int(STATE["config"].get("max_page", 1000)))
        off = int(q.get("pageToken") or 0)
        chunk = items[off:off + size]
        out = {key: chunk}
        if off + size < len(items):
            out["nextPageToken"] = str(off + size)
        return out

    def _drives(self, sub, q, scope=""):
        # Real Google: drives.list rejects drive.metadata.readonly (VERIFY-1).
        if "auth/drive.readonly" not in scope and "auth/drive " not in scope + " ":
            return self._err(403, "insufficientPermissions", "Request had insufficient authentication scopes.")
        if sub != STATE["config"].get("admin"):
            return self._err(403, "forbidden", "not admin")
        if STATE["config"].get("drives_forbidden"):
            return self._err(403, "insufficientPermissions", "scope")
        items = [{"id": d["id"], "name": d["name"]} for d in STATE["config"].get("drives", [])]
        return self._send(200, self._page(items, q, "drives"))

    def _files(self, sub, q):
        cfg = STATE["config"]
        if q.get("corpora") == "drive":
            d = next((x for x in cfg.get("drives", []) if x["id"] == q.get("driveId")), None)
            if not d:
                return self._err(404, "notFound", "drive")
            if not any(m.get("emailAddress") == sub and m.get("role") == "organizer" for m in d["members"]):
                return self._err(403, "forbidden", "not a member")
            items = [{"id": f["id"], "name": f["name"], "mimeType": f.get("mimeType", "text/plain"),
                      "webViewLink": "https://drive.google.com/file/d/%s/view" % f["id"],
                      "modifiedTime": f.get("modifiedTime", "2026-01-01T00:00:00.000Z"),
                      "permissionIds": f["permissionIds"]} for f in d["files"]]
            return self._send(200, self._page(items, q, "files"))
        u = cfg.get("users", {}).get(sub)
        if u is None or u.get("forbidden"):
            return self._err(403, "forbidden", "The user does not have Drive")
        # rate limit once on a given page (counted per user+token)
        rl = u.get("rate_limit_page_token")
        key = "rl:" + sub
        if rl is not None and (q.get("pageToken") or "") == rl and not STATE["counters"].get(key):
            STATE["counters"][key] = 1
            return self._err(429, "rateLimitExceeded", "Rate Limit Exceeded", {"Retry-After": "1"})
        items = []
        want_script = "application/vnd.google-apps.script" in q.get("q", "")
        for f in u["files"]:
            if want_script and f.get("mimeType") != "application/vnd.google-apps.script":
                continue
            it = {"id": f["id"], "name": f["name"], "mimeType": f.get("mimeType", "text/plain"),
                  "webViewLink": "https://drive.google.com/file/d/%s/view" % f["id"],
                  "modifiedTime": f.get("modifiedTime", "2026-01-01T00:00:00.000Z"), "shared": f.get("shared", False)}
            if "permissions" in f:
                it["permissions"] = f["permissions"]
            items.append(it)
        return self._send(200, self._page(items, q, "files"))

    def _find_file(self, fid):
        cfg = STATE["config"]
        for d in cfg.get("drives", []):
            for f in d["files"]:
                if f["id"] == fid:
                    return d, f
        for email, u in cfg.get("users", {}).items():
            for f in u["files"]:
                if f["id"] == fid:
                    return email, f
        return None, None

    def _perms(self, method, sub, fid, pid, q, body):
        cfg = STATE["config"]
        d = next((x for x in cfg.get("drives", []) if x["id"] == fid), None)
        if d is not None:
            if method == "GET":
                if sub != cfg.get("admin"):
                    return self._err(403, "forbidden", "admin only")
                return self._send(200, self._page(d["members"], q, "permissions"))
            if method == "POST":
                _, scope = self._sub()
                if scope != "https://www.googleapis.com/auth/drive":
                    return self._err(403, "insufficientPermissions", "Request had insufficient authentication scopes.")
                p = json.loads(body or "{}")
                d.setdefault("added", []).append({"emailAddress": p.get("emailAddress"), "role": p.get("role"), "sub": sub, "q": q})
                if d.get("add_fail") == p.get("emailAddress") or d.get("drive_add_fail") == d["id"]:
                    return self._err(403, "forbidden", "cannot add")
                return self._send(200, {"id": "perm-" + str(len(d["added"])), "type": "user", "role": p.get("role")})
            return self._err(405, "notAllowed", "n/a")
        owner, f = self._find_file(fid)
        if f is None:
            return self._err(404, "notFound", "file")
        if f.get("perm_error"):
            return self._err(f["perm_error"], "notFound", "boom")
        perms = f.setdefault("perm_objects", f.get("permissions", []))
        if method == "GET":
            return self._send(200, {"permissions": perms})
        # Changing permissions needs the full drive scope, like the real API
        _, scope = self._sub()
        if method in ("DELETE", "POST") and scope != "https://www.googleapis.com/auth/drive":
            return self._err(403, "insufficientPermissions", "Request had insufficient authentication scopes.")
        if method == "DELETE":
            before = len(perms)
            f["perm_objects"] = [p for p in perms if p["id"] != pid]
            if len(f["perm_objects"]) == before:
                return self._err(404, "notFound", "permission")
            self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
            return
        if method == "POST":
            if cfg.get("block_create") or f.get("block_create"):
                return self._err(403, "sharingRateLimitExceeded" if False else "forbidden",
                                 "Sharing outside the domain is not allowed")
            p = json.loads(body or "{}")
            p["id"] = "new" + str(len(perms) + 1) + fid
            perms.append(p)
            return self._send(200, p)
        return self._err(405, "notAllowed", "n/a")


def serve(port):
    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


if __name__ == "__main__":
    import sys
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9911
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
