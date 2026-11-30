# Drive Exposure — Scan, Report, Remediate

**Branch:** `feature/drive-exposure`
**Status:** all three phases built (see "As built"); VERIFY-2 to 6 still need a real test domain
**Scope:** find Drive files shared outside the organisation (per user and per
Shared Drive), report them, and fix them per file or in bulk, with undo.

Read `DEVELOPMENT.md` in full before starting. Every gotcha in it applies here,
especially "PocketBase: what will bite you" (json fields as byte slices, unset
dates being truthy, `{:placeholder}` quoting, module-level bindings, `sleep`
blocking) and "Database API Rules".

---

## Why this exists

Google's own tools for this are limited to the expensive editions:

| | Business Starter / Standard / Plus | Enterprise / Education (premium) |
|---|---|---|
| Security investigation tool (search Drive events, bulk-change sharing) | no | yes |
| File exposure report (Security center) | no | Enterprise Plus, Education, Frontline Plus, Essentials Plus |
| List of the files one user shared externally | no | via investigation tool only |
| One view of external sharing across Shared Drives | no | no |

Even where it exists, the investigation tool searches **event logs** (6 months),
so a file made public two years ago and untouched since does not show up, and it
**cannot change sharing on folders**. This feature reads the **current**
permissions of every file, folders included, and works on every edition.

---

## Non-goals (state these in the UI and the README)

- **No file content is ever read, downloaded or stored.** Metadata and
  permissions only. No AI, no content classification, no DLP.
- **No ownership transfer in v1.** (Possible later; see "Later".)
- **No automatic remediation.** Every change is started by an admin. Scheduled
  scans only report and alert.
- **No permissions on shared files the user does NOT own.** My Drive scanning is
  "files this user owns". A file owned by someone outside the domain is not ours
  to fix.
- **No inherited Shared Drive permissions removed at file level.** They come from
  drive membership; they are reported at drive level instead.

---

## Phases

Ship each phase as its own PR. Phase 1 alone is useful.

| Phase | What | Google scope needed |
|---|---|---|
| 1 | Scan + report + CSV export (read-only) | `drive.metadata.readonly` (see VERIFY-1) |
| 2 | Remediation per file and in bulk, with dry run and undo | `drive` |
| 3 | Scheduled scans, "newly exposed since last scan", webhook alert | none new |

---

## Definitions

**Internal domains**: the set of domains treated as "ours". Stored in settings
(`driveInternalDomains`, see Data model). Default when unset: the distinct
domains of all addresses in the `domainUsers` cache plus the domain of
`adminEmail`. The admin can edit the list in the UI (alias and secondary domains
that have no users yet would otherwise be missed). Compare case-insensitively.

**Exposure classification**, per permission (skip `deleted: true` and
`role: "owner"`):

| Permission | Class |
|---|---|
| `type: "anyone"`, `allowFileDiscovery: true` | `public` (findable on the web) |
| `type: "anyone"`, `allowFileDiscovery: false` | `anyone_with_link` |
| `type: "domain"`, domain NOT internal | `external_domain` (record the domain) |
| `type: "user"` or `"group"`, email domain NOT internal | `external_user` (record the email and its domain) |
| `type: "domain"`, domain internal | not an exposure |
| `type: "user"`/`"group"`, internal | not an exposure |

A file is **exposed** if it has at least one exposure-class permission. Only
exposed files are stored. Everything else is counted, not stored.

---

## Data model (migrations in `backend/`)

Name migrations with the next timestamp after the newest file in `backend/`
(NOT `1786000080_...`: `1795987616_created_domainUsers.js` is newer), e.g. `1795987700_add_driveScans.js`.
Follow the style of `1786000020_add_bulkJobs.js`.

**All three collections: `listRule`, `viewRule`, `createRule`, `updateRule`,
`deleteRule` = `null`** (superuser only). The data contains file names and
external email addresses; it must only be reachable through the admin-guarded
routes below, never through PocketBase's REST API.

### `driveScans`

| Field | Type | Notes |
|---|---|---|
| `status` | text | `queued` · `running` · `done` · `failed` · `cancelled` |
| `createdBy` | text | app user id (same as bulkJobs) |
| `includeMyDrive` | bool | |
| `includeSharedDrives` | bool | |
| `emails` | json (maxSize 20000000) | My Drive targets, resolved at start |
| `drives` | json (maxSize 5000000) | `[{id, name}]`, filled when the Shared Drive phase starts |
| `internalDomains` | json | snapshot used for THIS scan |
| `phase` | text | `my_drive` · `shared_drives` · `done` |
| `targetIdx` | number | index into `emails` or `drives` for the current phase |
| `pageToken` | text | Drive `nextPageToken` for the current target, `""` between targets |
| `actingAs` | text | Shared Drive phase: organizer being impersonated for the current drive |
| `filesSeen` | number | |
| `exposedFiles` | number | |
| `targetsDone` | number | users + drives finished |
| `failed` | json (maxSize 20000000) | `[{target, kind: "user"\|"drive", error}]` |
| `lockedAt` | date | same semantics as bulkJobs |
| `stallCount` | number | same semantics as bulkJobs |
| `retries`, `rateLimited`, `throttledMs` | number | fed by `withRetry` stats, same as bulkJobs |
| `lastError` | text | |
| `startedAt`, `finishedAt` | date | |
| `scheduleId` | text | Phase 3 |

### `driveExposures`

| Field | Type | Notes |
|---|---|---|
| `scanId` | text | indexed |
| `fileId` | text | |
| `name` | text | |
| `mimeType` | text | |
| `webViewLink` | text | |
| `modifiedTime` | date | |
| `location` | text | `my_drive` · `shared_drive` |
| `ownerEmail` | text | My Drive owner; `""` for Shared Drive items; indexed |
| `driveId`, `driveName` | text | Shared Drive items; `driveId` indexed |
| `actingAs` | text | who to impersonate to change this file (owner, or organizer) |
| `classes` | json | e.g. `["anyone_with_link","external_user"]` |
| `externalEmails` | json | |
| `externalDomains` | json | includes domains of external users and `type:"domain"` grants |
| `permissions` | json (maxSize 65536) | the exposure-class permissions as returned by Google |
| `isFolder` | bool | `mimeType === "application/vnd.google-apps.folder"` |
| `remediated` | bool | Phase 2: set when every exposure on it has been removed |

Add indexes: `(scanId)`, `(scanId, ownerEmail)`, `(scanId, driveId)`.

### `driveRemediations` (Phase 2)

| Field | Type | Notes |
|---|---|---|
| `scanId`, `exposureId`, `fileId` | text | |
| `action` | text | see Phase 2 |
| `options` | json | e.g. `{domain}` or `{linkTo: "restricted"\|"domain"}` |
| `actingAs` | text | |
| `dryRun` | bool | |
| `status` | text | `done` · `failed` · `skipped` · `undone` · `undo_failed` |
| `permissionsRemoved` | json | full permission objects as they were BEFORE removal (for undo) |
| `permissionsAdded` | json | e.g. the domain-only link created by `restrict_link` |
| `skipped` | json | `[{permissionId, reason}]`, e.g. inherited |
| `error` | text | |
| `actor` | text | admin email |
| `createdAt`, `undoneAt` | date | |

### Settings

Store `driveInternalDomains` (json array) and `driveScanRetention` (number,
default 5) on the same `users` config record the other settings live on
(`h.getUserConfig`), via a migration adding the two fields. Retention: after a
scan finishes, delete `driveExposures` rows of scans beyond the newest N.

---

## Google API calls

Use `h.googleAccessToken(sa, email, scopes)` once per target and
`h.googleApiRequest(token, url, "GET"|..., body, { stats })` for each call, exactly
as the bulk worker does, so retries and 429 handling come for free. Build full
`https://www.googleapis.com/drive/v3/...` URLs; `rewriteApiUrl` handles the mock.

Scope constants (add to the top of the Drive section of `hooks/main.pb.js`):

```
DRIVE_READ  = "https://www.googleapis.com/auth/drive.metadata.readonly"
DRIVE_WRITE = "https://www.googleapis.com/auth/drive"          // Phase 2
```

### My Drive: one user

Impersonate the user. Page through:

```
GET https://www.googleapis.com/drive/v3/files
  ?q='me' in owners and trashed = false
  &pageSize=1000
  &fields=nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime,shared,
          permissions(id,type,role,emailAddress,domain,allowFileDiscovery,deleted,expirationTime))
```

(URL-encode `q` and `fields`.) Skip files with `shared === false` without
looking at permissions. Skip `application/vnd.google-apps.shortcut`. Classify the
rest. `actingAs` = the user.

### Shared Drives

1. As the admin (`adminEmail`), list drives:
   `GET /drive/v3/drives?useDomainAdminAccess=true&pageSize=100&fields=nextPageToken,drives(id,name,restrictions)`
   Store `[{id, name}]` in `drives`.
2. For each drive, as the admin, list drive-level members:
   `GET /drive/v3/files/{driveId}/permissions?supportsAllDrives=true&useDomainAdminAccess=true&fields=permissions(id,type,role,emailAddress,domain,deleted)`
   - Any external member is itself an exposure: store one `driveExposures` row
     with `fileId = driveId`, `name = "(Shared Drive membership)"`,
     `location = "shared_drive"`.
   - Pick an **internal organizer** to impersonate: `role === "organizer"`,
     `type === "user"`, internal domain, and present in `domainUsers` (active).
     None found → record `{target: driveId, kind: "drive", error: "no internal organizer"}`
     in `failed` and move on. **Do not add the admin as a member in v1.**
3. Impersonating that organizer (`actingAs`), page through the drive's files:
   ```
   GET /drive/v3/files?corpora=drive&driveId={driveId}
     &includeItemsFromAllDrives=true&supportsAllDrives=true
     &q=trashed = false&pageSize=1000
     &fields=nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime,permissionIds)
   ```
   `permissions` is not populated for Shared Drive items (VERIFY-3). For each
   file whose `permissionIds` contains an id that is NOT one of the drive-level
   member permission ids from step 2, fetch:
   ```
   GET /drive/v3/files/{fileId}/permissions?supportsAllDrives=true
     &fields=permissions(id,type,role,emailAddress,domain,allowFileDiscovery,deleted,expirationTime,
             permissionDetails(inherited,permissionType))
   ```
   Classify only permissions that are not inherited
   (`permissionDetails[].inherited` false for all entries).

### Error handling per target

| Error | Action |
|---|---|
| 429 / 403 `userRateLimitExceeded`, `rateLimitExceeded` | handled by `withRetry`; if it still fails, leave the cursor where it is and end the tick |
| 401, or token exchange failing with `unauthorized_client` | **fail the whole scan**: `lastError = "Drive scope not authorised for domain-wide delegation. Add it in Admin console → Security → API controls."` |
| 403 `forbidden` / `insufficientFilePermissions` / 404 on a user | the user has no Drive (no licence, Drive off for their OU): add to `failed`, next target |
| 400 / 404 on one file's permissions | count it, skip that file, continue |
| anything else on a target | add to `failed`, next target |

---

## Worker: `gws-drive-worker`

New `cronAdd("gws-drive-worker", "* * * * *", ...)` in `hooks/main.pb.js`. Do NOT
merge it into `gws-bulk-worker`; that worker is signature-specific and works.
Copy its structure deliberately:

- `BUDGET_MS = 50000`, `LOCK_MS = 240000`, `STALL_LIMIT = 3`.
- Two-pass "oldest free, productive first" job pick (read the comment in the bulk
  worker for why).
- Set `lockedAt` before work, clear it when done.
- One **page** per loop iteration. After every page: write the exposed rows,
  update counters, and **save `targetIdx`, `pageToken`, `phase`, `actingAs` on
  the scan record**. A killed process must resume from the last saved page.
  Re-processing one page after a crash must not duplicate rows: upsert by
  `(scanId, fileId)`.
- A tick that saved no progress increments `stallCount`; after `STALL_LIMIT`
  consecutive stalls fail the scan with `lastError`.
- Phase transitions: `my_drive` (skipped if `includeMyDrive` false) →
  `shared_drives` (skipped if `includeSharedDrives` false) → `done`.
- On `done`: `status = failed.length && !exposedFiles && !targetsDone ? "failed" : "done"`,
  `finishedAt`, apply retention.
- Check `status === "cancelled"` at the top of each page and stop.
- Only one scan may be `running` or `queued` at a time; `/scan/start` returns 409
  otherwise.

The Drive quota is separate from the Gmail quota, so this worker running at the
same time as a signature job is fine.

---

## Routes (all in `hooks/main.pb.js`)

Every route: `addCorsHeaders`, `authUser`, **`requireAdmin`** (the report contains
file names and external addresses; the helpdesk `user` role must not read it
either), `getUserConfig`, and for anything calling Google, `decryptSAKey` with the
same `no_service_account` 400 as existing routes. Copy `/gws/bulk/sendas-audit`
as the template.

### Phase 1

| Method | Path | Body / query | Returns |
|---|---|---|---|
| POST | `/gws/drive/scan/start` | `{includeMyDrive, includeSharedDrives, emails?}` (default: all active `domainUsers`) | `{scanId}`; 409 if one is running |
| GET | `/gws/drive/scan/status` | `?id=` | scan record fields + progress % |
| GET | `/gws/drive/scans` | | last 20 scans |
| POST | `/gws/drive/scan/cancel` | `{id}` | |
| GET | `/gws/drive/exposure/summary` | `?scanId=` | totals per class, users affected, drives affected |
| GET | `/gws/drive/exposure/users` | `?scanId=` | per owner: counts per class, total exposed |
| GET | `/gws/drive/exposure/drives` | `?scanId=` | per Shared Drive: same, plus external members |
| GET | `/gws/drive/exposure/domains` | `?scanId=&limit=20` | top external domains with file counts |
| GET | `/gws/drive/exposure/files` | `?scanId=&owner=&driveId=&class=&domain=&q=&page=&perPage=` | paged rows |
| GET | `/gws/drive/exposure/export.csv` | same filters as `/files` | CSV, `Content-Disposition: attachment` |
| GET/POST | `/gws/drive/settings` | `{internalDomains, retention}` | |

Aggregates: use `$app.db().newQuery("SELECT ... GROUP BY ...")` with bound
params, not a loop over records. `classes`/`externalDomains` are json; aggregate
per class with `json_each` in SQLite, or store per-class booleans as extra
columns if `json_each` proves awkward (decide once, note it here).

CSV columns: `name, location, owner_or_drive, classes, external_emails,
external_domains, modified, link`. Escape per RFC 4180. Prefix cells starting
with `=`, `+`, `-`, `@` with `'` (CSV formula injection; file names are user input).

### Phase 2

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/gws/drive/remediate` | `{exposureIds[], action, options, dryRun}` | ≤ 25 ids: run inline and return results. More: create a remediation job (see below) and return its id |
| GET | `/gws/drive/remediations` | `?scanId=&page=` | history |
| POST | `/gws/drive/remediations/undo` | `{ids[]}` | |

Actions:

| `action` | Removes | Adds |
|---|---|---|
| `remove_external_users` | every `external_user` permission | |
| `remove_external_domain` | every permission whose email domain or `domain` equals `options.domain` | |
| `restrict_link` | the `type:"anyone"` permission | if `options.linkTo === "domain"`: `{type:"domain", domain:<primary internal domain>, role:<same role>, allowFileDiscovery:false}` |
| `remove_all_external` | all of the above | |

For every file, in this order:

1. Impersonate `actingAs` with `DRIVE_WRITE`.
2. **Re-read current permissions** (`permissions.list`, `supportsAllDrives=true`).
   The file may have changed since the scan. Decide what to remove from the
   current state, not from the stored row.
3. Skip inherited permissions (Shared Drives); record them in `skipped`.
4. `dryRun`: record what WOULD be removed/added, call nothing that writes.
5. Otherwise: for each permission, `DELETE /drive/v3/files/{fileId}/permissions/{permissionId}?supportsAllDrives=true`,
   then any create (`POST .../permissions?supportsAllDrives=true&sendNotificationEmail=false`).
6. Save a `driveRemediations` row with the full removed permission objects.
7. If no exposure-class permission remains, set `remediated = true` on the
   exposure row.

Undo: for each `permissionsRemoved` entry, `POST .../permissions` with
`type, role, emailAddress|domain, allowFileDiscovery, expirationTime` and
`sendNotificationEmail=false`; delete anything in `permissionsAdded`. Google may
refuse (e.g. the org now blocks external sharing): mark `undo_failed` with the
error and continue. Undo of a dry run is a no-op.

Bulk remediation jobs: add `kind = "remediate"` handling to `gws-drive-worker`
rather than a new worker. Store `exposureIds`, `action`, `options`, `dryRun` and a
cursor on a `driveScans`-like record (add a `kind` field to `driveScans`:
`scan` · `remediate`), same locking, budget and resume rules.

Webhook: call `h.auditLog(u.id, "drive.remediate", u.email, {action, files, dryRun})`
and `"drive.undo"`; add labels for both to the `labels` map in `lib/helpers.js`.

### Phase 3

- Schedules: add a `driveScanSchedules` collection, or reuse `bulkSchedules`
  with a `kind` field. Reuse `h.nextRunAfter` and `h.schedulePayload` for timing.
- "Newly exposed": compare the finished scan with the previous `done` scan by
  `fileId`. A file is new if it is exposed now and was not exposed (or did not
  exist) before. Show the list and include the count in a webhook message:
  `auditLog(..., "drive.scanAlert", "scheduler", {newlyExposed, scanId})`.

---

## Frontend

No build step; DaisyUI + Tailwind from CDN (`DEVELOPMENT.md` gotcha 1: no
responsive variants). `frontend/` is published as-is, so never put secrets in it.

- Sidebar (`frontend/components/dashboard-sidebar.html`): new item **Drive
  exposure**, visible to admins only (follow how other admin-only items are
  hidden).
- Section `#section-drive-exposure` in `frontend/components/dashboard-sections.html`.
- New `frontend/js/drive-exposure.js`, loaded like the others; use `api.js` for
  calls. Poll `/scan/status` like `bulkjobs.js` polls jobs.

Layout:

1. **Header**: "Last scan: <date>, <files seen> files, <exposed> exposed",
   **Scan now** button (options: My Drive, Shared Drives), progress bar while
   running, Cancel. A one-line note: "Reads sharing settings only. File contents
   are never read."
2. **Summary cards**: Public · Anyone with the link · Shared with external
   people · External domains · Shared Drives with external members.
3. **By user** table: user, public, link, external people, total; sortable;
   click a row → files drawer filtered to that owner.
4. **By Shared Drive** table: same, plus "external members" and a "skipped: no
   internal organizer" badge from `failed`.
5. **Top external domains**: domain, file count; click → files filtered by domain.
6. **Files drawer / modal**: paged table (name with link, location, classes as
   badges, external addresses, modified), filter by class, search, **Export CSV**.
   Folder rows get a folder icon and a note that fixing a folder's sharing does not
   change files inside that were shared directly.
7. **Phase 2** in the drawer: row checkboxes, "select all matching", action menu
   (Remove external people · Remove a domain · Restrict link → Restricted / Domain only),
   **Preview** (dry run) shows "N permissions on M files will be removed",
   **Apply** requires typing the number of files when M > 25. **History** tab
   with Undo per row and for a whole batch.
8. **Settings card** (in the section or in Settings): internal domains (chips,
   add/remove, "reset to detected"), retention.

Check desktop and mobile layouts with the Playwright templates in
`DEVELOPMENT.md` (412×915 and desktop).

---

## Setup and documentation changes

- `setup.sh`: `gcloud services enable drive.googleapis.com`.
- `/gws/setup-gcp-project` (`hooks/main.pb.js`, the `services:batchEnable` call):
  add `"drive.googleapis.com"` to `serviceIds`.
- `verify.sh`: check the Drive API is enabled.
- `GOOGLE-WORKSPACE.md`: add the Drive scope(s) to the scope table and to the
  comma-separated list admins paste into domain-wide delegation; update "the six
  scopes" wording; add a troubleshooting row "Drive exposure scan fails at once
  with 'not authorised'" → scope missing.
- `README.md`: feature list entry, and the "no file contents are read" line.
- In-app: if a scan fails with the DWD error, the UI shows the exact scope string
  to add, with a copy button.

Google's November 2026 usage tiers: Drive REST calls on the free Standard tier are
limited per minute (per project, and per user per project), not per day. The
internal-use exception applies to this app's single-organisation project; mention
it in `GOOGLE-WORKSPACE.md` next to the Drive scope. No AI is involved, so the
Workspace AI agent rules do not apply.

---

## Testing

Use the stand-in described in `DEVELOPMENT.md` ("Testing against a stand-in for
Google"): set `GWS_API_BASE`, `GWS_TOKEN_URL`, `GWS_SIGNER_URL` and serve these
paths from a local mock:

- `GET /drive/v3/files` (My Drive and `corpora=drive`), with pagination
- `GET /drive/v3/drives`
- `GET/POST /drive/v3/files/{id}/permissions`, `DELETE /drive/v3/files/{id}/permissions/{pid}`

Scenarios, each an automated check:

1. A user with 2,500 owned files over 3 pages, 40 exposed in every class →
   counts and rows exact.
2. `shared: false` files never trigger a permissions call.
3. 429 with `Retry-After` on page 2 → retried, scan completes, `rateLimited > 0`.
4. One user returns 403 `forbidden` → in `failed`, scan continues and finishes `done`.
5. Token exchange returns `unauthorized_client` → scan fails at once with the DWD message.
6. Shared Drive with an external member → membership row stored.
7. Shared Drive with no internal organizer → in `failed` as "no internal organizer".
8. Shared Drive file with only inherited permissions → no permissions.list call,
   or no exposure stored (depending on VERIFY-3).
9. `SIGKILL` PocketBase mid-scan, restart → resumes from the saved page; no
   duplicate `(scanId, fileId)` rows.
10. Cancel mid-scan → stops within one page.
11. Every `/gws/drive/*` route returns 403 for a `user`-role account and 200/expected
    for an admin. (`DEVELOPMENT.md` refers to a `test_roles.py` that enumerates
    routes; it is not in the repo. Add these routes to it if you have it, or add a
    small script under `scripts/` that does the same for the new routes.)
12. Phase 2: dry run writes nothing (mock records zero DELETE/POST calls); real
    run removes exactly the right ids; inherited ids are skipped; undo re-creates
    them with `sendNotificationEmail=false`; undo after Google refuses →
    `undo_failed`, others still undone.
13. CSV: a file named `=HYPERLINK("x")` is exported as `'=HYPERLINK("x")`.
14. Collections are not readable through `/api/collections/driveExposures/records`
    with an app user token.

---

## VERIFY against a real test domain before relying on it

These are Drive API behaviours this spec assumes but has not confirmed. Check
each in a test Workspace with a test user and a test Shared Drive, write the
result into this file, and adjust the code if it differs.

- **VERIFY-1** `drives.list?useDomainAdminAccess=true` works with
  `drive.metadata.readonly`. If it needs `drive.readonly`, use that for the admin
  call only and document both scopes.
- **VERIFY-2** `files.list` with the `permissions` field honours `pageSize=1000`,
  or caps it lower. Either way the loop must follow `nextPageToken`; just record
  the real page size for throughput estimates.
- **VERIFY-3** For Shared Drive items, `files.list` returns `permissionIds` but
  not `permissions`, and member permissions appear in `permissionIds` with the
  same ids as at drive level. If `permissionIds` is missing, call
  `permissions.list` for every item (slower) and say so in the UI.
- **VERIFY-4** An organizer can delete a non-inherited permission on a Shared
  Drive item with `supportsAllDrives=true`.
- **VERIFY-5** `permissions.create` for an external user with
  `sendNotificationEmail=false` succeeds (undo path), and what error comes back
  when the domain's sharing settings now block it.
- **VERIFY-6** Files owned by a user but inside a folder owned by someone else
  are still returned by `'me' in owners`.

---

## Acceptance criteria

Phase 1 is done when:

- An admin can run a scan on a domain with ≥ 1 user and ≥ 1 Shared Drive and see
  per-user and per-drive exposure, top domains, and a file list that matches the
  test data exactly.
- A scan survives a restart and finishes.
- The helpdesk role cannot reach any of it, through the routes or PocketBase's API.
- CSV export works and is formula-safe.
- `GOOGLE-WORKSPACE.md`, `README.md`, `setup.sh`, `verify.sh` are updated.
- All VERIFY items are answered in this file.

Phase 2 is done when the remediation scenarios in Testing pass, dry run is the
default in the UI, and every change is listed in History with a working Undo.

Phase 3 is done when a weekly schedule runs unattended and the webhook reports
newly exposed files.

---

## As built: Phase 1

What differs from the plan above, and what is still unverified.

**Layout**
- Routes and the worker are in `hooks/drive.pb.js`, logic in `lib/drive.js`
  (not inline in `main.pb.js`, which is already 2,100 lines). Each handler still
  repeats `addCorsHeaders` → `authUser` → `requireAdmin` → `getUserConfig`.
- Migrations: `1795987700_add_driveScans.js` (driveScans + driveExposures) and
  `1795987701_add_drive_settings.js`. `driveRemediations` is Phase 2.
- `backend/1795987616_created_domainUsers.js` was untracked in the repo when this
  was built; it is not part of this feature and was not committed with it.
- Tests: `scripts/test/mock_google.py` + `scripts/test/test_drive_exposure.py`
  (real PocketBase 0.40.4 against the stand-in). `test_roles.py` is not in the repo.

**Decisions the plan left open**
- Aggregates: per-class boolean columns (`isPublic`, `hasLink`, `hasExternalUser`,
  `hasExternalDomain`) so the summary is plain `SUM()`. `json_each` is used only
  for the per-domain count.
- A synthetic **membership row** (`isMembership = true`, `fileId = driveId`) holds
  a Shared Drive's external members. It is excluded from `exposedFiles`, the
  summary class totals and the domain table, and shown with its drive.
- An extra internal phase `drives_list` runs between `my_drive` and `shared_drives`.
- `targetsDone` counts only targets that finished successfully, so "every target
  failed" is detectable and the scan ends `failed` with `lastError = "every target failed"`.
- A Shared Drive permission counts as **direct** if at least one of its
  `permissionDetails` entries is non-inherited (the plan said "all"). A grant that
  is both inherited and direct is still an exposure and is reported.
- Retention keeps the exposure rows of the newest N finished scans of any outcome.
- `googleAccessToken` now sets `err.reason` to the OAuth error code
  (`unauthorized_client`, `invalid_grant`). That is how the DWD failure is told
  apart from a suspended user.

**Behaviour to know**
- A tick killed with SIGKILL leaves `lockedAt` set, so a restarted server resumes
  that scan only after `LOCK_MS` (4 minutes). The cursor itself is saved per page.
- Scans start within a minute (cron granularity) and a full scan is spread over
  ticks of up to 50 s of work each.

**Found while building, not fixed here**
- The role-guard hook `onRecordUpdateRequest(..., "users")` in `hooks/main.pb.js`
  never calls `e.next()`. In PocketBase that stops the request chain, so a REST
  `PATCH /api/collections/users/records/:id` returns 200 and changes nothing. Server
  routes that call `$app.save()` are unaffected. Worth a separate fix and a test
  that a non-role field edit actually persists.

**VERIFY-1 is answered; VERIFY-2 to VERIFY-6 are still open.** They need a real Workspace with a test
user and a test Shared Drive; the stand-in only proves the app does what the spec
assumes. The code paths that depend on them:
- VERIFY-1 (answered on the Dokploy deployment, 2026-11-30): `drives.list` with `useDomainAdminAccess=true` returns 403 "insufficient authentication scopes" under `drive.metadata.readonly`. It now uses `drive.readonly`, for that call only (`DRIVE_LIST`). Still unconfirmed: the admin's per-drive `permissions.list` under the metadata scope.
- VERIFY-2: the files loop follows `nextPageToken` whatever the real page size is.
- VERIFY-3: if `permissionIds` is missing, `sharedDrivePage` calls
  `permissions.list` for every item (tested with the stand-in).
- VERIFY-4, 5: Phase 2.
- VERIFY-6: My Drive uses `'me' in owners`.

---

## As built: Phase 2

- Migration `1795987702_add_driveRemediations.js`: `driveRemediations` (plus `batchId`,
  `fileName`) and the job fields on `driveScans` (`exposureIds`, `action`, `options`,
  `dryRun`, `actor`).
- Engine in `lib/drive.js` (`planRemoval`, `Scanner.remediate`, `Scanner.undo`,
  `runRemediation`); routes `POST /gws/drive/remediate`, `GET /gws/drive/remediations`,
  `POST /gws/drive/remediations/undo` in `hooks/drive.pb.js`. The existing worker also
  runs `kind = "remediate"` jobs.
- **Dry run is the default**: only an explicit `dryRun: false` changes anything.
- A real change of more than 25 files needs `confirmCount` equal to the number of
  files and runs as a background job. A **preview** of more than 25 files checks the
  first 25 immediately and says so (it is read-only); applying covers all of them.
- `filter` can replace `exposureIds` ("select all matching"), up to 5,000 files;
  already-fixed files are left out.
- Shared Drive **membership** rows are never changed here. Inherited permissions are
  skipped and recorded. A file marked fixed has no direct exposure left.
- `remove_external_domain` refuses one of your own domains.
- Undo re-creates removed permissions with `sendNotificationEmail=false` and deletes any
  replacement it added. A row Google refuses becomes `undo_failed`; the others carry on.
  At most 50 rows per undo call; the UI loops for a whole batch.
- New scope `https://www.googleapis.com/auth/drive` (fixes only). Missing it gives
  `scope_not_authorised` naming the scope; scans are unaffected.
- Tests: `scripts/test/test_drive_remediation.py`.
- **VERIFY-4 and VERIFY-5 are still open** (organizer deleting a non-inherited Shared
  Drive permission; what error comes back when the domain now blocks re-sharing).

---

## As built: Phase 3

- Migration `1795987703_add_driveScanSchedules.js`: one schedule per install (the UI edits
  a single record). Recurrence maths is `h.nextRunAfter` (daily, weekly, monthly), using
  the browser's UTC offset like the other schedules (no DST handling).
- `gws-drive-scheduler` (every minute) turns a due schedule into an ordinary scan through
  `createScan` (shared with Scan now); the existing worker runs it. The clock is advanced
  first so a failure cannot refire every tick. A due schedule while a scan is running is
  recorded as `skipped`.
- **Run now** starts one scan immediately, tracked by the schedule, without turning the
  schedule on.
- **Newly exposed** = exposed in this scan and not in the previous `done` scan, by
  `fileId`, only for locations both scans covered, ignoring files already fixed. No
  previous scan means no baseline: `newSincePrevious` is `null`, nothing is alerted.
  `?onlyNew=1` on `/exposure/files` and `/export.csv` filters to those files. New external
  Shared Drive members are counted separately.
- The audit webhook gets `drive.scanAlert` ("Drive Exposure Alert") when a **scheduled**
  scan finds newly exposed files or members, and when a scheduled scan fails. Quiet scans
  send nothing. It uses the webhook already configured in Settings.
- Needs no new Google scope.
- Tests: `scripts/test/test_drive_schedule.py`.

---

## Later (not in this spec)

- Ownership transfer for leavers (`permissions.create` with `role: "owner"`,
  `transferOwnership=true`), combined with the existing user tools.
- Temporarily adding the admin as organizer to Shared Drives with no internal
  organizer (with automatic removal).
- Expiring external access (`expirationTime`) instead of removing it.

---

## Repo rules

- Work on `feature/drive-exposure`; never push to `main` directly.
- Commit messages follow `DEVELOPMENT.md` → "Commit Message Convention".
- **No AI attribution in commits or PRs**: no `Co-Authored-By` trailers for an
  AI and no "Generated with" footers.
- Don't commit `data/`, `.env` or any service-account key.
