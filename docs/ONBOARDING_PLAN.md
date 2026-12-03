# Onboarding — Templates, Scheduled Creation and Activation

**Branch:** `feature/onboarding` (from `dev`; PR into `dev`)
**Status:** built (see "As built"); VERIFY-N1 to N6 still need a real test domain
**Scope:** prepare a new hire inside the app, then create and activate their Google
Workspace account at the date and hour the organisation's own procedure says, set up
from a role/department template: OU, address, aliases, groups, Shared Drives,
calendars, signature, send-as, welcome message.

Read `DEVELOPMENT.md` first (every PocketBase gotcha applies) and read the offboarding
code before writing anything: this feature deliberately reuses its patterns
(`lib/offboarding.js`, `hooks/offboarding.pb.js`, `frontend/js/offboarding.js`). New
code goes in `lib/onboarding.js`, `hooks/onboarding.pb.js`, `frontend/js/onboarding.js`
and a new section in `frontend/components/dashboard-sections.html`.

---

## Why this exists

The Admin console creates a user by hand, then everything else (groups, Shared Drives,
signature, send-as, calendars) is a separate manual task per person. There are no role
templates and no way to schedule creation. Organisations also differ on *when* an
account should exist: some create it the day before, some on the morning of the first
day, some only when IT says go. That has to be a setting, not built in.

---

## Key decisions (from the product owner)

- **A hire lives in the app until it is time.** Nothing is created in Google while the
  case is pending. **Do not create the account early and suspend it.**
- **Two moments per hire, each chosen per organisation and per hire:**
  - **Create** — the Google account is created and set up from the template.
  - **Activate** — the person gets a usable one-time password and the welcome message.
  Each is either a **date + hour** (scheduled) or **manual** (an admin clicks it).
  `activateAt` may equal `createAt` ("create and activate at 08:00 on day one") or be
  later ("create the evening before, activate at 08:00").
- **Org defaults, per-hire override.** Settings hold the default rule for each moment
  (for example "create 1 day before the start date at 17:00", "activate on the start
  date at 08:00", or "manual"); the hire form pre-fills from it and the admin can change
  it for that person.

Between create and activate the account exists with a random password nobody knows, so
it cannot be signed in to. That window also gives Google time to provision the mailbox,
so mailbox-dependent steps (signature, send-as, calendars) are usually done before the
person ever signs in.

---

## Non-goals (v1)

- No licence management (Licensing API). Organisations normally auto-assign; if the
  mailbox never becomes ready, the case says so (VERIFY-N1).
- No devices, Chrome or mobile management, no 2SV enforcement (that's an Admin console
  policy), no HR-system connectors beyond the generic API below.
- No AI, nothing reads mail or files.
- **Movers** (department/role change = apply the difference between two templates) are
  a later phase; design data structures so a template can be diffed, but don't build it.
- **Super admin creation is refused.** Admin roles are assigned in the Admin console.

---

## Data model (migrations in `backend/`)

Next timestamp after the newest file in `backend/` (currently
`1795987711_offboarding_current_email.js`). **All collections: every API rule `null`**
(superuser only); reachable only through the admin-guarded routes below. Follow
`1795987710_add_offboarding.js`.

### `onboardingTemplates`

| Field | Type | Notes |
|---|---|---|
| `name`, `description` | text | |
| `active` | bool | inactive templates can't be picked for new hires |
| `orgUnitPath` | text | e.g. `/Sales` |
| `domain` | text | which of the org's domains the address uses |
| `addressPattern` | text | see "Addresses"; default `{first}.{last}` |
| `aliases` | json | patterns, e.g. `["{first}"]` → `ana@` as an extra alias (skipped if taken) |
| `groups` | json | `[{email, role: "MEMBER"\|"MANAGER"}]` |
| `sharedDrives` | json | `[{driveId, name, role: "reader"\|"commenter"\|"writer"\|"fileOrganizer"\|"organizer"}]` |
| `calendars` | json | calendar ids to add to the person's calendar list |
| `signatureTemplateId` | text | an existing `signatureTemplates` record, optional |
| `sendAs` | json | `[{address, kind: "alias"\|"group", displayName, makeDefault}]` |
| `welcome` | json | see "Activation" |
| `updatedBy` | text | |

### `onboardingCases`

| Field | Type | Notes |
|---|---|---|
| `firstName`, `lastName` | text | required |
| `personalEmail` | text | where the welcome goes when `deliverTo = personal` |
| `managerEmail` | text | internal user; validated |
| `title`, `department`, `phone` | text | written to the Directory profile |
| `startDate` | text | `YYYY-MM-DD`, informational and used by the default rules |
| `templateId` | text | |
| `plan` | json | **snapshot** of the template at case creation, plus per-hire overrides. Later template edits do NOT change existing cases; a "Refresh from template" action does, only while `status = pending` |
| `email` | text | resolved primary address (see "Addresses"); editable while pending |
| `userId` | text | Directory id once created |
| `status` | text | `pending` · `creating` · `created` · `activating` · `active` · `failed` · `cancelled` |
| `createMode`, `activateMode` | text | `scheduled` · `manual` |
| `createAt`, `activateAt` | date | absolute UTC instants (see "Time") |
| `steps` | json | same shape as offboarding: `{create, aliases, groups, drives, calendars, signature, sendas, activate}` each `{status, startedAt, finishedAt, result, error, attempts, nextAt}` |
| `source` | text | `ui` · `csv` · `api` |
| `externalRef` | text | caller's id for API/CSV; unique when present (idempotency) |
| `createdBy` | text | |
| `lockedAt`, `stallCount`, `lastError` | | worker lock, as in offboarding |

### `onboardingLog`

Same as `offboardingLog` (`caseId, step, action, dryRun, details, actor, at`). Every real
action also calls `h.auditLog(...)`; add labels to the `labels` map in
`lib/helpers.js` (`onboarding.create` → "Onboarding: Account Created", etc.).

### `onboardingApiTokens`

`name`, `tokenHash` (sha256 via `$security.sha256`), `createdBy`, `lastUsedAt`,
`revoked` (bool). The plain token is shown once at creation and never stored.

### Settings

`users.onboardingSettings` (json, on the same config record as the other settings):

```json
{
  "tzOffsetMinutes": -360,
  "createDefault":   { "mode": "scheduled", "daysBeforeStart": 1, "time": "17:00" },
  "activateDefault": { "mode": "scheduled", "daysBeforeStart": 0, "time": "08:00" },
  "senderEmail": "it@example.com",
  "mailboxWaitHours": 24
}
```

`mode` may be `"manual"`. Time zone: the app has no named-time-zone support in
PocketBase's JS runtime, so use a fixed offset exactly like `bulkSchedules`
(`tzOffsetMinutes`, see `nextRunAfter`/`localParts` in `lib/helpers.js`). Note the DST
limitation in the settings UI, as the bulk schedules do.

---

## Addresses

- Tokens: `{first}`, `{last}`, `{f}` (first initial), `{l}`, plus literal `.`, `-`, `_`.
  Default pattern `{first}.{last}`.
- Normalise names: lowercase, **strip accents** (José Núñez → `jose.nunez`), drop
  characters Google doesn't allow (keep `a-z 0-9 . - _ '`), collapse repeated dots,
  no leading/trailing dot.
- Collision check uses the offboarding address lookup: **export `lookupAddress` from
  `lib/offboarding.js`** and call it (users by primary address or alias, then groups).
  Do not copy it.
- If taken, try in order: `{first}.{last}{n}` for n = 2..9, then fail with a message
  asking the admin to edit the address. The admin can always type the address by hand.
- Resolve at case creation (shown in the form, live), **and check again at create
  time** — the address may have been taken meanwhile; if so the create step fails
  with that reason and does not guess a new one.

---

## Time

- The hire form shows `createAt` and `activateAt` as local date + hour in the org's
  `tzOffsetMinutes`, pre-filled from the defaults and the start date; convert to UTC
  on save. Manual mode shows "when an admin clicks Create / Activate".
- Rules: `activateAt >= createAt`; both in the future when saved; editable until the
  moment they fire. Changing them is logged.
- Buttons on a case: **Create now** and **Activate now** (they override the schedule;
  confirmation required).

---

## The steps

Shown as a checklist like offboarding, each with Preview (dry run, no writes) and a log
entry. Steps after `create` are idempotent ("add if missing") and can be re-run.

All Directory calls impersonate `adminEmail` (as offboarding does with `ctx.admin`);
Gmail and Calendar calls impersonate the new user; Shared Drive membership is added as
the admin with `useDomainAdminAccess=true`. Reuse `Ctx` from `lib/offboarding.js` so
token caching, retries and the "missing scope" error with the exact scope string come
for free.

### 1. create (at `createAt`)
`POST https://admin.googleapis.com/admin/directory/v1/users`
```json
{ "primaryEmail": "<email>", "name": { "givenName": "...", "familyName": "..." },
  "password": "<random 32 chars, never stored or logged>", "changePasswordAtNextLogin": true,
  "orgUnitPath": "<plan.orgUnitPath>",
  "organizations": [{ "title": "...", "department": "...", "primary": true }],
  "relations": [{ "type": "manager", "value": "<managerEmail>" }],
  "recoveryEmail": "<personalEmail>",
  "phones": [{ "type": "work", "value": "..." }] }
```
Scope `admin.directory.user` (already used). 409 → fail "address taken" (no retry).
Store `userId`. Status `created`.

### 2. aliases — `POST .../users/{userId}/aliases {alias}` per resolved pattern; a taken alias is skipped and reported, not fatal.

### 3. groups — `POST .../groups/{groupKey}/members {email, role}`; 409 (already a member) is success. Scope `admin.directory.group.member` (added by offboarding).

### 4. drives — as admin: `POST https://www.googleapis.com/drive/v3/files/{driveId}/permissions?supportsAllDrives=true&useDomainAdminAccess=true&sendNotificationEmail=false` `{type:"user", role, emailAddress}`. Scope `drive` (`DRIVE_WRITE` in `lib/drive.js`). Existing permission → success.

### 5–7. Mailbox-dependent: calendars, signature, sendas
Google needs time to provision a new mailbox and calendar (minutes to hours). These
steps **wait and retry**: try right after create; on "not ready" errors (404, 400
`failedPrecondition`, "Mail service not enabled", 403 `domainPolicy` — see VERIFY-N2)
set `nextAt` 5 minutes later, keep trying up to `mailboxWaitHours` (default 24), then
fail with a clear message. Same retry bookkeeping as the offboarding "Move the
address" step (`attempts`, `nextAt`, give-up time).
- **calendars:** as the user, `POST https://www.googleapis.com/calendar/v3/users/me/calendarList {id}` per calendar. Scope `calendar` (already used). A calendar not shared with the person → reported, not fatal.
- **signature:** render the template exactly as the bulk worker does (the `{{name}}`, `{{firstName}}`, … replacements and empty-tag cleanup in `gws-bulk-worker`), resolve the send-as with `h.resolveSendAs`, then PATCH `settings/sendAs/{sendAsEmail}` with `{signature}`. **Copy the rendering into a small function in `lib/onboarding.js`; do not refactor the bulk worker in this PR.**
- **sendas:** reuse the `/gws/send-as` logic (`addAlias` / `addGroup`, `treatAsAlias: true`); if `makeDefault`, PATCH `isDefault: true`. Scopes `gmail.settings.basic`, `gmail.settings.sharing` (already used).

### 8. activate (at `activateAt`)
1. Requires `create` done. Mailbox steps not finished yet do **not** block activation;
   they keep retrying and the case shows them as pending.
2. Set a new one-time password: `PUT .../users/{userId}` `{password, changePasswordAtNextLogin: true}`.
3. Deliver it per `plan.welcome.deliverTo`:
   - `personal` — email to `personalEmail` (default)
   - `manager` — email to `managerEmail`
   - `show_once` — **manual activation only**: returned once in the route response
     and shown in a dialog; never stored, never in the log. Scheduled activation with
     `show_once` is refused when saving the case.
4. Optional `welcome.notifyManager`: a separate message to the manager without the
   password ("Ana's account ana.lopez@ is ready; she signs in on Monday").
5. Status `active`.

**Sending mail:** use the Gmail API as `senderEmail` (a real mailbox in the domain,
e.g. `it@`): `POST https://gmail.googleapis.com/gmail/v1/users/{senderEmail}/messages/send`
with a base64url RFC 822 message. New scope **`gmail.send`** — add it to
`GOOGLE-WORKSPACE.md` with "used only to send onboarding welcome messages from the
sender address in settings". Subject and body are template fields with placeholders
(`{{firstName}}`, `{{email}}`, `{{startDate}}`, `{{manager}}`, `{{password}}`); the
password placeholder is required in the delivery message and forbidden in the
manager notification. Plain text plus a simple HTML part; escape all inserted values.

**Never** write the password to `steps`, `result`, `onboardingLog`, the webhook, or
console output. A test must assert this (search the DB file and logs for it).

---

## Worker: `gws-onboarding-worker`

`cronAdd("gws-onboarding-worker", "* * * * *", ...)` in `hooks/onboarding.pb.js`,
with the offboarding worker's lock, `BUDGET_MS = 50000`, stall and fairness rules.
Each tick:
1. Cases `status = pending`, `createMode = scheduled`, `createAt <= now` → run
   create, then steps 2–7 (mailbox steps may end up waiting).
2. Cases with any mailbox step whose `nextAt <= now` → retry it.
3. Cases `status = created`, `activateMode = scheduled`, `activateAt <= now` → activate.
Everything resumes after a restart from what's on the case record.

---

## Routes (`hooks/onboarding.pb.js`)

Every route except the token API: `addCorsHeaders` → `authUser` → **`requireAdmin`** →
`getUserConfig` [→ `decryptSAKey`], copied from the offboarding routes.

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/gws/onboarding/templates` | list / create |
| POST | `/gws/onboarding/templates/update` · `/delete` | delete only if no pending case uses it (else deactivate) |
| POST | `/gws/onboarding/resolve-address` | `{firstName, lastName, templateId \| pattern, domain}` → `{email, taken, tried[]}` for the live form |
| GET/POST | `/gws/onboarding/cases` | list (filter by status) / create (validates everything below) |
| GET | `/gws/onboarding/case?id=` | case + steps + `locks` |
| POST | `/gws/onboarding/case/update` | identity/plan/times editable only while `pending`; times also while `created` (activateAt only) |
| POST | `/gws/onboarding/refresh-from-template` | pending only |
| POST | `/gws/onboarding/step` | `{id, step, dryRun}` — preview by default; `create` and `activate` real runs need `confirm: true` |
| POST | `/gws/onboarding/cancel` | pending: just cancels. Created: cancels and tells the admin the account exists (offer to start an offboarding case); never deletes automatically |
| GET | `/gws/onboarding/log?id=` | |
| GET/POST | `/gws/onboarding/settings` | defaults, tz offset, sender, wait hours |
| POST | `/gws/onboarding/import` | CSV rows as JSON `{rows[], dryRun}` → per-row validation report; real run creates pending cases (never Google calls) |
| GET/POST | `/gws/onboarding/api-tokens` · `/revoke` | admin manages tokens |
| POST | `/gws/onboarding/api/hires` | **token auth** (`Authorization: Bearer <token>`, compared by hash; no PocketBase session). Body = one hire (same fields as the form + `templateName`, `externalRef`). Creates a **pending** case only; same `externalRef` again → returns the existing case (idempotent). Rate-limit 60/min per token. Returns `{caseId, email, createAt, activateAt}` |

Validation on create (UI, CSV, API alike): names present; template active; manager is
an active internal user; personal email looks like an address and is **not** in the
org's domains; `deliverTo = personal` requires a personal email; address free; times
valid and consistent; no other open case with the same `externalRef` or the same
resolved address.

---

## Frontend

Admin-only sidebar item **Onboarding** with tabs:

1. **Hires** — list (name, address, template, start date, Create at, Activate at,
   status). **New hire** form: names (address preview updates live), personal email,
   manager (search `domainUsers`), title, department, start date, template (shows what
   it will set up), Create (date + hour, or manual), Activate (date + hour, or manual),
   delivery. **Import CSV**: upload → validation table → create.
2. **Case page** — the step checklist with Preview/Run (Create now / Activate now with
   confirmation), the countdown to the next scheduled moment, mailbox-step waiting
   status ("Google is still setting up the mailbox, retrying, attempt 3"), the log.
   `show_once` manual activation opens a dialog with the password and a copy button;
   closing it says it won't be shown again.
3. **Templates** — editor for every template field; groups/drives/calendars picked
   from lists (groups via the existing `/gws/groups`, Shared Drives via the Drive
   exposure data or a drives list); "Used by N pending hires".
4. **Settings** — default Create/Activate rules, time zone offset (with the DST note),
   sender mailbox, mailbox wait hours, API tokens (create shows the token once).

Desktop and mobile checks with the Playwright templates in `DEVELOPMENT.md`.

---

## Testing

Extend `scripts/test/mock_google.py` (keep everything it already does): `POST
/admin/directory/v1/users` (with 409 when the address is taken), member insert, Drive
`permissions` create on a drive id with `useDomainAdminAccess`, `calendarList` insert,
Gmail `sendAs` list/patch/create, `messages/send` (record the decoded message), and a
"mailbox not ready for N calls" switch for a new user. New
`scripts/test/test_onboarding.py`, same harness as `test_offboarding*.py`. Scenarios:

1. Address resolution: accents stripped, pattern tokens, collision → `{n}`, admin
   override, re-check at create time fails cleanly if taken meanwhile.
2. Pending case makes **no** Google call (mock log empty for it) until `createAt`.
3. Scheduled create fires within a worker tick of `createAt` (set it in the past in
   the DB, as the close tests do); manual mode never fires on its own.
4. Create sends exactly the documented body; OU, title, department, manager, recovery
   email correct.
5. Aliases/groups/drives added; already-present = success; one failure doesn't stop
   the rest.
6. Mailbox not ready for 3 attempts → waits (nextAt), then signature/send-as/calendars
   succeed; past `mailboxWaitHours` → failed with the message.
7. Activation: new password set with `changePasswordAtNextLogin`; welcome sent to the
   right recipient; manager notification has no password; `show_once` only manual;
   **the password appears nowhere** in `data.db`, the PocketBase log, the webhook
   capture or the mock log except the one send.
8. `activateAt` before `createAt` refused; times editable until they fire.
9. CSV import: dry run report (good row, bad manager, duplicate address, external
   personal email check); real run creates pending cases only.
10. Token API: no token 401, revoked 401, valid creates a pending case, same
    `externalRef` returns the same case, rate limit.
11. Template edit after case creation does not change the case; refresh does (pending only).
12. Every `/gws/onboarding/*` route (except the token API) is 403 for the helpdesk
    role and 401 anonymous; collections not readable via `/api/collections/...`.
13. Cancel pending vs. created behaves as specified; nothing is ever deleted.

Run the existing suites too (`test_offboarding*.py`, `test_drive_*.py`) — they must
still pass. PocketBase 0.40.4 (the Dockerfile's `PB_VERSION`).

---

## VERIFY on a real test domain (write answers into this file)

- **VERIFY-N1** With licence auto-assignment, how long until the new user's Gmail and
  Calendar answer API calls? What do they return before that (exact status/reason),
  and what if no licence is assigned?
- **VERIFY-N2** The exact "mailbox not ready" errors for sendAs PATCH, sendAs create
  and calendarList insert, so the retry classifier matches only those.
- **VERIFY-N3** `recoveryEmail` and the `relations` manager entry are accepted on
  insert in this edition.
- **VERIFY-N4** Send-as for a group address (`treatAsAlias: true`) needs no
  verification email when created through the API with delegation.
- **VERIFY-N5** `messages/send` as `senderEmail` with only `gmail.send` granted.
- **VERIFY-N6** Adding a Shared Drive member with `useDomainAdminAccess=true` as the
  admin, `sendNotificationEmail=false`.

---

## As built

- Files: `backend/1795987720_add_onboarding.js`, `lib/onboarding.js`, `hooks/onboarding.pb.js`,
  `frontend/js/onboarding.js`, `scripts/test/test_onboarding.py`. `lookupAddress` is exported from
  `lib/offboarding.js` and reused, not copied.
- **Preview is the default** on `/gws/onboarding/step`; a real `create` or `activate` also needs
  `confirm: true`. A pending hire makes no Google write; a manual hire never fires on its own.
- The worker does three things each tick (due creates, mailbox retries, due activations). A failed
  create or a failed scheduled activation is **not** retried automatically (a retry would send
  another password); the admin re-runs it.
- Mailbox steps (calendars, signature, send-as) wait and retry every 5 minutes up to
  `mailboxWaitHours`, then fail naming the licence as the first thing to check. "Not ready" is
  classified as: 404, 400 `failedPrecondition` / "Mail service not enabled", 403 `domainPolicy`, or a
  token that fails with `invalid_grant` for the new user (VERIFY-N2 must confirm the exact set).
- Template pickers: groups (existing `/gws/groups`), Shared Drives (`GET /gws/onboarding/drives`,
  drives.list as the admin, `drive.readonly`) and calendars (`GET /gws/onboarding/calendars`, the admin's
  own calendar list). Each falls back to a typed id when the list can't be loaded, and says why.
- `{first}` is the first given name; `{last}` is the family name with spaces removed
  (De La Cruz becomes delacruz). Accents are folded, characters Google rejects are dropped.
- The password: generated, sent to Google, and either mailed or returned once. A test greps the database,
  its WAL, the PocketBase log, the webhook capture and the case/log JSON for it.
- New scope: `gmail.send` (welcome message only). Everything else onboarding uses was already granted by
  Drive exposure and offboarding.
- Test harness: PocketBase now runs with `--automigrate=false`, and the harness creates the `domainUsers`
  collection itself when it is missing (a real install gets it from the first Users sync).
- **Not done / open:** movers (template diff) are a later phase; VERIFY-N1 to N6 need a real domain.

---

## Acceptance criteria

- An admin builds a template, enters a hire with Create = tomorrow 17:00 and Activate
  = start date 08:00, and nothing happens in Google until 17:00; then the account and
  everything in the template exist; at 08:00 on the start date the person receives the
  welcome with a one-time password that must be changed at first sign-in.
- The same with both moments on manual, and with "Create now + Activate now".
- A CSV of 20 hires imports as pending cases with a clear per-row report.
- An HR system can submit a hire through the token API without a user session.
- The password is never stored or logged; the helpdesk role sees nothing.
- All VERIFY items answered.

---

## Repo rules

- Branch `feature/onboarding` from `dev`; PR into `dev`. Never push to `main`.
- Commit messages follow `DEVELOPMENT.md`. **No AI attribution** (no `Co-Authored-By`
  for an AI, no "Generated with" footers).
- Run PocketBase locally with `--automigrate=false` so it doesn't write stray
  migration files; never commit `data/`, `.env`, keys, or generated migrations you
  didn't write on purpose.
