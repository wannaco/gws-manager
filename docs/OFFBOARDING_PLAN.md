# Offboarding — Cut Access, Hand Over, Archive Mail, Transfer, Close

**Branch:** `feature/offboarding` (built on top of `feature/drive-exposure`, whose `driveScans`/`driveExposures` tables the inventory reads; merge that first)
**Status:** all three phases built (see "As built"); VERIFY-O1 to O7 still need a real test domain
**Scope:** one guided, logged, resumable process to offboard a departing user:
see what will break, cut access, hand over mail, copy their mailbox to an archive
account, transfer Drive and Calendar, and finally suspend or delete.

Read `DEVELOPMENT.md` in full first; every PocketBase gotcha in it applies. Follow
the file layout of the Drive exposure feature: routes in `hooks/offboarding.pb.js`,
logic in `lib/offboarding.js`, UI in `frontend/js/offboarding.js` and a new
section in `frontend/components/dashboard-sections.html`.

---

## Why this exists

When a Google Workspace user is deleted, the Admin console's data transfer moves
**Drive and Calendar, but not Gmail**. Mail is lost unless someone exports it.
Apps the person connected to their account stop working without warning. Admins
handle all of this by hand, from memory, every time.

Keeping the account alive on a Cloud Identity Free licence does not solve it:
apps that used the person's Gmail, Drive or Calendar break anyway (there is no
Gmail or Drive behind a Cloud Identity account), and SSO into third-party apps
keeps working for someone who has left. The fix is to **move integrations to a
role account first, then cut access**. This feature makes that visible and
repeatable.

---

## Non-goals

- **No AI, no content analysis.** Mail is copied byte-for-byte; nothing reads it.
- **Super admins cannot be offboarded here** in v1 (refuse with a clear message).
  Removing a super admin by mistake can lock the domain.
- **No licence management** (Licensing API, Archived User licences) in v1.
- **No changes inside third-party apps.** The tool lists what is connected and
  revokes Google-side access; deprovisioning in the CRM etc. is a checklist item.
- **Nothing destructive runs without an explicit confirmation**, and deletion is
  never on by default.

---

## The process

An **offboarding case** is created for one user. It has these steps, shown as a
checklist. Every step has **Preview** (dry run: what would happen, no changes)
and **Run**. Steps can be re-run safely. The order matters and the UI enforces it
where noted.

| # | Step | What it does | Changes anything? |
|---|---|---|---|
| 1 | **Inventory** | Connected apps (flag risky ones), app passwords, groups (flag sole ownership), Drive: owned-file count, Apps Script projects owned, last Drive exposure scan for this owner, Gmail size estimate, current forwarding/delegates/auto-reply | No |
| 2 | **Cut access** | Reset password to a random value, revoke all connected apps, delete app passwords, invalidate backup codes, sign out of all sessions | Yes |
| 3 | **Mail handover** | Any of: auto-reply, forward to successor, grant successor delegated access (uses existing routes) | Yes |
| 4 | **Archive mail** | Copy every message to the archive account under `Offboarded/<email> (<YYYY-MM>)` | Writes to archive only |
| 5 | **Transfer Drive & Calendar** | Google Data Transfer to the successor | Yes |
| 6 | **Groups** | Remove from all groups; where the user was the only owner, make the successor an owner | Yes |
| 7 | **Suspend** | Suspend the account | Yes |
| 8 | **Close** (scheduled, optional) | After a waiting period: delete the (renamed) user. The address was already moved by "Move the address" | Yes, irreversible |

**Order rules:**
- Step 2 requires Step 1 done and the admin ticking "I've reviewed connected apps"
  (if risky apps were found, the checkbox text says how many).
- Step 7 (suspend) is offered only after Steps 4 and 5 are done or explicitly
  skipped, because Gmail and Drive access through the service account may stop
  working for a suspended user (VERIFY-O1).
- Step 8 requires Step 7, a waiting period (default 30 days, configurable), and a
  confirmation typed at scheduling time (the user's email address).

---

## Phases

| Phase | Steps | New delegation scopes |
|---|---|---|
| 1 | Case, Inventory, Cut access, Mail handover, Transfer Drive & Calendar, Groups, Suspend, Log | `admin.directory.user.security`, `admin.datatransfer`, `admin.directory.group.member` |
| 2 | Archive mail (worker + sidecar copy) | `gmail.readonly`, `gmail.insert` |
| 3 | Close (scheduled deletion + alias); Drive exposure remediation inside the case once Drive exposure Phase 2 exists | none new |

Existing scopes reused: `admin.directory.user` (password reset, suspend, delete,
alias), `admin.directory.user.readonly`, `admin.directory.group.readonly`,
`gmail.settings.basic`, `gmail.settings.sharing`, the Drive scopes from the Drive
exposure feature.

All Directory and Data Transfer calls impersonate the tenant's `adminEmail`, as
the existing routes do (`var ae = t.get("adminEmail")`). Gmail and Drive calls
impersonate the user they act on.

---

## Data model (migrations in `backend/`)

Use the next timestamp after the newest migration in `backend/`. All collections:
every API rule `null` (superuser only). Access only through admin-guarded routes.

### `offboardingCases`

| Field | Type | Notes |
|---|---|---|
| `userEmail`, `userId` | text | `userId` = Directory user id (needed by Data Transfer) |
| `successorEmail`, `successorId` | text | receives Drive, Calendar, mail access |
| `archiveEmail` | text | mailbox that receives the archive copy; may equal successor |
| `status` | text | `draft` · `in_progress` · `waiting_close` · `done` · `cancelled` |
| `steps` | json | `{ inventory: {status, startedAt, finishedAt, result, error}, cut_access: {...}, ... }` with `status` in `pending` · `running` · `done` · `skipped` · `failed` |
| `inventory` | json (maxSize 2000000) | Step 1 output (see below) |
| `appsReviewed` | bool | the Step 2 gate |
| `options` | json | handover choices, archive options, group options |
| `archive` | json | Step 4 cursor and counters: `{pageToken, listed, copied, skipped, failed, bytes, labelId, labelMap}` |
| `transfer` | json | Step 5: `{transferId, status, requestedAt}` |
| `closeAt` | date | Step 8 schedule |
| `closeConfirmedBy` | text | admin email who typed the confirmation |
| `closeAction` | text | `delete_and_alias` · `delete_only` |
| `aliasTarget` | text | successor or group address for the alias |
| `lockedAt`, `stallCount` | date, number | worker lock, same semantics as `bulkJobs` |
| `createdBy` | text | |
| `lastError` | text | |

### `offboardingLog`

One row per action, append-only: `caseId`, `step`, `action`, `dryRun` (bool),
`details` (json), `actor`, `at` (date). Every route and worker action writes here
and calls `h.auditLog(...)` (add labels for every new action to the `labels` map in
`lib/helpers.js`, e.g. `offboarding.cutAccess` → "Offboarding: access cut").

### `offboardingArchived`

Dedupe for Step 4: `caseId`, `sourceId` (Gmail message id), unique index on
`(caseId, sourceId)`. Insert the row **after** a successful copy. Delete rows when
a case is `done` and older than the retention setting (default 90 days).

---

## Step details

### Step 1 — Inventory (read-only)

Collect into `inventory`:

| Item | Call | Notes |
|---|---|---|
| Connected apps | `GET https://admin.googleapis.com/admin/directory/v1/users/{userKey}/tokens` | Fields: `clientId, displayText, scopes, nativeApp, anonymous`. Mark **risky** when any scope contains `mail.google.com`, `/auth/gmail`, `/auth/drive`, `/auth/calendar`, `/auth/admin`, `cloud-platform`. |
| App passwords | `GET .../users/{userKey}/asps` | count + names |
| Groups | `GET .../admin/directory/v1/groups?userKey={email}` then per group `GET .../groups/{groupKey}/members?roles=OWNER` | flag groups where the user is the **only** owner |
| Drive owned files | `GET https://www.googleapis.com/drive/v3/files?q='me' in owners and trashed=false&pageSize=1000&fields=nextPageToken,files(id)` as the user | count only; cap the count at 50,000 and say "50,000+" |
| Apps Script | same, `q='me' in owners and mimeType='application/vnd.google-apps.script'`, fields `files(id,name,webViewLink)` | listed with the note "triggers run as this user and stop when access is cut" |
| Drive exposure | latest `done` scan in `driveScans`, rows in `driveExposures` with `ownerEmail = user` | counts per class + link to the Drive exposure page filtered to this owner |
| Mail size | `GET https://www.googleapis.com/drive/v3/about?fields=storageQuota` as the user | `usage − usageInDrive − usageInDriveTrash` ≈ Gmail + Photos; label it "approximate" |
| Mail count | `GET https://gmail.googleapis.com/gmail/v1/users/{email}/profile` | `messagesTotal` (VERIFY-O4 for the scope) |
| Mail settings | existing `/gws/forwarding`, `/gws/delegation`, `/gws/vacation` logic | current state, shown so the admin doesn't overwrite something unexpectedly |
| Archive account space | `about.storageQuota` as `archiveEmail` | warn if free space < 1.2 × mail size |

Show a **"Move these first"** list: risky connected apps, Apps Script projects,
groups where the user is the only owner, Shared Drives where the user is the only
organizer (from the Drive exposure data if present). Each item has a short
explanation and a checkbox the admin can tick; ticking is informational, only the
overall `appsReviewed` checkbox gates Step 2.

### Step 2 — Cut access

In this order, each logged separately, continuing past individual failures:

1. Reset password: `PUT https://admin.googleapis.com/admin/directory/v1/users/{userKey}`
   `{password: <random 32 chars from $security.randomString>, changePasswordAtNextLogin: false}`.
   Never log or return the password.
2. Revoke each connected app: `DELETE .../users/{userKey}/tokens/{clientId}`.
3. Delete each app password: `DELETE .../users/{userKey}/asps/{codeId}`.
4. Invalidate backup codes: `POST .../users/{userKey}/verificationCodes/invalidate`.
5. Sign out everywhere: `POST .../users/{userKey}/signOut`.

Preview lists exactly what each would affect (app names, counts). Do **not**
suspend here (see Step 7).

### Step 3 — Mail handover

Reuse the existing logic behind `/gws/vacation`, `/gws/forwarding` and
`/gws/delegation` (call the shared functions; do not duplicate the HTTP calls).
Options in `options.handover`:

- `autoReply`: `{enabled, subject, message}`. Default message template:
  "I no longer work at <company>. Please contact <successor> for anything you
  sent me." (editable).
- `forwardTo`: successor or another internal address (VERIFY-O2: whether an
  internal address must be verified first).
- `delegateTo`: successor gets delegated access to the mailbox.

These only work while the mailbox exists; after Step 8 deletion they end. The UI
says so.

### Step 4 — Archive mail (Phase 2)

Copies every message from `userEmail` to `archiveEmail`.

**Labels in the archive account**, created once per case and stored in
`archive.labelMap`:

- Parent: `Offboarded/<userEmail> (<YYYY-MM>)`, e.g. `Offboarded/jane@acme.com (2026-11)`.
- For each source label: a sublabel under the parent. System labels map to
  sublabels too: `INBOX` → `…/Inbox`, `SENT` → `…/Sent`, `DRAFT` → `…/Drafts`.
  **Never apply the archive account's real `INBOX`, `SENT` or `DRAFT`**, so the
  archive account's own inbox stays clean.
- `UNREAD` and `STARRED` are applied as-is so read state and stars survive.
- Spam and Trash are excluded by default (`options.archive.includeSpamTrash`, off).

Label creation: `POST https://gmail.googleapis.com/gmail/v1/users/{archive}/labels`
`{name, labelListVisibility: "labelShow", messageListVisibility: "show"}`;
on 409 (exists), look it up via `GET .../labels` and reuse it.

**Listing** (as the user, `gmail.readonly`):
`GET https://gmail.googleapis.com/gmail/v1/users/{user}/messages?maxResults=500&pageToken=...`
(add `&includeSpamTrash=true` when enabled). Store `pageToken` in `archive` after
each page.

**Copying one message.** PocketBase's JS cannot reliably send binary request
bodies, so the copy runs in the **Go sidecar** (`sidecar/main.go`, which already
listens on `127.0.0.1:9999` only). Add an endpoint:

```
POST http://127.0.0.1:9999/gmail/copy
{ "srcToken": "...", "dstToken": "...", "srcUser": "jane@acme.com",
  "dstUser": "archive@acme.com", "messageId": "18c...",
  "labelIds": ["Label_12","Label_40","UNREAD"] }
→ 200 {"ok":true,"dstId":"...","bytes":12345}
→ 4xx/5xx {"ok":false,"status":429,"reason":"userRateLimitExceeded","retryAfter":30}
```

The sidecar:
1. `GET https://gmail.googleapis.com/gmail/v1/users/{srcUser}/messages/{id}?format=raw` with `srcToken`.
2. base64url-decodes `raw` to bytes.
3. `POST https://gmail.googleapis.com/upload/gmail/v1/users/{dstUser}/messages?uploadType=multipart&internalDateSource=dateHeader`
   with `dstToken`: part 1 `application/json` `{"labelIds": [...]}`, part 2
   `message/rfc822` the bytes. This is `messages.insert` (like IMAP APPEND, no spam
   classification), which is the right call for an archive.
4. Returns Google's status and `error.errors[0].reason` unchanged so the JS side
   can reuse `isRateLimitError` logic.

Respect `GWS_API_BASE` in the sidecar too (rewrite the host the same way
`rewriteApiUrl` does), so the stand-in tests cover it. Keep the endpoint
loopback-only; it receives access tokens.

The JS worker obtains `srcToken` (`gmail.readonly`, as the user) and `dstToken`
(`gmail.insert` + `gmail.labels`, as the archive account) once per tick via
`h.googleAccessToken`, then calls the sidecar per message, skipping ids already in
`offboardingArchived`. On 429/403-rate-limit: honour `retryAfter`, end the tick,
resume next minute. On 404 (message deleted meanwhile): count as skipped.

**Throughput:** `messages.insert` costs 25 quota units and the per-user limit is
6,000 units per minute, so the archive account accepts about 240 messages per
minute. Two cases archiving into the same archive account share that limit: the
worker processes only one archiving case per archive account at a time.

### Step 5 — Transfer Drive & Calendar

1. Find application ids once (cache in settings):
   `GET https://admin.googleapis.com/admin/datatransfer/v1/applications?customerId=my_customer`
   → ids for "Drive and Docs" and "Calendar".
2. `POST https://admin.googleapis.com/admin/datatransfer/v1/transfers`
   ```json
   { "oldOwnerUserId": "<userId>", "newOwnerUserId": "<successorId>",
     "applicationDataTransfers": [
       { "applicationId": "<driveId>",
         "applicationTransferParams": [{ "key": "PRIVACY_LEVEL", "value": ["PRIVATE", "SHARED"] }] },
       { "applicationId": "<calendarId>",
         "applicationTransferParams": [{ "key": "RELEASE_RESOURCES", "value": ["TRUE"] }] } ] }
   ```
3. Store `transfer.transferId`; the worker polls
   `GET .../transfers/{transferId}` until `overallTransferStatusCode` is
   `completed` or `failed`.

Before running: if the inventory found Drive exposures for this owner, show them
with a link ("These files are shared outside the organisation and will move to
<successor> with their sharing intact"). Once Drive exposure Phase 2 exists, add a
"Remove external sharing first" action here (Phase 3 of this plan).

The UI explains where files land: Google puts them in a folder named after the
old owner in the successor's My Drive. Files in Shared Drives are not affected.

### Step 6 — Groups

- For every group where the user is the **only** owner and the successor is not
  already an owner: add the successor as OWNER
  (`POST .../groups/{groupKey}/members {email, role: "OWNER"}`, or `PATCH` the role
  if already a member).
- Remove the user from every group: `DELETE .../groups/{groupKey}/members/{email}`.
- Option `options.groups.keepMemberships` (default off) skips removal.

### Step 7 — Suspend

`PUT .../users/{userKey}` `{suspended: true}`. Offered after Steps 4 and 5 are
`done` or `skipped`. If Step 4 is still running, the button is disabled with the
reason.

### Step 8 — Close (Phase 3, scheduled)

- Admin chooses a date (default: today + 30 days, from settings), the action
  (`delete_and_alias` or `delete_only`) and, for alias, the target (successor or a
  group). Confirmation: type the user's email address. Store `closeAt`,
  `closeConfirmedBy`, `closeAction`, `aliasTarget`; case → `waiting_close`.
- The UI warns, in plain words: deleting the account permanently deletes its data
  in Google, **including anything held in Vault**; mail survives only in the
  archive account and Drive only where it was transferred.
- When due, the worker: re-checks Steps 4/5/7 are done or skipped (abort and log
  if not), `DELETE .../users/{userKey}`, then for `delete_and_alias`:
  - successor: `POST .../users/{successorKey}/aliases {alias: userEmail}`
  - group: `POST .../groups/{groupKey}/aliases {alias: userEmail}`
  (VERIFY-O5: whether the address can be used as an alias immediately after
  deletion; if Google refuses, retry daily for 7 days and log each attempt.)
- An admin can cancel the scheduled close at any time before it runs.

---

## Worker: `gws-offboarding-worker`

`cronAdd("gws-offboarding-worker", "* * * * *", ...)` in `hooks/offboarding.pb.js`.
Copy the lock, budget (`BUDGET_MS = 50000`), stall and fairness rules from
`gws-bulk-worker`. Each tick:

1. **Archive**: pick one case with `steps.archive_mail.status = "running"` whose
   archive account isn't being used by another running case this tick; copy
   messages until the budget is used; save the cursor after every list page and
   counters every 50 messages.
2. **Transfers**: poll every case with a pending `transferId` (cheap, do all).
3. **Close**: run cases with `status = "waiting_close"` and `closeAt <= now`.

Survives restart: all progress is on the case record and `offboardingArchived`.

---

## Routes (`hooks/offboarding.pb.js`)

Every route: `addCorsHeaders`, `authUser`, **`requireAdmin`**, `getUserConfig`,
`decryptSAKey` where Google is called. Use `/gws/bulk/sendas-audit` and the Drive
routes as templates.

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/gws/offboarding/cases` | `?status=` | list |
| POST | `/gws/offboarding/cases` | `{userEmail, successorEmail, archiveEmail, options}` | validates: users exist and are active in `domainUsers`; user is not a super admin, not `adminEmail`, not the successor or archive account; one open case per user |
| GET | `/gws/offboarding/case` | `?id=` | case + steps + inventory |
| POST | `/gws/offboarding/case/update` | `{id, successorEmail?, archiveEmail?, options?, appsReviewed?}` | only while the affected steps haven't run |
| POST | `/gws/offboarding/step` | `{id, step, dryRun}` | runs or previews one step; long steps (archive, transfer) start and return immediately |
| POST | `/gws/offboarding/schedule-close` | `{id, closeAt, closeAction, aliasTarget, confirmEmail}` | `confirmEmail` must equal `userEmail` |
| POST | `/gws/offboarding/cancel-close` | `{id}` | |
| POST | `/gws/offboarding/cancel` | `{id}` | stops running steps; does not undo completed ones |
| GET | `/gws/offboarding/log` | `?id=` | |
| GET | `/gws/offboarding/settings` · POST | `{closeDelayDays, archiveRetentionDays, defaultArchiveEmail}` | |

Missing delegation scope: when a call fails with `unauthorized_client` or 403
"insufficient authentication scopes", the step fails with the exact scope string
to add, and the UI shows it with a copy button (same pattern as Drive exposure).

---

## Frontend

DaisyUI/Tailwind from CDN, no build step (see `DEVELOPMENT.md`). Admin-only
sidebar item **Offboarding**.

1. **Cases list**: user, successor, status, current step, started, scheduled
   close. Button **Start offboarding**.
2. **Start dialog**: user (search `domainUsers`), successor, archive account
   (default from settings), handover options. Shows the validation errors from the
   route.
3. **Case page**:
   - Header: user, successor, archive, status, Cancel.
   - Checklist of the 8 steps: status badge, **Preview** and **Run** per step,
     last result, errors; locked steps show why.
   - Inventory panel: "Move these first" list with risky apps highlighted, Apps
     Script projects, sole-owner groups and Shared Drives, Drive exposure counts,
     mail size, archive free space warning.
   - Archive progress: copied / listed, bytes, rate, ETA, paused-for-rate-limit
     indicator.
   - Close panel: date, action, alias target, typed confirmation, countdown,
     Cancel close.
   - Log tab.
4. Mobile layout checked with the Playwright templates in `DEVELOPMENT.md`.

---

## Setup and documentation

- `GOOGLE-WORKSPACE.md`: add the new scopes to the table and to the paste-in
  list, each with what it is for:
  `admin.directory.user.security` (connected apps, app passwords, sign out),
  `admin.datatransfer` (Drive/Calendar transfer),
  `admin.directory.group.member` (group ownership/membership),
  `gmail.readonly` + `gmail.insert` + `gmail.labels` (mail archive, Phase 2).
  Note that `gmail.readonly` lets the app read mail in any mailbox; it is used
  only by the archive step.
- `setup.sh` and `/gws/setup-gcp-project`: enable `admin.googleapis.com` (already),
  `gmail.googleapis.com` (already), `drive.googleapis.com` (Drive feature). Data
  Transfer is part of the Admin SDK API.
- `verify.sh`: no new APIs.
- `README.md`: feature entry; "mail is copied as-is, never read or analysed".
- User guide: a short "How offboarding works" page with the step order and why
  suspension comes last.

---

## Testing

Stand-in for Google via `GWS_API_BASE`, `GWS_TOKEN_URL`, `GWS_SIGNER_URL`
(`DEVELOPMENT.md`). The stand-in must serve: Directory `users` (get/put/delete),
`tokens`, `asps`, `verificationCodes/invalidate`, `signOut`, `groups`, `members`,
`aliases`; Data Transfer `applications`, `transfers`; Gmail `profile`, `labels`,
`messages` (list, get raw), `upload/.../messages` (insert, multipart); Drive
`files`, `about`. The sidecar must also be pointed at the stand-in.

Scenarios, each automated:

1. Create case: refuses a super admin, the tenant `adminEmail`, an unknown user,
   successor = user, a second open case for the same user.
2. Inventory: risky apps flagged by scope; sole-owner groups flagged; Apps Script
   listed; mail size computed; low archive space warns.
3. Step 2 refuses to run until `appsReviewed` is true. Dry run calls no write
   endpoints. Real run calls them in the documented order; the password never
   appears in responses, logs or `offboardingLog`.
4. Step 3 reuses the existing vacation/forwarding/delegation functions.
5. Archive: 1,234 messages over 3 list pages with labels incl. INBOX, SENT,
   UNREAD → archive receives exactly 1,234 inserts with mapped labels and never
   the real INBOX/SENT; `internalDateSource=dateHeader` sent; raw bytes identical
   to source.
6. Archive: 429 with `Retry-After` mid-run → pauses, resumes next tick, no
   duplicates.
7. Archive: `SIGKILL` mid-page → restart → resumes; `offboardingArchived` prevents
   duplicates.
8. Two cases with the same archive account → archived one at a time.
9. Transfer: request body exact; polling moves the step to done/failed.
10. Groups: successor added as owner only where the user was the sole owner;
    memberships removed unless `keepMemberships`.
11. Suspend is disabled while archive is running.
12. Close: refuses without matching `confirmEmail`; runs when due; aborts if a
    prerequisite isn't done; alias added to successor or group; alias failure
    retried and logged.
13. Every `/gws/offboarding/*` route returns 403 for a `user`-role account.
14. Collections not readable via `/api/collections/.../records` with an app token.
15. Missing scope → step fails with the exact scope string.

---

## VERIFY against a real test domain

- **VERIFY-O1** Can the service account still impersonate a **suspended** user
  for Gmail `messages.list`/`get` and Drive `files.list`? (Determines whether
  suspension must strictly come last; the spec assumes it must.)
- **VERIFY-O2** Does creating a forwarding address to an **internal** address via
  the Gmail API need verification, or is it accepted immediately?
- **VERIFY-O3** `messages.insert` via `uploadType=multipart` with `labelIds` in the
  JSON part applies the labels, and the size limit for insert (the import page
  documents 150 MB).
- **VERIFY-O4** Which scope `users.getProfile` needs (`gmail.readonly` is certain;
  check whether `gmail.metadata` suffices for Phase 1, before `gmail.readonly` is
  added).
- **VERIFY-O5** How soon after `users.delete` the address can be added as an
  alias to another user or a group.
- **VERIFY-O6** `tokens.list` returns apps the user authorised via "Sign in with
  Google" (SSO-only, no data scopes) or only apps with data access; note which in
  the UI text.
- **VERIFY-O7** Data Transfer application names returned by `applications.list`
  in the test domain (match on id after first lookup, not on name).

Write the answers into this file, as was done for the Drive exposure plan.

**Answered on a real Workspace domain (test deployment, 2026-12-01):**

- **VERIFY-O5:** after `users.delete`, Google refused the address as an alias on
  the successor; a real case sat in the old daily retry. That is why the address
  is now moved *before* deletion ("Move the address", above). Superseded.
- **Move the address** (rename → remove the old address from the renamed account →
  add it to the successor) completed on a real account.
- **Recovery** of that stuck case completed: `users/{id}/undelete`, re-suspend,
  rename of the restored **suspended** account, alias moved to the successor, then
  deleted again. So a suspended account can be renamed and can give up its old
  address.
- Not measured: how long Google took to attach the old address to the renamed
  account, or to accept it on the successor (the step waits and retries; no
  timing was recorded).

VERIFY-O1 to O4, O6 and O7 are still open.

---

## As built: Phase 1

- Migration `1795987710_add_offboarding.js` (all three collections plus
  `users.offboardingSettings`); `lib/offboarding.js`, `hooks/offboarding.pb.js`,
  `frontend/js/offboarding.js`; test `scripts/test/test_offboarding.py`.
- **Preview is the default** on `/gws/offboarding/step`: only an explicit `dryRun: false`
  changes anything. The inventory is read-only and always runs. Previews are logged (marked
  as previews) but do not fire the webhook; real runs do.
- Order rules are enforced on the server: cut access needs the inventory and the "I've
  reviewed the connected apps" tick; suspend needs the mail archive and the transfer to be
  done or **explicitly skipped**; a finished or cancelled case accepts nothing more.
- Step 3 (handover) mirrors the existing vacation, forwarding and delegation calls (same
  URLs and scopes, one Google call each) instead of refactoring those live routes.
- A failure on one item (one app, one group) is recorded and the rest carry on; the step
  shows "Needs attention" and can be re-run. A group is never left ownerless: if making
  the successor owner fails, the leaver stays in that group.
- The reset password is generated in the server, sent to Google and dropped; it is not in
  any response, the case, the log or the webhook (the test greps all of them).
- A missing scope fails that step (or that inventory item) naming the exact scope.
- The worker only polls running transfers so far.
- Super admins, the account this app signs in as, an unknown user, a suspended successor and
  a second open case for the same person are all refused when the case is opened.
- New scopes: `admin.directory.user.security`, `admin.datatransfer`,
  `admin.directory.group.member`, plus an optional `gmail.metadata` for the message count
  (not in the original plan; the inventory omits the count without it).
- **Not built yet:** Phase 2 (mail archive; its step shows "not available, skip") and
  Phase 3 (scheduled close). "Shared Drives where this person is the only organizer" is not
  in the inventory: the Drive exposure data does not record organizers.
- **VERIFY-O1 to O7 are all still open** (they need a real test domain). O6 and O7 matter
  first: whether `tokens.list` includes SSO-only apps, and the transfer application names.

---

## As built: Phases 2 and 3

**Phase 2: mail archive**
- Go sidecar `POST /gmail/copy` (`sidecar/copy.go`), loopback-only (it now refuses any
  non-loopback `SIGNER_ADDR`). It reads the message with `format=raw`, inserts the exact
  bytes with `messages.insert` (`uploadType=multipart`, `internalDateSource=dateHeader`),
  honours `GWS_API_BASE`, and returns Google's status, reason and `Retry-After` unchanged.
  Build and test it with Go 1.22 like the Dockerfile does.
- **Deviation:** the request carries a `labelMap` (source label id to archive label id)
  instead of a ready `labelIds` list, because a message's labels are only known after it
  is read. The special key `"*"` is applied to every message (the parent label). Unmapped
  labels (categories, the archive's own INBOX/SENT/DRAFT) are dropped.
- Labels: `Offboarded/<email> (YYYY-MM)` plus a sublabel per source label; Inbox, Sent,
  Drafts (and Spam, Trash when enabled) become sublabels; UNREAD and STARRED are kept.
  Spam and Trash are excluded unless `options.archive.includeSpamTrash`.
- Cursor: `pageToken` + `pageIdx` on the case, saved after every list page and every 50
  messages; `offboardingArchived` holds one row per copied message and is checked per page.
  After a hard kill the worker resumes after the 4 minute tick lock. At most the one
  message in flight at the kill can be copied twice (the insert and the dedupe row cannot be
  atomic across Google and the database); the test allows for exactly that.
- A rate limit (429, or 403 with a rate reason) pauses the case for at least 30 s instead of
  failing it. Three consecutive ticks with no progress fail the step. Only one case per
  archive account is worked at a time (the older one first).
- New scopes: `gmail.readonly`, `gmail.insert`, `gmail.labels`. A missing one fails the step
  naming all three.
- Re-running a failed archive keeps what was copied and retries the rest.

**Move the address (added 2026-12-01, replaces "delete, then add the alias")**

Deleting first does not work: Google holds a deleted user's address for 20 days (so the
user can be restored) and alias changes take up to 24 hours, so mail to it bounced for
days while the old close step retried once a day. The address now moves **before**
anything is deleted, as step 3 (after cut access, before handover):

1. Rename the account `jane@` → `<prefix>jane@`. The prefix is typed by the admin on the
   step (default `former-`; the last one used becomes the default, also settable via
   `POST /gws/offboarding/settings {renamePrefix}`). Google keeps `jane@` on the renamed
   account as an alias, so no mail is lost while this runs.
2. Remove `jane@` from the renamed account (waits up to 3 minutes for Google to attach it;
   if it never appears there is nothing to remove).
3. Add `jane@` as an alias on the successor or a group (`options.move.target`).

Each phase checks the current state first, so it is safe to repeat. The route runs it
inline; the worker finishes whatever is left. Transient errors are retried every minute
for 30 minutes, then every 15 minutes, and given up after 24 hours (Google's stated
propagation time). Permanent errors (renamed address already taken, bad prefix, unknown
target) fail at once. After the rename every call uses the Directory id or the new
address (`currentEmail` on the case); `userEmail` stays the original address. Suspend
requires this step done or skipped. Once moved, the handover step skips auto-reply and
forwarding (mail no longer reaches the old mailbox) and only sets delegation.

Cases deleted under the old flow (close step `running` with `aliasPending`) are recovered
with `POST /gws/offboarding/recover-address {id, prefix}`: undelete (within 20 days),
keep suspended, move the address, then delete again (deletion was already confirmed). A
legacy `closeAction: "delete_and_alias"` still scheduled is carried out by moving the
address first, then deleting. Tests: `test_offboarding_move.py`.

**Phase 3: close**
- `POST /gws/offboarding/schedule-close` needs the account suspended and the leaver's
  address typed exactly (case-insensitive); `cancel-close` returns the case to `done`.
  Re-scheduling replaces the date. The alias target may be a user or a group (looked up).
- When due, the worker re-checks that the archive and transfer are done or skipped and the
  account is suspended; if not it aborts, logs why and puts the case back in progress. It
  then deletes the user by its Directory id. `closeAction` is now just `delete`
  (`delete_only` is accepted as the old name). *Superseded:* the original
  `delete_and_alias` retried the alias daily for 7 days after deletion; see "Move the
  address" above.
- A group as the address target needs the extra scope `admin.directory.group`.
- Deletion permanently deletes the data in Google, including anything held in Vault; the
  dialog says so in those words.
- Archived-message dedupe rows of cases finished longer than the retention setting are purged.
- Tests: `test_offboarding_archive.py`, `test_offboarding_close.py`.

---

## Acceptance criteria

Phase 1 is done when, on a test domain, an admin can create a case, see an
inventory that flags a connected app with Gmail access and a group where the user
is the sole owner, cut access (and see the app revoked and sessions ended), set up
handover, transfer Drive and Calendar to the successor, fix group ownership, and
suspend, with every action in the log and the webhook, and the helpdesk role
locked out.

Phase 2 is done when a mailbox of ≥ 5,000 messages is archived completely, with
labels and read state, surviving a restart and a rate limit without duplicates.

Phase 3 is done when a scheduled close deletes the user on the date, adds the
alias, and can be cancelled before then.

---

## Repo rules

- Branch `feature/offboarding`; never push to `main` directly.
- Commit messages follow `DEVELOPMENT.md`.
- **No AI attribution in commits or PRs**: no `Co-Authored-By` trailers for an AI
  and no "Generated with" footers.
- Never commit `data/`, `.env`, service-account keys, or test mailbox content.
