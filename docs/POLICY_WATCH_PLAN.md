# Cloud Identity policy watch — snapshot + diff (read-only)

**Branch:** `feature/policy-watch` (from `main`)
**Status:** first cut built (read-only); see "As built"
**Scope:** read the domain's admin-configured Cloud Identity policies (2-Step
Verification, password, Drive, Gmail, Calendar, Chat, Groups, DLP, devices) per
org unit or group, keep a snapshot, and report **what changed** against the
previous snapshot — in the UI and through the audit webhook.

---

## Why this exists

Google's security checklist is mostly *policy* — "enforce 2-Step Verification",
"disable automatic forwarding", "restrict Drive sharing outside the domain".
Those settings live in the Admin console, and the Admin console tells you what
they are **now**. It does not tell you that the 2SV rule for `/Sales` was
removed last Tuesday, or that auto-forwarding was switched back on for the whole
domain.

The Cloud Identity API exposes those settings as data:

```
GET https://cloudidentity.googleapis.com/v1/policies
    scope: https://www.googleapis.com/auth/cloud-identity.policies
```

Each row is `{ setting: { type, value }, policyQuery: { orgUnit | group | query }, type: ADMIN | SYSTEM }`
— i.e. one setting, one value (free-form JSON), one scope.

That is enough to do something the Admin console does not: **diff it**. Take a
snapshot today, another tomorrow, and say exactly which field of which policy
changed, for which org unit — or that the policy is gone and the org is back on
Google's default.

This is **not** a scorecard. There is no score, no grade and no opinion about
what the value "should" be. It reports what the domain is set to and what
changed since last time.

## Non-goals (state these in the UI and the README)

- **No writes.** No `create`, `patch` or `delete` on policies. The scope covers
  write as well, but nothing here calls it. The test asserts the stand-in only
  ever sees `GET` on `/v1/policies`.
- **No scoring / grading.** No "pass / fail / recommended value" per control.
- **No auto-remediation.** If a change is wrong, the admin fixes it in the Admin
  console; this page tells them what changed and links them to the setting.
- **No judgement about `SYSTEM` policies.** They are snapshotted and labelled
  `Google`; a change in one usually means Google rolled something out, not that
  someone did something.

---

## Data model (migration `backend/1795987750_add_policySnapshots.js`)

Both collections are **superuser only** (all API rules `null`): the rows are the
domain's security settings per org unit, so they are reachable only through the
admin-guarded routes.

### `policySnapshots`

| Field | Type | Notes |
|---|---|---|
| `takenAt` | date | when the snapshot was taken |
| `kind` | text | `manual` (an admin pressed **Scan now**) or `cron` (the daily watch) |
| `actor` | text | admin email, or `policy watch` for the cron |
| `count` | number | number of policies in the snapshot |
| `hash` | text | sha256 of the sorted normalised rows — a cheap "did anything change" |
| `policies` | json | `[{ key, name, settingType, policyType, scopeKind, scopeId, scopeLabel, value }]` |
| `prevId` | text | the snapshot this one was diffed against (empty for the baseline) |
| `changesCount` | number | number of change rows produced |

The last **60** snapshots are kept; older ones (and their `policyChanges` rows)
are pruned on the next snapshot.

### `policyChanges`

| Field | Type | Notes |
|---|---|---|
| `snapshotId` | text | the snapshot that detected the change |
| `key` | text | `setting.type + "|" + scopeKind + ":" + scopeId` |
| `settingType` | text | e.g. `settings/gmail.auto_forwarding` |
| `policyType` | text | `ADMIN` or `SYSTEM` |
| `scopeKind` / `scopeId` / `scopeLabel` | text | `ou` · `group` · `query` · `customer` |
| `kind` | text | `added` · `removed` · `changed` |
| `field` | text | the `setting.value` key that changed (empty for added/removed) |
| `before` / `after` | text | the value, JSON for objects, truncated at 400 chars |
| `detectedAt` | date | |

**`removed` is the important one:** policies only exist where they are set
explicitly. A deleted policy means the org fell back to Google's default (or to
a parent org unit's policy) — the Admin console shows that as "inherit", not as
a change.

---

## Normalisation and the diff

- **Key**: `setting.type + "|" + scopeKind + ":" + scopeId`. Not the policy
  `name` id: Google recreates rows, the setting type and the scope are stable.
- **Scope**: `policyQuery.group` → `group`; else `policyQuery.orgUnit` → `ou`
  (resolved to a path through the Directory API org units list — optional, and
  falls back to the raw id if that scope is missing); else `policyQuery.query`
  → `query`; else `customer` ("All users").
- **Sorting**: rows are sorted by key before storing/hashing, so the diff does
  not depend on the order the API returned them in.
- **Value compare**: `setting.value` is free-form JSON, so the diff walks its
  top-level keys and compares each with a key-sorted `JSON.stringify`. That
  works for every setting type without hardcoding their fields.
- **First snapshot is a baseline**: no diff, no webhook. Otherwise installing
  the feature would announce every policy on the domain.

## Google API calls

| Call | Who | Scope |
|---|---|---|
| `GET /v1/policies?pageSize=100[&pageToken=…]` | `adminEmail` (DWD) | `cloud-identity.policies` |
| `GET /admin/directory/v1/customer/my_customer/orgunits?type=all` | `adminEmail` (DWD) | `admin.directory.orgunit.readonly` (optional; only to turn an id into a path) |

Errors are classified like the rest of the app (`lib/policies.js` → `errKind` /
`scopeError`):

- **dwd** (`unauthorized_client` / 401) → `400 scope_not_authorised` naming
  `cloud-identity.policies` (same shape as groups/drive exposure)
- **rate** (429 / userRateLimitExceeded after `withRetry`) → `429 rate_limited`
- **other** → `500 google_error` with Google's message

---

## Routes (`hooks/policies.pb.js`)

Every route repeats `addCorsHeaders → authUser → requireAdmin → getUserConfig`.

| Method | Path | Notes |
|---|---|---|
| GET | `/gws/policies` | latest snapshot + its policies + its change rows |
| POST | `/gws/policies/scan` | take a snapshot now and diff against the previous one → `{ snapshotId, count, changesCount, changes, baseline }` |
| GET | `/gws/policies/changes` | `?snapshotId=&kind=&settingType=&since=&limit=` |
| GET | `/gws/policies/snapshots` | the last 60 snapshots, newest first (id, takenAt, kind, actor, count, changesCount) |
| GET | `/gws/policies/diff` | `?a=<from>&b=<to>` — diff any two stored snapshots. `b` defaults to the latest, `a` to the snapshot before `b`. Same row shape as the live diff |
| GET | `/gws/policies/export.csv` | the latest snapshot as CSV (setting_type, policy_type, scope_kind, scope, value) |

**Worker:** `cronAdd("gws-policy-watch", "0 5 * * *")` — one snapshot per
configured user (each user is their own tenant here). On a non-empty diff it
calls `h.auditLog(userId, "policies.changed", …)` with up to five
`setting (scope) — field: before → after` lines, so the existing audit webhook
(ntfy / Google Chat / Slack / Discord) carries it. A failure is logged and
skipped; the next day tries again. Nothing is retried mid-day: a missing scope
is an admin fix, not a transient error.

## Frontend

Admin-only sidebar item **Policies** (under Security):

- header: when the last snapshot was taken, how many policies, how many changed
- table of the current policies: setting (grouped by `settings/<group>`), scope,
  `Admin` / `Google` badge, value summary (`k: v · k: v`, full JSON on hover)
- **Changes since the previous snapshot**: when, `added` / `removed` / `changed`
  badge, policy, scope, before, after
- **Compare**: two snapshot pickers + **Compare** / **Back to latest**, so any
  pair of stored snapshots can be diffed (the heading shows the pair and the
  number of changes)
- **Scan now**, **Export CSV**

## Testing (`scripts/test/test_policies.py`)

Real PocketBase against `scripts/test/mock_google.py`, which now serves
`GET /v1/policies` (with `policies_page_size` to exercise paging) and returns
`orgUnitId` on org units. Covered:

1. empty state → no snapshot
2. first scan is a baseline (no changes, no webhook), with paging over 3 rows
3. key = setting.type + scope; OU id resolved to its path
4. re-scan with nothing changed → no changes, no webhook
5. field flip + one added + one removed → exactly 4 change rows with the right
   `field` / `before` / `after`
6. `/gws/policies/changes` filters by `kind` and `settingType`
7. CSV export: header + one row per policy, value included
8. the audit webhook fires once for the change, naming the setting
9. **read-only**: the stand-in only ever saw `GET` on `/v1/policies`
10. a policy with no scope is `customer` ("All users"); `SYSTEM` is labelled
11. a missing DWD scope → `400 scope_not_authorised` naming the scope
12. role guard: helpdesk 403 on read and scan, anonymous 401, and the
    collections are not readable through the REST API

---

## As built

**Id resolution (the part that took several passes):** `policyQuery.orgUnit` is
`orgUnits/<id>`, the Directory org units list returns `id:<id>`, and the list
never contains the root — so `ouKey()` strips both `orgUnits/` and `id:`, the
list is asked for with `type=allIncludingParent`, and any id still unresolved is
fetched with `orgunits.get` (which accepts the id; `id:<bare>` first). Group
scopes resolve through Directory `groups.get` to the group's email, and a CEL
`query` scope names the `orgUnitId('…')` values it mentions. `labelForScope()`
is the single place that turns a scope into words, used when a snapshot is
taken and when stored rows are re-labelled on read. The page logs one line per
load (`gws-policies: rows=… resolvedOu=… listCount=… gets=… sample=…`) — that
line is what found the `id:` prefix bug.

- `backend/1795987750_add_policySnapshots.js` — the two collections.
- `lib/policies.js` — list/normalise/diff/snapshot, the CSV row helper (reuses
  `lib/drive.js`), `scopeError()`. Also the presentation layer: a `SETTINGS`
  table that turns `settings/gmail.auto_forwarding` + `{enableAutoForwarding:
  "false"}` into **“Gmail: automatic forwarding — Users can auto-forward mail:
  Off”**, and OU scopes into **“Root OU (/)”** / **“Sub-OU: /Sales”**. Applied on
  read in `GET /gws/policies`, so snapshots taken before the labels existed are
  readable too; an unknown setting or field falls back to a humanised
  identifier, and an unresolved org unit says “Org unit (name unavailable — id
  …)” instead of pretending the id means something. The org unit list is read on
  every page load so names appear as soon as the optional
  `admin.directory.orgunit.readonly` scope is delegated (and a missing scope is
  reported in the page header).
- `hooks/policies.pb.js` — four routes + the `gws-policy-watch` cron.
- `frontend/js/policies.js`, a section in
  `frontend/components/dashboard-sections.html`, the sidebar item in
  `frontend/index.html`, `policies` added to `ADMIN_ONLY_SECTIONS` and the
  router in `frontend/js/dashboard.js`.
- `auditLog` label `policies.changed` → "Cloud Identity Policy Changed".
- New scope `https://www.googleapis.com/auth/cloud-identity.policies` in
  `setup.sh` (and `cloudidentity.googleapis.com` in the enable list and in the
  in-app `/gws/setup-gcp-project`), `verify.sh`, `tutorial.md`,
  `GOOGLE-WORKSPACE.md`, `README.md`.
- `scripts/test/mock_google.py`: `/v1/policies` + `orgUnitId` on org units;
  new `scripts/test/test_policies.py` (32 checks, all passing).

**Known limits of this cut:**

- The daily cron is fixed at 05:00 UTC, not configurable per tenant yet.
- No "changed since <date>" filter in the UI (the API supports `since`).
- Setting labels: ~30 setting types have human labels; any other type or field
  falls back to a humanised version of its identifier.
- Writes (create/patch/delete a policy) are deliberately not implemented.
