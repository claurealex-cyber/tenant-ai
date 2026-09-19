import type { Prisma } from "@prisma/client";
import { resolveConfig } from "@tenant-ai/shared";
import { prisma } from "../lib/prisma.js";
import { withGuiLock } from "../lib/gui-lock.js";
import { sanitizeForSms } from "./relay-guards.js";
import {
  classifyBroadcastFailure,
  probeRecentBroadcasts,
  sendBroadcastViaApi,
  type BroadcastResult,
  type ProbeResult,
} from "./textemall-broadcast-api.js";
import {
  EVENT_KIND,
  EVENT_STATUS,
  primaryApplicantIndex,
  readApplicants,
  type StoredApplicant,
  type StoredAnswers,
} from "./zillow-applications-ingest.js";

/**
 * Zillow applications — message formatting + sending via Text-Em-All
 * (zillow-applications-forward-plan.md M3).
 *
 * M2 writes the ledger (`ZillowApplicationEvent`); this module CLAIMS those
 * rows and sends them. It calls `sendBroadcastViaApi` / `probeRecentBroadcasts`
 * and never modifies them, never writes `TextEmAllBatch` / `TextEmAllFire`
 * (D4: this lane has no caps and counts toward no other lane's ceiling), and
 * touches no existing relay (D6). Quiet hours / cadence are the cycle's job
 * (M4) — nothing here looks at the clock except for retry backoff.
 *
 * Exactly-once shape:
 *   pending --(conditional update, attempts+1)--> sending --> sent | failed | ambiguous
 *                                                        \-> pending (+ nextAttemptAt backoff)
 * A send whose outcome cannot be known (`classifyBroadcastFailure` = ambiguous)
 * is NEVER blind-retried: it parks in `ambiguous` and the next run probes
 * Text-Em-All for a broadcast on this lane's name with the same recipients.
 * If that can't be proven the row stays `ambiguous` for a human to resolve in
 * the tab (M5) — a double-text is worse than a late one.
 */

// ─── Constants ──────────────────────────────────────────────────────────────

/** Ghem's Text-Em-All number caps a broadcast at 1,600 characters (D1). */
export const MAX_MESSAGE_CHARS = 1600;

/** Broadcast names — per lane, so ambiguity resolution can never cross-match. */
export const JOE_BROADCAST_NAME = "Ghem Application Forward";
export const APPLICANT_BROADCAST_NAME = "Ghem Applicant Follow-up";

export const DEFAULT_OWNER_CHECK_PHONE = "+17084158984";

export const DEFAULT_APPLICANT_MESSAGE =
  "Hi! Thanks for submitting your application with Ghem Properties — we've received it and will follow up with next steps shortly. Reply here with any questions.";

/** Retry backoff: 1m, 2m, 4m … capped. No attempt ceiling (see STUCK_ATTEMPTS). */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 30 * 60_000;

/**
 * There is deliberately NO ceiling that drops an event: after this many
 * attempts it stays `pending` and is surfaced (result.stuck + an error prefix)
 * so the tab/alerting can show it instead of it disappearing.
 */
export const STUCK_ATTEMPTS = 10;
const STUCK_PREFIX = "NEEDS ATTENTION";

/** A `sending` row older than this lost its process — re-park it as ambiguous. */
export const SENDING_STALE_MS = 15 * 60_000;

/** How far back a probe will look for the broadcast an ambiguous send may have created. */
export const PROBE_LOOKBACK_MS = 30 * 60_000;

const E164 = /^\+1\d{10}$/;
const JOE_KINDS: string[] = [EVENT_KIND.joeForward, EVENT_KIND.joeCoapplicant];

const digitsOf = (p: string) => p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const asJson = (v: unknown) => v as Prisma.InputJsonValue;

export function backoffMs(attempts: number): number {
  const n = Math.max(1, attempts);
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
}

// ─── Formatters (pure) ──────────────────────────────────────────────────────

/** The application fields the Joe message needs (a subset of the Prisma row). */
export interface ForwardApplication {
  propertyText: string;
  submittedAt: Date | string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  applicants: unknown;
  submittedApplicantIds: string[];
}

function truncate(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** "5665 W 95th St, Oak Lawn, IL 60453" → "5665 W 95th St, Oak Lawn". */
export function shortAddress(propertyText: string): string {
  const parts = String(propertyText ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return "";
  return sanitizeForSms(parts.slice(0, 2).join(", "), 90);
}

/** "+17084158984" → "(708) 415-8984"; anything else comes back sanitized as-is. */
export function formatPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const d = digitsOf(phone);
  if (d.length !== 10) return sanitizeForSms(phone, 24) || null;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

/** Cents → "$4,200/mo"-style dollars (no ".00", never "$NaN"). */
export function formatUsd(cents: number | null | undefined): string | null {
  if (cents == null || !Number.isFinite(cents)) return null;
  const dollars = cents / 100;
  const frac = Math.round(cents) % 100 === 0 ? 0 : 2;
  return `$${dollars.toLocaleString("en-US", { minimumFractionDigits: frac, maximumFractionDigits: frac })}`;
}

/** "EMPLOYMENT" / "self_employment" → "Employment" / "Self Employment". */
export function formatIncomeType(type: string | null | undefined): string {
  const t = sanitizeForSms(String(type ?? ""), 40).replace(/[_-]+/g, " ").trim();
  if (!t) return "Income";
  return t
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** A Date/ISO string → "Sep 15, 9:03 AM" in America/Chicago. */
export function formatChicago(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toLocaleString("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * "2026-10-01" → "Oct 1" (or "Oct 1, 2027" when the year differs from the
 * submission's year, so a far-out move-in is never ambiguous). Parsed as UTC
 * parts so no timezone can shift the day.
 */
export function formatMoveIn(iso: string | null | undefined, submittedAt?: Date | string | null): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? "").trim());
  if (!m) return null;
  const [, y, mo, da] = m;
  const d = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(da)));
  if (!Number.isFinite(d.getTime())) return null;
  const base = d.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
  const submitted = submittedAt ? (submittedAt instanceof Date ? submittedAt : new Date(submittedAt)) : null;
  const submittedYear =
    submitted && Number.isFinite(submitted.getTime())
      ? Number(submitted.toLocaleDateString("en-US", { timeZone: "America/Chicago", year: "numeric" }))
      : null;
  return submittedYear != null && submittedYear === Number(y) ? base : `${base}, ${y}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Pet counts → "1 small dog, 2 cats"; null when there is no pet block. */
export function formatPetCounts(pets: StoredAnswers["pets"]): string | null {
  if (!pets) return null;
  const parts: string[] = [];
  if (pets.smallDogs > 0) parts.push(plural(pets.smallDogs, "small dog"));
  if (pets.mediumDogs > 0) parts.push(plural(pets.mediumDogs, "medium dog"));
  if (pets.largeDogs > 0) parts.push(plural(pets.largeDogs, "large dog"));
  if (pets.cats > 0) parts.push(plural(pets.cats, "cat"));
  if (pets.other > 0) parts.push(plural(pets.other, "other pet"));
  return parts.length ? parts.join(", ") : "None";
}

/** "First M. Last" from the summary answers, falling back to the list names. */
export function applicantName(a: StoredApplicant | null | undefined): string | null {
  if (!a) return null;
  const ans = a.answers;
  const first = sanitizeForSms(String(ans?.firstName ?? a.firstName ?? ""), 40);
  const middle = sanitizeForSms(String(ans?.middleName ?? a.middleName ?? ""), 40);
  const last = sanitizeForSms(String(ans?.lastName ?? a.lastName ?? ""), 40);
  const parts = [first, middle ? `${middle.charAt(0)}.` : "", last].filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

interface FieldBlockOpts {
  /** Max chars for each free-text comment; 0 omits the comment lines. */
  commentMax: number;
  /** Max chars for the pets description; 0 omits the description. */
  petsMax: number;
  phone: string | null;
  email: string | null;
  submittedAt: Date | string | null;
}

/** The per-applicant field block shared by the Joe forward and the co-applicant note. */
function fieldBlock(a: StoredApplicant | null, o: FieldBlockOpts): string[] {
  const lines: string[] = [];
  const ans = a?.answers ?? null;

  const name = applicantName(a);
  if (name) lines.push(`Name: ${name}`);

  // Contact: the phone is the one thing Joe always needs a statement about —
  // masked Zillow values are never stored (M2), so null means "not resolved yet".
  const phoneText = formatPhone(o.phone);
  const contact: string[] = [phoneText ? `Phone: ${phoneText}` : "Phone: not available yet (see Zillow)"];
  const email = o.email ? sanitizeForSms(o.email, 60) : "";
  if (email) contact.push(`Email: ${email}`);
  lines.push(contact.join("  "));

  const submitted = formatChicago(o.submittedAt ?? ans?.submittedAt ?? null);
  if (submitted) lines.push(`Submitted: ${submitted}`);

  const incomes = (ans?.incomes ?? []).filter((i) => i && (i.type != null || i.monthlyCents != null));
  if (incomes.length) {
    const parts = incomes.map((i) => {
      const amount = formatUsd(i.monthlyCents);
      return amount ? `${formatIncomeType(i.type)} ${amount}/mo` : formatIncomeType(i.type);
    });
    const totalCents = incomes.reduce((n, i) => n + (i.monthlyCents ?? 0), 0);
    const total = incomes.filter((i) => i.monthlyCents != null).length > 1 ? formatUsd(totalCents) : null;
    lines.push(`Income: ${parts.join("; ")}${total ? ` (total ${total}/mo)` : ""}`);
  }

  const mid: string[] = [];
  const moveIn = formatMoveIn(ans?.moveInDate, o.submittedAt ?? ans?.submittedAt ?? null);
  if (moveIn) mid.push(`Move-in: ${moveIn}${ans?.isMoveInDateFlexible ? " (flexible)" : ""}`);
  if (ans?.occupants != null) mid.push(`Occupants: ${ans.occupants}`);
  if (ans?.isSmoker != null) mid.push(`Smoker: ${ans.isSmoker ? "Yes" : "No"}`);
  if (mid.length) lines.push(mid.join("  "));

  const pets = formatPetCounts(ans?.pets ?? null);
  if (pets) {
    const desc = ans?.pets?.description ? sanitizeForSms(ans.pets.description, 1500) : "";
    const shown = desc && o.petsMax > 0 ? truncate(desc, o.petsMax) : "";
    lines.push(`Pets: ${pets}${shown ? ` — "${shown}"` : ""}`);
  }

  if (o.commentMax > 0) {
    const bg = ans?.backgroundComment ? sanitizeForSms(ans.backgroundComment, 1200) : "";
    if (bg) lines.push(`Background note: "${truncate(bg, o.commentMax)}"`);
    const cr = ans?.creditComment ? sanitizeForSms(ans.creditComment, 1200) : "";
    if (cr) lines.push(`Credit note: "${truncate(cr, o.commentMax)}"`);
  }

  return lines;
}

/**
 * Fit a rendered message under MAX_MESSAGE_CHARS by trimming, in order:
 * the free-text comments, then the pets description, then a hard truncate.
 */
const COMMENT_LADDER = [Number.POSITIVE_INFINITY, 600, 400, 300, 200, 150, 100, 60, 30, 0];
const PETS_LADDER = [Number.POSITIVE_INFINITY, 300, 150, 80, 40, 0];

function fit(render: (commentMax: number, petsMax: number) => string): string {
  let out = render(COMMENT_LADDER[0], PETS_LADDER[0]);
  if (out.length <= MAX_MESSAGE_CHARS) return out;
  for (const commentMax of COMMENT_LADDER.slice(1)) {
    out = render(commentMax, PETS_LADDER[0]);
    if (out.length <= MAX_MESSAGE_CHARS) return out;
  }
  for (const petsMax of PETS_LADDER.slice(1)) {
    out = render(0, petsMax);
    if (out.length <= MAX_MESSAGE_CHARS) return out;
  }
  return truncate(out, MAX_MESSAGE_CHARS);
}

/** Index of the applicant with this user id, else -1. */
const indexOfApplicant = (applicants: StoredApplicant[], uid: string) => applicants.findIndex((a) => a.applicantUserId === uid);

/** Co-applicant count: submitted applicants other than the primary one. */
function coApplicantCount(applicants: StoredApplicant[], submittedIds: string[]): number {
  const submitted = submittedIds.length ? submittedIds.length : applicants.filter((a) => /^(completed|submitted)$/i.test(a.applicantStatus ?? "")).length;
  return Math.max(0, submitted - 1);
}

/**
 * The message Mr. Joe gets for a NEW application. Empty fields are omitted
 * entirely — never "undefined", "null" or "$NaN". Capped at 1,600 chars.
 */
export function formatJoeMessage(app: ForwardApplication): string {
  const applicants = readApplicants(app.applicants as Prisma.JsonValue);
  const p = primaryApplicantIndex(applicants, app.submittedApplicantIds ?? []);
  const primary = p >= 0 ? applicants[p] : null;
  const address = shortAddress(app.propertyText);

  return fit((commentMax, petsMax) => {
    const lines = [`New Zillow application${address ? ` — ${address}` : ""}`];
    lines.push(
      ...fieldBlock(primary, {
        commentMax,
        petsMax,
        phone: app.contactPhone ?? primary?.contactPhone ?? null,
        email: app.contactEmail ?? primary?.contactEmail ?? null,
        submittedAt: app.submittedAt ?? null,
      }),
    );
    lines.push(`Co-applicants: ${coApplicantCount(applicants, app.submittedApplicantIds ?? [])}`);
    return lines.join("\n");
  });
}

/** The short note Joe gets when a co-applicant submits on an application he already has. */
export function formatCoApplicantMessage(app: ForwardApplication, applicant: StoredApplicant | null): string {
  const applicants = readApplicants(app.applicants as Prisma.JsonValue);
  const p = primaryApplicantIndex(applicants, app.submittedApplicantIds ?? []);
  const primaryName = applicantName(p >= 0 ? applicants[p] : null) ?? "the applicant";
  const address = shortAddress(app.propertyText);

  return fit((commentMax, petsMax) => {
    const lines = [`Co-applicant added to the ${address || "Zillow"} application (${primaryName})`];
    lines.push(
      ...fieldBlock(applicant, {
        commentMax,
        petsMax,
        phone: applicant?.contactPhone ?? null,
        email: applicant?.contactEmail ?? null,
        submittedAt: applicant?.submittedAt ?? null,
      }),
    );
    return lines.join("\n");
  });
}

/** The applicant follow-up text: `zillow.applications_applicant_message`, or the default. */
export async function formatApplicantFollowup(): Promise<string> {
  const raw = (await resolveConfig("zillow", "applications_applicant_message"))?.trim();
  return sanitizeForSms(raw || DEFAULT_APPLICANT_MESSAGE, MAX_MESSAGE_CHARS);
}

// ─── Recipients ─────────────────────────────────────────────────────────────

export interface JoeRecipients {
  phones: string[];
  /** Set when there is nobody to send to — the event is skipped with this reason. */
  skipReason: string | null;
}

/**
 * Who a Joe forward goes to: `sms_relay.forward_to` plus the owner check
 * number (`textemall.always_include_phone`, default +17084158984) unless
 * `zillow.applications_cc_owner` is "false".
 */
export async function resolveJoeRecipients(): Promise<JoeRecipients> {
  const forwardTo = (await resolveConfig("sms_relay", "forward_to"))?.trim() ?? "";
  const ccOwner = ((await resolveConfig("zillow", "applications_cc_owner"))?.trim() || "true").toLowerCase() !== "false";
  const ownerCheck = ((await resolveConfig("textemall", "always_include_phone"))?.trim() || DEFAULT_OWNER_CHECK_PHONE).trim();

  const phones: string[] = [];
  let skipReason: string | null = null;
  if (E164.test(forwardTo)) phones.push(forwardTo);
  else skipReason = forwardTo ? `forward_to is not E.164 (${forwardTo.length} chars)` : "sms_relay.forward_to is not set";

  if (ccOwner && E164.test(ownerCheck) && !phones.some((p) => digitsOf(p) === digitsOf(ownerCheck))) phones.push(ownerCheck);

  // The owner check alone is a delivery check, not a delivery: without a valid
  // forward_to the forward has no real recipient, so it is skipped with a reason.
  return { phones, skipReason: skipReason ?? (phones.length ? null : "no recipients") };
}

/** Phones that have opted out (any property) — never texted. */
async function optedOutSet(phones: string[]): Promise<Set<string>> {
  if (!phones.length) return new Set();
  const rows = await prisma.smsOptOut.findMany({ where: { phone: { in: phones } }, select: { phone: true } });
  return new Set(rows.map((r) => digitsOf(r.phone)));
}

// ─── Sending ────────────────────────────────────────────────────────────────

export interface ForwardDeps {
  send?: typeof sendBroadcastViaApi;
  probe?: typeof probeRecentBroadcasts;
  /** Injectable so tests never take the real process-wide GUI mutex. */
  guiLock?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}

export interface RunApplicationSendsOptions {
  now?: Date;
  /** Max events picked up in one run (default 25). */
  limit?: number;
  /** Restrict to these event ids (the M5 single-row buttons). */
  eventIds?: string[];
  /** M4 arming gates: an unarmed lane is simply not picked up. */
  joeArmed?: boolean;
  applicantArmed?: boolean;
}

export interface RunApplicationSendsResult {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
  ambiguous: number;
  /** Events put back to `pending` with a backoff (needs_login or retryable). */
  retried: number;
  /** Ambiguous events a probe proved had been sent. */
  resolved: number;
  /** Pending events past STUCK_ATTEMPTS — still pending, surfaced, never dropped. */
  stuck: number;
  /** Broadcasts actually handed to Text-Em-All. */
  broadcasts: number;
  needsLogin: boolean;
}

interface EventRow {
  id: string;
  kind: string;
  applicationId: string;
  applicantUserId: string;
  phones: Prisma.JsonValue;
  status: string;
  attempts: number;
  updatedAt: Date;
}

const emptyResult = (): RunApplicationSendsResult => ({
  claimed: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  ambiguous: 0,
  retried: 0,
  resolved: 0,
  stuck: 0,
  broadcasts: 0,
  needsLogin: false,
});

const phonesOf = (v: Prisma.JsonValue): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const laneName = (kind: string) => (JOE_KINDS.includes(kind) ? JOE_BROADCAST_NAME : APPLICANT_BROADCAST_NAME);

/** Mirror a joe_forward outcome onto the application row (the tab reads this). */
async function mirrorJoe(
  kind: string,
  applicationId: string,
  data: { joeForwardStatus: string; joeForwardedAt?: Date | null; joeBroadcastId?: number | null; joeForwardError?: string | null },
): Promise<void> {
  // Only the application-level forward mirrors: a later co-applicant note must
  // not overwrite "sent to Joe" for the original application. joe_coapplicant
  // outcomes live in the event ledger (M5 renders them per applicant).
  if (kind !== EVENT_KIND.joeForward) return;
  await prisma.zillowApplication.update({ where: { id: applicationId }, data }).catch(() => undefined);
}

/** Conditional pending → sending claim. True only when THIS caller won the row. */
async function claim(eventId: string): Promise<boolean> {
  const r = await prisma.zillowApplicationEvent.updateMany({
    where: { id: eventId, status: EVENT_STATUS.pending },
    data: { status: EVENT_STATUS.sending, attempts: { increment: 1 } },
  });
  return r.count === 1;
}

/** Back to `pending` with a backoff. Past STUCK_ATTEMPTS it stays pending and is flagged. */
async function retryLater(ev: EventRow, now: Date, detail: string, out: RunApplicationSendsResult): Promise<void> {
  const attempts = ev.attempts + 1;
  const stuck = attempts >= STUCK_ATTEMPTS;
  await prisma.zillowApplicationEvent.update({
    where: { id: ev.id },
    data: {
      status: EVENT_STATUS.pending,
      nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)),
      error: `${stuck ? `${STUCK_PREFIX} (${attempts} attempts): ` : ""}${detail}`.slice(0, 500),
    },
  });
  out.retried++;
  if (stuck) out.stuck++;
  await mirrorJoe(ev.kind, ev.applicationId, { joeForwardStatus: EVENT_STATUS.pending, joeForwardError: detail.slice(0, 500) });
}

async function markSent(ev: EventRow, now: Date, broadcastId: number, out: RunApplicationSendsResult): Promise<void> {
  await prisma.zillowApplicationEvent.update({
    where: { id: ev.id },
    data: { status: EVENT_STATUS.sent, broadcastId, sentAt: now, nextAttemptAt: null, error: null },
  });
  out.sent++;
  await mirrorJoe(ev.kind, ev.applicationId, {
    joeForwardStatus: EVENT_STATUS.sent,
    joeForwardedAt: now,
    joeBroadcastId: broadcastId,
    joeForwardError: null,
  });
}

async function markFailed(ev: EventRow, detail: string, out: RunApplicationSendsResult): Promise<void> {
  await prisma.zillowApplicationEvent.update({
    where: { id: ev.id },
    data: { status: EVENT_STATUS.failed, nextAttemptAt: null, error: detail.slice(0, 500) },
  });
  out.failed++;
  await mirrorJoe(ev.kind, ev.applicationId, { joeForwardStatus: EVENT_STATUS.failed, joeForwardError: detail.slice(0, 500) });
}

async function markSkipped(ev: EventRow, reason: string, out: RunApplicationSendsResult): Promise<void> {
  await prisma.zillowApplicationEvent.update({
    where: { id: ev.id },
    data: { status: EVENT_STATUS.skipped, nextAttemptAt: null, error: reason.slice(0, 500) },
  });
  out.skipped++;
  await mirrorJoe(ev.kind, ev.applicationId, { joeForwardStatus: EVENT_STATUS.skipped, joeForwardError: reason.slice(0, 500) });
}

async function markAmbiguous(ev: EventRow, detail: string, out: RunApplicationSendsResult): Promise<void> {
  await prisma.zillowApplicationEvent.update({
    where: { id: ev.id },
    data: { status: EVENT_STATUS.ambiguous, nextAttemptAt: null, error: detail.slice(0, 500) },
  });
  out.ambiguous++;
  await mirrorJoe(ev.kind, ev.applicationId, { joeForwardStatus: EVENT_STATUS.ambiguous, joeForwardError: detail.slice(0, 500) });
}

/**
 * Resolve `ambiguous` events (and anything stranded in `sending` by a crash)
 * against Text-Em-All's own broadcast list. An event is only proven sent when
 * EXACTLY ONE recent broadcast on its lane name, created in the lookback
 * window, matches its recipient set and is not already claimed by another
 * event. Anything less certain stays `ambiguous` for manual resolution (M5) —
 * it is never auto-resent.
 */
export async function resolveAmbiguousEvents(
  opts: { now?: Date; eventIds?: string[] } = {},
  deps: ForwardDeps = {},
): Promise<{ resolved: number; unresolved: number; needsLogin: boolean }> {
  const now = opts.now ?? new Date();
  const probe = deps.probe ?? probeRecentBroadcasts;
  const guiLock = deps.guiLock ?? withGuiLock;

  // A row left `sending` by a killed process: we cannot know whether TEA got
  // it, so it becomes ambiguous (probe-resolvable) rather than lost or resent.
  await prisma.zillowApplicationEvent.updateMany({
    where: { status: EVENT_STATUS.sending, updatedAt: { lt: new Date(now.getTime() - SENDING_STALE_MS) } },
    data: { status: EVENT_STATUS.ambiguous, error: "stale sending (process restart) — probing" },
  });

  const events = await prisma.zillowApplicationEvent.findMany({
    where: { status: EVENT_STATUS.ambiguous, ...(opts.eventIds ? { id: { in: opts.eventIds } } : {}) },
    orderBy: { updatedAt: "asc" },
    select: { id: true, kind: true, applicationId: true, applicantUserId: true, phones: true, status: true, attempts: true, updatedAt: true },
  });
  if (!events.length) return { resolved: 0, unresolved: 0, needsLogin: false };

  // Broadcast ids already attributed to an event can never be a second event's proof.
  const claimedIds = new Set(
    (await prisma.zillowApplicationEvent.findMany({ where: { broadcastId: { not: null } }, select: { broadcastId: true } }))
      .map((r) => r.broadcastId)
      .filter((n): n is number => typeof n === "number"),
  );

  const probes = new Map<string, ProbeResult>();
  let resolved = 0;
  let unresolved = 0;
  let needsLogin = false;

  for (const ev of events) {
    const name = laneName(ev.kind);
    if (!probes.has(name)) probes.set(name, await guiLock("zillow-applications", () => probe({ name })));
    const res = probes.get(name)!;
    if (res.status !== "ok") {
      if (res.status === "needs_login") needsLogin = true;
      unresolved++;
      continue;
    }
    const want = new Set(phonesOf(ev.phones).map(digitsOf).filter((d) => d.length === 10));
    const since = ev.updatedAt.getTime() - PROBE_LOOKBACK_MS;
    const hits = res.broadcasts.filter((b) => {
      if (claimedIds.has(b.id)) return false;
      if (b.createdAtMs != null && b.createdAtMs < since) return false;
      const got = new Set(b.phones);
      return got.size === want.size && [...want].every((p) => got.has(p));
    });
    if (hits.length !== 1) {
      // 0 = no proof it went out; >1 = cannot attribute. Both stay ambiguous.
      unresolved++;
      continue;
    }
    claimedIds.add(hits[0].id);
    await prisma.zillowApplicationEvent.update({
      where: { id: ev.id },
      data: { status: EVENT_STATUS.sent, broadcastId: hits[0].id, sentAt: now, error: "resolved by broadcast probe" },
    });
    await mirrorJoe(ev.kind, ev.applicationId, {
      joeForwardStatus: EVENT_STATUS.sent,
      joeForwardedAt: now,
      joeBroadcastId: hits[0].id,
      joeForwardError: null,
    });
    resolved++;
  }
  return { resolved, unresolved, needsLogin };
}

/** One GUI-locked broadcast on this lane. */
async function sendBroadcast(
  name: string,
  phones: string[],
  message: string,
  deps: ForwardDeps,
): Promise<BroadcastResult> {
  const send = deps.send ?? sendBroadcastViaApi;
  const guiLock = deps.guiLock ?? withGuiLock;
  return guiLock("zillow-applications", () => send({ phones, message, name }));
}

/** Apply one broadcast outcome to one event (Joe lanes: one event per broadcast). */
async function applyOutcome(
  ev: EventRow,
  bc: BroadcastResult,
  recipients: string[],
  now: Date,
  out: RunApplicationSendsResult,
): Promise<void> {
  if (bc.status === "needs_login") {
    out.needsLogin = true;
    await retryLater(ev, now, "text-em-all needs login", out);
    return;
  }
  if (bc.status === "failed") {
    if (classifyBroadcastFailure(bc.detail) === "unsent") await retryLater(ev, now, `send failed: ${bc.detail}`, out);
    else await markAmbiguous(ev, `ambiguous send: ${bc.detail}`, out);
    return;
  }
  const sent = new Set(bc.sentPhones.map(digitsOf));
  const missing = recipients.filter((p) => !sent.has(digitsOf(p)));
  if (missing.length) {
    await markFailed(ev, `text-em-all dropped ${missing.length}/${recipients.length} recipient(s) from broadcast ${bc.broadcastId}`, out);
    return;
  }
  await markSent(ev, now, bc.broadcastId, out);
}

/**
 * Claim and send every due event (M3's entry point; M4 calls this from the
 * poll cycle). Never throws for a send failure — every outcome lands on the
 * ledger row. Joe events go out one broadcast each; applicant follow-ups due
 * in this run share ONE broadcast (identical text) with per-event outcomes
 * read back from that send's `sentPhones`.
 */
export async function runApplicationSends(
  opts: RunApplicationSendsOptions = {},
  deps: ForwardDeps = {},
): Promise<RunApplicationSendsResult> {
  const now = opts.now ?? new Date();
  const limit = Math.max(1, opts.limit ?? 25);
  const joeArmed = opts.joeArmed ?? true;
  const applicantArmed = opts.applicantArmed ?? true;
  const out = emptyResult();

  // 1. Ambiguity first: a previous run's unknown outcome must be settled
  //    before anything new goes out on the same lane name.
  const amb = await resolveAmbiguousEvents({ now, eventIds: opts.eventIds }, deps);
  out.resolved = amb.resolved;
  if (amb.needsLogin) out.needsLogin = true;

  const kinds = [...(joeArmed ? JOE_KINDS : []), ...(applicantArmed ? [EVENT_KIND.applicantFollowup] : [])];
  if (!kinds.length) return out;

  const due = await prisma.zillowApplicationEvent.findMany({
    where: {
      status: EVENT_STATUS.pending,
      kind: { in: kinds },
      ...(opts.eventIds ? { id: { in: opts.eventIds } } : {}),
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true, kind: true, applicationId: true, applicantUserId: true, phones: true, status: true, attempts: true, updatedAt: true },
  });
  if (!due.length) return out;

  const joeEvents = due.filter((e) => JOE_KINDS.includes(e.kind));
  const applicantEvents = due.filter((e) => e.kind === EVENT_KIND.applicantFollowup);

  // ── Joe lane: one broadcast per event ────────────────────────────────────
  if (joeEvents.length) {
    const recipients = await resolveJoeRecipients();
    for (const ev of joeEvents) {
      if (!(await claim(ev.id))) continue; // another runner took it
      out.claimed++;
      if (recipients.skipReason) {
        await markSkipped(ev, recipients.skipReason, out);
        continue;
      }
      const app = await prisma.zillowApplication.findUnique({
        where: { id: ev.applicationId },
        select: { propertyText: true, submittedAt: true, contactPhone: true, contactEmail: true, applicants: true, submittedApplicantIds: true },
      });
      if (!app) {
        await markSkipped(ev, "application row missing", out);
        continue;
      }
      let message: string;
      if (ev.kind === EVENT_KIND.joeCoapplicant) {
        const applicants = readApplicants(app.applicants);
        const i = indexOfApplicant(applicants, ev.applicantUserId);
        message = formatCoApplicantMessage(app, i >= 0 ? applicants[i] : null);
      } else {
        message = formatJoeMessage(app);
      }
      // Recipients + text land on the row BEFORE the send, so an ambiguous
      // outcome can still be probed against the exact recipient set.
      await prisma.zillowApplicationEvent.update({
        where: { id: ev.id },
        data: { phones: asJson(recipients.phones), message },
      });
      out.broadcasts++;
      const bc = await sendBroadcast(JOE_BROADCAST_NAME, recipients.phones, message, deps);
      await applyOutcome(ev, bc, recipients.phones, now, out);
    }
  }

  // ── Applicant lane: ONE broadcast for the whole batch ────────────────────
  if (applicantEvents.length) {
    const message = await formatApplicantFollowup();
    const claimed: Array<{ ev: EventRow; phone: string }> = [];
    for (const ev of applicantEvents) {
      if (!(await claim(ev.id))) continue;
      out.claimed++;
      const phone = phonesOf(ev.phones).find((p) => E164.test(p)) ?? null;
      if (!phone) {
        await markSkipped(ev, "no E.164 phone on the event", out);
        continue;
      }
      claimed.push({ ev, phone });
    }

    const optedOut = await optedOutSet(claimed.map((c) => c.phone));
    const sendable: Array<{ ev: EventRow; phone: string }> = [];
    for (const c of claimed) {
      if (optedOut.has(digitsOf(c.phone))) {
        await markSkipped(c.ev, "opted out", out);
        continue;
      }
      sendable.push(c);
    }

    if (sendable.length) {
      // One number can be on two applications (live: it is). Dedupe the
      // broadcast's recipients; both events read their outcome from the
      // same send, so nobody is texted the same follow-up twice.
      const phones = [...new Map(sendable.map((c) => [digitsOf(c.phone), c.phone])).values()];
      for (const c of sendable) {
        await prisma.zillowApplicationEvent.update({ where: { id: c.ev.id }, data: { phones: asJson([c.phone]), message } });
      }
      out.broadcasts++;
      const bc = await sendBroadcast(APPLICANT_BROADCAST_NAME, phones, message, deps);
      for (const c of sendable) await applyOutcome(c.ev, bc, [c.phone], now, out);
    }
  }

  return out;
}

// ─── Manual (re)send — the M5 buttons ───────────────────────────────────────

export interface ResendResult {
  eventId: string;
  /** True when no joe_forward event existed yet (a baseline row's first one). */
  created: boolean;
}

/**
 * Queue (or re-queue) the Joe forward for one application — the tab's
 * "Send to Joe" / "Send again". The `(joe_forward, applicationId, "")` unique
 * key means there is at most one such row ever, so this UPSERTS it back to
 * `pending` instead of creating a duplicate. It does not send; the next
 * `runApplicationSends` does (or call `sendJoeForwardForBaseline`).
 *
 * `applicationId` is `ZillowApplication.id` (the cuid), not the Zillow id.
 */
export async function resendJoeForward(applicationId: string): Promise<ResendResult> {
  const row = await prisma.zillowApplication.findUnique({ where: { id: applicationId }, select: { id: true } });
  if (!row) throw new Error(`no such application: ${applicationId}`);
  const existing = await prisma.zillowApplicationEvent.findUnique({
    where: { kind_applicationId_applicantUserId: { kind: EVENT_KIND.joeForward, applicationId, applicantUserId: "" } },
    select: { id: true },
  });
  const ev = await prisma.zillowApplicationEvent.upsert({
    where: { kind_applicationId_applicantUserId: { kind: EVENT_KIND.joeForward, applicationId, applicantUserId: "" } },
    create: { kind: EVENT_KIND.joeForward, applicationId, applicantUserId: "", status: EVENT_STATUS.pending },
    update: { status: EVENT_STATUS.pending, nextAttemptAt: null, error: null, broadcastId: null, sentAt: null },
    select: { id: true },
  });
  await prisma.zillowApplication.update({
    where: { id: applicationId },
    data: { joeForwardStatus: EVENT_STATUS.pending, joeForwardError: null },
  });
  return { eventId: ev.id, created: !existing };
}

/**
 * "Send to Joe" on a BASELINE row (D2: the ~94 backlog applications have no
 * events). Creates the event if needed, then sends just that one immediately.
 */
export async function sendJoeForwardForBaseline(
  applicationId: string,
  opts: { now?: Date } = {},
  deps: ForwardDeps = {},
): Promise<{ eventId: string; created: boolean; result: RunApplicationSendsResult }> {
  const { eventId, created } = await resendJoeForward(applicationId);
  const result = await runApplicationSends({ now: opts.now, eventIds: [eventId], limit: 1, applicantArmed: false }, deps);
  return { eventId, created, result };
}
