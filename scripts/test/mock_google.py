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
        return self.rfile.read(n).decode() if n else ""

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
            if cfg.get("dwd_fail"):
                return self._send(401, {"error": "unauthorized_client",
                                        "error_description": "Client is unauthorized to retrieve access tokens"})
            if sub in cfg.get("token_fail", []):
                return self._send(400, {"error": "invalid_grant"})
            return self._send(200, {"access_token": sub + "|" + claim.get("scope", ""), "expires_in": 3600})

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
        if parts[0] == "files" and len(parts) == 1 and method == "GET":
            return self._files(sub, q)
        if parts[0] == "files" and len(parts) >= 3 and parts[2] == "permissions":
            fid = urllib.parse.unquote(parts[1])
            pid = parts[3] if len(parts) > 3 else None
            return self._perms(method, sub, fid, pid, q, body)
        return self._err(404, "notFound", "no route " + path)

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
                      "modifiedTime": "2026-01-01T00:00:00.000Z",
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
        for f in u["files"]:
            it = {"id": f["id"], "name": f["name"], "mimeType": f.get("mimeType", "text/plain"),
                  "webViewLink": "https://drive.google.com/file/d/%s/view" % f["id"],
                  "modifiedTime": "2026-01-01T00:00:00.000Z", "shared": f.get("shared", False)}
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
            return self._err(405, "notAllowed", "n/a")
        owner, f = self._find_file(fid)
        if f is None:
            return self._err(404, "notFound", "file")
        if f.get("perm_error"):
            return self._err(f["perm_error"], "notFound", "boom")
        perms = f.setdefault("perm_objects", f.get("permissions", []))
        if method == "GET":
            return self._send(200, {"permissions": perms})
        if method == "DELETE":
            before = len(perms)
            f["perm_objects"] = [p for p in perms if p["id"] != pid]
            if len(f["perm_objects"]) == before:
                return self._err(404, "notFound", "permission")
            self.send_response(204); self.send_header("Content-Length", "0"); self.end_headers()
            return
        if method == "POST":
            if cfg.get("block_create"):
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
