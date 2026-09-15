import { Prisma, type ZillowApplication } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { resolveConfig, encrypt, configDbKey, clearConfigCache } from "@tenant-ai/shared";
import {
  applicationIdFromLead,
  type ApplicantRecord,
  type ApplicantSummary,
  type ApplicationRecord,
  type ApplicationsExtractResult,
} from "./zillow-applications-extract.js";
import { matchProperty, normalizePhoneE164, type MatchableProperty } from "./zillow-import.js";

/**
 * Zillow applications — storage + diff + baseline + contact resolution
 * (zillow-applications-forward-plan.md M2). No sending happens here: this
 * module only writes ZillowApplicationScrape / ZillowApplication /
 * ZillowApplicationEvent rows. M3 claims and sends the events; it never writes
 * TextEmAllBatch / TextEmAllFire (D4) and touches no existing lane (D6).
 *
 * Diff rules:
 *   - unknown application id → new app.
 *   - known id + a submitted applicant id we have not stored → co-applicant added.
 *   - status change → recorded on the row, never an event.
 *   - missing from a scrape → only `lastSeenAt` goes stale; rows are never deleted.
 *   - status failed/skipped → the row is stored but stays "waiting" (retryable);
 *     events are created only once its submitted applicants are known.
 *
 * Baseline (D2): while `zillow.applications_baseline_at` is unset, every row a
 * scrape stores is `baseline=true` and NO events are created; the first
 * complete (non-fast, non-partial, error-free) scrape then stamps the key.
 *
 * Contact (M1 follow-up): getApplicantSummary masks phone/email
 * (`***-***-****`, `***@***`) — masked values are never stored as contact.
 * The real phone comes from the leads scrape: (1) a raw lead whose
 * `nextStep.link.url` points at the application (`lead_link`), else (2) a
 * unique ZillowLead with the same name at the same property (`name_match`).
 */

// ─── Vocabulary (shared with M3/M5) ─────────────────────────────────────────

export type ScrapeTrigger = "fast" | "sweep" | "manual";
export type ContactSource = "lead_link" | "name_match";

export const EVENT_KIND = {
  joeForward: "joe_forward",
  joeCoapplicant: "joe_coapplicant",
  applicantFollowup: "applicant_followup",
} as const;
export type EventKind = (typeof EVENT_KIND)[keyof typeof EVENT_KIND];

/**
 * pending          — ready to send (applicant events: `phones` holds the number)
 * pending_contact  — applicant follow-up waiting for a phone (re-resolved every ingest; 7 days → skipped/no_phone)
 * sending          — claimed by M3 (conditional pending → sending update)
 * sent | failed | ambiguous | skipped — terminal / M3-resolved
 */
export const EVENT_STATUS = {
  pending: "pending",
  pendingContact: "pending_contact",
  sending: "sending",
  sent: "sent",
  failed: "failed",
  ambiguous: "ambiguous",
  skipped: "skipped",
} as const;

/** Row-level mirror of the Joe forward, for the dashboard. The event ledger is the source of truth for sends. */
export const JOE_STATUS = {
  baseline: "baseline", // backlog row — nobody texted unless "Send to Joe" is clicked (M5)
  waiting: "waiting", // stored, but its submitted applicants are not known yet (status failed/skipped)
  pending: "pending", // joe_forward event exists and is unsent
} as const;

/** An applicant follow-up with no phone after this long is skipped with error `no_phone`. */
export const CONTACT_EXPIRY_MS = 7 * 86_400_000;

export const BASELINE_CONFIG_KEY = "applications_baseline_at";

// ─── Stored JSON shapes ─────────────────────────────────────────────────────

/** getApplicantSummary answers as stored — masked phone/email removed. */
export interface StoredAnswers {
  status: string | null;
  submittedAt: string | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  /** Only ever a real, unmasked E.164 number (null today: D5 → Zillow masks it). */
  phone: string | null;
  phoneRaw: string | null;
  email: string | null;
  incomes: ApplicantSummary["incomes"];
  pets: ApplicantSummary["pets"];
  isSmoker: boolean | null;
  occupants: number | null;
  moveInDate: string | null;
  isMoveInDateFlexible: boolean | null;
  backgroundComment: string | null;
  creditComment: string | null;
}

export interface StoredApplicant {
  applicantUserId: string | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  applicantStatus: string | null;
  submittedAt: string | null;
  answers: StoredAnswers | null;
  summaryFetchedAt: string | null;
  summaryError: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  contactSource: ContactSource | null;
  contactLeadId: string | null;
}

// ─── Small pure helpers (exported for tests / M3 / M5) ──────────────────────

const isMasked = (v: string | null | undefined): boolean => typeof v === "string" && v.includes("*");

/** Drop masked contact fields — `***` must never be stored or shown as contact. */
export function sanitizeAnswers(s: ApplicantSummary): StoredAnswers {
  const phoneMasked = isMasked(s.phoneRaw) || isMasked(s.phone);
  return {
    status: s.status,
    submittedAt: s.submittedAt ? s.submittedAt.toISOString() : null,
    firstName: s.firstName,
    middleName: s.middleName,
    lastName: s.lastName,
    phone: phoneMasked ? null : s.phone,
    phoneRaw: phoneMasked ? null : s.phoneRaw,
    email: isMasked(s.email) ? null : s.email,
    incomes: s.incomes,
    pets: s.pets,
    isSmoker: s.isSmoker,
    occupants: s.occupants,
    moveInDate: s.moveInDate,
    isMoveInDateFlexible: s.isMoveInDateFlexible,
    backgroundComment: s.backgroundComment,
    creditComment: s.creditComment,
  };
}

/** Lowercased, accent-free, punctuation-free, single-spaced. */
export function normalizeName(s: string | null | undefined): string {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "first last" and "first middle last" name keys for an applicant (normalized). */
export function applicantNameKeys(a: { firstName: string | null; middleName?: string | null; lastName: string | null }): string[] {
  const f = normalizeName(a.firstName);
  const l = normalizeName(a.lastName);
  if (!f || !l) return [];
  const out = [`${f} ${l}`];
  const m = normalizeName(a.middleName);
  if (m) out.push(`${f} ${m} ${l}`, `${f} ${m[0]} ${l}`);
  return out;
}

const addrTokens = (s: string) => normalizeName(s.replace(/#/g, " ")).split(" ").filter(Boolean);

/** Street tokens of a listing text ("100 Fake St #2, Springfield, IL 60000" → [100, fake, st]). */
function streetTokens(listingText: string): string[] {
  const first = listingText.split(",")[0] ?? "";
  const street = first.split(/#|\b(?:apt|unit|ste|suite)\b/i)[0] ?? "";
  return addrTokens(street);
}

/**
 * Same property? The application's listing street (number + name, unit
 * ignored) must appear token-for-token in the lead's listing text
 * ("2615 W 61st St #61 Chicago, IL 60629"). Needs ≥2 street tokens.
 */
export function samePropertyText(applicationText: string, leadText: string): boolean {
  const street = streetTokens(applicationText);
  if (street.length < 2 || !street.some((t) => /\d/.test(t))) return false;
  const lead = new Set(addrTokens(leadText));
  return street.every((t) => lead.has(t));
}

/** Fingerprint of a getActiveApplications row: list status + applicant count + applicant statuses. */
export function listSignature(app: Pick<ApplicationRecord, "status" | "applicants">): string {
  const statuses = app.applicants.map((a) => (a.applicantStatus ?? "").toLowerCase()).sort();
  return JSON.stringify([app.status ?? null, app.applicants.length, statuses]);
}

/** Parse the stored applicants JSON defensively. */
export function readApplicants(v: Prisma.JsonValue | null | undefined): StoredApplicant[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Prisma.JsonObject => !!x && typeof x === "object" && !Array.isArray(x))
    .map((o) => ({
      applicantUserId: typeof o.applicantUserId === "string" ? o.applicantUserId : null,
      firstName: typeof o.firstName === "string" ? o.firstName : null,
      middleName: typeof o.middleName === "string" ? o.middleName : null,
      lastName: typeof o.lastName === "string" ? o.lastName : null,
      applicantStatus: typeof o.applicantStatus === "string" ? o.applicantStatus : null,
      submittedAt: typeof o.submittedAt === "string" ? o.submittedAt : null,
      answers: o.answers && typeof o.answers === "object" && !Array.isArray(o.answers) ? (o.answers as unknown as StoredAnswers) : null,
      summaryFetchedAt: typeof o.summaryFetchedAt === "string" ? o.summaryFetchedAt : null,
      summaryError: typeof o.summaryError === "string" ? o.summaryError : null,
      contactPhone: typeof o.contactPhone === "string" ? o.contactPhone : null,
      contactEmail: typeof o.contactEmail === "string" ? o.contactEmail : null,
      contactSource: o.contactSource === "lead_link" || o.contactSource === "name_match" ? o.contactSource : null,
      contactLeadId: typeof o.contactLeadId === "string" ? o.contactLeadId : null,
    }));
}

const nameEq = (a: { firstName: string | null; lastName: string | null }, b: { firstName: string | null; lastName: string | null }) =>
  normalizeName(a.firstName) === normalizeName(b.firstName) && normalizeName(a.lastName) === normalizeName(b.lastName);

/**
 * Merge the scrape's applicants into the stored ones. Answers + contact are
 * carried over (a summary is fetched once per applicant, so later scrapes
 * come back without one). Stored submitted applicants the list no longer
 * shows are kept; unmatched invite-only entries are dropped (the list is the
 * truth for invites).
 */
export function mergeApplicants(prev: StoredApplicant[], incoming: ApplicantRecord[], now: Date): StoredApplicant[] {
  const used = new Set<number>();
  const out: StoredApplicant[] = [];
  for (const r of incoming) {
    let idx = r.applicantUserId ? prev.findIndex((p, i) => !used.has(i) && p.applicantUserId === r.applicantUserId) : -1;
    if (idx < 0) idx = prev.findIndex((p, i) => !used.has(i) && (p.applicantUserId == null || r.applicantUserId == null) && nameEq(p, r));
    const p = idx >= 0 ? prev[idx] : null;
    if (idx >= 0) used.add(idx);
    out.push({
      applicantUserId: r.applicantUserId ?? p?.applicantUserId ?? null,
      firstName: r.firstName ?? p?.firstName ?? null,
      middleName: r.middleName ?? p?.middleName ?? null,
      lastName: r.lastName ?? p?.lastName ?? null,
      applicantStatus: r.applicantStatus ?? p?.applicantStatus ?? null,
      submittedAt: r.submittedAt ? r.submittedAt.toISOString() : (p?.submittedAt ?? null),
      answers: r.summary ? sanitizeAnswers(r.summary) : (p?.answers ?? null),
      summaryFetchedAt: r.summary ? now.toISOString() : (p?.summaryFetchedAt ?? null),
      summaryError: r.summary ? null : (r.summaryError ?? p?.summaryError ?? null),
      contactPhone: p?.contactPhone ?? null,
      contactEmail: p?.contactEmail ?? null,
      contactSource: p?.contactSource ?? null,
      contactLeadId: p?.contactLeadId ?? null,
    });
  }
  prev.forEach((p, i) => {
    if (!used.has(i) && p.applicantUserId) out.push(p);
  });
  return out;
}

/** The primary applicant: the first submitted id's applicant, else the first completed one, else the first. */
export function primaryApplicantIndex(applicants: StoredApplicant[], submittedIds: string[]): number {
  for (const id of submittedIds) {
    const i = applicants.findIndex((a) => a.applicantUserId === id);
    if (i >= 0) return i;
  }
  const done = applicants.findIndex((a) => /^(completed|submitted)$/i.test(a.applicantStatus ?? ""));
  if (done >= 0) return done;
  return applicants.length ? 0 : -1;
}

const asJson = (v: unknown) => v as Prisma.InputJsonValue;

// ─── Baseline store ─────────────────────────────────────────────────────────

export interface BaselineStore {
  /** The stamp (ISO) or null while unset. */
  get(): Promise<string | null>;
  stamp(iso: string): Promise<void>;
}

/**
 * The real store: `zillow.<fieldKey>` in SystemConfig (encrypted, like every
 * other config write). `fieldKey` is injectable so tests can use an isolated key.
 */
export function configBaselineStore(fieldKey: string = BASELINE_CONFIG_KEY): BaselineStore {
  return {
    async get() {
      return (await resolveConfig("zillow", fieldKey))?.trim() || null;
    },
    async stamp(iso: string) {
      const key = configDbKey("zillow", fieldKey);
      const value = encrypt(iso);
      await prisma.systemConfig.upsert({
        where: { key },
        create: { key, value, updatedBy: "zillow-applications" },
        update: { value, updatedBy: "zillow-applications" },
      });
      clearConfigCache();
    },
  };
}

// ─── Ingest ─────────────────────────────────────────────────────────────────

export interface IngestOptions {
  trigger: ScrapeTrigger;
  /** Raw leadManagementTable lead objects from this cycle (contact source #1). */
  rawLeads?: unknown[] | null;
  now?: Date;
  /** When the extraction started (scrape row `startedAt`). Default `now`. */
  startedAt?: Date;
  /** Baseline state; default = `zillow.applications_baseline_at` in SystemConfig. */
  baselineStore?: BaselineStore;
}

export interface IngestResult {
  scrapeId: string;
  /** Rows first stored by this scrape (baseline or not). */
  newApps: number;
  newCoApplicants: number;
  statusChanges: number;
  eventsCreated: number;
  found: number;
  baseline: boolean;
  baselineStamped: boolean;
  contacts: ContactResolutionSummary;
}

interface AppOutcome {
  created: boolean;
  coApplicants: number;
  statusChanged: boolean;
  eventsCreated: number;
}

interface IngestCtx {
  now: Date;
  scrapeId: string;
  baselineMode: boolean;
  properties: MatchableProperty[];
  defaultPropertyId: string | null;
}

type StoredRow = ZillowApplication;

const statusKnownOf = (a: ApplicationRecord) => !a.statusError && !a.statusSkipped;
const applicantsKnownOf = (a: ApplicationRecord) => statusKnownOf(a) && a.submittedApplicantIds.length > 0;

function newAppEvents(rowId: string, submittedIds: string[], scrapeId: string): Prisma.ZillowApplicationEventCreateManyInput[] {
  return [
    { kind: EVENT_KIND.joeForward, applicationId: rowId, applicantUserId: "", status: EVENT_STATUS.pending, scrapeId },
    ...submittedIds.map((uid) => ({
      kind: EVENT_KIND.applicantFollowup,
      applicationId: rowId,
      applicantUserId: uid,
      status: EVENT_STATUS.pendingContact,
      scrapeId,
    })),
  ];
}

function coApplicantEvents(rowId: string, newIds: string[], scrapeId: string): Prisma.ZillowApplicationEventCreateManyInput[] {
  return newIds.flatMap((uid) => [
    { kind: EVENT_KIND.joeCoapplicant, applicationId: rowId, applicantUserId: uid, status: EVENT_STATUS.pending, scrapeId },
    { kind: EVENT_KIND.applicantFollowup, applicationId: rowId, applicantUserId: uid, status: EVENT_STATUS.pendingContact, scrapeId },
  ]);
}

async function createApplication(app: ApplicationRecord, ctx: IngestCtx): Promise<AppOutcome | null> {
  const known = applicantsKnownOf(app);
  const statusKnown = statusKnownOf(app);
  const baseline = ctx.baselineMode;
  const data: Prisma.ZillowApplicationCreateManyInput = {
    zillowApplicationId: app.applicationId,
    listingAlias: app.listingAlias,
    propertyText: app.propertyText,
    propertyId: matchProperty(app.propertyText, ctx.properties, ctx.defaultPropertyId),
    status: app.overallStatus,
    listStatus: app.status,
    submittedAt: app.submittedAt,
    isViewed: app.isViewed,
    applicants: asJson(mergeApplicants([], app.applicants, ctx.now)),
    submittedApplicantIds: statusKnown ? app.submittedApplicantIds : [],
    ...(statusKnown ? { invitedCoapplicants: asJson(app.invitedCoapplicants) } : {}),
    listSignature: statusKnown && app.inList ? listSignature(app) : null,
    statusFetchedAt: statusKnown ? ctx.now : null,
    statusError: app.statusError ?? null,
    baseline,
    joeForwardStatus: baseline ? JOE_STATUS.baseline : known ? JOE_STATUS.pending : JOE_STATUS.waiting,
    firstScrapeId: ctx.scrapeId,
    lastScrapeId: ctx.scrapeId,
    firstSeenAt: ctx.now,
    lastSeenAt: ctx.now,
  };
  // INSERT … ON CONFLICT DO NOTHING: a concurrent ingest that already created
  // this id makes it return no row → null → the caller re-reads and diffs.
  return prisma.$transaction(async (tx) => {
    const [row] = await tx.zillowApplication.createManyAndReturn({ data: [data], skipDuplicates: true, select: { id: true } });
    if (!row) return null;
    let eventsCreated = 0;
    if (!baseline && known) {
      eventsCreated = (await tx.zillowApplicationEvent.createMany({ data: newAppEvents(row.id, app.submittedApplicantIds, ctx.scrapeId), skipDuplicates: true })).count;
    }
    return { created: true, coApplicants: 0, statusChanged: false, eventsCreated };
  });
}

async function updateApplication(prev: StoredRow, app: ApplicationRecord, ctx: IngestCtx, touchOnly: string[]): Promise<AppOutcome> {
  const none: AppOutcome = { created: false, coApplicants: 0, statusChanged: false, eventsCreated: 0 };
  if (app.statusSkipped) {
    // List-only row: bump lastSeenAt only — list-level fields stay as they were
    // at the last status fetch so applicationsNeedingStatus() still sees the change.
    touchOnly.push(prev.id);
    return none;
  }
  if (app.statusError) {
    await prisma.zillowApplication.update({
      where: { id: prev.id },
      data: { statusError: app.statusError, lastSeenAt: ctx.now, lastScrapeId: ctx.scrapeId },
    });
    return none;
  }

  const prevIds = prev.submittedApplicantIds ?? [];
  const prevEstablished = prev.statusFetchedAt != null && prevIds.length > 0;
  const known = applicantsKnownOf(app);
  const newIds = app.submittedApplicantIds.filter((id) => !prevIds.includes(id));
  const statusChanged =
    prev.statusFetchedAt != null &&
    ((prev.status ?? null) !== (app.overallStatus ?? null) || (app.inList && (prev.listStatus ?? null) !== (app.status ?? null)));

  const events: Prisma.ZillowApplicationEventCreateManyInput[] = [];
  let coApplicants = 0;
  let joeForwardStatus = prev.joeForwardStatus;
  if (known && !prevEstablished) {
    // First time its applicants are known (it was stored while status failed/skipped).
    if (!prev.baseline) {
      events.push(...newAppEvents(prev.id, app.submittedApplicantIds, ctx.scrapeId));
      if (joeForwardStatus === JOE_STATUS.waiting) joeForwardStatus = JOE_STATUS.pending;
    }
  } else if (known && newIds.length > 0) {
    // Co-applicant(s) submitted after we stored the application. Also on
    // baseline rows: the co-applicant is a NEW submission after go-live (D3).
    coApplicants = newIds.length;
    events.push(...coApplicantEvents(prev.id, newIds, ctx.scrapeId));
  }

  const data: Prisma.ZillowApplicationUpdateInput = {
    listingAlias: app.listingAlias || prev.listingAlias,
    ...(app.propertyText ? { propertyText: app.propertyText } : {}),
    ...(prev.propertyId == null && app.propertyText ? { propertyId: matchProperty(app.propertyText, ctx.properties, ctx.defaultPropertyId) } : {}),
    status: app.overallStatus,
    ...(app.inList ? { listStatus: app.status, listSignature: listSignature(app) } : {}),
    submittedAt: app.submittedAt ?? prev.submittedAt,
    isViewed: app.isViewed ?? prev.isViewed,
    applicants: asJson(mergeApplicants(readApplicants(prev.applicants), app.applicants, ctx.now)),
    submittedApplicantIds: [...new Set([...prevIds, ...app.submittedApplicantIds])],
    invitedCoapplicants: asJson(app.invitedCoapplicants),
    statusFetchedAt: ctx.now,
    statusError: null,
    joeForwardStatus,
    lastSeenAt: ctx.now,
    lastScrapeId: ctx.scrapeId,
  };
  const eventsCreated = await prisma.$transaction(async (tx) => {
    await tx.zillowApplication.update({ where: { id: prev.id }, data });
    return events.length ? (await tx.zillowApplicationEvent.createMany({ data: events, skipDuplicates: true })).count : 0;
  });
  return { created: false, coApplicants, statusChanged, eventsCreated };
}

/** Dedupe by id, preferring the record whose status call succeeded. */
function dedupeApplications(apps: ApplicationRecord[]): ApplicationRecord[] {
  const byId = new Map<string, ApplicationRecord>();
  for (const a of apps) {
    if (!a.applicationId) continue;
    const cur = byId.get(a.applicationId);
    if (!cur || (!statusKnownOf(cur) && statusKnownOf(a))) byId.set(a.applicationId, a);
  }
  return [...byId.values()];
}

/**
 * Store one extraction result: a ZillowApplicationScrape row, upserted
 * ZillowApplication rows, and (outside baseline) the send-ledger events.
 * Idempotent: the same scrape twice creates nothing the second time, and a
 * concurrent double-ingest yields one row and one event per kind (unique keys).
 * A thrown error marks the scrape row failed and never stamps the baseline.
 */
export async function ingestApplicationsScrape(result: ApplicationsExtractResult, opts: IngestOptions): Promise<IngestResult> {
  const now = opts.now ?? new Date();
  const store = opts.baselineStore ?? configBaselineStore();
  const baselineMode = !(await store.get());
  const apps = dedupeApplications(result.applications);

  const scrape = await prisma.zillowApplicationScrape.create({
    data: {
      trigger: opts.trigger,
      status: "running",
      baseline: baselineMode,
      listings: result.listings.length,
      found: apps.length,
      partial: result.partial,
      summariesFetched: result.summariesFetched,
      rawJsonPath: result.rawJsonPath || null,
      startedAt: opts.startedAt ?? now,
    },
  });

  try {
    const properties: MatchableProperty[] = await prisma.property.findMany({
      where: { isActive: true },
      select: { id: true, name: true, address: true, smsIntakeEnabled: true },
    });
    const defaultPropertyId = (await resolveConfig("zillow", "default_property_id"))?.trim() || null;
    const ctx: IngestCtx = { now, scrapeId: scrape.id, baselineMode, properties, defaultPropertyId };

    const existing = new Map(
      (await prisma.zillowApplication.findMany({ where: { zillowApplicationId: { in: apps.map((a) => a.applicationId) } } })).map((r) => [r.zillowApplicationId, r]),
    );

    let newApps = 0;
    let newCoApplicants = 0;
    let statusChanges = 0;
    let eventsCreated = 0;
    const touchOnly: string[] = [];
    for (const app of apps) {
      let prev = existing.get(app.applicationId) ?? null;
      let outcome: AppOutcome | null = null;
      if (!prev) {
        outcome = await createApplication(app, ctx);
        if (!outcome) prev = await prisma.zillowApplication.findUnique({ where: { zillowApplicationId: app.applicationId } });
      }
      if (!outcome && prev) outcome = await updateApplication(prev, app, ctx, touchOnly);
      if (!outcome) continue;
      if (outcome.created) newApps++;
      newCoApplicants += outcome.coApplicants;
      if (outcome.statusChanged) statusChanges++;
      eventsCreated += outcome.eventsCreated;
    }
    if (touchOnly.length) {
      await prisma.zillowApplication.updateMany({ where: { id: { in: touchOnly } }, data: { lastSeenAt: now, lastScrapeId: scrape.id } });
    }

    const contacts = await resolveApplicationContacts({ rawLeads: opts.rawLeads, now });

    // Stamp only after a COMPLETE picture: a fast (subset) scrape, a partial
    // list, a listing error or an unreachable only-mode id could leave backlog
    // applications unstored — they would text as "new" after the stamp.
    const complete =
      opts.trigger !== "fast" &&
      !result.partial &&
      result.listingErrors.length === 0 &&
      result.missingApplicationIds.length === 0 &&
      result.listings.length > 0;
    let baselineStamped = false;
    if (baselineMode && complete) {
      await store.stamp(now.toISOString());
      baselineStamped = true;
    }

    await prisma.zillowApplicationScrape.update({
      where: { id: scrape.id },
      data: {
        status: "done",
        newApps,
        newCoApplicants,
        statusChanges,
        eventsCreated,
        baselineStamped,
        finishedAt: new Date(),
      },
    });
    return { scrapeId: scrape.id, newApps, newCoApplicants, statusChanges, eventsCreated, found: apps.length, baseline: baselineMode, baselineStamped, contacts };
  } catch (err) {
    await prisma.zillowApplicationScrape
      .update({
        where: { id: scrape.id },
        data: { status: "failed", error: `ingest failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500), finishedAt: new Date() },
      })
      .catch(() => undefined);
    throw err;
  }
}

/** A scrape whose extraction threw (no result to ingest): recorded for history/alerting, never stamps the baseline. */
export async function recordApplicationsScrapeFailure(error: unknown, opts: { trigger: ScrapeTrigger; now?: Date; startedAt?: Date }): Promise<string> {
  const now = opts.now ?? new Date();
  const row = await prisma.zillowApplicationScrape.create({
    data: {
      trigger: opts.trigger,
      status: "failed",
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      startedAt: opts.startedAt ?? now,
      finishedAt: now,
    },
  });
  return row.id;
}

// ─── Which list rows need a status call (M4 — status calls flip isViewed) ───

export interface NeedsStatus {
  applicationId: string;
  listingAlias: string;
  /** new = unknown id · retry = status never succeeded / last failed · changed = list fingerprint differs · summary = a submitted applicant has no stored answers yet */
  reason: "new" | "changed" | "retry" | "summary";
}

/**
 * Given list rows (e.g. a `statusFor: []` list-only extraction), return the
 * applications that need getApplicationStatus: unknown ids, stored rows whose
 * status never succeeded / last failed, and rows whose list fingerprint
 * (list status, applicant count, applicant statuses) differs from the one
 * stored at the last status fetch, plus rows with a submitted applicant whose
 * summary answers are not stored yet (e.g. a `summaries:false` baseline seed;
 * summaries are only read in a run that also reads that app's status).
 * Unchanged rows are skipped.
 */
export async function applicationsNeedingStatus(listRows: ApplicationRecord[]): Promise<NeedsStatus[]> {
  const rows = listRows.filter((r) => r.applicationId);
  if (!rows.length) return [];
  const stored = new Map(
    (
      await prisma.zillowApplication.findMany({
        where: { zillowApplicationId: { in: rows.map((r) => r.applicationId) } },
        select: { zillowApplicationId: true, statusError: true, statusFetchedAt: true, submittedApplicantIds: true, listSignature: true, applicants: true },
      })
    ).map((r) => [r.zillowApplicationId, r]),
  );
  const out: NeedsStatus[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.applicationId)) continue;
    seen.add(r.applicationId);
    const s = stored.get(r.applicationId);
    let reason: NeedsStatus["reason"] | null = null;
    if (!s) reason = "new";
    else if (s.statusError || !s.statusFetchedAt || s.submittedApplicantIds.length === 0) reason = "retry";
    else if (r.inList && s.listSignature !== listSignature(r)) reason = "changed";
    else {
      const stored = readApplicants(s.applicants);
      if (s.submittedApplicantIds.some((id) => !stored.find((a) => a.applicantUserId === id)?.answers)) reason = "summary";
    }
    if (reason) out.push({ applicationId: r.applicationId, listingAlias: r.listingAlias, reason });
  }
  return out;
}

/**
 * (applicationId, applicantUserId) pairs whose summary answers are stored —
 * pass as the extractor's `known` so a summary is never re-read (M4).
 */
export async function knownApplicantPairs(): Promise<Array<{ applicationId: string; applicantUserId: string }>> {
  const rows = await prisma.zillowApplication.findMany({ select: { zillowApplicationId: true, applicants: true } });
  const out: Array<{ applicationId: string; applicantUserId: string }> = [];
  for (const r of rows) {
    for (const a of readApplicants(r.applicants)) {
      if (a.applicantUserId && a.answers) out.push({ applicationId: r.zillowApplicationId, applicantUserId: a.applicantUserId });
    }
  }
  return out;
}

// ─── Contact resolution ─────────────────────────────────────────────────────

export interface ContactResolutionSummary {
  leadLinked: number;
  nameMatched: number;
  eventsUpgraded: number;
  eventsExpired: number;
}

interface LinkedLead {
  phone: string;
  email: string | null;
  name: string;
}

/** applicationId → the raw leads linking to it (phone-bearing only, deduped by phone). */
export function indexLeadLinks(rawLeads: unknown[] | null | undefined): Map<string, LinkedLead[]> {
  const out = new Map<string, LinkedLead[]>();
  for (const raw of rawLeads ?? []) {
    const link = applicationIdFromLead(raw);
    if (!link) continue;
    const ri = ((raw as Record<string, unknown>)?.renterInfo ?? {}) as Record<string, unknown>;
    const phone = normalizePhoneE164(typeof ri.renterPhoneNumber === "string" ? ri.renterPhoneNumber : null);
    if (!phone) continue;
    const emailRaw = typeof ri.renterRelayEmailAddress === "string" ? ri.renterRelayEmailAddress.trim() : "";
    const list = out.get(link.applicationId) ?? [];
    if (list.some((l) => l.phone === phone)) continue;
    list.push({ phone, email: emailRaw && !isMasked(emailRaw) ? emailRaw : null, name: normalizeName(typeof ri.renterName === "string" ? ri.renterName : "") });
    out.set(link.applicationId, list);
  }
  return out;
}

const leadNameMatches = (leadName: string, a: StoredApplicant) => !!leadName && applicantNameKeys(a).includes(leadName);

/**
 * Resolve applicant phone/email for stored applications and move applicant
 * follow-ups between `pending_contact` and `pending`. Runs on every ingest:
 * rows still missing contact, rows with `pending_contact` events and rows the
 * current leads link to are (re)checked. Order: lead link (wins, and upgrades
 * a name match) → unique same-name same-property ZillowLead → none. After
 * CONTACT_EXPIRY_MS a still-unresolved follow-up is `skipped` / `no_phone`.
 */
export async function resolveApplicationContacts(opts: { rawLeads?: unknown[] | null; now?: Date } = {}): Promise<ContactResolutionSummary> {
  const now = opts.now ?? new Date();
  const links = indexLeadLinks(opts.rawLeads);
  const summary: ContactResolutionSummary = { leadLinked: 0, nameMatched: 0, eventsUpgraded: 0, eventsExpired: 0 };

  const rows = await prisma.zillowApplication.findMany({
    where: {
      OR: [
        { contactPhone: null },
        { events: { some: { status: EVENT_STATUS.pendingContact } } },
        ...(links.size ? [{ zillowApplicationId: { in: [...links.keys()] } }] : []),
      ],
    },
    select: {
      id: true,
      zillowApplicationId: true,
      propertyText: true,
      applicants: true,
      submittedApplicantIds: true,
      contactPhone: true,
      contactEmail: true,
      contactSource: true,
      contactLeadId: true,
      events: { where: { status: EVENT_STATUS.pendingContact }, select: { id: true, applicantUserId: true } },
    },
  });

  // ZillowLead pools, loaded once and only when needed.
  let leadPool: Array<{ id: string; phone: string; email: string | null; name: string; propertyText: string }> | null = null;
  const loadLeadPool = async () => {
    if (!leadPool) {
      leadPool = (
        await prisma.zillowLead.findMany({
          where: { phone: { not: null } },
          select: { id: true, phone: true, email: true, nameKey: true, propertyText: true },
        })
      ).map((l) => ({ id: l.id, phone: l.phone!, email: l.email, name: normalizeName(l.nameKey), propertyText: l.propertyText }));
    }
    return leadPool;
  };

  for (const row of rows) {
    const applicants = readApplicants(row.applicants);
    let changed = false;

    // (1) Lead links.
    const linked = links.get(row.zillowApplicationId) ?? [];
    if (linked.length && applicants.length) {
      const assigned = new Map<number, LinkedLead>();
      for (const l of linked) {
        const hits = applicants.map((a, i) => (leadNameMatches(l.name, a) ? i : -1)).filter((i) => i >= 0);
        if (hits.length === 1 && !assigned.has(hits[0])) assigned.set(hits[0], l);
      }
      if (linked.length === 1 && assigned.size === 0) {
        // The lone lead carrying this application's link is the person who inquired → primary.
        const p = primaryApplicantIndex(applicants, row.submittedApplicantIds);
        if (p >= 0) assigned.set(p, linked[0]);
      }
      if (assigned.size) {
        const pool = await loadLeadPool();
        for (const [i, l] of assigned) {
          const a = applicants[i];
          if (a.contactSource === "lead_link") continue; // stable once linked
          const byPhone = pool.filter((z) => z.phone === l.phone);
          const lead = byPhone.find((z) => samePropertyText(row.propertyText, z.propertyText)) ?? byPhone[0] ?? null;
          applicants[i] = { ...a, contactPhone: l.phone, contactEmail: l.email ?? lead?.email ?? null, contactSource: "lead_link", contactLeadId: lead?.id ?? null };
          summary.leadLinked++;
          changed = true;
        }
      }
    }

    // (2) Name + property match, only when exactly one phone matches.
    const unresolved = applicants.map((a, i) => (a.contactPhone ? -1 : i)).filter((i) => i >= 0);
    if (unresolved.length) {
      const pool = await loadLeadPool();
      for (const i of unresolved) {
        const keys = applicantNameKeys(applicants[i]);
        if (!keys.length) continue;
        const hits = pool.filter((z) => keys.includes(z.name) && samePropertyText(row.propertyText, z.propertyText));
        const phones = new Set(hits.map((h) => h.phone));
        if (phones.size !== 1) continue;
        const lead = hits[0];
        if (applicants.some((o, j) => j !== i && o.contactPhone === lead.phone)) continue; // already someone else's number
        applicants[i] = { ...applicants[i], contactPhone: lead.phone, contactEmail: lead.email, contactSource: "name_match", contactLeadId: lead.id };
        summary.nameMatched++;
        changed = true;
      }
    }

    const p = primaryApplicantIndex(applicants, row.submittedApplicantIds);
    const primary = p >= 0 ? applicants[p] : null;
    const top = {
      contactPhone: primary?.contactPhone ?? null,
      contactEmail: primary?.contactEmail ?? null,
      contactSource: primary?.contactSource ?? null,
      contactLeadId: primary?.contactLeadId ?? null,
    };
    const topChanged =
      top.contactPhone !== row.contactPhone || top.contactEmail !== row.contactEmail || top.contactSource !== row.contactSource || top.contactLeadId !== row.contactLeadId;
    if (changed || topChanged) {
      await prisma.zillowApplication.update({ where: { id: row.id }, data: { applicants: asJson(applicants), ...top } });
    }

    // Upgrade waiting follow-ups whose applicant now has a phone (conditional: never races M3's claim).
    for (const ev of row.events) {
      const a = applicants.find((x) => x.applicantUserId === ev.applicantUserId);
      if (!a?.contactPhone) continue;
      const r = await prisma.zillowApplicationEvent.updateMany({
        where: { id: ev.id, status: EVENT_STATUS.pendingContact },
        data: { status: EVENT_STATUS.pending, phones: asJson([a.contactPhone]), error: null },
      });
      summary.eventsUpgraded += r.count;
    }
  }

  summary.eventsExpired = (
    await prisma.zillowApplicationEvent.updateMany({
      where: { status: EVENT_STATUS.pendingContact, createdAt: { lt: new Date(now.getTime() - CONTACT_EXPIRY_MS) } },
      data: { status: EVENT_STATUS.skipped, error: "no_phone" },
    })
  ).count;
  return summary;
}
