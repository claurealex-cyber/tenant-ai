import { encrypt, decrypt, configDbKey, resolveConfig } from "@tenant-ai/shared";
import { prisma } from "../lib/prisma.js";
import { withGuiLock } from "../lib/gui-lock.js";
import { sendBroadcastViaApi } from "./textemall-broadcast-api.js";
import { notifyOnMac } from "./messages-relay.js";
import { teaTabState, type TeaTabState } from "./tea-tab.js";
import { sanitizeForSms } from "./relay-guards.js";

/**
 * M6 — failure alerting for the APPLICATIONS lane (the 2026-09-14 lesson).
 *
 * On 09-14 the Text-Em-All Safari tab died overnight. The Zillow scrape kept
 * succeeding, so every cycle looked fine, but 287 consecutive lead broadcasts
 * failed ("no text-em-all tab open") for ~25 h and NOBODY was told: the poll
 * driver's stall watch only fires when a poll is *blocked*, and a cycle that
 * runs but whose send fails counts as `ran_cycle`. This module makes that
 * impossible for THIS lane by watching the two things that can silently die,
 * independently:
 *
 *   - the SCRAPE half  — the Zillow Rental Manager tab (fast trigger + sweep)
 *   - the SEND half    — the Text-Em-All tab (Joe forwards + applicant texts)
 *
 * Each half keeps its own consecutive-failure streak, PERSISTED in SystemConfig
 * (`zillow.applications_alert_state`) so a server restart cannot reset it into
 * alert spam. The rule, borrowed from `zillow-poll.ts`'s `trackStall` (read, not
 * modified — owner decision D6 forbids touching the existing lanes):
 *
 *   - 3 consecutive failures  → ONE alert for that streak
 *   - any `needs-login`       → ONE alert IMMEDIATELY (a human must go sign in;
 *                               that is exactly the 09-14 root cause)
 *   - the streak breaks after an alert → exactly ONE recovery note
 *   - never a second alert inside the same streak, however long it runs
 *
 * Recipient: the OWNER (`textemall.always_include_phone`, default
 * +17084158984) — NEVER `sms_relay.forward_to` (Mr. Joe). This module does not
 * read that key at all. An operational alert is not application data, so the
 * text carries NO applicant PII: only which half is broken, how long, since
 * when, and what to do. Failure *detail* is deliberately reduced to a coarse
 * cause ("signed out" vs "error") — raw error strings are never interpolated,
 * because an upstream message could in principle quote a row.
 *
 * Channel: a Text-Em-All broadcast named "Ghem Applications Alert". When TEA
 * itself is what is down, delivery falls back to `notifyOnMac` (desktop banner)
 * and ALWAYS to the dashboard banner — the status route renders the persisted
 * state as `health.reasons[]`, so the owner can see they have been told.
 *
 * Nothing here throws: `observeApplicationsRun` is the last step of the M4
 * segment and must never be able to break a cycle.
 */

// ─── Constants ──────────────────────────────────────────────────────────────

/** Broadcast name for this lane's alerts — its own name, never reused. */
export const ALERT_BROADCAST_NAME = "Ghem Applications Alert";
/** SystemConfig field (under `zillow.`) holding the persisted streak state. */
export const ALERT_STATE_KEY = "applications_alert_state";
/** Consecutive failures that trigger the one alert for a streak. */
export const ALERT_THRESHOLD = 3;
/** Alerts are short; this is a hard ceiling, matching the TEA per-text max. */
export const ALERT_MAX_CHARS = 1600;
/**
 * Fallback owner number when `textemall.always_include_phone` is missing or
 * unusable. Deliberately a local copy of the forward module's
 * `DEFAULT_OWNER_CHECK_PHONE` (a test pins the two together): this module is
 * the thing that shouts when the rest of the lane is broken, so it does not
 * import from the lane it reports on.
 */
export const OWNER_ALERT_FALLBACK_PHONE = "+17084158984";

const E164 = /^\+1\d{10}$/;

/** A Date/ISO string → "Sep 18, 9:14 AM" in America/Chicago. */
function formatChicago(value: Date | string | null | undefined): string | null {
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

// ─── State ──────────────────────────────────────────────────────────────────

export type AlertLane = "scrape" | "send";
/** What one half of one cycle did. `idle` = it was not exercised at all. */
export type LaneOutcome = "ok" | "fail" | "idle";
/** Coarse, PII-free failure cause. */
export type FailureCause = "needs_login" | "error";
export type AlertAction = "none" | "alert" | "recover";

export interface LaneState {
  /** Consecutive failing runs. 0 = healthy. */
  streak: number;
  /** ISO of the FIRST failure in the current streak. */
  since: string | null;
  /** ISO of the one alert already sent for this streak; null = not yet told. */
  alertedAt: string | null;
  /** Cause of the streak (the worst seen: needs_login beats error). */
  cause: FailureCause | null;
}

export interface AlertState {
  scrape: LaneState;
  send: LaneState;
}

export const emptyLaneState = (): LaneState => ({ streak: 0, since: null, alertedAt: null, cause: null });
export const emptyAlertState = (): AlertState => ({ scrape: emptyLaneState(), send: emptyLaneState() });

const intOf = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const isoOf = (v: unknown): string | null => {
  if (typeof v !== "string" || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const causeOf = (v: unknown): FailureCause | null => (v === "needs_login" || v === "error" ? v : null);

function parseLane(v: unknown): LaneState {
  const o = (v ?? {}) as Record<string, unknown>;
  return { streak: intOf(o.streak), since: isoOf(o.since), alertedAt: isoOf(o.alertedAt), cause: causeOf(o.cause) };
}

/**
 * Tolerant parse of the persisted blob. Anything unreadable (corrupt, an older
 * shape, a hand-edited key) degrades to "healthy" rather than throwing — a
 * broken state row must never break a cycle, and the worst case is one extra
 * streak's worth of counting before the next alert.
 */
export function parseAlertState(raw: string | null | undefined): AlertState {
  if (!raw || !raw.trim()) return emptyAlertState();
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return { scrape: parseLane(o.scrape), send: parseLane(o.send) };
  } catch {
    return emptyAlertState();
  }
}

export function serializeAlertState(state: AlertState): string {
  return JSON.stringify({ scrape: state.scrape, send: state.send });
}

export interface AlertStore {
  read(): Promise<AlertState>;
  write(state: AlertState): Promise<void>;
}

/**
 * The real store: `zillow.applications_alert_state` in SystemConfig, encrypted
 * like every other config value.
 *
 * It reads the row DIRECTLY instead of through `resolveConfig`, on purpose:
 * this value is written on every cycle, and keeping it out of the shared config
 * cache means (a) a write is immediately visible without `clearConfigCache()`,
 * and (b) this lane never flushes the cache that every OTHER lane depends on
 * (D6 — nothing existing changes behavior).
 */
export function configAlertStore(fieldKey: string = ALERT_STATE_KEY): AlertStore {
  const key = configDbKey("zillow", fieldKey);
  return {
    async read() {
      const row = await prisma.systemConfig.findUnique({ where: { key }, select: { value: true } });
      if (!row?.value) return emptyAlertState();
      let plain = row.value;
      try {
        plain = decrypt(row.value);
      } catch {
        // Stored unencrypted (or with another key): fall through to raw parse.
      }
      return parseAlertState(plain);
    },
    async write(state: AlertState) {
      const value = encrypt(serializeAlertState(state));
      await prisma.systemConfig.upsert({
        where: { key },
        create: { key, value, updatedBy: "zillow-applications-alerts" },
        update: { value, updatedBy: "zillow-applications-alerts" },
      });
    },
  };
}

/** Read the persisted state, never throwing (the status route's entry point). */
export async function readAlertState(store: AlertStore = configAlertStore()): Promise<AlertState> {
  try {
    return await store.read();
  } catch {
    return emptyAlertState();
  }
}

// ─── Classification (pure) ──────────────────────────────────────────────────

/** Raw facts one segment run hands over. Nothing here is applicant data. */
export interface ApplicationsRunFacts {
  scrape: {
    /** A scrape (fast trigger or sweep) was actually attempted this cycle. */
    attempted: boolean;
    /** It errored, or landed a `status:"failed"` scrape row. */
    failed: boolean;
    /** The Zillow tab is signed out. */
    needsLogin: boolean;
  };
  send: {
    sent: number;
    failed: number;
    stuck: number;
    /** The Text-Em-All tab is signed out. */
    needsLogin: boolean;
    /** The sender itself threw (infrastructure, not a send outcome). */
    threw: boolean;
  };
}

export interface LaneObservation {
  outcome: LaneOutcome;
  cause: FailureCause | null;
}

export interface RunObservation {
  scrape: LaneObservation;
  send: LaneObservation;
}

/**
 * Facts → one observation per half. `idle` matters: a sender-only cycle must
 * NOT reset a real scrape streak, and a cycle with nothing due to send must not
 * count as a successful send.
 */
export function classifyRun(facts: ApplicationsRunFacts): RunObservation {
  const s = facts.scrape;
  const scrape: LaneObservation = s.needsLogin
    ? { outcome: "fail", cause: "needs_login" }
    : s.failed
      ? { outcome: "fail", cause: "error" }
      : s.attempted
        ? { outcome: "ok", cause: null }
        : { outcome: "idle", cause: null };

  const d = facts.send;
  // Failing sends: the tab is signed out, the sender blew up, work is stuck
  // past its retry budget, or every attempted send failed. A partial success
  // (sent > 0 with some failures) is NOT a lane failure — the channel works.
  const send: LaneObservation = d.needsLogin
    ? { outcome: "fail", cause: "needs_login" }
    : d.threw || d.stuck > 0 || (d.failed > 0 && d.sent === 0)
      ? { outcome: "fail", cause: "error" }
      : d.sent > 0
        ? { outcome: "ok", cause: null }
        : { outcome: "idle", cause: null };

  return { scrape, send };
}

/**
 * One lane's state machine. Pure: state in, state + what to send out.
 *  - fail  → extend the streak; alert ONCE when it first reaches the threshold
 *            or the moment we see a needs-login.
 *  - ok    → clear the streak; emit ONE recovery note iff we had alerted.
 *  - idle  → nothing at all (this cycle said nothing about this lane).
 */
export function advanceLane(
  prev: LaneState,
  obs: LaneObservation,
  now: Date,
): { next: LaneState; action: AlertAction } {
  if (obs.outcome === "idle") return { next: prev, action: "none" };

  if (obs.outcome === "ok") {
    if (prev.alertedAt) return { next: emptyLaneState(), action: "recover" };
    // Already clean: hand back the SAME object so the caller can skip the write.
    if (!prev.streak && !prev.since && !prev.cause) return { next: prev, action: "none" };
    return { next: emptyLaneState(), action: "none" };
  }

  const iso = now.toISOString();
  // needs_login is the more actionable cause and always wins the label.
  const cause: FailureCause = obs.cause === "needs_login" || prev.cause === "needs_login" ? "needs_login" : "error";
  const next: LaneState = {
    streak: prev.streak + 1,
    since: prev.since ?? iso,
    alertedAt: prev.alertedAt,
    cause,
  };
  if (!prev.alertedAt && (next.streak >= ALERT_THRESHOLD || obs.cause === "needs_login")) {
    next.alertedAt = iso;
    return { next, action: "alert" };
  }
  return { next, action: "none" };
}

// ─── Wording (pure, PII-free by construction) ───────────────────────────────

const LANE_NOUN: Record<AlertLane, string> = {
  scrape: "Zillow application scraping",
  send: "application texts",
};

const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;

/** "Sep 18, 9:14 AM", or "an unknown time" when the stamp is missing. */
function when(iso: string | null): string {
  return formatChicago(iso) ?? "an unknown time";
}

/**
 * The alert. Built ONLY from the lane, the streak, the timestamps and a coarse
 * cause — there is no path by which an applicant name, phone or email can reach
 * this string.
 */
export function formatAlertText(lane: AlertLane, state: LaneState): string {
  const since = when(state.since);
  const head = "Ghem Applications ALERT:";
  let body: string;
  if (lane === "scrape") {
    body =
      state.cause === "needs_login"
        ? `the Zillow Rental Manager tab in Safari is signed out, so new rental applications are NOT being read (failing ${runs(state.streak)} since ${since}). Fix: open the Zillow Rental Manager tab in Safari and sign in.`
        : `Zillow application scraping has failed ${runs(state.streak)} in a row since ${since}, so new rental applications are NOT being read. Fix: open the Zillow Rental Manager tab in Safari and check it is loaded and signed in.`;
  } else {
    body =
      state.cause === "needs_login"
        ? `Text-Em-All is signed out in Safari, so application texts are NOT going out (failing ${runs(state.streak)} since ${since}). Fix: open the Text-Em-All tab in Safari and sign in.`
        : `application texts have failed to send ${runs(state.streak)} in a row since ${since}. Fix: open the Text-Em-All tab in Safari and check it is loaded and signed in.`;
  }
  return sanitizeForSms(`${head} ${body} Nothing is lost - it retries once the tab is back. Automated alert, no reply needed.`, ALERT_MAX_CHARS);
}

/** The one recovery note, sent when a streak we alerted on finally breaks. */
export function formatRecoveryText(lane: AlertLane, streakBefore: LaneState, now: Date = new Date()): string {
  const backAt = formatChicago(now) ?? "now";
  return sanitizeForSms(
    `Ghem Applications: RECOVERED. ${LANE_NOUN[lane]} ${lane === "scrape" ? "is" : "are"} working again as of ${backAt} (had failed ${runs(streakBefore.streak)} since ${when(streakBefore.since)}). No action needed.`,
    ALERT_MAX_CHARS,
  );
}

/** "just now" / "5m ago" / "2h ago" / "3d ago". */
export function agoLabel(from: string | null, now: Date): string {
  const t = from ? Date.parse(from) : NaN;
  if (!Number.isFinite(t)) return "recently";
  const ms = Math.max(0, now.getTime() - t);
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Dashboard banner lines for the persisted state — "you have already been
 * told", so the owner is never left wondering. The M5 status route spreads
 * these into `health.reasons[]`, which the banner already renders.
 */
export function alertReasonLines(state: AlertState, now: Date = new Date()): string[] {
  const out: string[] = [];
  const line = (lane: AlertLane, s: LaneState) => {
    if (!s.alertedAt) return;
    const what = lane === "scrape" ? "scrape failing" : "sends failing";
    out.push(`Owner alerted ${agoLabel(s.alertedAt, now)} — ${what} for ${runs(s.streak)} (since ${when(s.since)})`);
  };
  line("scrape", state.scrape);
  line("send", state.send);
  return out;
}

// ─── Delivery ───────────────────────────────────────────────────────────────

/**
 * Who gets told. The OWNER check number only — `sms_relay.forward_to` (Joe) is
 * deliberately never read in this module. An unusable value falls back to the
 * hard-coded owner number rather than sending nowhere.
 */
export async function resolveOwnerAlertPhone(): Promise<string | null> {
  const raw = ((await resolveConfig("textemall", "always_include_phone"))?.trim() || OWNER_ALERT_FALLBACK_PHONE).trim();
  if (E164.test(raw)) return raw;
  return E164.test(OWNER_ALERT_FALLBACK_PHONE) ? OWNER_ALERT_FALLBACK_PHONE : null;
}

export type AlertChannel = "textemall" | "mac" | "none";

export interface DeliveredAlert {
  lane: AlertLane;
  kind: "alert" | "recovery";
  channel: AlertChannel;
  broadcastId: number | null;
  text: string;
  detail: string | null;
}

export interface AlertDeps {
  store?: AlertStore;
  send?: typeof sendBroadcastViaApi;
  notify?: typeof notifyOnMac;
  /** Injectable so tests never take the process-wide GUI mutex. */
  guiLock?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  ownerPhone?: () => Promise<string | null>;
  /** Recovery probe for an idle send lane that has already alerted. */
  teaTab?: () => Promise<TeaTabState>;
}

/**
 * Deliver one message. Text-Em-All first; if TEA is the thing that is down (or
 * there is nobody to text), fall back to a desktop banner. NEVER throws — the
 * dashboard banner is the always-on third channel and does not live here.
 */
async function deliver(
  lane: AlertLane,
  kind: "alert" | "recovery",
  text: string,
  deps: AlertDeps,
): Promise<DeliveredAlert> {
  const send = deps.send ?? sendBroadcastViaApi;
  const notify = deps.notify ?? notifyOnMac;
  const guiLock = deps.guiLock ?? withGuiLock;
  const phone = await (deps.ownerPhone ?? resolveOwnerAlertPhone)().catch(() => null);

  let detail: string | null = null;
  if (phone) {
    try {
      const bc = await guiLock("zillow-applications-alert", () =>
        send({ phones: [phone], message: text, name: ALERT_BROADCAST_NAME }),
      );
      if (bc.status === "ok" && bc.recipients > 0) {
        return { lane, kind, channel: "textemall", broadcastId: bc.broadcastId || null, text, detail: null };
      }
      detail = bc.status === "needs_login" ? "text-em-all needs login" : `text-em-all ${bc.status}`;
    } catch (err) {
      detail = (err instanceof Error ? err.message : String(err)).slice(0, 120);
    }
  } else {
    detail = "no owner phone configured";
  }

  try {
    notify(text, "Tenant AI Applications");
    return { lane, kind, channel: "mac", broadcastId: null, text, detail };
  } catch (err) {
    return { lane, kind, channel: "none", broadcastId: null, text, detail: detail ?? (err instanceof Error ? err.message : String(err)).slice(0, 120) };
  }
}

// ─── Entry point ────────────────────────────────────────────────────────────

export interface AlertRunOutcome {
  scrape: { outcome: LaneOutcome; streak: number; action: AlertAction };
  send: { outcome: LaneOutcome; streak: number; action: AlertAction };
  delivered: DeliveredAlert[];
  /** Set when the alerting step itself failed. The caller ignores it safely. */
  error: string | null;
}

const idleOutcome = (): AlertRunOutcome => ({
  scrape: { outcome: "idle", streak: 0, action: "none" },
  send: { outcome: "idle", streak: 0, action: "none" },
  delivered: [],
  error: null,
});

/**
 * Observe ONE segment run: update both streaks, persist, and send at most one
 * message per lane. Called as the last step of `runApplicationsSegment`.
 *
 * NEVER throws. State is persisted BEFORE anything is sent, so a crash between
 * the two can only under-alert (and the dashboard banner still shows it) —
 * never re-alert on the next cycle.
 */
export async function observeApplicationsRun(
  facts: ApplicationsRunFacts,
  opts: { now?: Date } = {},
  deps: AlertDeps = {},
): Promise<AlertRunOutcome> {
  const now = opts.now ?? new Date();
  const out = idleOutcome();
  try {
    const store = deps.store ?? configAlertStore();
    const prev = await store.read();
    const obs = classifyRun(facts);

    // An idle send lane that has already alerted about a signed-out tab can
    // only recover when something is due to send — which may be never. Probe
    // the tab (URL-only, milliseconds) so the recovery note is not hostage to
    // there happening to be a pending text.
    if (obs.send.outcome === "idle" && prev.send.alertedAt && prev.send.cause === "needs_login") {
      const state = await (deps.teaTab ?? teaTabState)().catch(() => null);
      if (state === "ok") obs.send = { outcome: "ok", cause: null };
    }

    const scrape = advanceLane(prev.scrape, obs.scrape, now);
    const send = advanceLane(prev.send, obs.send, now);
    out.scrape = { outcome: obs.scrape.outcome, streak: scrape.next.streak, action: scrape.action };
    out.send = { outcome: obs.send.outcome, streak: send.next.streak, action: send.action };

    if (scrape.action !== "none" || send.action !== "none" || scrape.next !== prev.scrape || send.next !== prev.send) {
      await store.write({ scrape: scrape.next, send: send.next });
    }

    if (scrape.action === "alert") out.delivered.push(await deliver("scrape", "alert", formatAlertText("scrape", scrape.next), deps));
    else if (scrape.action === "recover") out.delivered.push(await deliver("scrape", "recovery", formatRecoveryText("scrape", prev.scrape, now), deps));
    if (send.action === "alert") out.delivered.push(await deliver("send", "alert", formatAlertText("send", send.next), deps));
    else if (send.action === "recover") out.delivered.push(await deliver("send", "recovery", formatRecoveryText("send", prev.send, now), deps));
  } catch (err) {
    out.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  }
  return out;
}
