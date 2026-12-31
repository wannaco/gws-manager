# GWS Manager

Self-hosted Google Workspace administration panel — manage email signatures, delegation, forwarding, filters, and more.

Runs on your own server or PC. Single-tenant by design: one instance = one Google Workspace domain.

Built by **[ThinkCloud](https://thinkcloud.dev)** — IT consulting, Google Workspace optimization, workflow automation, and self-hosted infrastructure.

## Before you install: create your encryption key

GWS Manager encrypts the Google **service-account key** before storing it in the
database. That encryption is unlocked by a single value, `ENCRYPTION_KEY`, which
**you generate once** and then keep for the life of this install.

**`ENCRYPTION_KEY` is not a setting you can regenerate. Treat it as a credential.**

Generate it once:

```bash
openssl rand -hex 32        # or any other long, random string
```

### Store it somewhere safe and permanent — before you deploy

Not in the deployment directory. Not in a chat message. Not only in your shell
history. Put it in your password manager, secrets vault, or backup system, and
record which server/volume it belongs to.

**Why this matters — what happens if you lose it or change it:**

| Situation | Consequence |
|---|---|
| You **lose** the key | The stored service-account key can never be decrypted. You must re-upload the Google service-account JSON and re-run setup. |
| You **change** the key on an existing install | The app still starts and looks healthy, but **every Google call fails** — it cannot read the stored key. There is no error telling you the key is wrong. |
| You **don't set** a key | The service-account key is written to the database in **plaintext**, silently. Intended for quick local testing only. |

**Every future update needs the same key.** Upgrading, redeploying, restoring a
backup, or moving to a new server all mean supplying this same value again. That
is why it must be stored somewhere durable that survives losing the server.

> **Restoring a backup?** You need **both** `data/` **and** the matching
> `ENCRYPTION_KEY`. One without the other leaves the stored key unreadable.

---


## Quick Start (Docker — recommended)

### Fastest way: Guided Deploy (`deploy.sh`)

You don't even need to clone the full repository on a production server:

```bash
mkdir -p gws-manager && cd gws-manager
curl -fsSL https://raw.githubusercontent.com/wannaco/gws-manager/main/deploy.sh -o deploy.sh
bash deploy.sh
```

`deploy.sh` lets you choose your mode (VPS with automatic HTTPS, behind an existing reverse proxy, or local-only), offers to install Docker / Docker Compose if missing, generates and displays `ENCRYPTION_KEY`, writes `.env`, downloads only the needed Compose/Caddy files if not in a repo checkout, and starts the container.

**Requirements:** Docker + Docker Compose v2 (`docker-compose-plugin`).

### Manual Compose Setup

There are **three compose files**. They do different jobs and are separate files
on purpose (not profiles), so there is no flag to forget and no way to run the
server file without TLS.

|  | `docker-compose.yml` | `docker-compose.dev.yml` | `docker-compose.traefik.yml` |
|---|---|---|---|
| **Use it on** | a server, VPS, anywhere reachable | your own machine | a platform that already terminates TLS |
| **Needs** | `GWS_DOMAIN` + `ENCRYPTION_KEY` | **nothing** — works with no `.env` | `ENCRYPTION_KEY` |
| **Serves** | HTTPS on 443 via bundled Caddy | plain HTTP on `127.0.0.1:8090` | nothing — the platform proxies to it |
| **App port published?** | **no** | loopback only | **no** |
| **Reachable from** | the internet, at your domain | only that one machine | the platform's network |

**On a server:**

```bash
git clone <repo-url> gws-admin && cd gws-admin
cp .env.example .env            # set GWS_DOMAIN and ENCRYPTION_KEY
docker compose up -d            # → https://<GWS_DOMAIN>
```

**On your own machine (no domain, no VPS, no TLS):**

```bash
git clone <repo-url> gws-admin && cd gws-admin
docker compose -f docker-compose.dev.yml up -d   # → http://127.0.0.1:8090
```

Either way **nothing needs installing beyond Docker.** On a server the compose
pulls the published image; locally the dev compose builds it from the checkout
(PocketBase and the Go signer are fetched/compiled during that build).

The details of each are below.

### On a server — `docker-compose.yml`

**HTTPS by default.** Caddy obtains and renews a certificate for you, and
PocketBase is never published on a host port, so there is no plaintext path to it.

`GWS_DOMAIN` must already resolve to this server (an A/AAAA record), and ports
**80 and 443 must be reachable from the internet** so Caddy can complete the ACME
challenge.

This puts the login page on the public internet. For an admin console that can
act as every user in your domain, **private access is recommended** instead: see
[Security best practices](#security-best-practices).

Both variables are enforced: **compose refuses to start without them.** Neither
has a safe default — an empty `ENCRYPTION_KEY` does not fail loudly, it makes the
app silently store your Google service-account key in plaintext.

### On your own machine — `docker-compose.dev.yml`

Publishes the app on **`127.0.0.1:8090` only** — this machine, and nothing else on
your network. Open <http://127.0.0.1:8090>. It needs no `.env` at all.

It is a separate file rather than a flag so there is no way to end up running the
server file with the proxy disabled. It defaults `ENCRYPTION_KEY` to a throwaway
value — **never point it at production `data/`**, because a different key makes the
stored service-account key unreadable rather than failing loudly.

### Using your own reverse proxy

Run the app without the bundled Caddy. It is not published on a host port, so
give your proxy one of two things:

**1. A loopback port** — simplest, works with any host-installed proxy:

```bash
docker compose -f docker-compose.dev.yml up -d     # binds 127.0.0.1:8090 only
```

Then point nginx/Traefik/your ingress at `http://127.0.0.1:8090`. Keep the
loopback binding — do **not** change it to `0.0.0.0`, which would put an
unencrypted admin panel on your network.

**2. The compose network** — if your proxy also runs in Docker:

```bash
docker network connect gws-manager_gws-net <your-proxy-container>
```

and proxy to `gws:8090` by service name.

**3. Your platform deploys from this repo** (Dokploy, Coolify, an ingress
controller — anything that runs `docker compose up` for you).

Use **`docker-compose.traefik.yml`**. Do **not** leave the path on
`docker-compose.yml`: that file starts its own Caddy on ports 80 and 443, which
the platform's proxy already holds, so the deploy fails — and it requires
`GWS_DOMAIN`, which a platform deployment does not use.

| Setting | Value |
|---|---|
| Compose path | `./docker-compose.traefik.yml` |
| Environment | `ENCRYPTION_KEY=<value>` — **required**, the deploy aborts without it |

That file runs the app alone: no proxy, no published ports, reachable by the
platform on `gws:8090`.

**Point the platform at the volume holding your existing `data/`.** The file
declares a named volume, and a fresh one means the app starts empty.

**Whatever you use, set these response headers** at your proxy. They are applied
by the bundled `caddy/Caddyfile`, which your proxy replaces:

| Header | Value | Why |
|---|---|---|
| `Strict-Transport-Security` | `max-age=31536000` | Pin HTTPS. Add `includeSubDomains` only once every subdomain is HTTPS-capable. |
| `X-Content-Type-Options` | `nosniff` | No MIME sniffing. |
| `X-Frame-Options` | `SAMEORIGIN` | No framing by other sites. |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Don't leak paths to third parties. |
| `X-Robots-Tag` | `noindex, nofollow` | An admin console should not be searchable. Optional. |

Remove or mask the `Server` header if your proxy sends one.

A `Content-Security-Policy` is deliberately **not** included: the frontend serves
all of its scripts, styles and fonts itself, but uses inline handlers, so a CSP
has to allow `unsafe-inline`. Publishing one untested would
break the UI, and a loose one is worse than none because it reads as coverage that
isn't there. If you want a CSP, tune it against your own deployment and tighten
from there.

## Security best practices

GWS Manager holds a service-account key with **domain-wide delegation**. Whoever
has that key, or takes over an `admin` account in the app, can act as **any user
in your Workspace** within the scopes you authorised: read and change mail
settings, add delegates and forwarding, reach Drive sharing, offboard accounts.
Google does not let you limit delegation to some users or org units. Treat the
server as you would a password vault.

### 1. Keep the app off the public internet

An admin console used by a handful of people does not need a public login page.
`docker-compose.yml` serves the app on the internet at `GWS_DOMAIN`. That works,
but the login page is then exposed to password spraying, scanners and the next
vulnerability in the app or PocketBase. **Recommended: reach it only over a
private network.** A stolen password is then useless without one of your
admins' enrolled devices, and nothing from the internet can reach the app.

GWS Manager only makes **outbound** calls (to Google and to your webhook), so it
works unchanged behind a private network. The one inbound path is the onboarding
API (`POST /gws/onboarding/api/hires`), and only if an HR system creates hires
through it; see [Inbound API calls](#inbound-api-calls) below.

Both options start the same way: run the published image bound to loopback,
with your production key in `.env`.

```bash
cp .env.example .env          # set ENCRYPTION_KEY (see "Before you install")
echo 'GWS_IMAGE=ghcr.io/wannaco/gws-manager:latest' >> .env
docker compose -f docker-compose.dev.yml pull
docker compose -f docker-compose.dev.yml up -d --no-build   # binds 127.0.0.1:8090 only
```

`docker-compose.dev.yml` falls back to a throwaway `ENCRYPTION_KEY` when none is
set, so **make sure `.env` has your real key** before it touches production `data/`.
Nothing is published beyond the server itself; the private network does the rest.

#### Option A — Tailscale

1. Install Tailscale on the server and join it to your tailnet, tagged so access
   rules can target it:
   ```bash
   sudo tailscale up --advertise-tags=tag:gws-manager
   ```
2. Turn on **MagicDNS** and **HTTPS certificates** in the Tailscale admin console
   (DNS page), then publish the app inside the tailnet:
   ```bash
   sudo tailscale serve --bg 8090
   ```
   It is now at `https://<machine-name>.<your-tailnet>.ts.net`, with a valid
   certificate, and only reachable from devices on your tailnet.
3. Restrict who can reach it in the tailnet policy file. Replace the default
   allow-all rule with grants such as:
   ```json
   "tagOwners": { "tag:gws-manager": ["group:it-admins"] },
   "grants": [
     { "src": ["group:it-admins"], "dst": ["tag:gws-manager"], "ip": ["443"] }
   ]
   ```
4. Close ports 80 and 443 on the server's firewall if nothing else uses them.

#### Option B — Cloudflare Tunnel, limited to your Zero Trust devices

1. In Cloudflare Zero Trust, create a tunnel and install `cloudflared` on the
   server as a service. The tunnel connects outward, so the server needs **no
   open inbound ports**, and Caddy is not needed.
2. Give the tunnel a hostname (for example `gws.example.com`) pointing at
   `http://localhost:8090`. If `cloudflared` runs in Docker instead, connect it
   to the compose network and use `http://gws:8090`.
3. Create an **Access application** for that hostname with a policy that
   *includes* your admin group and *requires* **Gateway**, so only devices
   enrolled in your organisation with the **WARP client** get through.
   Cloudflare blocks everyone else at its edge; nothing reaches your server.
4. Enrol your admins' devices with WARP.

**Fully private variant:** if the server has a private network address, publish
the app on that address instead of loopback (a compose override with
`ports: ["<private-ip>:8090:8090"]`), add a **private network** route for it in
the tunnel, and allow only your admin group in a Gateway network policy. There
is then no public hostname at all. Never bind a public address.

In every case, make sure the server's firewall doesn't also serve the app
directly on ports 80/443.

#### Inbound API calls

If an HR system calls the onboarding API, give it its own narrow path rather
than opening the whole app:

- put that system on the private network too (a Tailscale node or WARP), or
- publish **only** `/gws/onboarding/api/hires` through Cloudflare Access with a
  [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/),
  and keep everything else private.

API tokens are created in the app, shown once, and can be revoked there.

### 2. One service account, the smallest scope list

- Use a **dedicated** Google Cloud project or service account for GWS Manager.
  Don't reuse one shared with GAM, scripts or other tools: rotating the key for
  one tool then breaks the others, and a leak anywhere exposes all of them.
- Authorise **only the scopes for the features you use**. Leave out a
  feature's scopes if you don't use it; onboarding and offboarding name the
  missing scope if you later try a step that needs it.

### 3. Protect the key

- Set `ENCRYPTION_KEY` (the stored service-account key is encrypted with it) and
  keep it **outside** the server and its backups. See
  [Before you install](#before-you-install-create-your-encryption-key).
- After uploading the JSON key in **Settings**, delete the downloaded file from
  your laptop and Downloads folder.
- **Delete unused keys** in Google Cloud (IAM → Service accounts → Keys). Keys
  don't expire by default; an old copy still works until it is deleted.
- Keep the organisation policy that **disables service-account key creation**
  enforced everywhere except this project. It is on by default for Google Cloud
  organisations created since 2024.

### 4. Limit who is an `admin`

Give helpdesk staff the `user` role (see [App roles](#app-roles-user-and-admin)).
Only `admin` accounts can change who can read a mailbox, run offboarding, or
replace the key. Protect the PocketBase dashboard (`/_/`) the same way: it can
read the database, so it should never be reachable from the internet either.

### 5. Review delegation regularly

In the Admin console, **Security → Access and data control → API controls →
Manage domain-wide delegation** lists every client ID that can act as your
users. Check that GWS Manager's entry has only the scopes you expect, and remove
entries nobody can account for. Do the same after uninstalling any tool.

More background: [Domain-wide delegation in Google Workspace: how far one key reaches](https://thinkcloud.dev/blog/google-workspace-domain-wide-delegation-blast-radius/).

## Quick Start (bare metal)

```bash
./scripts/install.sh            # downloads PocketBase, builds the signer, writes .env
cd ~/gws-admin && ./start.sh
```

`install.sh` needs `curl`, `tar`, `unzip`, and Go 1.22+ (the signer is compiled
for your platform). It can also register a systemd service.

**Bare metal binds `127.0.0.1:8090` only.** PocketBase serves plain HTTP, so
binding every interface would put the admin UI on your network unencrypted. Put a
reverse proxy in front of it (see
[Using your own reverse proxy](#using-your-own-reverse-proxy) — the headers there
apply the same way) and reach it through that.

Override with `GWS_BIND` if you deliberately need direct exposure, e.g.
`GWS_BIND=0.0.0.0:8090 ./start.sh`. Do not do that on an untrusted network.

**First time?** Create the first account on the login page (**Create Account**),
then upload a service-account JSON key with domain-wide delegation in
**Settings**. The user sync then populates your domain users.

## Accounts

There are **two** account systems, and they are deliberately separate:

| | What it is | How it is created |
|---|---|---|
| **PocketBase superuser** (`/_/` dashboard) | Infrastructure & database admin (`_superusers` collection) — schema, backups, creating additional app users. **Cannot** log into the app UI at `/`. | Set `GWS_ADMIN_EMAIL` + `GWS_ADMIN_PASSWORD` in `.env` before first boot, click the one-time install link in the boot log, or run `./pocketbase superuser upsert EMAIL PASS`. |
| **App account** (`/` app UI) | Signs into GWS Admin (`users` collection). Single-tenant: manages one Google Workspace domain per deployment. | On a **fresh install**, `/` opens a one-time **Initial Setup** screen to create the first app `admin` account. Afterwards, `/` only shows **Sign In**. |

**Self-service signup closes permanently after the first account.** This is
deliberate: account creation is unauthenticated, so on a fresh deployment the
first person to reach the URL could otherwise claim the instance before you did.

Creating further accounts is done from the PocketBase dashboard (`/_/`), which
is why setting `GWS_ADMIN_EMAIL` is recommended — without it your only way into
the dashboard is the one-time install link in the boot log.

> **A note on Google sign-in.** The superuser account cannot use Google SSO —
> PocketBase hard-disables OAuth2 on system collections. If you want admins to
> sign in with Google, they need an app account, which is what the app-level
> role is for.

### App roles: `user` and `admin`

Every app account has a role. It is **not** the same thing as the PocketBase
superuser above — that is infrastructure; this is what someone may do in the app.

| | `user` (helpdesk) | `admin` |
|---|---|---|
| See the domain's users, org units, groups | ✅ | ✅ |
| Read job history and failures | ✅ | ✅ |
| Edit signatures and templates | ✅ | ✅ |
| Change who can read a mailbox — delegation, Send As, forwarding, filters, Calendar sharing | ❌ | ✅ |
| Set vacation responders, sync the directory | ❌ | ✅ |
| Run or schedule bulk work, resolve audiences | ❌ | ✅ |
| Replace the service-account key, GCP project, webhook | ❌ | ✅ |

**Why the split.** Without it, every account that can sign in is a full
administrator: a helpdesk user could add themselves as a delegate on any
mailbox — reading that person's mail — or apply a signature to the whole domain.

The line is drawn at *harm*, not seniority: a `user` cannot change who has access
to a mailbox, cannot act as someone else, and cannot do anything domain-wide.
Changing a signature is allowed because it grants no access and destroys nothing.

**Assigning roles.** In the PocketBase dashboard (`/_/`), open the `users` collection, edit a user's record, and set `role` (`admin` or `user`). Note that `GWS_ADMIN_EMAIL` / `GWS_ADMIN_PASSWORD` only creates the PocketBase superuser at `/_/` — the first app `admin` is created through the one-time Initial Setup screen at `/`.

The API enforces this on every admin route; the UI additionally hides what the
role cannot do. See `DEVELOPMENT.md`.

### Locked out of the dashboard?

Setting `GWS_ADMIN_EMAIL` + `GWS_ADMIN_PASSWORD` is enough on a **fresh** install.
On an install that already has a superuser, that pair is applied **once** by a
migration — so changing `GWS_ADMIN_PASSWORD` afterwards does nothing on its own.
That is deliberate: the first migration never overwrites a password you changed
on purpose.

To regain access, add a new migration that upserts it (this is exactly what
`backend/1786000072_admin_upsert.js` does — copy it with a later timestamp and
redeploy), or run the CLI on the host:

```bash
# container
docker exec -it <container> /app/pocketbase superuser upsert you@example.com 'new-password'

# bare metal
cd ~/gws-admin && ./pocketbase superuser upsert you@example.com 'new-password'
```

Why it can come to this: `_superusers` cannot use OAuth, and PocketBase's
one-time install link is only printed at **first** boot (while the collection is
empty) — once it expires there is no web route back in. **Set
`GWS_ADMIN_EMAIL`/`GWS_ADMIN_PASSWORD` before your first deploy**, or keep the
CLI to hand.

**Doing the Google side for the first time?** That is a separate setup on Google's
side — a GCP project, six APIs, a service account, and twenty-one OAuth scopes
authorised in the Admin Console. Full walkthrough, automated and manual:

**→ [Connect Google Workspace](GOOGLE-WORKSPACE.md)**

It is the step people get stuck on, and where a single missing scope makes one
feature fail with no useful error.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `GWS_DOMAIN` | **yes, with the bundled proxy** | Hostname Caddy serves and obtains a certificate for. Must resolve to this server. Not needed with `docker-compose.dev.yml` or your own proxy. |
| `ENCRYPTION_KEY` | **yes, for production** | Encrypts the Google service-account key at rest. **Generate once for a NEW install only, then keep forever** — reuse the original for an existing `data/` volume. See [Before you install](#before-you-install-create-your-encryption-key). |
| `GWS_ALLOWED_ORIGIN` | no | If set, only this exact origin may call the API cross-origin. Same-origin works regardless, so leave blank unless you embed the UI elsewhere. |

**Back up `ENCRYPTION_KEY`.** It is the only way to read back a stored
service-account key — if you lose it you must re-upload the key. The value is
hashed into the actual encryption key, so any sufficiently long random string
works (the documented `openssl rand -hex 32` output is ideal).

## Features

- **Email signatures** — rich-text editor (SunEditor), templates with placeholders (`{{name}}`, `{{email}}`, `{{title}}`, `{{department}}`, `{{company}}`, `{{phone}}`, `{{photoUrl}}`, …), bulk apply to selected users
- **Delegation** — add/remove Gmail delegates per user
- **Forwarding** — forwarding addresses + auto-forwarding rules
- **Filters** — create/delete Gmail filters
- **Vacation responders** — set per-user or bulk
- **Send-As** — aliases + group send-as
- **Calendar sharing** — calendar ACL rules
- **User sync** — Directory API sync into a local cache (fast, offline-friendly)
- **Drive exposure** — find every file shared outside the organisation, per user and per Shared Drive, with an exportable list, plus one-click fixes with preview and undo, and an optional scheduled scan that alerts your webhook about newly shared files (admins only). Works on every Workspace edition and covers folders. Reads sharing settings only: **no file contents are ever read or downloaded**, and no AI is involved
- **Offboarding** — a guided, logged process for a leaver: see what is connected and what would break, cut access, hand over mail, transfer Drive and Calendar to a successor, fix group ownership, copy the mailbox byte for byte into an archive account, move their address to the successor or a group (the account is renamed with a prefix you choose, e.g. `former-jane@`, so nothing bounces), then suspend and, after a waiting period you can cancel, delete. Every step has a preview. Mail is copied as-is, never read or analysed (admins only)
- **Onboarding** — prepare a new hire in the app, then create and activate their account at the date and hour your own procedure says, from a role template (OU, address pattern, aliases, groups, Shared Drives, calendars, signature, send-as, welcome message). Nothing is created in Google until the time you choose. Add hires by form, CSV, or a token-protected API (admins only)
- **Groups exposure** — find Google Groups with risky settings (anyone can join, view, post, or discover the group; external members present or allowed) and, especially, "shadow groups" — hidden from the company directory *and* risky — with an exportable list (admins only). Fix them one group at a time or in bulk — restrict who can join, view, find or post, block or remove external members, assign an owner — with a preview before anything changes and undo from History. Reads group settings and membership only: no group messages are ever read
- **Policies (policy watch)** — a read-only snapshot of the domain's Cloud Identity admin policies (2-Step Verification, password, Drive, Gmail, Chat, groups…) per org unit or group, shown in words (*“Gmail: automatic forwarding — Users can auto-forward mail: Off”*) with the org unit named (`Root OU (/)` / `Sub-OU: /Sales`) and group scopes as their email. Each snapshot is diffed field by field against the previous one, any two stored snapshots can be compared, and an optional daily watch (05:00 UTC) alerts your audit webhook when a policy is added, changed or removed. Exportable as CSV. Reads policies only — it never changes one (admins only). Needs the `cloud-identity.policies` scope; `admin.directory.orgunit.readonly` / `admin.directory.group.readonly` give the org unit and group names
- **Audit webhook** — optional webhook URL receives audit events (domain.connect, signature.update, bulkApply, …)
- **User roles** — `admin`, or `user` for helpdesk: read the domain and manage signatures without being able to change who has access to a mailbox. See [App roles](#app-roles-user-and-admin).

## Architecture

```
┌──────────────┐        ┌─────────────────────────────────────────┐
│  Browser     │ ─────► │  PocketBase (:8090)                     │
│  (frontend)  │  HTTP  │   hooks/  → all API routes              │
└──────────────┘        │   lib/    → Google API + encryption     │
                        │   data/   → SQLite (mount a volume)     │
                        └───────────────┬─────────────────────────┘
                                        │ JWT signing (RS256)
                                        ▼
                                 ┌──────────────┐
                                 │  signer      │  :9999 (localhost only)
                                 │  (Go sidecar)│
                                 └──────────────┘
```

`signer` exists because PocketBase 0.39 removed `rsaSign` — it signs the JWTs
used to impersonate Google Workspace users via a service account. It binds to
`127.0.0.1` only, so the private key never leaves the host.

## Files

```
gws-manager/
├── frontend/          # HTML, JS, CSS served as PocketBase public dir
├── hooks/             # PocketBase JS hooks (all API routes + cron)
├── lib/               # Shared helpers (auth, Google API, encryption)
├── backend/           # PocketBase migration files
├── data/              # SQLite database (auto-created; mount as a volume)
├── sidecar/           # Go signer source for RS256 JWT (Google SA keys)
├── scripts/           # install, start, manage, build helpers
├── caddy/             # Caddyfile for the bundled HTTPS proxy
├── docs/              # Design notes
├── .env.example       # Copy to .env; GWS_DOMAIN + ENCRYPTION_KEY are required
├── Dockerfile
├── docker-compose.yml      # Standalone server: bundled Caddy, TLS on
├── docker-compose.traefik.yml # Platform owns TLS (Dokploy/Coolify/ingress)
├── docker-compose.dev.yml  # Local only: no TLS, 127.0.0.1
├── THIRD_PARTY_NOTICES.md  # Upstream licenses for bundled components
└── DEVELOPMENT.md     # Development guide
```

## Operations

```bash
./scripts/manage.sh status     # containers + health + signer check
./scripts/manage.sh logs       # tail logs
./scripts/manage.sh backup     # gzipped backup of data/ (keeps last 14)
./scripts/manage.sh restart
./scripts/manage.sh update     # pull the configured image + recreate
```

Back up `data/` **and** `ENCRYPTION_KEY` — restoring one without the other
leaves the stored service-account key unreadable.

## Using the published image

**There is nothing to build.** The image is published publicly to GitHub
Container Registry, so no registry login is required:

```bash
docker pull ghcr.io/wannaco/gws-manager:latest
```

Run it (supply the `ENCRYPTION_KEY` you created above). **The port is bound to
loopback** so the unencrypted admin UI is not on your network:

```bash
docker run -d --name gws-manager -p 127.0.0.1:8090:8090 \
  -e ENCRYPTION_KEY='<your key>' \
  -v gws_data:/app/data \
  ghcr.io/wannaco/gws-manager:latest
```

→ <http://127.0.0.1:8090>

This is a **local / evaluation** run: plain HTTP, no TLS. For anything reachable,
use `docker compose up -d` — the bundled Caddy gives you HTTPS and never publishes
the app port. If you front it with your own proxy instead, see
[Using your own reverse proxy](#using-your-own-reverse-proxy).

**If you are attaching an existing `data/` volume, you must pass the same
`ENCRYPTION_KEY` that was used when that data was created.** A different value
does not raise an error — the app starts normally and then fails every Google
call, because it cannot decrypt the stored service-account key.

### Updating

The compose files set `pull_policy: always`, so `docker compose up -d` re-fetches
`:latest` and recreates the container if the image moved:

```bash
docker compose up -d
```

**Do not remove that setting.** Docker Compose defaults to pulling only when the
image is *absent* locally, so with a moving tag like `:latest` it would never
re-fetch, `up -d` would see no change, and the update would silently do nothing
while reporting success. (`docker compose pull && docker compose up -d` also
works, but only because it pulls explicitly.)

Or pin a specific tag or digest for reproducibility — every build is also
tagged with its commit SHA. Back up `data/` **and** your `ENCRYPTION_KEY` first:
restoring one without the other leaves the stored service-account key unreadable.

### Building from source

Not a documented path for self-hosters — it is a **development** task. See
[DEVELOPMENT.md](DEVELOPMENT.md). The licence permits modifying and running this
software internally, but **not distributing a built image to others**.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for the full development guide.

```bash
# Run PocketBase in dev mode + the signer
./scripts/start.sh

# Run tests
npx playwright test
```

### PocketBase hook gotchas

The two that bite hardest. **The full list of nine — including the four that
silently produce wrong behaviour rather than errors — is in
[DEVELOPMENT.md](DEVELOPMENT.md#pocketbase-what-will-bite-you).**

1. **Module-level bindings are not visible inside handlers.** PocketBase's JSVM
   evaluates each handler in its own scope, so a module-level `var`/`function`
   reads as *"not defined"* at request time and the route returns PocketBase's
   generic `400 {"message":"Something went wrong..."}`. Resolve paths with the
   built-in `__hooks` global and call helpers through the required module:

   ```js
   routerAdd("GET", "/gws/example", (e) => {
       var h = require(__hooks + "/../lib/helpers.js");   // good
       // not: require(APP_ROOT + "/lib/helpers.js")     // module-level var
   });
   ```

2. **There is no WebCrypto.** `crypto`, `btoa`, `TextEncoder` and
   `$app.newEncryptionCipher` do not exist. Use `$security.encrypt/decrypt`
   (needs a 16/24/32-byte key) or `$security.sha256`.

## Tech Stack

- **PocketBase** — Backend/database/auth
- **SunEditor** — Signature editor
- **DaisyUI + Tailwind** — UI components
- **HTMX** — Dynamic component loading
- **Go** — RS256 JWT signer sidecar

## Screenshots

Captured from a real build running against a **sample domain** — every name,
address and org unit below is invented. Full-size images are in
[docs/screenshots](docs/screenshots).

### Users and per-user settings

The dashboard for the work the Admin Console does not cover: delegation, Send As,
forwarding, filters, signatures, vacation responders and Calendar sharing — one
user at a time, or in bulk.

| | |
|---|---|
| ![Users list](docs/screenshots/01-users.png) | ![Editing one user's signature](docs/screenshots/03-user-signature.png) |
| **Users** — every account in the domain with its org unit, admin flag and phone. | **One user's signature** — the same editor serves a single user or an audience. |

### Signature templates and vacation scheduling

22 built-in templates, built as fixed-width email-safe tables so a signature
renders the same in Gmail, Outlook and Apple Mail. Placeholders are filled per
person. Vacation responders can be pushed now or scheduled for a date.

| | |
|---|---|
| ![Signature template gallery](docs/screenshots/02-signature-gallery.png) | ![Vacation responder with scheduled pushes](docs/screenshots/07-vacation-schedules.png) |
| **Signature gallery** — 22 templates, filtered by style, with a live preview. | **Vacation responder** — plus scheduled pushes that go live on a date you pick. |

### Bulk apply

A bulk run is a background job, not a web request. Build the signature, choose
the audience from OUs / groups / filters, then apply — with per-user progress,
retry, and a dry run that renders every signature without calling Google.

| | |
|---|---|
| ![Bulk signatures](docs/screenshots/05-bulk-signatures.png) | ![Audience builder](docs/screenshots/10-audience.png) |
| **Bulk signatures** — the editor, the saved templates, and the apply control. | **Audience** — org units, groups and a text filter, with a live recipient count. |

**Send-As preflight** — a read-only check you can run before applying: each
recipient's default Send-As alias and whether that address is verified. It
reports; it changes nothing.

| | |
|---|---|
| ![Send-As preflight report](docs/screenshots/04-send-as-audit.png) | ![Schedules](docs/screenshots/06-schedules.png) |
| **Send-As preflight** — the default alias per recipient and its verification status. | **Schedules** — daily, weekday, monthly or interval, with run counters. |

| | |
|---|---|
| ![Bulk jobs](docs/screenshots/08-bulk-jobs.png) | ![Settings](docs/screenshots/09-settings.png) |
| **Bulk jobs** — every run, with progress and the Google throttling readout. | **Settings** — connect the domain, set the webhook, and read the build you are running. |

> **Note on bulk:** bulk apply covers **signatures**. Delegation, forwarding,
> filters, vacation and Calendar sharing are managed per user.

## Reporting a bug

**Bugs and feature requests:** [open an issue](https://github.com/wannaco/gws-manager/issues/new/choose).
The bug template asks for your build and deployment type, which is most of what's
needed to reproduce anything.

**Security problems:** do **not** use a public issue. Use the
[private advisory form](https://github.com/wannaco/gws-manager/security/advisories/new) —
see [SECURITY.md](SECURITY.md).

### Never paste these into an issue

A public issue is permanent and indexed. This software holds Google
service-account private keys, so please redact:

- the service-account JSON key (`private_key`, `client_email`)
- your `ENCRYPTION_KEY`
- real user email addresses and your live domain name — use `example.com`
- webhook URLs, OAuth tokens, or any log line containing the above

### Where to find your version

Settings → the line at the bottom of the page:

```
f614c96 · built 2026-09-20T20:27:11Z · PocketBase 0.40.4
```

Include it. Without a build to point at, a report is guesswork. On a build from
before that line existed, use `docker inspect` for the image digest, or the image
tag — every build is also tagged with its commit SHA.

### What to expect

**This is an unpaid, spare-time project. There is no SLA.**

No response-time commitment, no fix commitment, no support obligation — the
licence says the software comes *as is*, without warranty, and that is deliberate.
Reports are read, security first, but when that happens depends on spare time.

**If you need something fixed by a date, that is a paid engagement** — the same
commercial licensing that covers redistribution covers support. Use the contact
in the Licence section below.

## Built by ThinkCloud

GWS Manager is maintained by **[ThinkCloud](https://thinkcloud.dev)**, an IT and automation consultancy helping growing teams (10–250+ users) streamline Google Workspace, AI workflows, and self-hosted infrastructure — working directly with engineers, with no sales layers.

- **Google Workspace & Migrations:** Email and Drive migrations with permissions/metadata intact, Apps Script automations, and Workspace optimization
- **Workflow Automation & AI:** Custom business automations, Gemini/AI integrations, and self-hosted deployments (**n8n**, **Chatwoot**, **Metabase**, **Open WebUI**)
- **Commercial Licensing & Support:** Need managed deployment, custom integrations, or commercial redistribution licensing? Visit **[thinkcloud.dev](https://thinkcloud.dev)** or email **support@thinkcloud.dev**

## Credits

Built with AI assistance.

**Claude Certified Developer — Foundations** — [verify on Credly](https://www.credly.com/badges/124385dc-e672-4920-9008-58b5600ea471)

## License

**PolyForm Internal Use License 1.0.0** — see [LICENSE](LICENSE). That is the
standard PolyForm text plus one added section permitting personal use.

**Free for internal use, at any company size.** You may use, modify and
self-host this software to administer your own Google Workspace domain, as part
of your own organisation's internal operations — commercially or not. Small
business, enterprise, nonprofit, government, home lab: all permitted, at no
cost and with no registration.

**You may not distribute it.** Without written permission from the copyright
holder you may not:

- redistribute the software, or a modified version of it, to anyone else
- offer it to third parties as a hosted or managed service
- bundle or embed it in a product or service that you sell

**Commercial licensing** is available for those cases — contact the maintainer.

### This is source-available, not "open source"

To be precise about the term: the [Open Source Definition](https://opensource.org/osd)
forbids restricting a license by field of endeavour, so **no license that
restricts what you may use it for can be called open source**. This project is
*source-available* / *internal-use*. Some practical consequences:

- GitHub will not show an OSI-approved license badge for it.
- Linux distributions and some package repositories cannot redistribute it.
- Some companies have policies against using non-OSI licenses — if you sell to
  them, expect questions.

That is a deliberate trade-off: the source is public so it can be audited,
self-hosted and improved, while commercial rights stay with the copyright
holder. If you would rather be OSI-approved, the usual alternatives are
AGPL-3.0 (copyleft; permits all commercial use, but forces anyone offering it as
a service to publish their changes) or BUSL-1.1 (time-delayed: converts to an
open license after a set period).

### Third-party components

This software redistributes the PocketBase binary (MIT) and runs on an Alpine
Linux base image. Full notices and license texts: see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Copyright (c) 2026 ThinkCloud.

