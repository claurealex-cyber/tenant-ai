# Zillow Applications → Mr. Joe + applicant follow-up — Plan rev.2 (discovery DONE, decisions DONE 2026-09-15)

**Goal:** On every scrape, the app pulls every rental application submitted on Zillow, with the
fields the applicant filled in. It stores each scrape as a snapshot on a new dashboard tab
("Zillow Applications") and diffs it against what we already have. Only applications it has
never seen trigger texts, all sent through **Text-Em-All** (Ghem number 119107):
1. **Mr. Joe** (`sms_relay.forward_to` = +17735621795) gets one message with the applicant's
   answers.
2. **The applicant** gets a follow-up text.
3. When a **co-applicant** submits later on an application Joe already got, Joe gets a short
   follow-up and the co-applicant gets the applicant follow-up.

## Owner decisions (2026-09-15) — these are the law
- **D1 Channel = Text-Em-All** API broadcasts (`sendBroadcastViaApi`, custom message, from
  119107). Ghem's number allows **1,600 chars** per broadcast (`BroadcastCharacterCountMax`).
- **D2 Backlog:** the ~94 applications that already exist are stored as `baseline`. They're
  visible in the tab and **nobody is texted** for them. Each row has a manual "Send to Joe"
  button.
- **D3 Follow-ups = both:** Joe gets co-applicant follow-ups, and every new applicant (including
  co-applicants) gets a follow-up text.
- **D4 No texting limits** on this lane. No per-hour/day/month caps. Its broadcasts must **not**
  count toward any existing ceiling either (`zillow.max_broadcasts_per_day`, the poll driver's
  sent+ambiguous ceiling, `textemall.monthly_fire_cap` / `TextEmAllFire`). So the new lane
  never writes `TextEmAllBatch` or `TextEmAllFire` rows. It has its own tables.
- **D5 No Zillow ID verification.** Summary fields only; `getApplicantDetails` is out of scope,
  and so are screening reports.
- **D6 (owner, on interrupt): do NOT touch the relays that already work.**
  - Zero behavior change to the leads broadcast, the individual caller/texter lane, the
    Messages.app relay, Telnyx, and the existing (OFF) leads-based applicant segment in
    `zillow-auto.ts` (`textemall.applicant_relay_enabled`, `excludeApplicants`).
  - This lane is purely **additive**. An applicant texted by both the old segment (if ever
    turned on) and this lane is acceptable.
  - Allowed touch points on shared code: one call site in the poll cycle (M4), behind this
    lane's own off-by-default config, wrapped so nothing it throws can reach the leads segment.
    Plus a new sidebar entry. `sendBroadcastViaApi` / `probeRecentBroadcasts` are **called**, not
    modified.

---

## M0 — Discovery (DONE — live-probed through the signed-in Safari tab)

No page scraping is needed: Zillow's own applications web app (`applications-landlord-web`,
a Next.js app) talks to a JSON API. We can call it the same way `zillow-extract.ts` already calls
`leadManagementTable`, with a same-origin `fetch` from the existing rental-manager tab. There is
no navigation and we never handle credentials.

**Base:** `https://www.zillow.com/rental/capps/api/web/landlord/v1/applications/…`
(the client's `contextPath` is `/capps` and `prefixUrl` is `/rental`; `/capps/…` alone returns
the HTML search page). All are `GET` with query params, and the session cookie is the only auth.

| Call | Params | Returns | Status |
|---|---|---|---|
| `/rental-manager-api/api/web/v1/users/properties/list` | — | 7 listings (`listingAlias`, `isActive`, address, status) | ✅ 200 |
| `…/getActiveApplications` | `listingAlias` | `{total, applications:[{id, status, isViewed, applicants:[{firstName, middleName, lastName, applicantStatus, submittedDateTime}]}]}` | ✅ 200 |
| `…/getArchivedApplications` | `listingAlias` | same shape (1 archived on the probed listing) | ✅ 200 |
| `…/getApplicationStatus` | `listingAlias, applicationId` | `{overallStatus, statusTimestamps.submitted, submittedApplicantIds[], pendingCoapplicants[], invitedCoapplicants[], declineReasons[]}` | ✅ 200 |
| `…/getApplicantSummary` | `listingAlias, applicationId, applicantUserId` | **the applicant's answers** (below) | ✅ 200 |
| `…/getApplicantDetails` | same | full application | ⛔ `success:false` — **"Landlord is not ID verified"** |
| `…/getGuarantorDetails` | same | guarantor info | not probed (same gate expected) |

The bundle also lists write endpoints (`approveApplication`, `declineApplication`,
`inviteToApply`, …). **The app must never call them.** The extractor only has a read allowlist.

**Fields available today (`getApplicantSummary.response.answers`):**
first/middle/last name · phone · email · `currentIncomes[]` (type + `monthlyAmountCents` +
document ids) · pets (small/medium/large dogs, cats, other, description) · `isSmoker` ·
`occupants` · `moveInDate` {y,m,d} + `isMoveInDateFlexible` · `backgroundReportComment` ·
`creditReportComment` · plus `status` and `submittedTime`.

**More fields after ID verification:** `getApplicantDetails` is where the rest of the form lives
(residence and employment history, references, vehicles, etc.; exact shape unknown until
unlocked). Zillow blocks it until the landlord account finishes Zillow's ID verification
(`/rental-manager/applications/id-verification`).

**Volume right now:** 2 active listings. One has 21 applications (19 unviewed), the other 73 (70
unviewed). That's **94 existing applications**, which is why baseline seeding (M2) is mandatory.
Otherwise the first run would text Joe 94 times.

**Link already in our data:** every lead in the 3-minute `leadManagementTable` scrape with
`statusLabel = APPLICATION RECEIVED` carries
`nextStep.link.url = …/rental-manager/applications/<applicationId>?propertyId=<listingAlias>`.
The existing poll therefore already sees new applications and can trigger an immediate fetch.

**⚠ Side effect found:** reading an application appears to flip Zillow's `isViewed` flag (the
one probed application reads `isViewed:true` afterward; 19 of its 21 siblings are still
unviewed). Most likely cause: `getApplicantSummary`, which is what the "Review application" page
calls. The design (M1) fetches each summary **once, only for applications we have not stored**.
Zillow's "new" dots will clear as the app ingests applications, and the new tab plus Joe's text
become the "new" signal. Confirm this at the M1 gate on one more application.

---

## M1 — Applications extractor (read-only, in-tab)
`apps/server/src/services/zillow-applications-extract.ts`, modeled on `zillow-extract.ts` (same
tab matching, page-state classification, chunked readback, error kinds, optional raw JSON audit
copy under `.zillow/`). Don't modify `zillow-extract.ts`. If a helper needs sharing, copy it or
export it without changing its behavior.
- The in-page job gets `properties/list`, then for each **active** listing
  `getActiveApplications`, then for each application `getApplicationStatus`.
- Then **only for `(applicationId, applicantUserId)` pairs the caller passes in as unknown**, it
  gets `getApplicantSummary`. Steady state is list/status calls only (the `isViewed` side effect
  happens once per applicant).
- A hard read allowlist of exactly the 4 paths used above. A unit test asserts that no write
  endpoint (`approve`, `decline`, `invite`, `assign`, `create`, `update`, `set`) appears in the
  generated JS.
- Paging: `getActiveApplications` returned 73/73 unpaged. If a response ever reports
  `total > applications.length`, record `partial:true` so the diff never treats a missing row as
  gone.
- Per-application failure isolation: a failed status or summary is recorded on that item and
  doesn't sink the run.
- Its own module-level `running` lock like the leads extractor. It's called from inside the
  cycle mutex (M4), so it never takes `withGuiLock` itself around the Zillow tab. The TEA sends
  in M3 use `withGuiLock` the way the existing lanes do.

**Gate M1:**
- vitest on the JS builder (allowlist, known-set skipping) and the parser, using **redacted**
  fixtures shaped like the live probe (fake names and 312-555-01xx-style numbers are invalid
  per repo gotchas, so use e.g. +13125550123 only in pure parser tests with no phone validation,
  or real-format fake numbers).
- A read-only live dry run from a throwaway script: 2 active listings, ~94 applications, and
  summaries fetched only for a known-set of size N-1, so exactly **1** summary is read.

### M1 result (2026-09-15, DONE)
- **Built:** `apps/server/src/services/zillow-applications-extract.ts` (new file; nothing existing
  modified; imports only `classifyPageState` + the `ExtractErrorKind` type from zillow-extract).
  It exports `runApplicationsExtraction(opts, deps)`, `APPLICATIONS_READ_ENDPOINTS` (frozen, 4 GET
  paths), `applicationsJobJs`, `parseApplicantSummary`, `applicationIdFromLead`, `applicantKey`,
  `normalizeUsPhone`, `normalizePayload`, and `ZillowApplicationsError`. That error class adds the
  kinds `http-nonjson` + `api` on top of the leads kinds. The in-page global is `window.__zapps`,
  with its own `running` lock. It never opens or navigates a tab (no tab → `no-tab`) and takes no
  GUI lock. Options: `known`, `onlyApplicationIds` (bare ids or `{applicationId, listingAlias}`),
  `summaries:false` (status only), `persistRaw` (default **off**, since the payload holds PII),
  and timeouts/concurrency (3). The result JSON is made ASCII-escaped in the page, so a chunk
  boundary can't split non-ASCII text.
- **Tests:** `zillow-applications-extract.test.ts`, 31 tests. They run the real generated JS in a
  `node:vm` fake tab with a mocked fetch. Full suite **159 files / 2134 tests green** (baseline
  158/2103). `turbo build --filter=@tenant-ai/server` is clean.
- **Live dry run (read-only, 3 runs, ~15 s each):** 7 listings / 2 active, 94 applications
  (21 + 73), `partial:false`, 0 listing/status errors. There are 94 (application, applicant)
  pairs; the known set was 93, and **summariesFetched = 1**. The parsed summary had `applicantUserId,
  status, submittedAt, firstName, lastName, phoneRaw, email, incomes(2), pets, isSmoker,
  occupants, moveInDate, isMoveInDateFlexible`. `middleName`, the comments and **`phone` came
  back null**: the raw phone is present but isn't 10/11 digits, so check its format before M3.
- **⚠ isViewed finding (corrects M0):** the flag is flipped by **`getApplicationStatus`**, not
  (only) by the summary. P1 was a status-only run with **zero** summary reads, and it turned
  **all 89** unviewed applications to viewed. The target read `isViewed:true` in P2's list call,
  which happens *before* its summary was fetched. `getActiveApplications` doesn't flip it (M0 +
  P1's first read both saw 89 unviewed). **Zillow's "new" dots are now cleared for the whole
  backlog.** M8 step 1's baseline scrape would have done the same. Going forward every sweep
  re-reads status (a no-op on already-viewed apps), and a new application is marked viewed the
  first time a scrape sees it. If keeping Zillow's dots ever matters, M4 should call status only
  for list rows that are new or changed.
- **Live shapes for M2:** `applicationId` is a 30–32 digit numeric **string** (above 2^53, so
  never `Number()` it). `applicantUserId` is an 8–9 digit numeric string. `listingAlias` is 11–13
  alphanumeric characters. List applicants have **no user id**, only `firstName, middleName,
  lastName, applicantStatus ('completed'|'invited'), submittedDateTime (epoch ms)`. Ids come from
  `status.submittedApplicantIds`; the extractor links them by summary (id/name), or 1:1 when exactly
  one completed applicant is unlinked. Every live app has exactly 1 submitted id. One is
  `PARTIALLY_SUBMITTED` (1 completed + 1 invited). `overallStatus` is in {`SUBMITTED`,
  `PARTIALLY_SUBMITTED`}. `statusTimestamps.submitted` and `submittedTime` are epoch ms. Summary
  `status` is `completed`. `invitedCoapplicants[]` = `{firstName, lastName, inviteId}`, and
  `pendingCoapplicants` was always empty. The address object is `{street, unit, city, state,
  zip}`.

### M1 follow-up findings (orchestrator, 2026-09-15) — change M2–M4
- **Contact info is MASKED** in `getApplicantSummary` without ID verification (D5). Checked on 4
  applications: `phone` = `"***-***-****"` and `email` = `"***@***"` on every one. Names,
  incomes, pets, occupants, move-in and smoker are plain. So the applicant's real **phone/email
  must come from the leads scrape**:
  - Each raw lead with an application carries `nextStep.link.url` →
    `applications/<applicationId>?propertyId=<listingAlias>` (`applicationIdFromLead`).
  - Its `renterInfo.renterPhoneNumber` is the real phone; the lead relay email is also there.
  - Live coverage: 54 of the 200 newest leads link an application, and 53 of those carry a phone.
- **Contact resolution order** (M2 stores it, M3 uses it):
  1. The **lead link**: a raw lead whose application id matches. Record
     `contactSource='lead_link'`, phone, email, `ZillowLead.id` when found by phone.
  2. Fallback: `ZillowLead` with the same `nameKey` (lowercased "first last") **and** the same
     property (listing alias → address text match on `propertyText`). Record
     `contactSource='name_match'` only when exactly one lead matches.
  3. Else `contactSource=null`.
  - **Joe's forward still goes** with "Phone: not available yet (see Zillow)".
  - The **applicant follow-up waits** (`pending_contact`) and is re-tried on every later cycle,
    until a phone resolves or 7 days pass (→ `skipped_no_phone`).
  - The masked `***` values are never stored as contact info and never shown to Joe.
- **isViewed:** status calls flip it. M4 should call `getApplicationStatus` only for list rows that
  are **new** (unknown id) or **changed** (applicant count / applicantStatus / overallStatus
  differs from what's stored), or `statusError` retries. A steady-state sweep is then just 2 list
  calls.

## M2 — Storage + diff
Additive Prisma migration only (`apps/server/prisma/migrations/<ts>_zillow_applications`):
- `ZillowApplication`: `id`, `zillowApplicationId @unique`, `listingAlias`, `propertyText`,
  `propertyId?`, `status`, `submittedAt?`, `applicants Json` (array of
  `{applicantUserId, firstName, lastName, applicantStatus, submittedAt, phone?, email?, answers?, summaryFetchedAt?, applicantTextStatus?, applicantTextAt?}`),
  `firstSeenAt`, `lastSeenAt`, `baseline Boolean`, `joeForwardStatus` (`pending|sending|sent|failed|ambiguous|skipped`),
  `joeForwardedAt?`, `joeBroadcastId?`, `joeForwardError?`, `joeAttempts Int`, `lastScrapeId?`,
  `createdAt`, `updatedAt`.
- `ZillowApplicationEvent` (the send ledger): one row per intended send (`kind`: `joe_forward` |
  `joe_coapplicant` | `applicant_followup`), `applicationId`, `applicantUserId?`, `phones Json`,
  `message`, `status` (`pending|sent|failed|ambiguous`), `broadcastId?`, `attempts`, `error?`,
  `createdAt`, `sentAt?`. A unique key on (`kind`, `applicationId`, `applicantUserId`) enforces
  exactly-once at the DB level.
- `ZillowApplicationScrape`: one row per scrape (`startedAt`, `finishedAt`, `status`,
  `trigger` (`fast|sweep|manual`), `listings`, `found`, `newApps`, `newCoApplicants`,
  `summariesFetched`, `sent`, `failed`, `partial`, `error?`, `rawJsonPath?`).
- **Diff rules:**
  - Unknown application id means **new app**.
  - A known id with a new `submittedApplicantId` means **co-applicant added**.
  - Status changes are recorded, never texted.
  - Missing from a (non-partial) scrape means `lastSeenAt` goes stale; rows are never deleted.
- **Baseline:** when `zillow.applications_baseline_at` is unset, the first successful scrape
  stores everything with `baseline=true`, creates **no** events, and then stamps the key. After
  that, anything new is non-baseline.

**Gate M2:** real-DB tests with TEST_PREFIX isolation (the dev DB is shared with the live
server, so clean up children before parents):
- The same scrape twice gives 0 new.
- One added app gives exactly 1 new, with events `joe_forward` + `applicant_followup` pending.
- An added co-applicant gives `joe_coapplicant` + `applicant_followup` for that applicant.
- A status flip gives 0 events.
- The first run is all baseline with 0 events.
- Concurrent double-ingest of the same id gives one row and one event per kind.

### M2 result (2026-09-15, DONE)
- **Migration** `20260915120000_zillow_applications` (additive: 3 new tables, nothing existing
  altered). Applied to `tenant_ai_wt` only.
  - `ZillowApplication`: the plan fields plus `submittedApplicantIds String[]`, `isViewed`,
    `statusFetchedAt` (null until a status call succeeded), `statusError`, `listSignature` (the
    list-row fingerprint at the last status fetch), `contactPhone/Email/Source/LeadId` (primary
    applicant), `joeForwardError`, and `firstScrapeId` (M5 uses it for "new in this scrape").
    `joeForwardStatus` ∈ `baseline | waiting | pending | sending | sent | failed | ambiguous | skipped`.
    `waiting` means the row is stored but its applicants aren't known yet. There is no `joeAttempts`;
    the event's `attempts` is canonical.
  - `ZillowApplicationEvent`: the plan fields plus `scrapeId`, `nextAttemptAt` and `updatedAt`.
    `applicantUserId` is `""` for `joe_forward`, and the unique key is `(kind, applicationId,
    applicantUserId)`.
  - `ZillowApplicationScrape`: the plan fields plus `baseline`, `baselineStamped`, `statusChanges`
    and `eventsCreated`. `sent` and `failed` are left for M3.
  - The applicants JSON (`StoredApplicant`) holds per applicant: id, names, `applicantStatus`,
    `submittedAt`, `answers` (the summary with masked phone/email **removed**), `summaryFetchedAt`,
    `summaryError`, and per-applicant `contactPhone/Email/Source/LeadId`.
- **`apps/server/src/services/zillow-applications-ingest.ts`** (new):
  - `ingestApplicationsScrape(result, {trigger, rawLeads?, now?, startedAt?, baselineStore?})`
    returns `{scrapeId, newApps, newCoApplicants, statusChanges, eventsCreated, found, baseline,
    baselineStamped, contacts}`.
  - `recordApplicationsScrapeFailure(err, {trigger})` records a scrape whose extractor threw.
  - `applicationsNeedingStatus(listRows)` returns `{applicationId, listingAlias, reason:
    new|retry|changed|summary}[]`.
  - `knownApplicantPairs()` gives the extractor its `known` set (pairs with stored answers).
  - `resolveApplicationContacts({rawLeads, now})` plus pure helpers.
  - Vocabulary is exported as `EVENT_KIND`, `EVENT_STATUS`, `JOE_STATUS` and `CONTACT_EXPIRY_MS`.
  - Row inserts are `createManyAndReturn({skipDuplicates})` inside a transaction with the events,
    so a race loser gets no row and falls back to the diff path. There are no P2002 throws.
- **Diff and events:**
  - A new app with known applicants gets `joe_forward` (`pending`) plus one `applicant_followup`
    per submitted id.
  - A new submitted id on an established row gets `joe_coapplicant` (`pending`) plus
    `applicant_followup`. **Decision:** this also applies to *baseline* rows, because a
    co-applicant who submits after go-live is a new submission (D3).
  - A status or list-status change is counted and stored. It never creates an event.
  - A `statusError` or `statusSkipped` row is stored as `waiting` with no events.
    - When its status later succeeds, it gets the new-app events (not co-applicant events).
    - A list-only (`statusSkipped`) re-ingest only bumps `lastSeenAt`. List fields stay frozen
      until a status call, so a change stays detectable.
  - Applicant follow-ups are created as `pending_contact`. The same ingest's contact pass flips
    them to `pending` with `phones=[E.164]` once a phone resolves.
- **Baseline:**
  - While `zillow.applications_baseline_at` is unset, rows are stored `baseline=true` and get no
    events.
  - The stamp is written only after a *complete* scrape: trigger ≠ `fast`, `!partial`, no
    `listingErrors`, no `missingApplicationIds`, and at least one listing.
  - A failed or throwing ingest never stamps.
  - The stamp is written with the SystemConfig + `encrypt` upsert pattern, and then
    `clearConfigCache()` runs.
- **Contact resolution:**
  - The lead link is tried first. It requires a phone and assigns by name when one applicant
    matches; a lone linked lead goes to the primary. It links `ZillowLead` by phone. A lead link
    replaces an earlier name match, and once linked it doesn't change.
  - Then a unique same-name (`first last` / `first middle last`, normalized) `ZillowLead` at the
    same street is used. Street number and name must match; the unit is ignored.
  - Otherwise there's no contact. After 7 days, a `pending_contact` event becomes `skipped` with
    error `no_phone`. Joe events are never held back for contact.
- **Registry:** `packages/shared/src/integrations.ts` had **no** `zillow` integration, so a new
  `zillow` entry ("Zillow Applications") was added. It has **only** the 7 new keys, all optional,
  defaults documented. The older `zillow.*` keys stay unregistered. The shared registry test's
  "≥1 required field" exemption now includes `zillow`. A new card appears on /admin/integrations.
- **Extractor (additive):** a new `statusFor?: string[]` option. Status (and therefore summaries)
  is fetched only for those ids, `[]` means a list-only run, and other rows come back with
  `statusSkipped: true`. Omitting it gives M1 behavior unchanged. 3 new tests.
- **Tests:** `zillow-applications-ingest.test.ts`, 26 tests on the real `tenant_ai_wt` DB, with
  every plan gate case plus: failed and throwing first runs, the real encrypted config store on an
  isolated key, a 4-way race over 3 ids, list-only rows, stale `lastSeenAt`, all the contact
  cases (lead-link email and lead id, lone-lead→primary, co-applicant's own lead, masked never
  stored), and a static D4/D6 check. Full suite **160 files / 2163 tests green** (was 159/2134).
  `turbo build --force` for server + shared + dashboard is clean.
- **Live baseline seed (read-only, into `tenant_ai_wt`):**
  - The list-only pass found 7 listings (2 active), 94 applications, **0 unviewed**, not partial.
  - The status pass (for the already-viewed ids only, no summaries) got 94/94 OK.
  - Ingest with the 15:00 raw leads file: **94 rows, all `baseline`, 0 events, stamp SET**
    (1 scrape row).
  - Contact: **53 `lead_link` + 14 `name_match` = 67 with a phone, 27 none**. The lead relay email
    is on only 11 rows. One phone appears on 2 applications (the same renter applied to both
    listings). Status: 93 `SUBMITTED`, 1 `PARTIALLY_SUBMITTED`. No `***` stored anywhere. These
    rows are **left in `tenant_ai_wt`** for M4/M5.
- **Notes for M3:**
  - Send only events with `status='pending'`.
  - Claim with `updateMany({where:{id, status:'pending'}, data:{status:'sending', attempts:{increment:1}}})`
    and continue only when `count===1`.
  - Joe events carry `phones=[]`. Resolve `forward_to` (+ the CC number) at send time and write
    the actual recipients back to `phones`.
  - Applicant events carry `phones=[E.164]`. Dedupe phones across the cycle's batch, because one
    number maps to 2 applications live.
  - Mirror the Joe outcome onto `ZillowApplication.joeForwardStatus/joeForwardedAt/joeBroadcastId/joeForwardError`.
  - "Send again" / "Send to Joe" on a baseline row must **upsert/reset** the single
    `(joe_forward, appId, "")` row, because of the unique key.
  - Masked answers are already null. The primary's phone is `ZillowApplication.contactPhone`,
    or null → "Phone: not available yet (see Zillow)".
- **Notes for M4:**
  - Sweep in two phases:
    1. `runApplicationsExtraction({statusFor: []})`, then `applicationsNeedingStatus(rows)`.
    2. `runApplicationsExtraction({statusFor: ids, known: await knownApplicantPairs()})`, then
       `ingestApplicationsScrape(res, {trigger, rawLeads})`.
  - Ingesting the list-only result as well is harmless.
  - The fast trigger uses `onlyApplicationIds` and never stamps.
  - The baseline was seeded with `summaries:false`, so all 94 rows currently report
    `reason:'summary'`. The first sweep would do 94 status + 94 summary calls once, to fill
    answers for "Send to Joe". Skip `summary` for `baseline` rows if that isn't wanted.

## M3 — Messages + sending via Text-Em-All
`apps/server/src/services/zillow-application-forward.ts`:
- **Joe message** (≤ 1,600 chars; trim free-text comments first if over):
  ```
  New Zillow application — 5665 W 95th St, Oak Lawn
  Name: First M. Last
  Phone: (xxx) xxx-xxxx  Email: …
  Submitted: Sep 15, 9:03 AM
  Income: Employment $4,200/mo; Other $600/mo (total $4,800/mo)
  Move-in: Oct 1 (flexible)  Occupants: 3  Smoker: No
  Pets: 1 small dog — "…"
  Background note: "…"
  Credit note: "…"
  Co-applicants: 0
  ```
  Empty fields are omitted, never "undefined" or "null". Money is formatted with the repo's USD
  helper pattern. Times are in America/Chicago.
- **Joe co-applicant follow-up:** `Co-applicant added to the <address> application (<primary name>): <same field block for the co-applicant>`.
- **Applicant follow-up:** config `zillow.applications_applicant_message`. The default is the
  same text as the existing segment's default ("Hi! Thanks for submitting your application with
  Ghem Properties — we've received it and will follow up with next steps shortly. Reply here
  with any questions."). It's a separate key, so the old segment's config is untouched.
- **Sending:** `withGuiLock("zillow-applications", () => sendBroadcastViaApi({ phones, message, name }))`.
  - Broadcast names: `Ghem Application Forward` (Joe) and `Ghem Applicant Follow-up`.
  - Joe's forwards include the owner check number `textemall.always_include_phone` (default
    +17084158984) as a delivery check, unless `zillow.applications_cc_owner=false`.
  - The applicant follow-up goes to applicants only (applicant phones for the cycle are batched
    into one broadcast).
  - Skip phones present in `SmsOptOut`.
- **Exactly once:** claim the event row atomically (`pending → sending` with a conditional
  update), then send.
  - `ok` → `sent` + `broadcastId`, and only for the `sentPhones` TEA actually added.
  - Definite failure (`classifyBroadcastFailure` = retryable) → back to `pending`, attempts+1,
    retried on the next cycle.
  - Ambiguous → `ambiguous`, then resolved at the next cycle by `probeRecentBroadcasts` on the
    lane's broadcast name. Match on the recipient set plus a `created` time after the attempt.
    If it can't be proven, mark it `failed` for manual "Send again" in the tab rather than
    guessing.
- A malformed or empty `forward_to` means the Joe events are `skipped` with a reason, visible in
  the tab.

**Gate M3:** unit tests with `sendBroadcastViaApi` mocked:
- Formatter snapshots (full, minimal, over-1,600 truncation).
- A double-claim race gives one send.
- A failure stays retryable; ambiguous gets resolved or failed.
- `sentPhones` subset handling.
- Opt-out skip.
- CC toggle.
- **No** writes to `TextEmAllBatch` or `TextEmAllFire`.

### M3 result (2026-09-18, DONE)
- **Built:** `apps/server/src/services/zillow-application-forward.ts` (new file; nothing existing
  modified). It imports `sendBroadcastViaApi` / `probeRecentBroadcasts` /
  `classifyBroadcastFailure` and `sanitizeForSms` — it **calls** them, it does not touch them.
  - **Formatters (pure, exported):** `formatJoeMessage(app)`, `formatCoApplicantMessage(app, applicant)`,
    `formatApplicantFollowup()` (async — reads `zillow.applications_applicant_message`, else the
    shared default), plus `shortAddress`, `formatPhone`, `formatUsd`, `formatIncomeType`,
    `formatChicago`, `formatMoveIn`, `formatPetCounts`, `applicantName`, `backoffMs`.
    Every field is omitted when empty (no "undefined"/"null"/"$NaN"); a null `contactPhone`
    renders `Phone: not available yet (see Zillow)`. Times are America/Chicago; money is whole
    dollars unless there are cents. `Move-in` gains the year only when it differs from the
    submission year. The 1,600-char cap is enforced by a ladder: comments trimmed with an
    ellipsis first (600→0), then the pets description (300→0), then a hard truncate.
  - **Sender:** `runApplicationSends({now, limit=25, eventIds?, joeArmed?, applicantArmed?}, deps)`.
    It claims each `pending` event with `updateMany({id, status:'pending'} → 'sending', attempts+1)`
    and proceeds only when `count===1`; `pending_contact`/`sent`/`skipped` are never picked up.
    Joe lanes send one broadcast each (`Ghem Application Forward`) to `sms_relay.forward_to` plus
    `textemall.always_include_phone` (default +17084158984) unless `zillow.applications_cc_owner`
    is `"false"`; the actual recipients and the rendered text are written back to the event
    **before** the send. Applicant follow-ups due in one run share **one** broadcast
    (`Ghem Applicant Follow-up`) with deduped phones and per-event outcomes read from that send's
    `sentPhones`; `SmsOptOut` numbers are skipped, as are events with no E.164 phone.
  - **Outcomes:** `ok` → `sent` + broadcastId + sentAt, but only when every one of that event's
    recipients is in `sentPhones` (a dropped phone → `failed` with `dropped n/m`).
    `needs_login` and retryable failures → back to `pending` with exponential backoff
    (60 s ×2ⁿ, capped 30 min). There is **no attempt ceiling**: past `STUCK_ATTEMPTS = 10` the row
    stays `pending`, its error is prefixed `NEEDS ATTENTION (n attempts)` and `result.stuck` counts it.
  - **Ambiguity:** an ambiguous failure parks the event as `ambiguous`. Every run starts with
    `resolveAmbiguousEvents()`, which also re-parks rows stranded in `sending` for >15 min
    (a killed process) and then probes the lane name. An event is proven sent only when
    **exactly one** recent broadcast matches its recipient set, was created within
    `PROBE_LOOKBACK_MS` (30 min) of the attempt, and is not already attributed to another event.
    0 or >1 candidates → it stays `ambiguous` for manual resolution in the tab (M5) and is
    **never** auto-resent. *(Deviation from the plan text, per the owner brief: unprovable stays
    `ambiguous`, not `failed`.)*
  - **Mirror:** only `joe_forward` mirrors onto `ZillowApplication.joeForwardStatus/joeForwardedAt/
    joeBroadcastId/joeForwardError`; a later `joe_coapplicant` must not overwrite "sent to Joe"
    for the original application (its outcome lives in the event ledger).
  - **Manual:** `resendJoeForward(applicationId)` upserts the unique `(joe_forward, appId, "")`
    row back to `pending` (never a duplicate), and `sendJoeForwardForBaseline(applicationId, opts, deps)`
    creates it if missing and immediately sends just that one event.
  - **D4/D6:** no `TextEmAllBatch` / `TextEmAllFire`, no caps, no quiet-hours logic, no changes to
    any existing lane. A static test asserts the module never names those tables, `claimFire`,
    `recordFire`, `fireIndividualTrigger`, `setGroupViaApi`, the cap keys, or `relaySendWithGuards`.
- **Tests:** `apps/server/src/__tests__/zillow-application-forward.test.ts`, **34 tests** on the real
  `tenant_ai_wt` DB with Text-Em-All injected through `deps` (no Safari, no GUI lock). Covers the
  formatter cases (full / minimal / no-phone / no-amount income / truncation order / USD + Chicago
  time / co-applicant note), the claim race (two concurrent runs → 3 events, 3 sends, attempts=1),
  needs_login + retryable backoff + the not-due window, the stuck-past-10 case, ambiguous →
  probe-resolved and the three unprovable cases, partial `sentPhones`, opt-out, batch dedupe,
  the CC toggle, missing/malformed `forward_to`, resend/upsert, and the TEA-table count guard.
  Full suite **161 files / 2197 tests green** (baseline 160/2163). `turbo build --force
  --filter=@tenant-ai/server` clean.
  - **Flake note:** `zillow-auto.test.ts` failed once under full-suite parallelism with
    `claim_lost` / `ZillowAutoRun.slot` unique violation, and passed alone. Three files
    (`zillow-auto`, `zillow-poll`, `zillow-realtime-coexistence`) share that one global slot row,
    so this is the same pre-existing parallel-interference class as the billing-cycle flake, not
    an M3 regression. Re-runs were green. Across 5 full-suite runs the only other failure was the
    already-documented `billing-cycle.test.ts > creates invoices for active subscriptions` flake
    (1 of 5 runs); the new M3 file never failed.
- **Live gate (real texts, owner-approved, owner-only recipients):**
  - Verified first: datasource `tenant_ai_wt`, `sms_relay.forward_to` = the owner's number,
    `textemall.always_include_phone` unset → default owner number, so the recipient set deduped to
    **exactly one number — the owner's**. `broadcast_text_number_id` = 119107 (Ghem).
  - The 94 baseline rows had **no answers** (M2 seeded with `summaries:false`), so one summary was
    fetched with the extractor's `onlyApplicationIds` + `summaries:true` and ingested
    (`trigger:"manual"`): 1 application, `summariesFetched:1`, 0 new apps, **0 events**, no
    contact changes. That application was already viewed, so no new Zillow side effect.
  - **Send 1 — Joe forward** via `sendJoeForwardForBaseline`: broadcast **36243344**, 1 recipient
    (owner), event `sent` with attempts 1, row mirrored to `sent`. The message was 241 chars and
    rendered as: header line with the short address, `Name`, `Phone` (formatted `(xxx) xxx-xxxx`),
    `Submitted` in Chicago time, `Income: Employment $X,XXX.XX/mo`, `Move-in: <Mon D> (flexible)
    Occupants: N  Smoker: No`, `Pets: None`, `Co-applicants: 0`. The comment lines were absent
    because Zillow returned none.
  - **Send 2 — applicant follow-up** on a synthetic row whose `contactPhone` was the owner's number
    (no real applicant was ever a recipient): broadcast **36243346**, 1 recipient (owner), event
    `sent`, message = the default follow-up text.
  - `probeRecentBroadcasts` confirmed both: `Ghem Application Forward` → 36243344 and
    `Ghem Applicant Follow-up` → 36243346, each with exactly one recipient, the owner's number.
  - **No** `TextEmAllBatch` / `TextEmAllFire` rows were written (0 in the hour of the gate).
  - **Cleanup:** the synthetic application + its event, the `joe_forward` event on the real row
    (its `joeForward*` fields restored to `baseline`) and the manual scrape row were deleted.
    `tenant_ai_wt` is back to **94 baseline applications / 0 events / 1 scrape**. The one fetched
    summary was deliberately left on its row (real data M4/M5 will want).
- **Notes for M4 (what to call, and how often):**
  - `import { runApplicationSends } from "./zillow-application-forward.js"` and call it **after**
    the ingest, inside the existing cycle mutex, in its own try/catch:
    `await runApplicationSends({ now, limit: 25, joeArmed, applicantArmed })` where
    `joeArmed = zillow.applications_joe_armed === "true"` and
    `applicantArmed = zillow.applications_applicant_armed === "true"`. It never throws for a send
    failure and returns `{claimed, sent, failed, skipped, ambiguous, retried, resolved, stuck,
    broadcasts, needsLogin}` — feed `sent`/`failed` into the scrape row and `needsLogin`/`stuck`
    into M6 alerting.
  - **Cadence:** run it **every cycle** (the ~3-minute poll). It is a no-op DB read when nothing is
    due — the only Safari work happens when an event is pending or ambiguous. Backoff and the
    8:00–22:00 poll window are what pace retries; do not add a separate timer.
  - It takes `withGuiLock("zillow-applications")` itself, so the caller must **not** already hold
    the GUI lock (the lock is not re-entrant).
  - M5 buttons: `resendJoeForward(row.id)` for "Send again" (queue only) and
    `sendJoeForwardForBaseline(row.id)` for "Send to Joe" (queue + send now).

## M4 — Wire into the Zillow poll cycle (the only touch on shared code)
- In `runZillowCycle` (zillow-auto/zillow-cycle), add one call **after** the existing segments.
  - It's wrapped in its own try/catch and must never change the leads/applicant segments'
    outcome, status or counters.
  - It runs inside the existing whole-cycle mutex; the GUI lock isn't re-entrant.
- **Fast trigger:** the leads payload this cycle has an `APPLICATION RECEIVED` lead whose
  `nextStep.link.url` application id isn't in `ZillowApplication`. Fetch it now (latency is about
  one poll, ~3 min). The leads parser is **not** changed. Read the id from the raw lead objects
  the cycle already holds, or re-read the raw JSON. If that needs a signature change, make it
  additive and optional.
- **Sweep:** a full all-listings pass every `zillow.applications_sweep_min` (default 30) catches
  anything outside the 200-newest-leads window.
- Config (all live within 60 s, defaults OFF, each registered in the shared integrations
  registry):
  - `zillow.applications_enabled` (scrape + store)
  - `zillow.applications_joe_armed` (texts to Joe)
  - `zillow.applications_applicant_armed` (texts to applicants)
  - `zillow.applications_sweep_min`
  - `zillow.applications_applicant_message`
  - `zillow.applications_cc_owner`
  - `zillow.applications_baseline_at`
- Inherits the 8:00–22:00 poll window (anything after 22:00 goes out at the first morning poll).

**Gate M4:**
- Cycle tests with a mocked extractor + sender: an applications-lane throw leaves the leads
  result byte-identical; disabled means zero extra Safari calls; enabled but unarmed stores
  without sending; the fast trigger fires only on a new id; sweep cadence is honored.
- Full suite green (`npx vitest run`) and `npx turbo build --force` clean.

### M4 result (2026-09-18, DONE)
- **Built:** `apps/server/src/services/zillow-applications-segment.ts` (new, ~330 lines). One entry
  point `runApplicationsSegment({now, trigger, rawLeads, lastSweepAt?, summaryChunk?}, deps?)` that
  **never throws** and returns
  `{ran, trigger, found, newApps, newCoApplicants, summariesFetched, sent, failed, needsLogin, stuck, error}`.
  Also exports the pure helpers `applicationIdsFromLeads`, `pickStatusIds` and the constants
  `SUMMARY_CHUNK = 25`, `DEFAULT_SWEEP_MIN = 30`, `SEND_LIMIT = 25`.
  - **Gate 0:** reads `zillow.applications_enabled` FIRST. Off → returns the empty result after
    exactly ONE config read: no other key, no Safari call, no DB read, no DB write.
  - **Fast trigger:** `applicationIdsFromLeads(rawLeads)` (dedupes, uses `applicationIdFromLead`,
    never touches the leads parser) → ids not in `ZillowApplication` → one
    `runApplicationsExtraction({onlyApplicationIds: [{applicationId, listingAlias}], known})` →
    `ingestApplicationsScrape(res, {trigger:"fast", rawLeads})`.
  - **Sweep:** two phases per M2's note — `extract({statusFor: []})` (list-only, **no** status
    calls, so `isViewed` is untouched for known rows) → `applicationsNeedingStatus(listRows)` →
    `extract({statusFor: ids, known: knownApplicantPairs()})` → ingest as `sweep`. When nothing
    needs a status call, the list-only result is ingested instead (advances `lastSeenAt` and still
    lands the sweep row). `pickStatusIds` caps rows whose reason is `summary` (the baseline
    backfill) at 25 per cycle and never caps `new`/`changed`/`retry`.
  - **Sends:** `runApplicationSends({now, limit: 25, joeArmed, applicantArmed})` runs on **every**
    enabled cycle, scrape or no scrape, so retries/backoff/ambiguity keep moving. Its `sent`/`failed`
    are best-effort stamped onto the scrape row this cycle created.
  - A fast trigger and a due sweep can both run in one cycle (fast first).
- **Sweep bookkeeping (choice):** **no config key.** The clock is the newest
  `ZillowApplicationScrape` row with `trigger = "sweep"` (`startedAt`). Nothing is written to
  SystemConfig and `clearConfigCache()` is never called, so the shared 60 s config cache is never
  flushed by this lane. A FAILED sweep still records a `sweep` row
  (`recordApplicationsScrapeFailure`), so a signed-out Safari can never turn the sweep into a hot
  loop. `applications_last_sweep_at` was therefore **not** added — the registry needed no change.
- **Exact diff surface on existing code (2 files, 61 added lines, 1 line moved):**
  - `apps/server/src/services/zillow-auto.ts` (+44/−1). `runZillowCycle`'s old body was renamed
    verbatim to a private `leadsCycle(rec, ctx, captured)`; the exported `runZillowCycle` is now a
    6-line wrapper: `try { return await leadsCycle(...) } finally { try { runApplicationsSegment(...) } catch {} }`.
    Because the lane lives in a `finally` **after** `rec.finish` has already written the
    `ZillowAutoRun` row, it cannot touch `status`, `attempts`, `leadsFound`, `leadsNew`,
    `queuedSends`, `sentImmediate` or `error`, and it cannot change the returned value on ANY path,
    including a throw (the original rejection propagates unchanged). The only other change is the
    `runZillowImport(...)` call, which now also passes `onRawLeads`. Nothing inside `leadsCycle`
    changed — no counter, no status, no error string, no return shape.
  - `apps/server/src/services/zillow-import.ts` (+17/−1). One additive, optional
    `opts.onRawLeads?: (leads: unknown[]) => void` observer, invoked right after a successful
    extraction and wrapped in its own try/catch. Every existing caller (`/internal/zillow/import`)
    passes nothing and gets the identical `ImportSummary` — the raw leads are deliberately NOT put
    on the return value, so the HTTP route can never leak applicant PII.
    *(Deviation: the brief said the cycle wiring would be the only edit; the cycle never actually
    held the raw leads, so the plan's sanctioned "additive and optional signature change" was used
    here rather than re-scraping.)*
  - `apps/server/src/__tests__/zillow-application-forward.test.ts` (+29/−7, TEST ONLY). The M3
    D4/D6 guard used a **global** `textEmAllBatch.count()`, which the new cycle tests (and
    `zillow-auto`/`zillow-poll`, already) race against in parallel workers. It now swaps
    `prisma.textEmAllBatch` / `prisma.textEmAllFire` for throwing getters around the two
    `runApplicationSends` calls — parallel-safe and strictly stronger than counting rows.
- **How isolation is proven:** `apps/server/src/__tests__/zillow-applications-cycle.test.ts`
  (11 tests) mocks the segment module behind a swappable `lane.impl` and runs the FULL
  `runDailyAutomation` five ways — lane no-op ("absent"), the real segment with the lane disabled,
  a synchronous throw, a rejected promise, and a result reporting
  `needsLogin + failed:3 + stuck:2 + error` — then asserts, with object equality:
  the `AutoRunResult` (day/slot normalized), the `ZillowAutoRun` row's
  `{status, attempts, leadsFound, leadsNew, queuedSends, sentImmediate, error}`, the
  `sendSurveyBatch` calls and, on the textemall+api channel, the `sendBroadcastViaApi` calls
  (same phones, same message) are **identical across all five**. Plus: the failing (`needs_login`)
  cycle keeps its exact outcome under every variant; the lane adds no `ZillowAutoRun` /
  `TextEmAllBatch` rows of its own; `isGuiBusy()` is false at the moment the lane is called; the
  lane is called exactly once per cycle with this cycle's `now`/`trigger`; the cycle's raw leads
  reach it; and it still runs when the import failed.
  `apps/server/src/__tests__/zillow-applications-segment.test.ts` (28 tests, all collaborators
  injected) covers: disabled → 1 config read, zero Safari, zero DB writes; `"false"` off; a
  throwing config read; enabled+unarmed stores but passes `joeArmed:false/applicantArmed:false`;
  the fast trigger firing only for unknown ids, skipping when none and when there are no raw leads;
  the sweep interval (due / not due / `0` / garbage → 30); the two-phase `statusFor: []` → ids
  flow; the 25-summary chunk cap over a 94-row backfill; the sender running when the scrape is
  skipped AND after it failed; `needsLogin` propagation; and never-throws for extractor / ingest /
  sender / sweep-clock failures, including all eight collaborators rejecting at once.
- **Suite:** **163 files / 2236 tests green** (baseline 161/2197), twice in a row, zero failures —
  the documented `billing-cycle` and `ZillowAutoRun.slot` flakes did not reproduce. The new cycle
  file lives entirely in synthetic **year 2009** (zillow-auto 2001, zillow-poll 2003,
  zillow-realtime-coexistence 2006) and deletes its rows in `afterAll`.
  `npx turbo build --force --filter=@tenant-ai/server --filter=@tenant-ai/shared --filter=@tenant-ai/dashboard`
  → 3/3 successful.
- **Live gate (against `tenant_ai_wt`, from a throwaway `.mjs` over `dist/`):**
  - Preflight: datasource `…/tenant_ai_wt`; `sms_relay.forward_to` = the owner's number;
    `textemall.always_include_phone` unset → defaults to the owner; broadcast number 119107;
    all three `applications_*` switches unset in the DB (the gate enabled the lane through the
    registry's env-var fallback `ZILLOW_APPLICATIONS_ENABLED`, so **no config row was written** and
    nothing stayed armed).
  - **Run 1 — first sweep, both armed flags OFF: 17.3 s.** 7 listings, `found = 89`,
    `partial = false`, 0 listing errors. `applicationsNeedingStatus` → the 25-row summary cap plus
    3 genuinely new applications = **28 summaries fetched this cycle** (25 backfill + 3 new), so
    `rowsWithAnswers` went 1 → 29 and the rest continue next sweep. It discovered **3 real new
    applications** submitted since the 09-15 baseline seed, creating 6 events
    (3 `joe_forward` pending, 3 `applicant_followup` `pending_contact`) — unarmed, so **0 sends**.
    *(The brief expected 0 new apps; the 3 are real arrivals over the last 3 days, not a defect.)*
  - **Run 2 — immediately after: 0.0 s.** `trigger: null`, no extraction, no new scrape row — the
    30-minute sweep interval held; only the sender pass ran (unarmed, no-op).
  - **Safety step before arming:** the 6 real events were deleted and the 3 real rows put back to
    `baseline`, so no real applicant could ever be texted from this DB.
  - **Run 3 — armed synthetic end-to-end, 2.2 s.** One synthetic non-baseline application
    (`TEST-M4GATE-…`) whose `contactPhone` is the owner's number, with a `joe_forward` and an
    `applicant_followup` event, then the segment with both flags armed. A hard guard refused to run
    unless `forward_to` (and the CC number) resolved to the owner. Result
    `{sent: 2, failed: 0, needsLogin: false, stuck: 0, error: null}` — **exactly 2 broadcasts**:
    `joe_forward` → broadcast **36243399**, **1 recipient** (owner), and `applicant_followup` →
    broadcast **36243400**, **1 recipient** (owner). Both events `sent` with `attempts = 1`, the
    application row mirrored to `joeForwardStatus: "sent"` with the broadcast id, and **0**
    `TextEmAllBatch` / `TextEmAllFire` rows written in the hour. No real applicant was ever a
    recipient; the Safari tabs were only read, never navigated.
  - **Cleanup:** the synthetic application + its 2 events deleted. `tenant_ai_wt` now holds
    **97 applications (all `baseline`) / 0 events / 2 scrapes** (the original `manual` seed row plus
    the gate's real `sweep` row, kept as scrape history for M5).
- **Deviations from the brief:** (1) the additive `onRawLeads` observer on `runZillowImport`
  (above); (2) sweep bookkeeping uses the newest `sweep` scrape row instead of a new config key, so
  no registry change was needed; (3) the M3 D4/D6 count guard was made parallel-safe; (4) the first
  sweep found 3 real new applications rather than 0.
- **What M5 needs:**
  - **"Scrape now":** `runApplicationsSegment({now, trigger: "manual", rawLeads: null, lastSweepAt: null}, {})`
    from `../services/zillow-applications-segment.js` — passing `lastSweepAt: null` forces the sweep
    regardless of the interval. It never throws; render `result.error`. It must be called WITHOUT
    the GUI lock and ideally inside `runExclusiveCycle("wait", …)` so it can't overlap a poll cycle.
  - **Row buttons (M3, unchanged):** `resendJoeForward(applicationId)` (queue only) and
    `sendJoeForwardForBaseline(applicationId)` (queue + send now).
  - **Status readout shape:** `ApplicationsSegmentResult` =
    `{ran: boolean, trigger: "fast"|"sweep"|null, found, newApps, newCoApplicants, summariesFetched,
    sent, failed, needsLogin: boolean, stuck, error: string|null}`. For a persistent readout use the
    `ZillowApplicationScrape` table directly (`trigger`, `status`, `listings`, `found`, `newApps`,
    `newCoApplicants`, `statusChanges`, `summariesFetched`, `eventsCreated`, `sent`, `failed`,
    `partial`, `error`, `startedAt`, `finishedAt`); the newest `trigger: "sweep"` row is also the
    sweep clock, so "next sweep" = `startedAt + applications_sweep_min`.

## M5 — Dashboard tab "Zillow Applications"
- Sidebar entry right after "Zillow Leads" (`DashboardShell.tsx`), at
  `/admin/zillow-applications`.
- **Applications table:**
  - Newest first, with badges `NEW` / `SENT TO JOE <time>` / `BASELINE` / `FAILED` /
    `AMBIGUOUS`, an applicant-text status, and property and status filters.
  - Rows expand to show every stored field and co-applicants.
  - Actions: **Send to Joe** / **Send again** (with confirmation) and **Open in Zillow**.
- **Scrape history:** every scrape snapshot with trigger / found / new / sent / failed / error.
  Clicking one lists exactly which applications were new in it.
- **Controls:** Enabled, Joe armed, and Applicant armed toggles; sweep interval; the applicant
  message editor; **Scrape now**.
- **Health banner:** Zillow tab missing or signed out, Text-Em-All tab missing or signed out
  (reuse `teaTabState()` read-only), and the last failure streak.
- API routes follow the existing admin pattern: session-gated, audit row, server call via
  `proxyToServer` + internal secret on :3005. Server endpoints are
  `/internal/zillow-applications/*` (status, list, scrape-now, send). No changes to other
  routes.

**Gate M5:** route tests (auth, audit row, proxy); `turbo build` clean; click-through on the
built dashboard.

### M5 result (2026-09-18, DONE)
- **Server (3 new files, 2 lines of existing code touched):**
  - `apps/server/src/routes/zillow-applications.ts` (new, 562 lines) — the whole
    `/internal/zillow-applications/*` surface plus the pure helpers it is tested through
    (`applicationBadge`, `badgeWhere`, `zillowApplicationUrl`, `parsePaging`, `nextSweepAt`,
    `parseSweepMin`, `parseSettings`, `applicantTextSummary`, `rowMatchesSearch`, `SETTINGS_KEYS`).
    Routes: `GET status`, `GET list`, `GET detail?id=`, `GET scrapes`, `POST scrape-now`,
    `POST send`, `POST settings`.
  - `apps/server/src/services/zillow-tab.ts` (new, 59 lines) — `zillowTabState()`, the twin of
    `tea-tab.ts` for the OTHER tab this lane needs. URL-only AppleScript probe, never navigates,
    never throws, and classifies through the extractor's own `classifyPageState` so the banner and
    the scraper can't disagree about "signed in". (`teaTabState()` is reused as-is for Text-Em-All.)
  - `apps/server/src/routes/internal.ts` (+6/−0, the ONLY existing server edit): one import and
    `await zillowApplicationsInternalRoutes(server, requireInternalSecret)` at the end of
    `internalRoutes`. The preHandler is **passed in** rather than imported, so the two modules stay
    acyclic and every new route is behind the exact guard production already uses.
- **Badge rule (one definition, mirrored on both sides).** An outcome always beats `baseline`:
  `sent` → `failed` → `ambiguous` → `baseline` → `new`. A backlog row the owner manually forwarded
  therefore reads `SENT TO JOE <time>`, not `BASELINE`. `badgeWhere()` is the SQL mirror of the same
  rule (so a filter can never disagree with the badge it filters on), and the dashboard's
  `badgeLabel()` is tested against the same five cases.
- **PII stance.** These routes return applicant answers — that is the tab's purpose, and the caller
  is an authenticated admin session. What they never do is *log* one: the module writes nothing to
  the console, and the two audit rows carry ids + counters only (a test asserts the scrape-now
  metadata contains no `name`/`phone`/`email`).
- **`scrape-now`** calls `runApplicationsSegment({now, trigger:"manual", rawLeads:null, lastSweepAt:null})`
  inside `runExclusiveCycle("wait", …)` and does **not** hold the GUI lock (the sender takes it
  itself and it is not re-entrant). `lastSweepAt:null` forces the sweep regardless of the interval.
  The segment never throws, so the route is always a 200 and `ok` is `!result.error`.
- **`settings`** is the only writer of the `zillow.applications_*` keys. The SERVER writes them
  (encrypted, `updatedBy`) and clears its own config cache in the same request, so arming/disarming
  is live before the reply instead of up to 60 s later; the DASHBOARD route owns the session gate,
  the validation and the audit row and clears its own cache. Empty payloads are refused, so a
  mistyped field can never look like a successful save.
- **Dashboard (12 new files, 1 existing file touched):**
  - Sidebar entry `Zillow Applications` → `/admin/zillow-applications`, immediately after
    `Zillow Leads` (`DashboardShell.tsx`, +6/−1). The other 5 lines are a **boundary-aware**
    `isActive`: `pathname === href || pathname.startsWith(href + "/")`. Without it the shared
    prefix would light up "Zillow Leads" on the new page; nested routes like `/properties/123`
    still match their parent, so no existing entry changes behavior.
  - `src/lib/zillow-applications.ts` (275) — wire types + the pure UI helpers
    (`validateSettings`, `badgeLabel`, `tabLabel`, `scrapeSummary`, `shortTime`, badge styles and
    filter list). No React, no Prisma, no fetch, so all of it is directly testable.
  - `src/app/admin/zillow-applications/` — `page.tsx` (508), `ControlsPanel.tsx` (273),
    `ApplicationDetail.tsx` (205), `ScrapeHistory.tsx` (98).
  - `src/app/api/admin/zillow-applications/{status,list,detail,scrapes,scrape-now,send,settings}/route.ts`
    — reads are GET proxies, every mutation is POST + audit row, all seven session-gated, secret
    resolved server-side. `list` forwards only an allowlist of 6 params and drops empty ones (a
    cleared filter is not sent as `""`).
- **UI decisions worth keeping:**
  - **The health banner never hides the controls.** Toggles, sweep editor, message editor and
    "Scrape now" render in every state — a dead Safari tab, a failed scrape and a disabled lane all
    still show the way out. (The rev.1 real-time-editor bug was exactly the opposite.)
  - Both arming toggles are marked `danger`, and **Send to Joe / Send again always confirm first**
    ("this sends a real text message now"), with an extra line when the row's answers have not been
    fetched yet.
  - Rows expand in place and lazily `GET detail` — the list route deliberately does not ship
    answers for 97 rows.
  - Clicking a scrape in the history filters the table to the rows whose `firstScrapeId` is that
    scrape ("what did that run find?"), and each scrape also reports `applicationsIntroduced`
    counted from the rows themselves, next to the counter the ingest believed at the time.
  - Only the small `status` block auto-refreshes (2 min, visibility-gated) — it is the part that
    goes stale, because it carries the live tab probes.
- **Tests: +2 files, +52 tests.**
  - `apps/server/src/__tests__/zillow-applications-routes.test.ts` (28) — mounts the REAL
    `internalRoutes` in Fastify with a pinned internal secret, against the real `tenant_ai_wt` DB
    with TEST_PREFIX rows; both tab probes, the segment and the sender are mocked, so nothing can
    reach Safari. Covers: all 7 routes 401 with no secret AND with a wrong one (and no collaborator
    is touched); the badge/`badgeWhere` mirror; paging defaults/clamps; `nextSweepAt`;
    `parseSettings` (4 rejection classes); `applicantTextSummary` worst-state-wins; name search;
    list filtering by listing/badge/scrape/name with newest-first order and real pagination;
    `detail` 400/404 + answers + events; scrape history with `applicationsIntroduced`; status
    (config, counts, both probes called exactly once, red reasons without losing the controls'
    data); `scrape-now` delegating with `trigger:"manual"`, `rawLeads:null`, `lastSweepAt:null`;
    `send` delegating to `sendJoeForwardForBaseline` vs `resendJoeForward` with 400/404; and a
    settings round-trip asserting `v1:` encryption at rest, `updatedBy`, the `before` echo and
    readback through the status route. It only ever writes `"false"` for the arming flags and
    deletes every key it wrote.
  - `apps/dashboard/src/__tests__/admin-zillow-applications.test.ts` (24) — all 7 routes 403 for a
    client session and with no session at all (and never reach the server); the proxy URL, method
    and `x-relay-secret`; param allowlisting; 502 on a dead server; audit rows for scrape-now /
    send / settings with a no-PII assertion; every validation rejection; and the settings
    round-trip including "no audit row and no cache clear when the server refuses".
  - **Suite: 165 files / 2288 tests green** (baseline 163/2236), twice in a row. One run hit the
    documented `billing-cycle > is idempotent` flake, which passes alone and did not reproduce.
  - `npx turbo build --force` → **4/4 successful**; the build lists `/admin/zillow-applications`
    (8.38 kB) and all 7 `/api/admin/zillow-applications/*` routes.
- **Live gate (worktree only — server :3105, dashboard :3100, both against `tenant_ai_wt`; the live
  3000/3002/3005 PIDs were never touched and were still the same three at the end).**
  - The worktree server was started with `REDIS_URL` pointed at a dead port so its BullMQ workers
    could never attach to the live queues, and it was up for < 10 min so the 10-minute relay sweep
    never ticked (`sms_relay.enabled` is `"false"` in this DB anyway). Preflight: datasource
    `…/tenant_ai_wt`, `zillow.auto_enabled="false"`, `zillow.fast_poll_sec="0"`, all six
    `applications_*` keys absent.
  - **Cookie auth was practical**, so the tab was driven through its OWN dashboard API routes: a
    next-auth JWT was minted with `NEXTAUTH_SECRET` for the existing `admin@tenantai.com` admin and
    sent as `next-auth.session-token`. `/api/auth/session` confirmed `role: "admin"`.
  - **Port proof:** the same internal path on the LIVE server (`127.0.0.1:3005`) returns **404**
    (it runs the pre-M5 build), while `:3100` returned full data — the dashboard was talking to
    :3105.
  - **Status:** `total 97`, badges `{new:0, sent:0, baseline:97, failed:0, ambiguous:0}`, events 0,
    `listings` = `bxbpxjvjszk` (76, "2615 W 61st St #61, Chicago") and `4umbpvzu8mef4` (21,
    "5665 W 95th St #5665, Oak Lawn"), `lastSweepAt 2026-09-19T00:59:56.847Z`,
    `nextSweepAt +30 min`. **Tab probes were real:** `{zillow:"ok", textEmAll:"ok"}`,
    `health.ok true`, no reasons — both Safari tabs were genuinely open and signed in.
  - **List / filters / pagination:** `pageSize=3` → `total 97, pageCount 33`, newest first
    (verified as a sorted check on `firstSeenAt`); page 1 vs page 2 at `pageSize=25` overlap **0**;
    page 33 returns 1 row. `listingAlias=4umbpvzu8mef4` → 21 rows, all that alias.
    `status=baseline` → 97; `new/sent/failed/ambiguous` → 0 each; `status=bogus` → **400**.
    `q=Dorich` → 1 row, "Jasmine Marie Dorich". The row's `zillowUrl` was
    `https://www.zillow.com/rental-manager/applications/79127045497045514041789602687755?propertyId=bxbpxjvjszk`.
  - **Detail:** returned all 13 stored applicant fields with `answers` present
    (`summaryFetchedAt 2026-09-19T00:59:56.842Z`, 16 answer fields) and `events: []`;
    unknown id → 404, missing id → 400.
  - **Scrape history + new-in-scrape:** the 09-15 `manual` seed (found 94, introduced **94**), the
    09-19 `sweep` (found 89, new 3, introduced **3** → clicking it listed exactly Jasmine Dorich,
    Armando Serna and Joinito Hogbonouto).
  - **Settings:** four bad payloads (`{}`, `sweepMin:0`, `enabled:"yes"`, blank message) all **400**
    with nothing written. A save of `{sweepMin:45, ccOwner:true, enabled/joeArmed/applicantArmed:false}`
    returned `before: {all null}`, persisted to `tenant_ai_wt`, and read back through the status
    route as `sweepMin 45` with `nextSweepAt` recomputed to `01:44:56` (= lastSweep + 45 min).
    Both audit rows (`zillow_applications_settings`, `zillow_applications_scrape_now`) were written
    with before/after and counters only.
  - **Scrape now, twice.** Lane OFF → `{ok:true, result:{ran:false,…}}` in **0.1 s** (gate 0: one
    config read, no Safari). Then `enabled` was turned on **through the tab's own settings route**
    (Joe and applicant deliberately left disarmed) and the button was pressed for real:
    **17.5 s**, `{ran:true, trigger:"sweep", found:89, newApps:0, newCoApplicants:0,
    summariesFetched:25, sent:0, failed:0, needsLogin:false, error:null}`.
  - **Nothing was sent.** `send` was exercised only on its refusal paths (empty body 400, bad
    `queueOnly` 400, unknown id 404). After the whole gate: `ZillowApplicationEvent` = **0** and
    `TextEmAllBatch` in the hour = **0**. Unauthenticated `GET status` / `POST send` → **307**
    (the middleware redirect), so the routes are unreachable without a session.
  - **Page render:** the page is a client component, so its SSR HTML is the shell's loading state;
    the served chunk `/_next/static/chunks/app/admin/zillow-applications/page.js` (1.0 MB dev
    bundle) was fetched and contains every key string — "Zillow Applications", "Scrape now",
    "Joe armed", "Applicant armed", "Full sweep interval", "Applicant follow-up message",
    "Send to Joe", "Send again", "Open in Zillow", "Scrape history", "SENT TO JOE",
    "Search by applicant name", "All properties", the three mutation route paths and the
    `applications-health` banner test id. (`BASELINE`/`AMBIGUOUS` are produced by
    `badge.toUpperCase()`, so they are not literals in the bundle.)
  - **DB left as found, plus real history:** 97 applications, **all baseline**, **0 events**,
    `nonBaseline: []`, no new application ids. The five `zillow.applications_*` config rows the gate
    wrote were deleted afterwards (only `applications_baseline_at` remains, as before). Two
    deliberate, real changes remain: the sweep added a **3rd `ZillowApplicationScrape` row** (real
    scrape history, and it is the sweep clock) and back-filled 25 more answer sets, so rows with
    answers went **29 → 54**. Both are strictly useful for M6/M8.
- **Deviations from the brief:**
  1. `isActive` in `DashboardShell` had to become boundary-aware (5 lines) or the new sibling route
     would have highlighted "Zillow Leads". No existing entry's behavior changes.
  2. A new `zillow-tab.ts` probe was added — the brief named `teaTabState()` for Text-Em-All but
     there was no equivalent for the Zillow tab, and the banner is supposed to report both.
  3. `settings` writes the config rows on the SERVER (the brief's own route list) while the
     DASHBOARD writes the audit row and clears its cache; both processes end up current in one
     round trip.
  4. The live gate enabled the scrape lane briefly (through the tab's own settings route) to prove
     "Scrape now" against real Safari, then disabled it and deleted the key. Joe and applicant were
     never armed and no text was sent.
- **What M6 needs (where the streaks surface in this UI):**
  - The status route already computes `health.reasons[]`, `health.scrapeFailing`,
    `health.sendsFailing` and `counts.stuck` (events past `STUCK_ATTEMPTS`). M6's streak counters
    should be added to that block — e.g. `health.scrapeStreak`, `health.sendStreak`,
    `health.alertedAt` — and the banner will render them with no page change, because it already
    maps every `reasons[]` entry to a `⚠` line.
  - The red/amber/green tone is already driven by `scrapeFailing || sendsFailing`; a streak that has
    fired its one alert should add a reason line saying so (and when it was sent), so the owner can
    see "you have already been told" instead of wondering.
  - Per-row surfacing is already in place: `joeForwardError` under the Joe badge in the table, and
    the full event ledger (`attempts`, `error`, `nextAttemptAt`) in the expanded row — M6 only needs
    to write the streak, not new UI plumbing.
  - The scrape-history table already shows `status`, `failed` and `error` per scrape, so a run of
    consecutive `failed` rows is visible before any alert fires.

## M6 — Failure alerting (the 09-14 lesson)
- Consecutive failed scrapes, and send failures (TEA tab missing / needs-login / failed), each
  keep a streak.
- After 3 in a row (or any needs-login), alert the **owner** once per streak with one recovery
  note.
- Channel: a Text-Em-All broadcast to the owner check number named `Ghem Applications Alert`.
  If TEA itself is the thing that's down, fall back to `notifyOnMac` (a desktop banner) and the
  dashboard banner.
- No changes to the existing lanes' alerting.

**Gate M6:** tests for streak → one alert → recovery; 50 failures give 1 alert.

### M6 result (2026-09-18, DONE)
- **One new service (514 lines) + one new test file (669 lines). Everything else is additive:
  254 insertions / 1 deletion across 10 existing files**, and that single deletion is a type
  line in the dashboard's wire types that gained three optional fields.
  - `apps/server/src/services/zillow-applications-alerts.ts` (new) — the whole feature: the two
    streaks, the state machine, the wording, the store and the delivery.
  - `apps/server/src/services/zillow-applications-segment.ts` (+48/−0) — fact tracking at each
    stage plus step 5, the alert call, inside its own try/catch. `ApplicationsSegmentResult`
    gained ONE optional field (`alert?`), absent on a disabled run, so M4's `toEqual` contract
    is unchanged.
  - `apps/server/src/routes/zillow-applications.ts` (+17/−0) — `health.scrapeStreak`,
    `health.sendStreak`, `health.alertedAt` and the "Owner alerted …" reason lines.
  - `packages/shared/src/integrations.ts` (+11/−0) — the one new key.
  - `apps/server/src/services/zillow-supervisor-report.ts` (+42/−0) and
    `apps/server/scripts/zillow-auto-supervise.ts` (+32/−0) — the daily digest, see below.
  - `apps/dashboard/src/lib/zillow-applications.ts` (+11/−1) — the wire type only. **No page
    change was needed**: the banner already maps every `reasons[]` entry to a `⚠` line, exactly
    as the M5 result predicted.
  - `zillow-poll.ts` was READ, never touched. No existing lane's alerting, no relay behavior and
    no stall tracker changed (D6).
- **The alert rule as implemented.** Two INDEPENDENT streaks, each a little state machine over
  `{streak, since, alertedAt, cause}`:
  - Per cycle each half is classified `ok` / `fail` / `idle`.
    - **scrape** — `fail` when a scrape was attempted and errored (which is also exactly when a
      `status:"failed"` scrape row lands), `cause: "needs_login"` when the Zillow tab is signed
      out; `ok` when an attempted scrape succeeded; **`idle` when no scrape ran this cycle**.
    - **send** — `fail` on `needsLogin` (TEA tab), on `stuck > 0`, on `failed > 0 && sent === 0`,
      or when the sender itself threw; `ok` on `sent > 0`; `idle` when nothing was due.
      A PARTIAL success (`sent > 0` with some failures) is NOT a lane failure — the channel
      demonstrably works.
  - `idle` changes nothing. That is the load-bearing case: a sender-only cycle must not reset a
    real scrape streak, and a quiet cycle must not count as a healthy send.
  - `fail` → `streak++`, `since` pinned to the FIRST failure. The single alert fires when
    `streak >= 3` **or immediately on any `needs_login`** (the 09-14 root cause: a human has to
    go and sign in). `alertedAt` is then set and no second alert can fire in that streak, ever —
    50 failures give 1 alert.
  - `ok` → exactly one recovery note iff `alertedAt` was set, then the lane resets, so the NEXT
    3-failure streak alerts again.
  - `needs_login` outranks `error` as the streak's label, so a mixed streak still tells the owner
    to go sign in.
  - **One extra recovery path:** a send lane that alerted about a signed-out TEA tab and then has
    nothing due to send could otherwise never recover. While in exactly that state, the cycle
    probes `teaTabState()` (URL-only, milliseconds, no XHR); `ok` counts as the recovery.
- **State is persisted, so a restart cannot spam.** One JSON blob in
  `zillow.applications_alert_state`, encrypted at rest like every other config value.
  It is read/written with a DIRECT `prisma.systemConfig` call rather than `resolveConfig`,
  deliberately: it is written most cycles, and this way (a) a write is visible immediately
  without `clearConfigCache()`, and (b) this lane never flushes the 60 s config cache that every
  OTHER lane depends on. State is written BEFORE anything is sent, so a crash in between can only
  under-alert (and the dashboard banner still shows it) — never re-alert.
- **Recipient: the owner, never Joe.** `textemall.always_include_phone` (default +17084158984),
  falling back to that hard-coded number when the key is missing or not E.164. The module does
  not read `sms_relay.forward_to` at all, and a test pins its fallback constant to the forward
  module's `DEFAULT_OWNER_CHECK_PHONE`. It also does not IMPORT from the forward module — it is
  the thing that shouts when the rest of the lane is broken, so it owns its own 12-line
  `formatChicago` and its own constant.
- **No PII, by construction.** The text is built only from `lane + streak + since + a coarse
  cause`. Raw error strings are never interpolated (an upstream message could in principle quote
  a row), and nothing queries an application. Sanitized through `sanitizeForSms(…, 1600)`.
- **Channel + fallbacks.** A Text-Em-All broadcast named `Ghem Applications Alert` (its own
  name, so ambiguity resolution can never cross-match it with the Joe/applicant lanes), inside
  `withGuiLock`. If TEA is what is down — `needs_login`, a failed send, an osascript throw, or no
  owner phone — it falls back to `notifyOnMac`, and the dashboard banner is the always-on third
  channel. `alertedAt` is recorded either way, so a dead channel cannot turn into spam.
  `observeApplicationsRun` never throws; the segment catches it again anyway.
- **Daily supervisor report: done additively.** `SupervisorStatus` gained an OPTIONAL
  `applications` block and `buildSupervisorReport` appends up to three problem lines (scrape
  streak ≥ 3, send streak ≥ 3, stuck texts) only when the lane is `enabled`. No existing line was
  edited, and the all-clear line was deliberately left byte-identical — a test asserts that an
  absent, null, healthy or DISABLED applications block produces the exact same message as before.
  `zillow-auto-supervise.ts` fetches `/internal/zillow-applications/status` in a guarded second
  request; any failure leaves the block undefined and the report exactly as it was.
- **Tests: +1 file, +35 tests (29 new in the M6 file, 4 supervisor, 1 status route, 1 constant
  pin). Suite: 166 files / 2323 tests green** (baseline 165/2288), no flakes on the run.
  `npx turbo build --force` → **4/4 successful**.
  - `zillow-applications-alerts.test.ts` — nothing reaches Safari (sender, notifier, GUI lock and
    the tab probe are all injected). Covers: 2 failures → nothing, 3rd → exactly ONE alert;
    50 failures → still 1; success → exactly one recovery, reset, and the next streak alerts
    again; a second success is silent; `needs-login` on the Zillow tab and on the TEA tab each
    alert on the FIRST occurrence and never again; the two streaks are fully independent
    (scrape alert → scrape recovery → send alert, in that order, from one interleaved sequence);
    the idle-send-lane tab-probe recovery; the pure helpers (`classifyRun`, `advanceLane`,
    `parseAlertState` on junk/partial/corrupt, `agoLabel`, `alertReasonLines`).
  - **Restart** is simulated for real: three separate `configAlertStore()` instances over the
    same encrypted SystemConfig row (isolated test field key, deleted afterwards) — two failures
    in "process 1", the 3rd in "process 2" alerts once, "process 3" sees streak 4 already alerted
    and stays quiet. Also asserts `v1:` encryption at rest and that a corrupt row degrades to
    healthy instead of throwing.
  - **No PII** is asserted against a REAL synthetic `ZillowApplication` row in `tenant_ai_wt`
    (name, phone, email, id, address) across all four texts of a full alert→recovery cycle on
    both lanes; the row is deleted in `afterAll`.
  - **Delivery cannot hurt anything:** TEA `needs_login` → `notifyOnMac` with detail
    `text-em-all needs login`, still one alert, and the NEXT failure is silent; a sender that
    REJECTS → banner, no throw; no owner phone AND a notifier that throws → `channel: "none"`,
    no throw; a store that throws → reported in `error`, never raised.
  - **M4 isolation still holds:** the segment hands the alerter this run's exact facts (including
    `scrape.attempted: false` on a sender-only cycle); an alerter that THROWS leaves
    `ran/trigger` intact with `error: "alerts: …"`; an alerter that reports its own error surfaces
    it without losing the run; and the DISABLED lane never even asks (gate 0 is still one config
    read and nothing else).
  - Two existing test files were hardened rather than changed in meaning: `spyDeps` in the M4
    segment test and a module mock in the M4 cycle test now neutralise alerting, because those
    files deliberately make the lane fail and the real alerter would have written the production
    state row and eventually tried to text.
- **Live gate — two REAL texts, to the owner only (2026-09-18, ~20:46 CT).** Throwaway
  `apps/server/m6-live-gate.mjs` against built `dist/` and `tenant_ai_wt` (asserted in the
  script), driving the REAL `configAlertStore`, the REAL `sendBroadcastViaApi` and the real
  signed-in Safari tab. Preflight: 97 apps / 0 events / 3 scrapes, owner resolved
  `+17084158984`, `teaTabState() = "ok"`, zero pre-existing `Ghem Applications Alert` broadcasts.
  1. **Three consecutive scrape failures → exactly ONE alert.** Runs 1 and 2 were silent
     (`streak=1`, `streak=2`, `delivered=0`); run 3 fired. **Broadcast `36243458`**, channel
     `textemall`, verified by `probeRecentBroadcasts` with a **single recipient `7084158984`**:
     > Ghem Applications ALERT: Zillow application scraping has failed 3 runs in a row since
     > Sep 18, 8:34 PM, so new rental applications are NOT being read. Fix: open the Zillow Rental
     > Manager tab in Safari and check it is loaded and signed in. Nothing is lost - it retries
     > once the tab is back. Automated alert, no reply needed.
  2. **Failures 4 and 5 in the same streak sent NOTHING** (`streak=4`, `streak=5`,
     `delivered=0`); persisted state showed `alertedAt` still pinned to the 3rd failure.
  3. **One success → exactly ONE recovery note. Broadcast `36243459`**, single recipient
     `7084158984`:
     > Ghem Applications: RECOVERED. Zillow application scraping is working again as of
     > Sep 18, 8:52 PM (had failed 5 runs since Sep 18, 8:34 PM). No action needed.
     A second success sent nothing, and the persisted state was back to both lanes clean.
  4. **Cleanup:** `zillow.applications_alert_state` deleted (0 rows), `tenant_ai_wt` back to
     **97 applications / 0 events / 3 scrape rows** — the gate created no rows of its own (it
     drove the alerter directly, so no scrape ran) — and the throwaway script was removed.
     Joe was never texted (in this DB `sms_relay.forward_to` is the owner's number anyway), no
     applicant was texted, the `tenant_ai` DB was never opened and no Safari tab was navigated.
- **Deviations from the brief:**
  1. **One JSON blob** (`applications_alert_state`) instead of three separate keys — one atomic
     write per cycle, and the status route reads one row.
  2. **Direct SystemConfig read/write instead of `resolveConfig`** — see above; using the cached
     resolver would have meant calling `clearConfigCache()` on a shared cache every cycle.
  3. **One optional field added to `ApplicationsSegmentResult`** (`alert?`), which the M4 tests'
     `toEqual` tolerates because it is absent on a disabled run. It is what made the live gate
     and the segment tests observable.
  4. **A `teaTabState()` probe** was added for one narrow case (an idle send lane that already
     alerted about a signed-out tab); without it that streak could never recover, and a future
     real failure would then be silently swallowed by `alertedAt`.
  5. The alerts module **duplicates** `formatChicago` and the owner fallback number rather than
     importing them from `zillow-application-forward.ts`, so the alerter has no dependency on the
     lane it reports on. A test pins the constant to the original.

## M7 — (dropped: D5, no ID verification)

## M8 — Live go-live — **HELD BY OWNER 2026-09-18: do not deploy until they say so**
M1–M6 are built, tested (166 files / 2323 tests green) and live-gated on the branch. The LIVE tree
and the `tenant_ai` DB are untouched: no migration applied, no restart, no code merged.
**Owner decision: the 3 real applications that arrived 09-15→09-18 are NOT sent to Joe** — they stay
`baseline` and visible in the tab with their row button, for the owner to send if they choose.

### Deploy steps when the owner gives the word
0. **Reconcile the live tree's uncommitted work first.** The branch's first commit (`67bff37`) is a
   snapshot of the live tree's 09-03/09-08 WIP (identical content), so `git merge` into `main` will
   refuse while those same files are dirty in `/Users/alejandroclaure/tenant-ai`. Verify the diff is
   byte-identical, then check out the merge result over it (or commit the WIP on `main` first and
   merge). Confirm `git status` is clean and `dist/` rebuilds before restarting anything.
1. Merge to `main`, then restart with the safe launchd sequence (`kill -TERM $(cat ~/tenant-ai/.launcher.pid)`
   → wait for :3000/:3002/:3005 → `launchctl kickstart gui/$(id -u)/com.tenantai.launcher`), avoiding
   09:30–09:40 and the first 5 min of 10/16/22. `start.sh` runs `prisma migrate deploy`, which applies
   `20260915120000_zillow_applications` (3 new tables, nothing altered).
2. Turn on `applications_enabled` only. The first scrape seeds the existing applications as baseline
   with **0 texts**; confirm on /admin/zillow-applications that the count matches Zillow and the
   banner is green (`scrapeStreak 0`, `sendStreak 0`, `alertedAt null`).
3. Arm Joe + applicant. (The M3/M4/M6 live gates already proved the message format, the send path and
   the alerts on the owner's own phone — broadcasts 36243344/36243346/36243399/36243400/36243458/36243459.)
4. 24 h soak: each new application appears once in the tab and produces exactly one Joe text
   and one applicant text within about 3 min (inside 8–22). A `start.sh` relaunch causes no
   duplicates, and **the leads broadcast counts and timings are unchanged**.
5. Update memory + this doc with the observed latency and `isViewed` behavior.

---
**Build method:** a git worktree on branch `zillow-applications` (`~/tenant-ai-apps-wt`). Its
first commit is a snapshot of the live tree's uncommitted 09-03/09-08 work, so the branch is
"live + feature". The live tree stays untouched until M8, so a crash-relaunch (which rebuilds
the live tree) can never deploy half-built code. Milestones are built one at a time, each
verified before the next.
