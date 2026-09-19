/**
 * Pure helpers shared by the Zillow Applications tab and its API routes
 * (plan M5). No React, no Prisma, no fetch — everything here is directly
 * testable, and the badge rules mirror the server's
 * `apps/server/src/routes/zillow-applications.ts` so the two can never drift
 * without a test noticing.
 */

export const MAX_APPLICANT_MESSAGE_CHARS = 1600;
export const MAX_SWEEP_MIN = 1440;

export const BOOLEAN_SETTING_FIELDS = ["enabled", "joeArmed", "applicantArmed", "ccOwner"] as const;
export type BooleanSettingField = (typeof BOOLEAN_SETTING_FIELDS)[number];

export interface SettingsPayload {
  enabled?: boolean;
  joeArmed?: boolean;
  applicantArmed?: boolean;
  ccOwner?: boolean;
  sweepMin?: number;
  applicantMessage?: string;
}

/**
 * Validate a settings payload. Every field is optional (the tab saves one
 * control at a time), but an empty payload is refused so a typo'd field name
 * can never look like a successful save.
 */
export function validateSettings(body: Record<string, unknown>): { payload: SettingsPayload; errors: string[] } {
  const payload: SettingsPayload = {};
  const errors: string[] = [];
  for (const field of BOOLEAN_SETTING_FIELDS) {
    const v = body[field];
    if (v === undefined) continue;
    if (typeof v !== "boolean") errors.push(`${field} must be a boolean`);
    else payload[field] = v;
  }
  if (body.sweepMin !== undefined) {
    const n = typeof body.sweepMin === "number" ? body.sweepMin : Number.parseInt(String(body.sweepMin), 10);
    if (!Number.isFinite(n) || Math.round(n) < 1 || Math.round(n) > MAX_SWEEP_MIN) {
      errors.push(`sweepMin must be 1–${MAX_SWEEP_MIN} minutes`);
    } else {
      payload.sweepMin = Math.round(n);
    }
  }
  if (body.applicantMessage !== undefined) {
    if (typeof body.applicantMessage !== "string") {
      errors.push("applicantMessage must be a string");
    } else {
      const text = body.applicantMessage.trim();
      if (!text) errors.push("applicantMessage cannot be empty");
      else if (text.length > MAX_APPLICANT_MESSAGE_CHARS) errors.push(`applicantMessage must be ${MAX_APPLICANT_MESSAGE_CHARS} characters or fewer`);
      else payload.applicantMessage = text;
    }
  }
  if (!Object.keys(payload).length && !errors.length) errors.push("no settings provided");
  return { payload, errors };
}

// ─── Wire shapes (what /internal/zillow-applications/* returns) ─────────────

export type ApplicationBadge = "new" | "sent" | "baseline" | "failed" | "ambiguous";

export interface ApplicantTextSummary {
  status: string;
  total: number;
  sent: number;
  sentAt: string | null;
}

export interface ApplicationListRow {
  id: string;
  zillowApplicationId: string;
  listingAlias: string;
  propertyText: string;
  propertyId: string | null;
  status: string | null;
  listStatus: string | null;
  submittedAt: string | null;
  isViewed: boolean | null;
  baseline: boolean;
  badge: ApplicationBadge;
  joeForwardStatus: string;
  joeForwardedAt: string | null;
  joeBroadcastId: number | null;
  joeForwardError: string | null;
  applicantName: string | null;
  applicantCount: number;
  coApplicantCount: number;
  answersReady: boolean;
  contactPhone: string | null;
  contactEmail: string | null;
  contactSource: string | null;
  contactLeadId: string | null;
  applicantText: ApplicantTextSummary;
  eventCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  firstScrapeId: string | null;
  zillowUrl: string;
}

export interface StoredApplicantView {
  applicantUserId: string;
  firstName: string | null;
  middleName?: string | null;
  lastName: string | null;
  applicantStatus?: string | null;
  submittedAt?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  contactSource?: string | null;
  summaryFetchedAt?: string | null;
  summaryError?: string | null;
  answers?: Record<string, unknown> | null;
}

export interface ApplicationEventRow {
  id: string;
  kind: string;
  applicantUserId: string;
  phones: unknown;
  message: string | null;
  status: string;
  broadcastId: number | null;
  attempts: number;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
  nextAttemptAt: string | null;
}

export interface ApplicationDetail extends ApplicationListRow {
  applicants: StoredApplicantView[];
  submittedApplicantIds: string[];
  invitedCoapplicants: unknown;
  statusFetchedAt: string | null;
  statusError: string | null;
  listSignature: string | null;
  lastScrapeId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScrapeRow {
  id: string;
  trigger: string;
  status: string;
  baseline: boolean;
  baselineStamped: boolean;
  listings: number;
  found: number;
  newApps: number;
  newCoApplicants: number;
  statusChanges: number;
  summariesFetched: number;
  eventsCreated: number;
  sent: number;
  failed: number;
  partial: boolean;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  applicationsIntroduced: number;
}

export interface ApplicationsStatus {
  config: {
    enabled: boolean;
    joeArmed: boolean;
    applicantArmed: boolean;
    ccOwner: boolean;
    sweepMin: number;
    applicantMessage: string;
    applicantMessageIsDefault: boolean;
    baselineAt: string | null;
  };
  counts: {
    total: number;
    badges: Record<ApplicationBadge, number>;
    events: Record<string, number>;
    stuck: number;
  };
  listings: Array<{ listingAlias: string; propertyText: string; count: number }>;
  lastScrape: ScrapeRow | null;
  lastSweepAt: string | null;
  nextSweepAt: string | null;
  scrapeRunning: boolean;
  tabs: { zillow: TabState; textEmAll: TabState };
  health: {
    ok: boolean;
    scrapeFailing: boolean;
    sendsFailing: boolean;
    /** M6 streaks. Optional so an older server's payload still type-checks. */
    scrapeStreak?: number;
    sendStreak?: number;
    alertedAt?: string | null;
    reasons: string[];
  };
  now: string;
}

// ─── Display ────────────────────────────────────────────────────────────────

export const BADGE_FILTERS: Array<{ value: "" | ApplicationBadge; label: string }> = [
  { value: "", label: "All statuses" },
  { value: "new", label: "New" },
  { value: "sent", label: "Sent to Joe" },
  { value: "baseline", label: "Baseline" },
  { value: "failed", label: "Failed" },
  { value: "ambiguous", label: "Ambiguous" },
];

export const BADGE_STYLES: Record<ApplicationBadge, string> = {
  new: "bg-blue-50 text-blue-700",
  sent: "bg-green-50 text-green-700",
  baseline: "bg-gray-100 text-gray-600",
  failed: "bg-red-50 text-red-700",
  ambiguous: "bg-amber-50 text-amber-800",
};

/** Short local time, e.g. "Sep 18, 3:04 PM". */
export function shortTime(value: string | Date | null | undefined): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** The badge's visible text — "SENT TO JOE <time>" carries the timestamp. */
export function badgeLabel(badge: ApplicationBadge, joeForwardedAt: string | null | undefined): string {
  if (badge === "sent") {
    const when = shortTime(joeForwardedAt);
    return when ? `SENT TO JOE ${when}` : "SENT TO JOE";
  }
  return badge.toUpperCase();
}

export const APPLICANT_TEXT_LABELS: Record<string, string> = {
  none: "—",
  sent: "texted",
  pending: "queued",
  sending: "sending…",
  waiting_contact: "no phone yet",
  failed: "failed",
  ambiguous: "unconfirmed",
  skipped: "skipped",
};

export type TabState = "ok" | "no_tab" | "needs_login";

export function tabLabel(name: string, state: TabState | undefined): string {
  if (state === "ok") return `${name}: signed in`;
  if (state === "needs_login") return `${name}: signed out — sign in in Safari`;
  return `${name}: no Safari tab open`;
}

/** Summarize a completed scrape-now for the banner. */
export function scrapeSummary(result: {
  ran?: boolean;
  trigger?: string | null;
  found?: number;
  newApps?: number;
  newCoApplicants?: number;
  summariesFetched?: number;
  sent?: number;
  failed?: number;
  needsLogin?: boolean;
  error?: string | null;
} | null | undefined): string {
  if (!result) return "Scrape returned nothing.";
  if (!result.ran) return "The applications lane is off — turn Enabled on first.";
  if (result.needsLogin) return "Zillow needs a signed-in Safari tab — sign in and try again.";
  const parts = [
    `${result.found ?? 0} application(s) seen`,
    `${result.newApps ?? 0} new`,
    `${result.newCoApplicants ?? 0} new co-applicant(s)`,
    `${result.summariesFetched ?? 0} answer set(s) fetched`,
  ];
  if (result.sent) parts.push(`${result.sent} text(s) sent`);
  if (result.failed) parts.push(`${result.failed} send(s) failed`);
  const head = `Scrape done: ${parts.join(", ")}.`;
  return result.error ? `${head} Problems: ${result.error}` : head;
}
