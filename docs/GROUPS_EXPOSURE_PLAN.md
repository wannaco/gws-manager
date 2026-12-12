# Groups Exposure — Scan, Report, Remediate

**Branch:** Phase 1 `feature/groups-exposure` (merged to `dev`, PR #11); Phase 2 `feature/groups-remediation`
**Status:** Phase 1 and Phase 2 built and tested against the Google stand-in; see "As built" sections. Phase 3 not built.
**Scope:** find Google Groups with risky settings — open join, public content,
public post, external members, hidden from the Global Address List — report
them org-wide, and fix the settings (or the membership) per group or in bulk,
with undo.

Read `DEVELOPMENT.md` in full before starting. This doc follows the shape of
`docs/DRIVE_EXPOSURE_PLAN.md` deliberately — read that one first, it has the
PocketBase/worker/CSV patterns spelled out in more depth than repeated here.

---

## Why this exists

The Admin console's Groups page shows settings one group at a time. There is
no org-wide view of "which groups anyone can join," "which groups are
viewable by anyone with the link," or "which groups are hidden from the
directory but have external members" — the combination that matters most.

A group **hidden from the Global Address List** (`includeInGlobalAddressList
= false`) is invisible in Gmail autocomplete and the org directory, so it
quietly falls out of everyone's mental model of "groups that exist." That's
fine for a legitimate automation inbox. It's a problem when that same group
also allows anyone to join, posts publicly, or already has external members —
nobody doing a visual sweep of the directory will ever find it. This feature's
headline case is flagging that specific combination ("shadow group"), not just
listing settings in isolation.

Google's Security investigation tool (event-log based, Enterprise/Education
premium editions only) doesn't cover group *settings* at all — it searches
Drive/Gmail/login events, not Groups Settings state. This feature reads
**current** settings and membership for every group, on every edition.

---

## Non-goals (state these in the UI and the README)

- **No message/content moderation.** Nothing reads group email content or
  moderates posts. Settings and membership only.
- **No automatic remediation.** Every change is started by an admin.
  Scheduled scans only report and alert.
- **No bulk group deletion.** Orphaned groups (no owner) are flagged, not
  removed — see "Later".
- **Groups Settings API has one scope that covers read and write** (there is
  no read-only variant — see Google API calls). Phase 1 ("read-only") still
  requests a scope that *could* write; it just isn't used to write until
  Phase 2 ships. Say this plainly in `GOOGLE-WORKSPACE.md` next to the scope.

---

## Phases

| Phase | What | Google scope needed |
|---|---|---|
| 1 | Scan + report + CSV export | `admin.directory.group.readonly` (existing) + `apps.groups.settings` (new, see above) |
| 2 | Remediation: fix settings, remove external members, assign an owner to an orphaned group; dry run and undo | `admin.directory.group.member`, `admin.directory.group` (existing constants, reused from offboarding/onboarding) |
| 3 | Scheduled scans, "newly exposed since last scan", webhook alert | none new |

---

## Definitions

**Internal domains**: reuse the same concept as Drive Exposure
(`internalDomainList` / `detectedInternalDomains` in `lib/drive.js`). Rather
than duplicate a second `groupInternalDomains` setting, Phase 1 reads the
**same** `driveInternalDomains` setting if already configured, falling back to
auto-detection from `domainUsers` exactly as Drive Exposure does. See "Later"
for consolidating this into one org-wide setting name across both features —
don't invent a second source of truth for the same list.

**Exposure classification**, computed from the Groups Settings API response
for each group plus its actual member list:

| Setting / signal | Value | Class |
|---|---|---|
| `whoCanJoin` | `ANYONE_CAN_JOIN` | `public_joinable` |
| `whoCanViewGroup` | `ANYONE_CAN_VIEW` | `public_content` |
| `whoCanDiscoverGroup` | `ANYONE_CAN_DISCOVER` | `publicly_discoverable` |
| `whoCanPostMessage` | `ANYONE_CAN_POST` | `public_postable` |
| `allowExternalMembers` | `true` | `external_members_allowed` (setting, not necessarily populated) |
| actual member list | ≥1 member whose email domain is not internal | `external_members_present` (record the members + domains) |
| `includeInGlobalAddressList` | `false` | `hidden_from_gal` (informational flag, not itself "exposed") |
| owners (from member list, `role=OWNER`) | zero owners found | `orphaned` (informational flag, reuses the soleOwner-style check from `lib/offboarding.js groupsOfUser`) |

A group is **exposed** if it has at least one of: `public_joinable`,
`public_content`, `publicly_discoverable`, `public_postable`,
`external_members_present`. `external_members_allowed` alone (setting on, no
actual external members yet) is reported as "at risk," not "exposed" — it's a
future-facing setting, not a current fact.

**Shadow group** (the headline badge): `hidden_from_gal = true` AND the group
is also `exposed` (any class above) or `external_members_allowed`. Surface
this as its own summary card and badge, not buried inside the general
settings table — this is the case that started the feature.

Only groups that are exposed, at-risk, hidden, or orphaned are stored.
Clean groups are counted, not stored (same rule as Drive Exposure).

---

## Data model (migrations in `backend/`)

Next migration timestamp after `1795987720_add_onboarding.js` (the current
newest), e.g. `1795987730_add_groupScans.js`. Follow
`1795987700_add_driveScans.js` for field-type conventions (json with
`maxSize`, bool flags for cheap aggregation, `listRule`/`viewRule`/etc. all
`null` — superuser only, reached through admin-guarded routes only, same
reasoning as Drive Exposure: this data contains external email addresses).

### `groupScans`

| Field | Type | Notes |
|---|---|---|
| `status` | text | `queued` · `running` · `done` · `failed` · `cancelled` |
| `createdBy` | text | app user id |
| `groups` | json (maxSize 5000000) | `[{id, email}]`, resolved at scan start |
| `internalDomains` | json | snapshot used for THIS scan |
| `targetIdx` | number | index into `groups` |
| `memberPageToken` | text | member-list pagination for the current group, `""` between groups |
| `groupsSeen`, `exposedGroups`, `atRiskGroups`, `hiddenGroups`, `orphanedGroups` | number | |
| `failed` | json (maxSize 5000000) | `[{groupEmail, error}]` |
| `lockedAt`, `stallCount`, `retries`, `rateLimited`, `throttledMs`, `lastError`, `startedAt`, `finishedAt`, `scheduleId` | — | same semantics as `driveScans` |

### `groupExposures`

| Field | Type | Notes |
|---|---|---|
| `scanId` | text | indexed |
| `groupId`, `groupEmail`, `groupName` | text | `groupEmail` indexed |
| `settings` | json (maxSize 8192) | the raw Groups Settings fields relevant to classification, kept for the drawer and for undo |
| `classes` | json | e.g. `["public_joinable","external_members_present"]` |
| `isShadowGroup` | bool | the headline combo, see Definitions |
| `isPublicJoinable`, `isPublicContent`, `isPubliclyDiscoverable`, `isPublicPostable`, `externalMembersAllowed`, `hiddenFromGal`, `orphaned` | bool | per-class flags for cheap `SUM()` aggregation, same pattern as `driveExposures` |
| `externalMembers` | json | `[{email, domain, role}]` |
| `externalDomains` | json | distinct domains from `externalMembers` |
| `owners` | json | `[email]`, empty when `orphaned` |
| `memberCount` | number | |
| `remediated` | bool | Phase 2: set when no exposure class remains |

Indexes: `(scanId)`, `(scanId, groupEmail)`.

### `groupRemediations` (Phase 2)

| Field | Type | Notes |
|---|---|---|
| `scanId`, `exposureId`, `groupEmail` | text | |
| `action` | text | see Phase 2 |
| `options` | json | e.g. `{field, value}` or `{ownerEmail}` |
| `dryRun` | bool | |
| `status` | text | `done` · `failed` · `skipped` · `undone` · `undo_failed` |
| `before` | json | the full settings object (or member list) before the change, for undo |
| `after` | json | what was applied |
| `error`, `actor`, `createdAt`, `undoneAt` | — | same as `driveRemediations` |

### Settings

Reuse `driveInternalDomains` (see Definitions) — no new settings field for
Phase 1 unless the "Later" consolidation happens first.

---

## Google API calls

Same transport as everywhere else: `h.googleAccessToken(sa, email, scopes)`
+ `h.googleApiRequest(token, url, method, body, {stats})`, retries for free
via `withRetry`.

Scope constants (add alongside `SC` in `lib/offboarding.js`, or a new shared
constants spot if this grows past two files):

```
GROUPS_READ     = "https://www.googleapis.com/auth/admin.directory.group.readonly"  // existing, used for list + members
GROUPS_SETTINGS = "https://www.googleapis.com/auth/apps.groups.settings"            // new — single scope, read AND write (see VERIFY-1)
GROUPS_MEMBER   = SC.groupMember   // existing, Phase 2 membership removal
GROUPS_WRITE    = SC.group         // existing, Phase 2 orphan-owner assignment via member role PATCH
```

### List all groups (admin, one call per page)

```
GET https://admin.googleapis.com/admin/directory/v1/groups
  ?customer=my_customer&maxResults=200&orderBy=email&pageToken=
  &fields=nextPageToken,groups(id,email,name,description,directMembersCount)
```
Same shape as the existing `/gws/groups` route — reuse that pagination
pattern rather than re-deriving it.

### Settings for one group (Groups Settings API, admin, impersonated as `adminEmail` or the group owner — see VERIFY-1)

```
GET https://www.googleapis.com/groups/v1/groups/{groupEmail}?alt=json
```
Returns the full settings object; pull `whoCanJoin`, `whoCanViewGroup`,
`whoCanDiscoverGroup`, `whoCanPostMessage`, `allowExternalMembers`,
`includeInGlobalAddressList`, plus `isArchived`/`archiveOnly` (not classified,
shown in the drawer as context — an archived group with open settings is
lower priority than an active one, but still reported).

### Members of one group

```
GET https://admin.googleapis.com/admin/directory/v1/groups/{groupEmail}/members
  ?maxResults=200&pageToken=
  &fields=nextPageToken,members(email,role,type)
```
Filter `type === "USER" && email`. Classify each member's email domain
against `internalDomains`. Collect `role === "OWNER"` separately for the
`orphaned` check. Cap at 100 pages per group, same as the existing
`/gws/group-members` route.

### Error handling per group

| Error | Action |
|---|---|
| 429 / rate limit | handled by `withRetry`; if it still fails, leave the cursor and end the tick |
| 401 / `unauthorized_client` on first call | **fail the whole scan**: `lastError` names the missing scope (group readonly or groups settings) so the UI can show which one |
| 404 on `groups.get` (settings) | group deleted between list and settings fetch — add to `failed`, next group |
| 403 `forbidden` on settings for one group (e.g. a Google-managed system group) | add to `failed` with the reason, next group — don't fail the scan |
| anything else on a group | add to `failed`, next group |

---

## Worker: `gws-groups-worker`

New `cronAdd("gws-groups-worker", "* * * * *", ...)`, modeled on
`gws-drive-worker` — don't merge into it, Drive and Groups quotas are
separate and the resume state shape differs (per-group, not per-page).

- `BUDGET_MS = 50000`, `LOCK_MS = 240000`, `STALL_LIMIT = 3` (same constants).
- One **group** per loop iteration: fetch settings, then page through members
  (an inner loop, same as the existing `/gws/group-members` route), classify,
  upsert the `groupExposures` row by `(scanId, groupEmail)`, advance
  `targetIdx`, save `memberPageToken` if a group's member list itself needs
  more than one tick.
- A tick that saved no progress increments `stallCount`; fail after
  `STALL_LIMIT`.
- On `done`: aggregate counts, `finishedAt`, apply retention (reuse
  `driveScanRetention` setting, or add `groupScanRetention` — decide when
  building, note the choice here).
- Only one scan `running`/`queued` at a time; `/scan/start` returns 409
  otherwise.
- **Groups Settings API quota is tighter than the Directory API's** (see
  VERIFY-2) — budget fewer groups per tick than Drive's files-per-tick if the
  real quota turns out to be low; this is the main unknown before building.

---

## Routes (all in `hooks/groups-exposure.pb.js` + `lib/groups-exposure.js`)

Same guard chain as everywhere else: `addCorsHeaders`, `authUser`,
`requireAdmin` (external addresses + settings data, helpdesk role excluded),
`getUserConfig`, `decryptSAKey`. Copy `hooks/drive.pb.js` as the template.

### Phase 1

| Method | Path | Body / query | Returns |
|---|---|---|---|
| POST | `/gws/groups/scan/start` | `{}` (always all groups — groups are cheap to enumerate, unlike Drive's per-user targeting) | `{scanId}`; 409 if one running |
| GET | `/gws/groups/scan/status` | `?id=` | scan record + progress % |
| GET | `/gws/groups/scans` | | last 20 scans |
| POST | `/gws/groups/scan/cancel` | `{id}` | |
| GET | `/gws/groups/exposure/summary` | `?scanId=` | totals per class, shadow-group count, orphaned count |
| GET | `/gws/groups/exposure/groups` | `?scanId=&class=&domain=&q=&page=&perPage=` | paged rows |
| GET | `/gws/groups/exposure/domains` | `?scanId=&limit=20` | top external domains across all groups |
| GET | `/gws/groups/exposure/export.csv` | same filters | CSV, formula-injection-escaped (same rule as Drive Exposure) |

### Phase 2

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/gws/groups/remediate` | `{exposureIds[], action, options, dryRun}` | ≤25 ids inline, more → background job (reuse the Drive pattern: `kind` field on the scan-like record) |
| GET | `/gws/groups/remediations` | `?scanId=&page=` | history |
| POST | `/gws/groups/remediations/undo` | `{ids[]}` | |

Actions:

| `action` | Does |
|---|---|
| `restrict_join` | `whoCanJoin → INVITED_CAN_JOIN` (or `options.value` if the admin picks a different target) |
| `restrict_view` | `whoCanViewGroup → ALL_MEMBERS_CAN_VIEW` (or chosen value) |
| `restrict_discover` | `whoCanDiscoverGroup → ALL_MEMBERS_CAN_DISCOVER` |
| `restrict_post` | `whoCanPostMessage → ALL_MEMBERS_CAN_POST` |
| `show_in_gal` | `includeInGlobalAddressList → true` |
| `remove_external_members` | `DELETE .../groups/{email}/members/{memberEmail}` for each external member, scope `GROUPS_MEMBER` |
| `assign_owner` | `PATCH .../groups/{email}/members/{email}` `{role: "OWNER"}` if already a member, else `POST` with `role: "OWNER"`, scope `GROUPS_WRITE` — fixes `orphaned` |

For settings actions: re-read current settings first (`GET` before `PUT`),
apply only the one field changed, store the full `before` object for undo.
**Correction (Phase 2):** the Groups Settings API *does* have PATCH
(`groups.patch`, same `apps.groups.settings` scope, confirmed in Google's
discovery document). As built, fixes PATCH the single field, so a concurrent
change to another field is never overwritten — see "As built: Phase 2".

Undo: settings actions `PUT` the stored `before` object back; membership
actions re-`POST` the removed member (role as stored) or demote an assigned
owner back to `MEMBER`. Same "mark `undo_failed`, continue the rest of the
batch" rule as Drive Exposure.

Webhook: `h.auditLog(u.id, "groups.remediate", u.email, {action, groups,
dryRun})` and `"groups.undo"` — add labels alongside the existing
`drive.remediate` ones in `lib/helpers.js`.

### Phase 3

Same shape as Drive Exposure Phase 3: a schedule record (reuse
`bulkSchedules` with a `kind` field, or a dedicated collection — decide
together when Drive's Phase 3 pattern is in front of you), "newly exposed" by
`groupEmail` diff against the previous `done` scan, webhook on scheduled
scans only.

---

## Frontend

No build step, same DaisyUI/Tailwind-from-CDN constraint as the rest of the
app.

- Sidebar: new item **Groups exposure**, admin-only.
- Section `#section-groups-exposure` in `dashboard-sections.html`.
- New `frontend/js/groups-exposure.js`, same polling pattern as
  `drive-exposure.js`.

Layout:

1. **Header**: "Last scan: <date>, <groups seen>, <exposed> exposed, <N>
   shadow groups." **Scan now** button, progress bar, Cancel.
2. **Summary cards**: Shadow groups (headline, styled as the standout/danger
   card) · Public join · Public content · Public post · Publicly discoverable
   · External members present · Hidden from GAL · No owner (orphaned).
3. **Groups table**: email, name, member count, class badges (shadow group
   gets its own distinct badge style, not just another chip), owners count.
   Sortable, filterable by class and by domain. Click a row → drawer.
4. **Drawer**: current settings (readable labels, not the raw enum strings),
   member list with external members flagged and their domains, owners list
   (empty state calls out "no owner — assign one"), a one-line explanation of
   why it's flagged as a shadow group when it is.
5. **Phase 2** in the drawer: one action per flagged setting ("Restrict who
   can join" etc.), **Remove external members** (checkbox list), **Assign an
   owner** (email picker from `domainUsers`), each with **Preview** (dry run)
   before **Apply**. **History** tab with Undo.
6. **Top external domains** card/table, same as Drive Exposure, click →
   filtered group list.

---

## Setup and documentation changes

- `setup.sh`: `gcloud services enable groupssettings.googleapis.com`.
- `/gws/setup-gcp-project` `serviceIds`: add `"groupssettings.googleapis.com"`.
- `verify.sh`: check the Groups Settings API is enabled.
- `GOOGLE-WORKSPACE.md`: add `apps.groups.settings` to the scope table and
  the domain-wide delegation scope list, with the non-goal note that this
  scope is read+write by nature; troubleshooting row for the scan failing at
  once with "not authorised."
- `README.md`: feature list entry.

---

## Testing

Extend the mock stand-in (`DEVELOPMENT.md` → "Testing against a stand-in for
Google") with:

- `GET /admin/directory/v1/groups` (paginated)
- `GET /groups/v1/groups/{email}`
- `GET /admin/directory/v1/groups/{email}/members` (paginated)
- `DELETE`/`POST`/`PATCH .../members/{email}`
- `PUT /groups/v1/groups/{email}`

Scenarios:

1. A domain with 500 groups over 3 pages, mixed classes → counts and rows exact.
2. A group with `includeInGlobalAddressList: false` AND `whoCanJoin:
   ANYONE_CAN_JOIN` → flagged `isShadowGroup`. The same hidden setting alone,
   with restricted join, is NOT a shadow group.
3. A group with zero `OWNER`-role members → `orphaned`.
4. External member present but `allowExternalMembers: false` (contradictory
   state Google allows in practice) → still reported as
   `external_members_present`; the setting flag and the actual-members flag
   are independent, both shown.
5. 429 on a group's settings call → retried, scan continues.
6. 404 on `groups.get` for one group (deleted mid-scan) → in `failed`, scan
   continues and finishes `done`.
7. Token exchange `unauthorized_client` → scan fails at once naming the
   missing scope.
8. `SIGKILL` mid-scan, restart → resumes from the saved `targetIdx`; no
   duplicate `(scanId, groupEmail)` rows.
9. Cancel mid-scan → stops within one group.
10. Phase 2: dry run writes nothing; `restrict_join` changes only
    `whoCanJoin`, nothing else in the settings object; undo restores the full
    prior object; `remove_external_members` undo re-adds with the stored role.
11. Helpdesk role gets 403 on every `/gws/groups/*` route (and through
    PocketBase's own REST API on the new collections).
12. CSV export is formula-injection-safe (same rule as Drive Exposure).

---

## VERIFY against a real test domain before relying on it

- **VERIFY-1** Confirm the Groups Settings API truly has no read-only scope
  — only `apps.groups.settings` — and confirm whether `groups.get` must be
  called impersonating the **group owner/admin** or whether `adminEmail`
  with domain-wide delegation works directly (Drive Exposure needed a scope
  swap for a similar admin-vs-impersonation question — VERIFY-1 there).
- **VERIFY-2** Real quota/rate limits for `groupssettings.googleapis.com`.
  This API has historically had much lower per-minute quotas than the
  Directory API; confirm the real number so the worker's groups-per-tick
  budget isn't guessed.
- **VERIFY-3** `includeInGlobalAddressList` is the exact field name returned
  by `groups.get` in the current API version (confirm against a real
  response — Google's Groups Settings API has had field churn across
  versions historically).
- **VERIFY-4** Settings changes (`PUT`) are readable back immediately via a
  subsequent `GET`, or whether there's propagation delay worth warning the
  admin about in the UI after Apply.
- **VERIFY-5** Whether a group with `whoCanJoin: ANYONE_CAN_JOIN` can be
  restricted while it still has pending join requests, and what happens to
  those requests (not blocking, just worth knowing for the UI copy).

---

## Acceptance criteria

Phase 1 is done when: an admin can run a scan on a domain with ≥1 group in
each flagged state above and see per-class counts, the shadow-group count,
and a group list that matches test data exactly; a scan survives a restart;
the helpdesk role cannot reach any of it; CSV export works and is
formula-safe; `GOOGLE-WORKSPACE.md`/`README.md`/`setup.sh`/`verify.sh` are
updated; all VERIFY items are answered in this file.

Phase 2 is done when the remediation scenarios in Testing pass, dry run is
the default, and every change is listed in History with a working Undo.

Phase 3 is done when a weekly schedule runs unattended and the webhook
reports newly exposed groups.

---

## As built: Phase 1

What differs from the plan above, and what is still unverified.

**Layout**
- Routes and the worker are in `hooks/groups-exposure.pb.js`, logic in
  `lib/groups-exposure.js` (matches the plan). Each handler repeats
  `addCorsHeaders` → `authUser` → `requireAdmin` → `getUserConfig` →
  `decryptSAKey`, same as Drive Exposure.
- Migration: `backend/1795987730_add_groupScans.js` (`groupScans` +
  `groupExposures`). No `groupRemediations` — that's Phase 2, not built.
- `lib/groups-exposure.js` requires `lib/drive.js` and reuses its
  `internalDomainList`/`domainSet`/`queryAll`/`csvCell`/`csvRow`/`lower`/
  `domainOf` rather than duplicating them — see "Later" below for making that
  reuse an explicit shared setting instead of an implementation detail.
- Tests: `scripts/test/mock_google.py` (extended: a `/groups/v1/groups/{email}`
  route for the Groups Settings API, `maxResults`/`pageToken` pagination on
  the Directory API groups-list and group-members routes via a new
  `_dirPage()` helper, a `group_delay` config key for the kill/resume test,
  mirroring Drive's `page_delay`) + `scripts/test/test_groups_exposure.py`
  (real PocketBase against the stand-in, scenarios: `main` i.e. classification
  variety/multi-page listing/reports/CSV, `dwd`, `cancel`, `kill`). All four
  scenarios pass (access/main 66 checks, dwd 36, cancel 36, kill 35).

**Decisions the plan left open**
- Member list fetched **in full within one tick**, not resumed page-by-page
  across ticks the way Drive's per-target file crawl is. A single group's
  membership is bounded (capped at 100 pages / 20,000 members, same cap as
  the existing `/gws/group-members` route) and fast; spreading it across
  ticks would add cursor state for very little benefit. A group so large it
  blows the tick budget just leaves fewer groups processed that minute — a
  correctness non-issue, only a slower scan.
- The `groups_list` phase is **fatal** on any failure, unlike Drive's optional
  Shared-Drives phase: listing groups *is* the scan, so without it there is
  nothing to report. One exception: a transient rate-limit during that phase
  just ends the tick (the cron retries next minute) rather than failing the
  scan.
- `classifyGroup` treats "contradictory" settings (an external member present
  despite `allowExternalMembers: false`) as `hasExternalMembers = true`,
  `externalMembersAllowed = false` — both flags are reported independently
  and neither overrides the other. Membership is ground truth; the setting
  is a separate, independently-interesting fact.
- A hidden group with no other risky setting and no external members is
  reported as `hidden`, not `shadow` — the "shadow group" label is reserved
  for hidden *and* risky (see Definitions). The test fixture's
  `hidden-clean@example.com` group exercises exactly this distinction.
- Groups with no owner, no risky settings, and no external members
  (`g-rl` in the test fixture) are **not stored** — orphaned-but-otherwise-
  quiet groups are only flagged via the `orphaned` condition in
  `classifyGroup`, not merely by being rate-limited or slow to scan.

**Behaviour to know**
- Same worker shape as `gws-drive-worker`: a tick killed with SIGKILL leaves
  `lockedAt` set, so a restarted server resumes that scan only after
  `LOCK_MS` (4 minutes); the cursor (`targetIdx` into the already-listed
  `groups` array) is saved after every group.
- Scans start within a minute (cron granularity); a full scan is spread over
  ticks of up to 50 s of work each.

**VERIFY-1 to VERIFY-5 are all still open.** The stand-in only proves the app
does what the spec assumes about field names and shapes; none of it has run
against a real Workspace domain yet. In particular:
- VERIFY-1 (scope / impersonation): the stand-in's `/groups/v1/groups/{email}`
  route accepts `adminEmail` impersonation with `apps.groups.settings`
  directly, matching the plan's assumption, but this is unconfirmed against
  the real API.
- VERIFY-3 (field names, in particular `includeInGlobalAddressList`): the
  stand-in returns exactly the field names `classifyGroup` expects, by
  construction — it proves internal consistency, not that Google's current
  API version still uses the same names.
- VERIFY-2, 4, 5 cannot be exercised by a stand-in at all; they need a real
  test domain.

---

## As built: Phase 2

**Layout**
- Migration `backend/1795987740_add_groupRemediations.js`: `groupRemediations`
  (history + what undo needs) and the bulk-job fields on `groupScans`
  (`kind`, `exposureIds`, `action`, `options`, `dryRun`, `actor`,
  `targetsDone`). Phase 1 scan records have `kind = ""`; every scan query
  filters with `SCAN_ONLY` (`kind != "remediate"`) so a job never shows up
  as a scan or blocks one.
- Engine in `lib/groups-exposure.js` (`validateAction`, `Scanner.remediate`,
  `Scanner.undo`, `applyToRow`, `runRemediation`); routes in
  `hooks/groups-exposure.pb.js`; the `gws-groups-worker` runs both scans and
  jobs. UI in `frontend/js/groups-exposure.js`: a **Fix** button per group
  (only the fixes that apply to it), checkboxes + action bar for bulk, a
  **History** tab with Undo per change and per batch.
- Tests: `scripts/test/test_groups_remediation.py` (scenarios `main`,
  `owner`, `bulk`, `dwd`, plus route/REST access), reusing the Phase 1
  harness. `mock_google.py` gained `PATCH /groups/v1/groups/{email}` (string
  values only, known fields only, `settings_patch_fail` to force a 400) and
  member POST now records `type: USER` like the real API.

**Actions** (body `{exposureIds[] | filter, action, options, dryRun, confirmCount}`)

| `action` | Field / call | Default target, allowed `options.value` |
|---|---|---|
| `restrict_join` | `whoCanJoin` | `INVITED_CAN_JOIN`; also `CAN_REQUEST_TO_JOIN`, `ALL_IN_DOMAIN_CAN_JOIN` |
| `restrict_view` | `whoCanViewGroup` | `ALL_MEMBERS_CAN_VIEW`; also `ALL_IN_DOMAIN_CAN_VIEW`, `ALL_MANAGERS_CAN_VIEW` |
| `restrict_discover` | `whoCanDiscoverGroup` | `ALL_MEMBERS_CAN_DISCOVER`; also `ALL_IN_DOMAIN_CAN_DISCOVER` |
| `restrict_post` | `whoCanPostMessage` | `ALL_MEMBERS_CAN_POST`; also domain/managers/owners. `NONE_CAN_POST` not offered (Google rejects it unless the group is archived) |
| `block_external_members` | `allowExternalMembers → "false"` | new in Phase 2, for the "external members allowed" (at-risk) flag. Existing external members stay |
| `show_in_gal` | `includeInGlobalAddressList → "true"` | |
| `remove_external_members` | `DELETE members/{email}`, scope `admin.directory.group.member` | all current external `USER` members, or `options.emails` (one group only) |
| `assign_owner` | `PATCH members/{email} {role: OWNER}` if already a member, else `POST` | `options.email`, must be in an internal domain. Uses `admin.directory.group.member`, not `admin.directory.group` as the plan said — that is the scope offboarding already uses for the same calls |

**Decisions**
- **Preview is the default**: only `dryRun: false` changes anything. More
  than 25 groups needs `confirmCount` and runs as a background job; a
  preview of a large selection checks the first 25.
- **Settings fixes only touch a group whose CURRENT value is still the risky
  one** (`ANYONE_CAN_*`, `allowExternalMembers "true"`, GAL `"false"`). A
  bulk "restrict join" never re-tightens a group already restricted another
  way; a group fixed in the Admin console since the scan is `skipped` and its
  row brought up to date.
- **Undo reverses exactly what was changed**, not a snapshot: settings undo
  PATCHes the stored `from` values, membership undo re-adds removed members
  with their stored role (`MANAGER` stays `MANAGER`), removes an added owner,
  or restores a promoted member's previous role. Batch undo runs newest
  first, 50 per request. So undoing an older fix cannot wipe out a newer one.
- The report row is re-classified after every fix or undo from what it
  already stores (owners + external members are all classification needs) —
  no extra API calls. `remediated` = no exposure class, not shadow, no
  externals allowed, has an owner. "Hidden from the directory" on its own
  does not block `remediated`: a quiet hidden group is not a finding.
- Groups whose only finding is "no owner" ARE stored by the scan
  (`classifyGroup` treats `orphaned` as interesting), so `assign_owner`
  reaches them. (An earlier note in chat said otherwise; it was wrong.)
- A change Google refuses is saved to History as `failed` with the reason;
  it has nothing to undo.

**Test results (stand-in only):** `test_groups_remediation.py` all 4
scenarios + access, 66 checks; Phase 1 suite re-run (main/dwd/cancel 78,
kill 35) and `test_offboarding.py` (104) unchanged.

**Still open before using it on a client domain:** VERIFY-1 (does
`groups.patch` work impersonating the admin account?), VERIFY-4 (is a PATCH
readable back immediately?), VERIFY-5 (pending join requests when
restricting join), plus: does `members.get` return 404 for a non-member the
way `assign_owner` expects.

## Later (not in this spec)

- Consolidate `driveInternalDomains` and this feature's internal-domain list
  into one org-wide setting, used by both features (and any future exposure
  feature) rather than two settings that happen to mean the same thing.
- Cross-reference: a group flagged `external_members_present` here and a
  Shared Drive flagged with external members in Drive Exposure, for the same
  external domain — one combined "this domain shows up everywhere" view.
- Bulk-delete truly orphaned + inactive groups (needs a separate
  confirmation flow; deleting a group is destructive and out of scope for
  this plan).
- Tie into offboarding: when a leaver is a sole owner of a group (already
  detected by `groupsOfUser`/`soleOwner` in `lib/offboarding.js`), surface
  that group here too so it's visible outside the offboarding flow, not just
  at the moment someone leaves.
- Moderation/content-level checks (who's allowed to post what) — would need
  a different API surface, not in scope here.

---

## Repo rules

- Work on `feature/groups-exposure`; never push to `main` directly.
- Commit messages follow `DEVELOPMENT.md` → "Commit Message Convention".
- **No AI attribution in commits or PRs**: no `Co-Authored-By` trailers for
  an AI and no "Generated with" footers.
- Don't commit `data/`, `.env` or any service-account key.
