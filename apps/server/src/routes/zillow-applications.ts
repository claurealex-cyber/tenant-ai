import type { FastifyInstance, FastifyReply, preHandlerHookHandler } from "fastify";
import type { Prisma } from "@prisma/client";
import { resolveConfig, clearConfigCache, encrypt, configDbKey } from "@tenant-ai/shared";
import { prisma } from "../lib/prisma.js";
import { runExclusiveCycle, isCycleBusy } from "../services/zillow-cycle.js";
import { runApplicationsSegment, DEFAULT_SWEEP_MIN } from "../services/zillow-applications-segment.js";
import { resendJoeForward, sendJoeForwardForBaseline, DEFAULT_APPLICANT_MESSAGE, STUCK_ATTEMPTS } from "../services/zillow-application-forward.js";
import { readApplicants, EVENT_STATUS, EVENT_KIND, type StoredApplicant } from "../services/zillow-applications-ingest.js";
import { teaTabState } from "../services/tea-tab.js";
import { zillowTabState } from "../services/zillow-tab.js";
import { readAlertState, alertReasonLines } from "../services/zillow-applications-alerts.js";

/**
 * `/internal/zillow-applications/*` — the read + control surface behind the
 * dashboard's "Zillow Applications" tab (plan M5). Registered from
 * `internal.ts` with that file's own `requireInternalSecret` preHandler, which
 * is passed in rather than imported so the two modules stay acyclic.
 *
 * PII: these routes deliberately return applicant answers — that is the whole
 * point of the tab, and the caller is an authenticated admin session proxied
 * through the dashboard. What they must never do is *log* an applicant field;
 * nothing here writes to the console.
 *
 * Everything that mutates is POST. `scrape-now` runs the M4 segment inside
 * `runExclusiveCycle("wait", …)` so a manual scrape can never overlap a poll
 * cycle, and it does NOT hold the GUI lock (the sender takes that itself, and
 * it is not re-entrant).
 */

// ─── Badges (pure; mirrored by the dashboard's applications-ui.ts) ───────────

export const APPLICATION_BADGES = ["new", "sent", "baseline", "failed", "ambiguous"] as const;
export type ApplicationBadge = (typeof APPLICATION_BADGES)[number];

/**
 * The single rule for "what does this row show". Order matters: an outcome
 * (sent/failed/ambiguous) always wins over `baseline`, because a baseline row
 * the owner manually forwarded is no longer a backlog row.
 */
export function applicationBadge(row: { baseline: boolean; joeForwardStatus: string }): ApplicationBadge {
  if (row.joeForwardStatus === "sent") return "sent";
  if (row.joeForwardStatus === "failed") return "failed";
  if (row.joeForwardStatus === "ambiguous") return "ambiguous";
  if (row.baseline) return "baseline";
  return "new";
}

const OUTCOME_STATUSES = ["sent", "failed", "ambiguous"];

/** Badge filter → a Prisma where fragment. Unknown/empty filter → null (no filter). */
export function badgeWhere(filter: string | null | undefined): Prisma.ZillowApplicationWhereInput | null {
  switch (filter) {
    case "sent":
      return { joeForwardStatus: "sent" };
    case "failed":
      return { joeForwardStatus: "failed" };
    case "ambiguous":
      return { joeForwardStatus: "ambiguous" };
    case "baseline":
      return { baseline: true, joeForwardStatus: { notIn: OUTCOME_STATUSES } };
    case "new":
      return { baseline: false, joeForwardStatus: { notIn: OUTCOME_STATUSES } };
    default:
      return null;
  }
}

export function isApplicationBadge(v: unknown): v is ApplicationBadge {
  return typeof v === "string" && (APPLICATION_BADGES as readonly string[]).includes(v);
}

/** The Zillow deep link for a row — the tab's "Open in Zillow" action. */
export function zillowApplicationUrl(zillowApplicationId: string, listingAlias: string | null): string {
  const base = `https://www.zillow.com/rental-manager/applications/${encodeURIComponent(zillowApplicationId)}`;
  return listingAlias ? `${base}?propertyId=${encodeURIComponent(listingAlias)}` : base;
}

export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 25;

export function parsePaging(q: { page?: unknown; pageSize?: unknown }): { page: number; pageSize: number } {
  const rawPage = Number.parseInt(String(q.page ?? ""), 10);
  const rawSize = Number.parseInt(String(q.pageSize ?? ""), 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  return { page, pageSize };
}

/** Sweep clock → when the next full sweep is due. null when nothing has swept yet. */
export function nextSweepAt(lastSweepAt: Date | null, sweepMin: number): Date | null {
  if (!lastSweepAt) return null;
  return new Date(lastSweepAt.getTime() + Math.max(1, sweepMin) * 60_000);
}

export function parseSweepMin(raw: string | null | undefined): number {
  const n = Number.parseInt((raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SWEEP_MIN;
}

// ─── Settings validation (pure) ─────────────────────────────────────────────

export const SETTINGS_KEYS = {
  enabled: "applications_enabled",
  joeArmed: "applications_joe_armed",
  applicantArmed: "applications_applicant_armed",
  sweepMin: "applications_sweep_min",
  applicantMessage: "applications_applicant_message",
  ccOwner: "applications_cc_owner",
} as const;

export const MAX_APPLICANT_MESSAGE_CHARS = 1600;
export const MAX_SWEEP_MIN = 1440;

export interface SettingsBody {
  enabled?: unknown;
  joeArmed?: unknown;
  applicantArmed?: unknown;
  sweepMin?: unknown;
  applicantMessage?: unknown;
  ccOwner?: unknown;
}

export interface ParsedSettings {
  writes: Array<{ field: string; key: string; value: string }>;
  errors: string[];
}

/**
 * Validate a settings payload into SystemConfig writes. Every field is
 * optional — the tab saves one control at a time — but an empty payload is an
 * error, so a mis-typed field name can never look like a successful save.
 */
export function parseSettings(body: SettingsBody | null | undefined): ParsedSettings {
  const b = body ?? {};
  const writes: ParsedSettings["writes"] = [];
  const errors: string[] = [];
  const bool = (field: "enabled" | "joeArmed" | "applicantArmed" | "ccOwner") => {
    const v = b[field];
    if (v === undefined) return;
    if (typeof v !== "boolean") {
      errors.push(`${field} must be a boolean`);
      return;
    }
    writes.push({ field, key: configDbKey("zillow", SETTINGS_KEYS[field]), value: v ? "true" : "false" });
  };
  bool("enabled");
  bool("joeArmed");
  bool("applicantArmed");
  bool("ccOwner");

  if (b.sweepMin !== undefined) {
    const n = typeof b.sweepMin === "number" ? b.sweepMin : Number.parseInt(String(b.sweepMin), 10);
    if (!Number.isFinite(n) || Math.round(n) < 1 || Math.round(n) > MAX_SWEEP_MIN) {
      errors.push(`sweepMin must be 1–${MAX_SWEEP_MIN} minutes`);
    } else {
      writes.push({ field: "sweepMin", key: configDbKey("zillow", SETTINGS_KEYS.sweepMin), value: String(Math.round(n)) });
    }
  }

  if (b.applicantMessage !== undefined) {
    if (typeof b.applicantMessage !== "string") {
      errors.push("applicantMessage must be a string");
    } else {
      const text = b.applicantMessage.trim();
      if (!text) errors.push("applicantMessage cannot be empty");
      else if (text.length > MAX_APPLICANT_MESSAGE_CHARS) errors.push(`applicantMessage must be ${MAX_APPLICANT_MESSAGE_CHARS} characters or fewer`);
      else writes.push({ field: "applicantMessage", key: configDbKey("zillow", SETTINGS_KEYS.applicantMessage), value: text });
    }
  }

  if (!writes.length && !errors.length) errors.push("no settings provided");
  return { writes, errors };
}

// ─── Row shaping ────────────────────────────────────────────────────────────

interface EventRow {
  id: string;
  kind: string;
  applicationId: string;
  applicantUserId: string;
  phones: Prisma.JsonValue;
  message: string | null;
  status: string;
  broadcastId: number | null;
  attempts: number;
  error: string | null;
  scrapeId: string | null;
  createdAt: Date;
  sentAt: Date | null;
  nextAttemptAt: Date | null;
}

export interface ApplicantTextSummary {
  status: "none" | "sent" | "pending" | "waiting_contact" | "failed" | "ambiguous" | "skipped" | "sending";
  total: number;
  sent: number;
  sentAt: string | null;
}

/**
 * Collapse an application's applicant_followup events into one cell. Worst
 * state wins, so a row with one failure never reads as "sent".
 */
export function applicantTextSummary(events: Array<Pick<EventRow, "kind" | "status" | "sentAt">>): ApplicantTextSummary {
  const mine = events.filter((e) => e.kind === EVENT_KIND.applicantFollowup);
  const sent = mine.filter((e) => e.status === EVENT_STATUS.sent);
  const latest = sent.reduce<Date | null>((acc, e) => (e.sentAt && (!acc || e.sentAt > acc) ? e.sentAt : acc), null);
  const has = (s: string) => mine.some((e) => e.status === s);
  const status: ApplicantTextSummary["status"] = !mine.length
    ? "none"
    : has(EVENT_STATUS.failed)
      ? "failed"
      : has(EVENT_STATUS.ambiguous)
        ? "ambiguous"
        : has(EVENT_STATUS.sending)
          ? "sending"
          : has(EVENT_STATUS.pending)
            ? "pending"
            : has(EVENT_STATUS.pendingContact)
              ? "waiting_contact"
              : has(EVENT_STATUS.skipped) && !sent.length
                ? "skipped"
                : "sent";
  return { status, total: mine.length, sent: sent.length, sentAt: latest ? latest.toISOString() : null };
}

function applicantDisplayName(a: StoredApplicant | undefined): string | null {
  if (!a) return null;
  const parts = [a.firstName, a.middleName, a.lastName].filter((v): v is string => !!v && !!v.trim());
  return parts.length ? parts.join(" ") : null;
}

type ApplicationRow = Prisma.ZillowApplicationGetPayload<Record<string, never>>;

function shapeListRow(row: ApplicationRow, events: EventRow[]) {
  const applicants = readApplicants(row.applicants);
  const submitted = new Set(row.submittedApplicantIds ?? []);
  const primary = applicants.find((a) => !!a.applicantUserId && submitted.has(a.applicantUserId)) ?? applicants[0];
  return {
    id: row.id,
    zillowApplicationId: row.zillowApplicationId,
    listingAlias: row.listingAlias,
    propertyText: row.propertyText,
    propertyId: row.propertyId,
    status: row.status,
    listStatus: row.listStatus,
    submittedAt: row.submittedAt,
    isViewed: row.isViewed,
    baseline: row.baseline,
    badge: applicationBadge(row),
    joeForwardStatus: row.joeForwardStatus,
    joeForwardedAt: row.joeForwardedAt,
    joeBroadcastId: row.joeBroadcastId,
    joeForwardError: row.joeForwardError,
    applicantName: applicantDisplayName(primary),
    applicantCount: applicants.length,
    coApplicantCount: Math.max(0, applicants.length - 1),
    answersReady: applicants.some((a) => !!a.summaryFetchedAt),
    contactPhone: row.contactPhone,
    contactEmail: row.contactEmail,
    contactSource: row.contactSource,
    contactLeadId: row.contactLeadId,
    applicantText: applicantTextSummary(events),
    eventCount: events.length,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    firstScrapeId: row.firstScrapeId,
    zillowUrl: zillowApplicationUrl(row.zillowApplicationId, row.listingAlias),
  };
}

/** Does any applicant (or the property text) match this free-text search? */
export function rowMatchesSearch(
  row: { propertyText: string; zillowApplicationId: string; applicants: Prisma.JsonValue },
  needle: string,
): boolean {
  const q = needle.trim().toLowerCase();
  if (!q) return true;
  if (row.propertyText?.toLowerCase().includes(q)) return true;
  if (row.zillowApplicationId?.toLowerCase().includes(q)) return true;
  return readApplicants(row.applicants).some((a) => {
    const name = [a.firstName, a.middleName, a.lastName].filter(Boolean).join(" ").toLowerCase();
    return name.includes(q);
  });
}

/** Cap on rows scanned to resolve a name search (the table is ~100 rows live). */
export const SEARCH_SCAN_LIMIT = 5000;

// ─── Routes ─────────────────────────────────────────────────────────────────

export async function zillowApplicationsInternalRoutes(
  server: FastifyInstance,
  requireInternalSecret: preHandlerHookHandler,
): Promise<void> {
  const guard = { preHandler: requireInternalSecret };

  /** GET /internal/zillow-applications/status — config, counts, sweep clock, tab health. */
  server.get("/internal/zillow-applications/status", guard, async (_request, reply: FastifyReply) => {
    const [enabled, joeArmed, applicantArmed, ccOwner, sweepMinRaw, applicantMessage, baselineAt] = await Promise.all([
      resolveConfig("zillow", SETTINGS_KEYS.enabled),
      resolveConfig("zillow", SETTINGS_KEYS.joeArmed),
      resolveConfig("zillow", SETTINGS_KEYS.applicantArmed),
      resolveConfig("zillow", SETTINGS_KEYS.ccOwner),
      resolveConfig("zillow", SETTINGS_KEYS.sweepMin),
      resolveConfig("zillow", SETTINGS_KEYS.applicantMessage),
      resolveConfig("zillow", "applications_baseline_at"),
    ]);
    const sweepMin = parseSweepMin(sweepMinRaw);

    const [byStatus, listingGroups, lastScrape, lastSweep, runningScrape, eventGroups, stuckEvents] = await Promise.all([
      prisma.zillowApplication.groupBy({ by: ["joeForwardStatus", "baseline"], _count: { _all: true } }),
      prisma.zillowApplication.groupBy({ by: ["listingAlias", "propertyText"], _count: { _all: true } }),
      prisma.zillowApplicationScrape.findFirst({ orderBy: { startedAt: "desc" } }),
      prisma.zillowApplicationScrape.findFirst({ where: { trigger: "sweep" }, orderBy: { startedAt: "desc" } }),
      prisma.zillowApplicationScrape.findFirst({ where: { status: "running" }, orderBy: { startedAt: "desc" } }),
      prisma.zillowApplicationEvent.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.zillowApplicationEvent.count({ where: { attempts: { gte: STUCK_ATTEMPTS }, status: { notIn: [EVENT_STATUS.sent, EVENT_STATUS.skipped] } } }),
    ]);

    const badges: Record<ApplicationBadge, number> = { new: 0, sent: 0, baseline: 0, failed: 0, ambiguous: 0 };
    let total = 0;
    for (const g of byStatus) {
      const n = g._count._all;
      total += n;
      badges[applicationBadge({ baseline: g.baseline, joeForwardStatus: g.joeForwardStatus })] += n;
    }
    const events: Record<string, number> = {};
    let eventTotal = 0;
    for (const g of eventGroups) {
      events[g.status] = g._count._all;
      eventTotal += g._count._all;
    }

    const listings = [...listingGroups]
      .sort((a, b) => b._count._all - a._count._all)
      .map((g) => ({ listingAlias: g.listingAlias, propertyText: g.propertyText, count: g._count._all }));

    // Read-only URL probes. Both are a few ms and never touch the page.
    const [zillowTab, teaTab] = await Promise.all([zillowTabState(), teaTabState()]);
    // M6: the persisted failure streaks. `readAlertState` never throws, so a
    // missing/corrupt state row degrades to "healthy" instead of a 500.
    const alertState = await readAlertState();
    const statusNow = new Date();

    const reasons: string[] = [];
    if (lastScrape?.status === "failed") reasons.push(`Last scrape failed: ${lastScrape.error ?? "unknown error"}`);
    if (zillowTab !== "ok") reasons.push(zillowTab === "needs_login" ? "Zillow Rental Manager is signed out in Safari" : "No Zillow Rental Manager tab open in Safari");
    if (teaTab !== "ok") reasons.push(teaTab === "needs_login" ? "Text-Em-All is signed out in Safari" : "No Text-Em-All tab open in Safari");
    if (events[EVENT_STATUS.failed]) reasons.push(`${events[EVENT_STATUS.failed]} send(s) failed`);
    if (events[EVENT_STATUS.ambiguous]) reasons.push(`${events[EVENT_STATUS.ambiguous]} send(s) could not be confirmed`);
    if (stuckEvents) reasons.push(`${stuckEvents} send(s) stuck past ${STUCK_ATTEMPTS} attempts`);
    // "You have already been told" — without this the owner cannot tell an
    // alert fired, and would not know whether to expect another one.
    reasons.push(...alertReasonLines(alertState, statusNow));

    return reply.send({
      config: {
        enabled: enabled === "true",
        joeArmed: joeArmed === "true",
        applicantArmed: applicantArmed === "true",
        ccOwner: ccOwner !== "false",
        sweepMin,
        applicantMessage: applicantMessage ?? DEFAULT_APPLICANT_MESSAGE,
        applicantMessageIsDefault: !applicantMessage,
        baselineAt: baselineAt ?? null,
      },
      counts: { total, badges, events: { total: eventTotal, ...events }, stuck: stuckEvents },
      listings,
      lastScrape,
      lastSweepAt: lastSweep?.startedAt ?? null,
      nextSweepAt: nextSweepAt(lastSweep?.startedAt ?? null, sweepMin),
      scrapeRunning: !!runningScrape || isCycleBusy(),
      tabs: { zillow: zillowTab, textEmAll: teaTab },
      health: {
        ok: reasons.length === 0,
        scrapeFailing: lastScrape?.status === "failed",
        sendsFailing: !!(events[EVENT_STATUS.failed] || events[EVENT_STATUS.ambiguous] || stuckEvents),
        // M6 streaks: consecutive FAILING RUNS per half, and when the one alert
        // for the live streak(s) was sent (the newer of the two).
        scrapeStreak: alertState.scrape.streak,
        sendStreak: alertState.send.streak,
        alertedAt:
          [alertState.scrape.alertedAt, alertState.send.alertedAt]
            .filter((v): v is string => !!v)
            .sort()
            .pop() ?? null,
        reasons,
      },
      now: new Date().toISOString(),
    });
  });

  /**
   * GET /internal/zillow-applications/list — paginated applications, newest
   * first. Filters: listingAlias, badge status, scrapeId (new in that scrape),
   * q (applicant name / property / Zillow id).
   */
  server.get<{ Querystring: { page?: string; pageSize?: string; listingAlias?: string; status?: string; scrapeId?: string; q?: string } }>(
    "/internal/zillow-applications/list",
    guard,
    async (request, reply: FastifyReply) => {
      const q = request.query ?? {};
      if (q.status && !isApplicationBadge(q.status)) {
        return reply.code(400).send({ error: `status must be one of ${APPLICATION_BADGES.join(", ")}` });
      }
      const { page, pageSize } = parsePaging(q);
      const and: Prisma.ZillowApplicationWhereInput[] = [];
      if (q.listingAlias) and.push({ listingAlias: q.listingAlias });
      if (q.scrapeId) and.push({ firstScrapeId: q.scrapeId });
      const badge = badgeWhere(q.status);
      if (badge) and.push(badge);

      const search = (q.q ?? "").trim();
      if (search) {
        // Applicant names live inside a JSON column; narrow with the SQL
        // filters first, then match names in-process (the live table is ~100
        // rows — the scan cap keeps that honest if it ever is not).
        const candidates = await prisma.zillowApplication.findMany({
          where: and.length ? { AND: and } : {},
          select: { id: true, propertyText: true, zillowApplicationId: true, applicants: true },
          take: SEARCH_SCAN_LIMIT,
        });
        const ids = candidates.filter((c) => rowMatchesSearch(c, search)).map((c) => c.id);
        and.push({ id: { in: ids } });
      }

      const where: Prisma.ZillowApplicationWhereInput = and.length ? { AND: and } : {};
      const [total, rows] = await Promise.all([
        prisma.zillowApplication.count({ where }),
        prisma.zillowApplication.findMany({
          where,
          orderBy: [{ firstSeenAt: "desc" }, { createdAt: "desc" }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);
      const ids = rows.map((r) => r.id);
      const events = ids.length
        ? await prisma.zillowApplicationEvent.findMany({ where: { applicationId: { in: ids } }, orderBy: { createdAt: "asc" } })
        : [];
      const byApp = new Map<string, EventRow[]>();
      for (const e of events) {
        const list = byApp.get(e.applicationId);
        if (list) list.push(e);
        else byApp.set(e.applicationId, [e]);
      }

      return reply.send({
        applications: rows.map((r) => shapeListRow(r, byApp.get(r.id) ?? [])),
        page,
        pageSize,
        total,
        pageCount: Math.max(1, Math.ceil(total / pageSize)),
      });
    },
  );

  /** GET /internal/zillow-applications/detail?id= — one row, every stored field + its events. */
  server.get<{ Querystring: { id?: string } }>(
    "/internal/zillow-applications/detail",
    guard,
    async (request, reply: FastifyReply) => {
      const id = (request.query?.id ?? "").trim();
      if (!id) return reply.code(400).send({ error: "id is required" });
      const row = await prisma.zillowApplication.findUnique({ where: { id } });
      if (!row) return reply.code(404).send({ error: "no such application" });
      const events = await prisma.zillowApplicationEvent.findMany({
        where: { applicationId: id },
        orderBy: { createdAt: "asc" },
      });
      return reply.send({
        application: {
          ...shapeListRow(row, events),
          applicants: readApplicants(row.applicants),
          submittedApplicantIds: row.submittedApplicantIds,
          invitedCoapplicants: row.invitedCoapplicants,
          statusFetchedAt: row.statusFetchedAt,
          statusError: row.statusError,
          listSignature: row.listSignature,
          lastScrapeId: row.lastScrapeId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        },
        events,
      });
    },
  );

  /** GET /internal/zillow-applications/scrapes — scrape history (newest first). */
  server.get<{ Querystring: { limit?: string } }>(
    "/internal/zillow-applications/scrapes",
    guard,
    async (request, reply: FastifyReply) => {
      const raw = Number.parseInt(String(request.query?.limit ?? ""), 10);
      const take = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 100) : 25;
      const scrapes = await prisma.zillowApplicationScrape.findMany({ orderBy: { startedAt: "desc" }, take });
      // How many rows each scrape actually introduced, from the rows themselves
      // (the counter on the scrape row is what the ingest believed at the time).
      const ids = scrapes.map((s) => s.id);
      const grouped = ids.length
        ? await prisma.zillowApplication.groupBy({ by: ["firstScrapeId"], where: { firstScrapeId: { in: ids } }, _count: { _all: true } })
        : [];
      const introduced = new Map(grouped.map((g) => [g.firstScrapeId, g._count._all]));
      return reply.send({
        scrapes: scrapes.map((s) => ({ ...s, applicationsIntroduced: introduced.get(s.id) ?? 0 })),
      });
    },
  );

  /**
   * POST /internal/zillow-applications/scrape-now — force a full sweep now.
   * `lastSweepAt: null` defeats the interval; the segment never throws.
   */
  server.post("/internal/zillow-applications/scrape-now", guard, async (_request, reply: FastifyReply) => {
    const result = await runExclusiveCycle("wait", () =>
      runApplicationsSegment({ now: new Date(), trigger: "manual", rawLeads: null, lastSweepAt: null }),
    );
    return reply.send({ ok: !result.error, result });
  });

  /**
   * POST /internal/zillow-applications/send — the row buttons.
   * { applicationId, queueOnly?: boolean }. Default sends immediately
   * (M3 `sendJoeForwardForBaseline`); queueOnly just re-queues the event.
   */
  server.post<{ Body: { applicationId?: string; queueOnly?: boolean } }>(
    "/internal/zillow-applications/send",
    guard,
    async (request, reply: FastifyReply) => {
      const applicationId = (request.body?.applicationId ?? "").trim();
      if (!applicationId) return reply.code(400).send({ error: "applicationId is required" });
      try {
        if (request.body?.queueOnly === true) {
          const queued = await resendJoeForward(applicationId);
          return reply.send({ ok: true, queued: true, ...queued });
        }
        const outcome = await sendJoeForwardForBaseline(applicationId);
        return reply.send({ ok: outcome.result.sent > 0, queued: false, ...outcome });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.code(message.startsWith("no such application") ? 404 : 500).send({ error: message });
      }
    },
  );

  /**
   * POST /internal/zillow-applications/settings — the only writer of the
   * `zillow.applications_*` keys. Writes encrypted, then clears THIS process's
   * config cache so the change is live before the reply (the dashboard clears
   * its own).
   */
  server.post<{ Body: SettingsBody & { updatedBy?: string } }>(
    "/internal/zillow-applications/settings",
    guard,
    async (request, reply: FastifyReply) => {
      const { writes, errors } = parseSettings(request.body);
      if (errors.length) return reply.code(400).send({ error: errors.join("; "), errors });
      const updatedBy = typeof request.body?.updatedBy === "string" && request.body.updatedBy ? request.body.updatedBy.slice(0, 64) : "dashboard";
      const before: Record<string, string | null> = {};
      for (const w of writes) {
        before[w.field] = await resolveConfig("zillow", SETTINGS_KEYS[w.field as keyof typeof SETTINGS_KEYS]);
        const value = encrypt(w.value);
        await prisma.systemConfig.upsert({
          where: { key: w.key },
          create: { key: w.key, value, updatedBy },
          update: { value, updatedBy },
        });
      }
      clearConfigCache();
      return reply.send({
        ok: true,
        before,
        applied: Object.fromEntries(writes.map((w) => [w.field, w.value])),
      });
    },
  );
}
