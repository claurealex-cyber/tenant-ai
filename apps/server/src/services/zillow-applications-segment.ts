import { resolveConfig } from "@tenant-ai/shared";
import { prisma } from "../lib/prisma.js";
import {
  applicationIdFromLead,
  runApplicationsExtraction,
  ZillowApplicationsError,
  type ApplicationsExtractResult,
} from "./zillow-applications-extract.js";
import {
  applicationsNeedingStatus,
  ingestApplicationsScrape,
  knownApplicantPairs,
  recordApplicationsScrapeFailure,
} from "./zillow-applications-ingest.js";
import { runApplicationSends } from "./zillow-application-forward.js";
import { observeApplicationsRun, type AlertRunOutcome } from "./zillow-applications-alerts.js";

/**
 * M4 — the Zillow APPLICATIONS lane, packaged as ONE segment the poll cycle can
 * call in 3 lines.
 *
 * Owner decision D6 is the law here: this lane is purely additive and must never
 * be able to change what the leads broadcast does. Everything that can go wrong
 * is caught inside `runApplicationsSegment`, which NEVER throws and NEVER writes
 * to any existing table (`ZillowAutoRun`, `TextEmAllBatch`, `TextEmAllFire`,
 * `ZillowLead`, …). Its whole outcome lives in its own tables
 * (`ZillowApplicationScrape` / `ZillowApplicationEvent` / `ZillowApplication`)
 * and in the returned summary, which the caller is free to ignore.
 *
 * Shape of one segment run (all of it optional, all of it gated):
 *  1. `zillow.applications_enabled` off → return immediately. No config beyond
 *     that key is read, no Safari call is made, no row is written.
 *  2. FAST TRIGGER — the cycle already holds this poll's raw leads. Any lead
 *     that links an application id we have never stored is fetched right now
 *     (`onlyApplicationIds`, with the listing alias when the link carried one),
 *     so a brand-new application is forwarded within ~one poll.
 *  3. SWEEP — every `zillow.applications_sweep_min` minutes (default 30) an
 *     all-listings pass catches anything outside the 200-newest-leads window:
 *       a. list-only extraction (`statusFor: []` — NO status calls, so Zillow's
 *          isViewed flags are untouched for rows we already know),
 *       b. `applicationsNeedingStatus()` picks the rows that actually need a
 *          status call (new / changed / retry / missing-summary),
 *       c. a second extraction for exactly those ids with `known` =
 *          `knownApplicantPairs()`, so a summary is never re-read.
 *     Backfill rows (`reason: "summary"` — the 94 baseline rows seeded with
 *     `summaries:false`) are capped at SUMMARY_CHUNK per cycle and continue on
 *     the next sweep, so one cycle can never run long.
 *  4. SENDS — `runApplicationSends` runs on EVERY enabled cycle, even when the
 *     scrape part was skipped, so retries, backoff and ambiguity resolution keep
 *     moving. It takes `withGuiLock` itself, so the caller must NOT hold the GUI
 *     lock (it is not re-entrant).
 *  5. ALERTS (M6) — `observeApplicationsRun` turns this run into the two
 *     persisted failure streaks (scrape / send) and may text the OWNER once per
 *     streak. Last step, inside its own try/catch: it can change what the owner
 *     is TOLD, never what the cycle DOES.
 *
 * Sweep bookkeeping: the newest `ZillowApplicationScrape` row with
 * `trigger = "sweep"` IS the clock — `startedAt` is compared against
 * `applications_sweep_min`. No config key is written (no SystemConfig write, no
 * config-cache clear on the shared cache), and a FAILED sweep still lands a row,
 * so a broken Safari tab can never turn the sweep into a hot loop.
 */

/** Max applications whose summaries (answers) are back-filled in one cycle. */
export const SUMMARY_CHUNK = 25;
/** Default minutes between full all-listings sweeps. */
export const DEFAULT_SWEEP_MIN = 30;
/** Max events the sender picks up per cycle. */
export const SEND_LIMIT = 25;

export type SegmentScrapeTrigger = "fast" | "sweep";

export interface ApplicationsSegmentInput {
  now?: Date;
  /** The cycle's own trigger — informational only (this lane runs the same either way). */
  trigger?: "scheduled" | "manual" | "poll";
  /** Raw leadManagementTable objects this cycle already fetched. Never re-scraped here. */
  rawLeads?: unknown[] | null;
  /** Override the sweep clock (tests); default = newest `sweep` scrape row. */
  lastSweepAt?: Date | null;
  /** Override the per-cycle summary backfill cap (tests). */
  summaryChunk?: number;
}

export interface ApplicationsSegmentResult {
  /** false = the lane is off (or config could not be read): nothing at all happened. */
  ran: boolean;
  /** Which scrape ran last in this segment; null = sender-only cycle. */
  trigger: SegmentScrapeTrigger | null;
  /** Applications seen by the scrape(s) this cycle. */
  found: number;
  newApps: number;
  newCoApplicants: number;
  /** Summaries (applicant answers) read from Zillow this cycle. */
  summariesFetched: number;
  sent: number;
  failed: number;
  needsLogin: boolean;
  stuck: number;
  /** Everything that went wrong, joined. null = clean run. */
  error: string | null;
  /**
   * M6 alerting outcome for this run (streaks + anything actually sent to the
   * owner). Absent on a disabled run — the lane is off, so nothing was observed.
   */
  alert?: AlertRunOutcome;
}

export interface ApplicationsSegmentDeps {
  extract?: typeof runApplicationsExtraction;
  ingest?: typeof ingestApplicationsScrape;
  recordFailure?: typeof recordApplicationsScrapeFailure;
  needsStatus?: typeof applicationsNeedingStatus;
  knownPairs?: typeof knownApplicantPairs;
  send?: typeof runApplicationSends;
  /** M6 failure alerting (never throws; injected in tests). */
  observeRun?: typeof observeApplicationsRun;
  /** SystemConfig read (`zillow.<key>`). */
  config?: (key: string) => Promise<string | null>;
  /** Sweep clock source. */
  lastSweepAt?: () => Promise<Date | null>;
  /** Which of these application ids are already stored. */
  storedApplicationIds?: (ids: string[]) => Promise<Set<string>>;
}

const emptyResult = (): ApplicationsSegmentResult => ({
  ran: false,
  trigger: null,
  found: 0,
  newApps: 0,
  newCoApplicants: 0,
  summariesFetched: 0,
  sent: 0,
  failed: 0,
  needsLogin: false,
  stuck: 0,
  error: null,
});

const isTrue = (v: string | null | undefined): boolean => (v ?? "").trim().toLowerCase() === "true";

function sweepMinutes(raw: string | null | undefined): number {
  const n = parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SWEEP_MIN;
}

const detail = (err: unknown): string =>
  err instanceof ZillowApplicationsError
    ? err.message
    : err instanceof Error
      ? err.message
      : String(err);

/** true when the failure is "Safari is logged out" rather than a data problem. */
function isNeedsLogin(err: unknown): boolean {
  if (err instanceof ZillowApplicationsError) return err.kind === "needs-login";
  return /needs-login/.test(detail(err));
}

/** Newest sweep scrape row's `startedAt` — the sweep clock (see header). */
async function newestSweepAt(): Promise<Date | null> {
  const row = await prisma.zillowApplicationScrape.findFirst({
    where: { trigger: "sweep" },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  return row?.startedAt ?? null;
}

async function storedIds(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await prisma.zillowApplication.findMany({
    where: { zillowApplicationId: { in: ids } },
    select: { zillowApplicationId: true },
  });
  return new Set(rows.map((r) => r.zillowApplicationId));
}

/**
 * Application ids referenced by this cycle's raw leads (APPLICATION RECEIVED /
 * isApplicationCompleted), deduped, newest-first order preserved. The leads
 * PARSER is not involved and not modified — `applicationIdFromLead` only reads
 * the `nextStep.link.url` that is already on every raw lead object.
 */
export function applicationIdsFromLeads(
  rawLeads: unknown[] | null | undefined,
): Array<{ applicationId: string; listingAlias: string | null }> {
  if (!Array.isArray(rawLeads) || !rawLeads.length) return [];
  const seen = new Set<string>();
  const out: Array<{ applicationId: string; listingAlias: string | null }> = [];
  for (const raw of rawLeads) {
    const hit = applicationIdFromLead(raw);
    if (!hit || seen.has(hit.applicationId)) continue;
    seen.add(hit.applicationId);
    out.push(hit);
  }
  return out;
}

/**
 * Pick the application ids to call getApplicationStatus for, capping the
 * summary BACKFILL (rows whose only reason is "summary") at `chunk` per cycle.
 * new/changed/retry rows are never capped — they are the live signal.
 */
export function pickStatusIds(
  needs: Array<{ applicationId: string; reason: string }>,
  chunk: number,
): { ids: string[]; deferredSummaries: number } {
  const ids: string[] = [];
  let summaries = 0;
  let deferred = 0;
  for (const n of needs) {
    if (n.reason === "summary") {
      if (summaries >= chunk) {
        deferred++;
        continue;
      }
      summaries++;
    }
    ids.push(n.applicationId);
  }
  return { ids, deferredSummaries: deferred };
}

/** Best-effort: stamp the sender's outcome onto the scrape row this cycle created. */
async function stampScrape(scrapeId: string | null, sent: number, failed: number): Promise<void> {
  if (!scrapeId || (!sent && !failed)) return;
  await prisma.zillowApplicationScrape
    .update({ where: { id: scrapeId }, data: { sent, failed } })
    .catch(() => undefined);
}

/**
 * ONE applications-lane pass. NEVER throws — every failure is caught and
 * reported in `result.error`. Must be called WITHOUT the GUI lock held.
 */
export async function runApplicationsSegment(
  input: ApplicationsSegmentInput = {},
  deps: ApplicationsSegmentDeps = {},
): Promise<ApplicationsSegmentResult> {
  const out = emptyResult();
  const errors: string[] = [];
  const now = input.now ?? new Date();
  const cfg = deps.config ?? ((key: string) => resolveConfig("zillow", key));

  // ── Gate 0: the lane's own off-by-default switch. Nothing above this line
  // touched Safari or the database; nothing below runs while it is off.
  let enabled = false;
  try {
    enabled = isTrue(await cfg("applications_enabled"));
  } catch (err) {
    out.error = `config: ${detail(err)}`.slice(0, 500);
    return out;
  }
  if (!enabled) return out;
  out.ran = true;

  const extract = deps.extract ?? runApplicationsExtraction;
  const ingest = deps.ingest ?? ingestApplicationsScrape;
  const recordFailure = deps.recordFailure ?? recordApplicationsScrapeFailure;
  const needsStatus = deps.needsStatus ?? applicationsNeedingStatus;
  const knownPairs = deps.knownPairs ?? knownApplicantPairs;
  const send = deps.send ?? runApplicationSends;
  const sweepClock = deps.lastSweepAt ?? newestSweepAt;
  const idsInStore = deps.storedApplicationIds ?? storedIds;

  let joeArmed = false;
  let applicantArmed = false;
  let sweepMin = DEFAULT_SWEEP_MIN;
  try {
    joeArmed = isTrue(await cfg("applications_joe_armed"));
    applicantArmed = isTrue(await cfg("applications_applicant_armed"));
    sweepMin = sweepMinutes(await cfg("applications_sweep_min"));
  } catch (err) {
    errors.push(`config: ${detail(err)}`);
  }

  const rawLeads = Array.isArray(input.rawLeads) ? input.rawLeads : null;
  const chunk = Math.max(0, input.summaryChunk ?? SUMMARY_CHUNK);
  const last = { scrapeId: null as string | null };
  // M6 facts. `attempted` is what makes a sender-only cycle NOT reset a real
  // scrape streak; `failed` mirrors exactly the cases that land a
  // `status:"failed"` scrape row.
  const scrapeFacts = { attempted: false, failed: false, needsLogin: false };
  const sendFacts = { sent: 0, failed: 0, stuck: 0, needsLogin: false, threw: false };

  const applyIngest = (res: Awaited<ReturnType<typeof ingestApplicationsScrape>>, trigger: SegmentScrapeTrigger) => {
    last.scrapeId = res.scrapeId;
    out.trigger = trigger;
    out.found += res.found;
    out.newApps += res.newApps;
    out.newCoApplicants += res.newCoApplicants;
  };

  // ── 1. FAST TRIGGER ───────────────────────────────────────────────────────
  try {
    const linked = applicationIdsFromLeads(rawLeads);
    if (linked.length) {
      const known = await idsInStore(linked.map((l) => l.applicationId));
      const unknown = linked.filter((l) => !known.has(l.applicationId));
      if (unknown.length) {
        const startedAt = new Date();
        scrapeFacts.attempted = true;
        try {
          const res = await extract({
            onlyApplicationIds: unknown.map((u) => ({
              applicationId: u.applicationId,
              listingAlias: u.listingAlias,
            })),
            known: await knownPairs(),
          });
          out.summariesFetched += res.summariesFetched;
          applyIngest(await ingest(res, { trigger: "fast", rawLeads, now, startedAt }), "fast");
        } catch (err) {
          out.needsLogin ||= isNeedsLogin(err);
          scrapeFacts.failed = true;
          scrapeFacts.needsLogin ||= isNeedsLogin(err);
          errors.push(`fast: ${detail(err)}`);
          await recordFailure(err, { trigger: "fast", now, startedAt }).catch(() => undefined);
        }
      }
    }
  } catch (err) {
    scrapeFacts.attempted = true;
    scrapeFacts.failed = true;
    errors.push(`fast: ${detail(err)}`);
  }

  // ── 2. SWEEP (every applications_sweep_min) ───────────────────────────────
  try {
    const lastSweep = input.lastSweepAt !== undefined ? input.lastSweepAt : await sweepClock();
    const due = !lastSweep || now.getTime() - lastSweep.getTime() >= sweepMin * 60_000;
    if (due) {
      const startedAt = new Date();
      scrapeFacts.attempted = true;
      try {
        // (a) list-only: NO status calls, so Zillow's isViewed flags are safe.
        const listRun: ApplicationsExtractResult = await extract({ statusFor: [] });
        const needs = await needsStatus(listRun.applications);
        const { ids } = pickStatusIds(needs, chunk);
        if (ids.length) {
          // (b) status + summaries for exactly the rows that need them.
          const full = await extract({ statusFor: ids, known: await knownPairs() });
          out.summariesFetched += full.summariesFetched;
          applyIngest(await ingest(full, { trigger: "sweep", rawLeads, now, startedAt }), "sweep");
        } else {
          // Nothing needs a status call — ingest the list-only result so
          // lastSeenAt still advances and the sweep clock gets its row.
          applyIngest(await ingest(listRun, { trigger: "sweep", rawLeads, now, startedAt }), "sweep");
        }
      } catch (err) {
        out.needsLogin ||= isNeedsLogin(err);
        scrapeFacts.failed = true;
        scrapeFacts.needsLogin ||= isNeedsLogin(err);
        errors.push(`sweep: ${detail(err)}`);
        // A failed sweep STILL lands a `sweep` scrape row, so the clock advances
        // and a broken tab can never become a hot loop.
        await recordFailure(err, { trigger: "sweep", now, startedAt }).catch(() => undefined);
      }
    }
  } catch (err) {
    scrapeFacts.attempted = true;
    scrapeFacts.failed = true;
    errors.push(`sweep: ${detail(err)}`);
  }

  // ── 3. SENDS — every enabled cycle, scrape or no scrape ───────────────────
  try {
    const sends = await send({ now, limit: SEND_LIMIT, joeArmed, applicantArmed });
    out.sent = sends.sent;
    out.failed = sends.failed;
    out.stuck = sends.stuck;
    out.needsLogin ||= sends.needsLogin;
    sendFacts.sent = sends.sent;
    sendFacts.failed = sends.failed;
    sendFacts.stuck = sends.stuck;
    sendFacts.needsLogin = sends.needsLogin;
    await stampScrape(last.scrapeId, sends.sent, sends.failed);
  } catch (err) {
    sendFacts.threw = true;
    errors.push(`send: ${detail(err)}`);
  }

  // ── 4. ALERTS (M6) — last, and fully contained ────────────────────────────
  // The 09-14 incident was a cycle that "ran" while every send failed and
  // nobody was told. This step observes what just happened, advances the two
  // persisted streaks and may text the OWNER once. It never throws (its own
  // contract) and is caught again here, so the segment's never-throws /
  // never-breaks-the-leads-cycle guarantee is unchanged.
  try {
    out.alert = await (deps.observeRun ?? observeApplicationsRun)(
      { scrape: { ...scrapeFacts }, send: { ...sendFacts } },
      { now },
    );
    if (out.alert.error) errors.push(`alerts: ${out.alert.error}`);
  } catch (err) {
    errors.push(`alerts: ${detail(err)}`);
  }

  out.error = errors.length ? errors.join("; ").slice(0, 500) : null;
  return out;
}
