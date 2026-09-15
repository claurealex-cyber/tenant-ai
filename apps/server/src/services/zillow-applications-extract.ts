import { execFile } from "node:child_process";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { classifyPageState, type ExtractErrorKind } from "./zillow-extract.js";

/**
 * Zillow rental-APPLICATIONS extraction through the signed-in Safari session
 * (zillow-applications-forward-plan.md M1). Modeled on zillow-extract.ts:
 * AppleScript finds the rental-manager tab, an in-page same-origin `fetch` job
 * stores its state on a window global, Node polls that state, then reads the
 * JSON back out in chunks.
 *
 * Differences from the leads extractor, all deliberate:
 *   - Its own window global (`window.__zapps`) — the live leads scraper uses
 *     `window.__zx` in the SAME tab, concurrently.
 *   - It never opens, nudges or navigates a tab. The leads scraper owns the
 *     tab's lifecycle; no tab → `no-tab`, full stop.
 *   - No withGuiLock: the M4 caller already runs inside the cycle mutex.
 *   - READ-ONLY by construction: the in-page job is built from a frozen
 *     allowlist of exactly four GET endpoints (APPLICATIONS_READ_ENDPOINTS).
 *     Zillow's write endpoints (approve/decline/invite/…) never appear in the
 *     generated JS — a unit test asserts it.
 *
 * Side effect (M1 live gate, 2026-09-15): `getApplicationStatus` flips
 * Zillow's `isViewed` flag — a status-only run (zero summary reads) turned all
 * 89 unviewed applications to viewed; `getActiveApplications` does not flip it.
 * (Whether `getApplicantSummary` also flips it is unknown — masked by status.)
 * Summaries are still fetched ONLY for (applicationId, applicantUserId) pairs
 * the caller does not already know (call volume + PII minimization).
 *
 * Live shapes: applicationId is a 30–32 digit numeric STRING (exceeds 2^53 —
 * never Number() it); applicantUserId an 8–9 digit numeric string; list
 * applicants carry NO user id (ids come from status.submittedApplicantIds).
 */

const TAB_MATCH = "zillow.com/rental-manager";
const ORIGIN = "https://www.zillow.com";
const CHUNK = 60_000;

/** The ONLY endpoints the in-page job may call. All GET, query params only. */
export const APPLICATIONS_READ_ENDPOINTS = Object.freeze({
  propertiesList: "/rental-manager-api/api/web/v1/users/properties/list",
  activeApplications: "/rental/capps/api/web/landlord/v1/applications/getActiveApplications",
  applicationStatus: "/rental/capps/api/web/landlord/v1/applications/getApplicationStatus",
  applicantSummary: "/rental/capps/api/web/landlord/v1/applications/getApplicantSummary",
} as const);

export type ApplicationsExtractErrorKind = ExtractErrorKind | "http-nonjson" | "api";

export class ZillowApplicationsError extends Error {
  readonly kind: ApplicationsExtractErrorKind;
  constructor(kind: ApplicationsExtractErrorKind, detail: string) {
    super(`${kind}: ${detail}`);
    this.kind = kind;
  }
}

// ─── Public types ────────────────────────────────────────────────────────────

export interface ApplicantSummary {
  applicantUserId: string | null;
  status: string | null;
  submittedAt: Date | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  /** E.164 (+1XXXXXXXXXX) when the raw value had 10 digits (or 11 starting with 1), else null. */
  phone: string | null;
  /** The raw phone text as typed, trimmed (for display when `phone` is null). */
  phoneRaw: string | null;
  email: string | null;
  incomes: Array<{ type: string | null; monthlyCents: number | null }>;
  pets: {
    smallDogs: number;
    mediumDogs: number;
    largeDogs: number;
    cats: number;
    other: number;
    description: string | null;
  } | null;
  isSmoker: boolean | null;
  occupants: number | null;
  /** YYYY-MM-DD, or null when absent/invalid. */
  moveInDate: string | null;
  isMoveInDateFlexible: boolean | null;
  backgroundComment: string | null;
  creditComment: string | null;
}

export interface ApplicantRecord {
  /** Zillow user id of the applicant; null when the list row carried none and no summary matched it. */
  applicantUserId: string | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  applicantStatus: string | null;
  submittedAt: Date | null;
  summary?: ApplicantSummary;
  summaryError?: string;
}

export interface ApplicationRecord {
  applicationId: string;
  listingAlias: string;
  propertyText: string;
  /** `status` from getActiveApplications (list-level). */
  status: string | null;
  /** `overallStatus` from getApplicationStatus. */
  overallStatus: string | null;
  submittedAt: Date | null;
  isViewed: boolean | null;
  applicants: ApplicantRecord[];
  submittedApplicantIds: string[];
  pendingCoapplicants: unknown[];
  invitedCoapplicants: unknown[];
  /** Set when getApplicationStatus failed for this application (no summaries were attempted). */
  statusError?: string;
  /** Set when the caller's `statusFor` filter excluded this application: list data only, no status/summaries. */
  statusSkipped?: true;
  /** false when the app came from an only-mode alias hint but was not in the listing's list response. */
  inList: boolean;
}

export interface ListingRecord {
  listingAlias: string;
  isActive: boolean;
  name: string | null;
  status: string | null;
  propertyText: string;
}

export interface ApplicationsExtractResult {
  listings: ListingRecord[];
  applications: ApplicationRecord[];
  /** true → at least one listing's list was truncated or failed: never treat a missing row as gone. */
  partial: boolean;
  listingErrors: Array<{ listingAlias: string; error: string }>;
  /** only-mode ids that were not found and had no listing alias to query status with. */
  missingApplicationIds: string[];
  summariesFetched: number;
  summariesFailed: number;
  rawJsonPath: string;
}

export type KnownApplicants = Iterable<{ applicationId: string; applicantUserId: string }> | Set<string>;

export interface ApplicationsExtractOptions {
  /** (applicationId, applicantUserId) pairs already stored — their summaries are NEVER re-read. */
  known?: KnownApplicants;
  /**
   * Fast-trigger mode (M4): status + summaries only for these applications.
   * Pass `{applicationId, listingAlias}` (e.g. from applicationIdFromLead) to
   * limit list calls to that listing and to still reach an application the
   * list endpoint hasn't surfaced yet. Bare ids scan all active listings.
   */
  onlyApplicationIds?: Array<string | { applicationId: string; listingAlias?: string | null }>;
  /** false → list + status only, never a summary. Default true. (Status calls still flip isViewed.) */
  summaries?: boolean;
  /**
   * Call getApplicationStatus ONLY for these application ids (status calls flip
   * Zillow's isViewed). `[]` = list-only run. Other list rows come back with
   * `statusSkipped: true` and no summaries. Omit → status for every application.
   * Pair with `applicationsNeedingStatus()` (zillow-applications-ingest.ts).
   */
  statusFor?: string[];
  /** Directory for the raw JSON audit copy (only used when persistRaw). */
  outDir?: string;
  /** Write the raw JSON audit copy. Default false (it holds applicant PII). */
  persistRaw?: boolean;
  loadTimeoutMs?: number;
  fetchTimeoutMs?: number;
  /** In-page timeout for each individual fetch. */
  perCallTimeoutMs?: number;
  /** In-page parallel fetches for status/summary calls. */
  concurrency?: number;
}

export interface ApplicationsExtractDeps {
  /** Runs JS in the rental-manager tab and returns its completion value as a string ("__NO_TAB__" when absent). */
  run?: (js: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  chunkSize?: number;
}

// ─── Keys / helpers ──────────────────────────────────────────────────────────

export function applicantKey(applicationId: string | number, applicantUserId: string | number): string {
  return `${String(applicationId)}:${String(applicantUserId)}`;
}

function knownKeys(known: KnownApplicants | undefined): string[] {
  if (!known) return [];
  const out = new Set<string>();
  for (const k of known as Iterable<unknown>) {
    if (typeof k === "string") out.add(k);
    else if (k && typeof k === "object") {
      const o = k as { applicationId?: unknown; applicantUserId?: unknown };
      if (o.applicationId != null && o.applicantUserId != null) out.add(applicantKey(String(o.applicationId), String(o.applicantUserId)));
    }
  }
  return [...out];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

function str(v: unknown): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function bool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return null;
}

/** Epoch seconds / epoch ms / ISO string → Date, else null. */
export function toDate(v: unknown): Date | null {
  let d: Date | null = null;
  if (typeof v === "number" && Number.isFinite(v)) d = new Date(v < 1e11 ? v * 1000 : v);
  else if (typeof v === "string" && v.trim()) {
    const t = v.trim();
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      d = new Date(n < 1e11 ? n * 1000 : n);
    } else d = new Date(t);
  }
  return d && Number.isFinite(d.getTime()) ? d : null;
}

/** 10 digits → +1XXXXXXXXXX; 11 digits with leading 1 → +1XXXXXXXXXX; anything else → null. */
export function normalizeUsPhone(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = String(v).replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return null;
}

function moveIn(v: unknown): string | null {
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }
  if (!isObj(v)) return null;
  const y = num(v.year);
  const m = num(v.month);
  const d = num(v.day);
  if (y == null || m == null || d == null) return null;
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Normalize a getApplicantSummary payload (the `response` object, or the full
 * `{response}` envelope). Tolerant of missing fields; document ids are dropped.
 */
export function parseApplicantSummary(raw: unknown): ApplicantSummary {
  const r: Obj = isObj(raw) && isObj(raw.response) && !("answers" in raw) ? raw.response : isObj(raw) ? raw : {};
  const a: Obj = isObj(r.answers) ? r.answers : {};

  const incomes: ApplicantSummary["incomes"] = [];
  if (Array.isArray(a.currentIncomes)) {
    for (const inc of a.currentIncomes) {
      if (!isObj(inc)) continue;
      const cents = num(inc.monthlyAmountCents);
      const type = str(inc.type);
      if (type == null && cents == null) continue;
      incomes.push({ type, monthlyCents: cents == null ? null : Math.round(cents) });
    }
  }

  let pets: ApplicantSummary["pets"] = null;
  if (isObj(a.pets)) {
    const p = a.pets;
    const count = (v: unknown) => Math.max(0, Math.round(num(v) ?? 0));
    pets = {
      smallDogs: count(p.smallDogs),
      mediumDogs: count(p.mediumDogs),
      largeDogs: count(p.largeDogs),
      cats: count(p.cats),
      other: count(p.other),
      description: str(p.description),
    };
  }

  const occ = num(a.occupants);
  return {
    applicantUserId: str(r.id),
    status: str(r.status),
    submittedAt: toDate(r.submittedTime),
    firstName: str(a.firstName),
    middleName: str(a.middleName),
    lastName: str(a.lastName),
    phone: normalizeUsPhone(a.phone),
    phoneRaw: str(a.phone),
    email: str(a.email)?.toLowerCase() ?? null,
    incomes,
    pets,
    isSmoker: bool(a.isSmoker),
    occupants: occ == null ? null : Math.round(occ),
    moveInDate: moveIn(a.moveInDate),
    isMoveInDateFlexible: bool(a.isMoveInDateFlexible),
    backgroundComment: str(a.backgroundReportComment),
    creditComment: str(a.creditReportComment),
  };
}

/** Human-readable property text from a properties/list listing. */
export function listingPropertyText(listing: unknown): string {
  if (!isObj(listing)) return "";
  const addr = listing.address;
  if (typeof addr === "string" && addr.trim()) return addr.trim();
  if (isObj(addr)) {
    const street = str(addr.street) ?? str(addr.streetAddress) ?? str(addr.address) ?? str(addr.addressLine1) ?? str(addr.line1);
    const unit = str(addr.unit) ?? str(addr.unitNumber) ?? str(addr.addressLine2);
    const city = str(addr.city);
    const state = str(addr.state) ?? str(addr.stateCode);
    const zip = str(addr.zip) ?? str(addr.zipCode) ?? str(addr.postalCode);
    const line1 = [street, unit ? (unit.startsWith("#") || /^(apt|unit|ste)/i.test(unit) ? unit : `#${unit}`) : null].filter(Boolean).join(" ");
    const tail = [state, zip].filter(Boolean).join(" ");
    const text = [line1, city, tail].filter(Boolean).join(", ");
    if (text) return text;
  }
  return str(listing.name) ?? str(listing.listingAlias) ?? "";
}

/**
 * The application id + listing alias a leadManagementTable lead points at,
 * when the lead is an APPLICATION RECEIVED lead. Pure; used by M4's fast trigger.
 */
export function applicationIdFromLead(rawLead: unknown): { applicationId: string; listingAlias: string | null } | null {
  if (!isObj(rawLead)) return null;
  const label = isObj(rawLead.statusLabel) ? str(rawLead.statusLabel.text) : null;
  const completed = isObj(rawLead.applicationInfo) && rawLead.applicationInfo.isApplicationCompleted === true;
  if ((label ?? "").toUpperCase() !== "APPLICATION RECEIVED" && !completed) return null;
  const link = isObj(rawLead.nextStep) && isObj(rawLead.nextStep.link) ? str(rawLead.nextStep.link.url) : null;
  if (!link) return null;
  let u: URL;
  try {
    u = new URL(link, ORIGIN);
  } catch {
    return null;
  }
  if (!/(^|\.)zillow\.com$/i.test(u.hostname)) return null;
  const m = /\/rental-manager\/applications\/([^/?#]+)\/?$/.exec(u.pathname);
  if (!m) return null;
  const applicationId = decodeURIComponent(m[1]);
  if (!/^[A-Za-z0-9_-]+$/.test(applicationId) || NON_APPLICATION_SEGMENTS.has(applicationId.toLowerCase())) return null;
  return { applicationId, listingAlias: str(u.searchParams.get("propertyId")) };
}

const NON_APPLICATION_SEGMENTS = new Set(["id-verification", "settings", "screening", "new", "list", "index"]);

// ─── In-page job ─────────────────────────────────────────────────────────────

interface JobConfig {
  known: string[];
  only: Array<{ applicationId: string; listingAlias: string | null }> | null;
  summaries: boolean;
  /** null → status for every application; else only for these ids. */
  statusFor?: string[] | null;
  perCallMs: number;
  concurrency: number;
}

/**
 * The in-page job. Built from APPLICATIONS_READ_ENDPOINTS only; every fetch
 * goes through one GET-only helper. The config (ids only — never PII) is
 * embedded as a JSON literal; the script travels as an osascript argv item so
 * no shell/AppleScript escaping touches it. Completion value: 'started'.
 *
 * The result JSON is made pure-ASCII (\uXXXX escapes) so chunk boundaries can
 * never split a surrogate pair or mangle non-ASCII names in transit.
 */
export function applicationsJobJs(cfg: JobConfig): string {
  return String.raw`
(() => {
const C = ${JSON.stringify(cfg)};
const EP = ${JSON.stringify(APPLICATIONS_READ_ENDPOINTS)};
const G = { state: 'running', calls: 0 };
window.__zapps = G;
const AUTH = { auth: true };
const known = new Set(C.known);
const bounced = (u) => ['/user/acct', 'login', 'signin', 'captcha', '/auth'].some((s) => String(u || '').toLowerCase().includes(s));
const get = async (p, params) => {
  if (G.cancel) throw new Error('cancelled');
  const qs = new URLSearchParams(params || {}).toString();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), C.perCallMs);
  try {
    G.calls++;
    const r = await fetch('${ORIGIN}' + p + (qs ? '?' + qs : ''), { method: 'GET', credentials: 'include', headers: { 'Accept': 'application/json' }, signal: ac.signal });
    if (r.status === 401 || r.status === 403) throw AUTH;
    if (r.redirected && bounced(r.url)) throw AUTH;
    if (r.status !== 200) return { err: 'http-' + r.status };
    const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
    if (!/json/i.test(ct)) return { err: 'http-nonjson' };
    const d = await r.json();
    if (!d || typeof d !== 'object') return { err: 'bad-json' };
    if (d.success === false) return { err: 'api: ' + String(d.message || d.errorMessage || d.error || 'success:false').slice(0, 200) };
    return { ok: (d.response && typeof d.response === 'object') ? d.response : d };
  } catch (e) {
    if (e === AUTH) throw e;
    if (G.cancel) throw new Error('cancelled');
    return { err: (e && e.name === 'AbortError') ? 'timeout' : ('fetch: ' + String(e)).slice(0, 200) };
  } finally { clearTimeout(timer); }
};
const pool = async (items, fn) => {
  let i = 0;
  const worker = async () => { while (i < items.length) { const k = i++; await fn(items[k]); } };
  await Promise.all(Array.from({ length: Math.min(C.concurrency, items.length) }, worker));
};
(async () => { try {
  const out = { listings: [], listingErrors: [], apps: [], missing: [], partial: false };
  const pl = await get(EP.propertiesList);
  if (pl.err) { G.state = 'fatal:' + pl.err; return; }
  const ls = pl.ok.listings;
  if (!Array.isArray(ls)) { G.state = 'fatal:bad-shape: no listings array'; return; }
  out.listings = ls.map((l) => ({ listingAlias: l.listingAlias, isActive: l.isActive, address: l.address, name: l.name, status: l.status }));
  const only = C.only;
  const onlyIds = only ? new Set(only.map((o) => o.applicationId)) : null;
  const hinted = only ? only.filter((o) => o.listingAlias).map((o) => o.listingAlias) : [];
  let aliases = (only && hinted.length === only.length) ? hinted
    : ls.filter((l) => l.isActive === true).map((l) => l.listingAlias).concat(hinted);
  aliases = [...new Set(aliases.filter((a) => a !== null && a !== undefined && a !== '').map(String))];
  for (const alias of aliases) {
    const r = await get(EP.activeApplications, { listingAlias: alias });
    if (r.err) { out.listingErrors.push({ listingAlias: alias, error: r.err }); out.partial = true; continue; }
    const apps = Array.isArray(r.ok.applications) ? r.ok.applications : [];
    if (typeof r.ok.total === 'number' && r.ok.total > apps.length) out.partial = true;
    for (const a of apps) {
      if (!a || a.id === null || a.id === undefined) continue;
      if (onlyIds && !onlyIds.has(String(a.id))) continue;
      out.apps.push({ listingAlias: alias, applicationId: String(a.id), list: a, summaries: {}, summaryErrors: {} });
    }
  }
  if (only) for (const o of only) {
    if (out.apps.some((a) => a.applicationId === o.applicationId)) continue;
    if (o.listingAlias) out.apps.push({ listingAlias: String(o.listingAlias), applicationId: o.applicationId, list: null, summaries: {}, summaryErrors: {} });
    else out.missing.push(o.applicationId);
  }
  const statusFor = Array.isArray(C.statusFor) ? new Set(C.statusFor.map(String)) : null;
  await pool(out.apps, async (a) => {
    if (statusFor && !statusFor.has(a.applicationId)) { a.statusSkipped = true; return; }
    const r = await get(EP.applicationStatus, { listingAlias: a.listingAlias, applicationId: a.applicationId });
    if (r.err) a.statusError = r.err; else a.status = r.ok;
  });
  if (C.summaries) {
    const jobs = [];
    for (const a of out.apps) {
      const ids = (a.status && Array.isArray(a.status.submittedApplicantIds)) ? a.status.submittedApplicantIds : [];
      for (const id of ids) {
        if (id === null || id === undefined) continue;
        if (!known.has(a.applicationId + ':' + String(id))) jobs.push([a, String(id)]);
      }
    }
    await pool(jobs, async (j) => {
      const a = j[0], uid = j[1];
      const r = await get(EP.applicantSummary, { listingAlias: a.listingAlias, applicationId: a.applicationId, applicantUserId: uid });
      if (r.err) a.summaryErrors[uid] = r.err; else a.summaries[uid] = r.ok;
    });
  }
  G.json = JSON.stringify(out).replace(/[-￿]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
  G.state = 'done';
} catch (e) { G.state = (e === AUTH) ? 'auth' : ('error:' + e); } })();
return 'started';
})()`.trim();
}

// ─── Safari transport ────────────────────────────────────────────────────────

/** Same tab matching as zillow-extract.ts (rental-manager first, then a login-bounced zillow tab). */
const FIND_TAB_AND_RUN = `
on run argv
  set theJS to item 1 of argv
  tell application "Safari"
    repeat with w in windows
      repeat with t in tabs of w
        if URL of t contains "${TAB_MATCH}" then
          return do JavaScript theJS in t
        end if
      end repeat
    end repeat
    repeat with w in windows
      repeat with t in tabs of w
        set u to URL of t
        if u contains "zillow.com" and (u contains "login" or u contains "auth" or u contains "user/acct" or u contains "captcha") then
          return do JavaScript theJS in t
        end if
      end repeat
    end repeat
  end tell
  return "__NO_TAB__"
end run`;

function osascriptRun(js: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", ["-e", FIND_TAB_AND_RUN, js], { timeout: timeoutMs, maxBuffer: 2_000_000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new ZillowApplicationsError("osascript", (stderr || err.message).slice(0, 300)));
        return;
      }
      resolve(stdout.replace(/\n$/, ""));
    });
  });
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Module-level lock (separate from the leads extractor's): one applications run at a time. */
let running = false;

export async function runApplicationsExtraction(
  opts: ApplicationsExtractOptions = {},
  deps: ApplicationsExtractDeps = {},
): Promise<ApplicationsExtractResult> {
  if (running) throw new ZillowApplicationsError("busy", "an applications extraction is already running");
  running = true;
  try {
    return await extract(opts, deps);
  } finally {
    running = false;
  }
}

async function extract(opts: ApplicationsExtractOptions, deps: ApplicationsExtractDeps): Promise<ApplicationsExtractResult> {
  const rawRun = deps.run ?? ((js: string) => osascriptRun(js));
  const sleep = deps.sleep ?? realSleep;
  const chunk = deps.chunkSize ?? CHUNK;
  const loadTimeout = opts.loadTimeoutMs ?? 15_000;
  const fetchTimeout = opts.fetchTimeoutMs ?? 180_000;

  const runJs = async (js: string): Promise<string> => {
    const out = await rawRun(js);
    if (out === "__NO_TAB__") throw new ZillowApplicationsError("no-tab", "no Safari tab on zillow.com/rental-manager (the leads scraper owns the tab)");
    return out;
  };

  // 1. Where is the tab? Never navigate — just wait out a load in progress.
  const loadDeadline = Date.now() + loadTimeout;
  let href = "";
  for (;;) {
    const out = await runJs("document.readyState + '|' + location.href");
    const bar = out.indexOf("|");
    const state = bar < 0 ? out : out.slice(0, bar);
    href = bar < 0 ? "" : out.slice(bar + 1);
    if (state === "complete" && classifyPageState(href) !== "loading") break;
    if (Date.now() > loadDeadline) throw new ZillowApplicationsError("load-timeout", `page never finished loading (${href.slice(0, 120) || "no page state"})`);
    await sleep(1000);
  }
  if (classifyPageState(href) === "needs-login") {
    throw new ZillowApplicationsError("needs-login", `Safari is at ${href.slice(0, 120)} — sign into Zillow Rental Manager manually and retry`);
  }

  // 2. Build + start the in-page job.
  const only = opts.onlyApplicationIds
    ? opts.onlyApplicationIds
        .map((o) => (typeof o === "string" ? { applicationId: o, listingAlias: null } : { applicationId: String(o.applicationId), listingAlias: o.listingAlias ? String(o.listingAlias) : null }))
        .filter((o) => o.applicationId)
    : null;
  const js = applicationsJobJs({
    known: knownKeys(opts.known),
    only,
    summaries: opts.summaries !== false,
    statusFor: opts.statusFor ? opts.statusFor.map(String) : null,
    perCallMs: opts.perCallTimeoutMs ?? 20_000,
    concurrency: Math.max(1, Math.min(8, opts.concurrency ?? 3)),
  });

  let started = false;
  try {
    const kick = await runJs(js);
    started = true;
    if (kick !== "started") throw new ZillowApplicationsError("js-error", `job did not start: ${kick.slice(0, 200)}`);

    // 3. Poll the job.
    const fetchDeadline = Date.now() + fetchTimeout;
    for (;;) {
      if (Date.now() > fetchDeadline) throw new ZillowApplicationsError("fetch-timeout", "applications fetch did not finish in time");
      await sleep(1500);
      const state = await runJs("window.__zapps ? window.__zapps.state : 'gone'");
      if (state === "done") break;
      if (state === "running") continue;
      if (state === "auth") throw new ZillowApplicationsError("needs-login", "Zillow API rejected the session mid-run — sign in again");
      if (state === "gone") throw new ZillowApplicationsError("js-error", "extraction state lost (page reloaded?)");
      if (state.startsWith("fatal:")) {
        const detail = state.slice(6);
        if (detail === "http-nonjson") throw new ZillowApplicationsError("http-nonjson", "properties/list returned a non-JSON body (wrong base path or a login page)");
        if (detail.startsWith("http-")) throw new ZillowApplicationsError("http", `properties/list ${detail}`);
        if (detail.startsWith("api:")) throw new ZillowApplicationsError("api", `properties/list ${detail}`);
        if (detail === "timeout") throw new ZillowApplicationsError("fetch-timeout", "properties/list timed out");
        throw new ZillowApplicationsError("bad-json", `properties/list ${detail.slice(0, 200)}`);
      }
      if (state.startsWith("error:")) throw new ZillowApplicationsError("js-error", state.slice(6, 300));
      throw new ZillowApplicationsError("js-error", `unexpected job state ${state.slice(0, 100)}`);
    }

    // 4. Chunk the JSON out of the page.
    const bytes = parseInt(await runJs("String(window.__zapps.json.length)"), 10);
    if (!Number.isFinite(bytes) || bytes < 0) throw new ZillowApplicationsError("bad-json", "result length unreadable");
    let json = "";
    for (let off = 0; off < bytes; off += chunk) {
      json += await runJs(`window.__zapps.json.slice(${off}, ${off + chunk})`);
    }
    if (json.length !== bytes) {
      throw new ZillowApplicationsError("bad-json", `chunk reassembly mismatch: got ${json.length}, expected ${bytes}`);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(json);
    } catch (err) {
      throw new ZillowApplicationsError("bad-json", `raw payload did not parse: ${err}`);
    }
    if (!isObj(payload)) throw new ZillowApplicationsError("bad-json", "raw payload is not an object");

    // 5. Optional audit copy (holds PII — off by default).
    let rawJsonPath = "";
    if (opts.persistRaw === true) {
      if (!opts.outDir) throw new ZillowApplicationsError("bad-json", "persistRaw requires outDir");
      await mkdir(opts.outDir, { recursive: true });
      rawJsonPath = path.join(opts.outDir, `applications-raw-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      await writeFile(rawJsonPath, json, "utf8");
    }
    return { ...normalizePayload(payload), rawJsonPath };
  } finally {
    // Release page memory and stop a still-running job (timeout/error paths).
    if (started) await runJs("if (window.__zapps) { window.__zapps.cancel = true; } delete window.__zapps; 'cleaned'").catch(() => undefined);
  }
}

// ─── Normalization (pure) ────────────────────────────────────────────────────

function listApplicant(a: unknown): ApplicantRecord {
  const o: Obj = isObj(a) ? a : {};
  return {
    applicantUserId: str(o.applicantUserId) ?? str(o.userId) ?? str(o.applicantId) ?? null,
    firstName: str(o.firstName),
    middleName: str(o.middleName),
    lastName: str(o.lastName),
    applicantStatus: str(o.applicantStatus),
    submittedAt: toDate(o.submittedDateTime),
  };
}

const nameKey = (first: string | null, last: string | null) => `${(first ?? "").toLowerCase()}|${(last ?? "").toLowerCase()}`;

/** Turn the in-page payload into the public result shape. Exported for tests. */
export function normalizePayload(payload: Obj): Omit<ApplicationsExtractResult, "rawJsonPath"> {
  const rawListings = Array.isArray(payload.listings) ? payload.listings : [];
  const listings: ListingRecord[] = rawListings.filter(isObj).map((l) => ({
    listingAlias: str(l.listingAlias) ?? "",
    isActive: l.isActive === true,
    name: str(l.name),
    status: str(l.status),
    propertyText: listingPropertyText(l),
  }));
  const textByAlias = new Map(listings.map((l) => [l.listingAlias, l.propertyText]));

  let summariesFetched = 0;
  let summariesFailed = 0;
  const applications: ApplicationRecord[] = [];
  for (const raw of Array.isArray(payload.apps) ? payload.apps : []) {
    if (!isObj(raw)) continue;
    const list: Obj | null = isObj(raw.list) ? raw.list : null;
    const status: Obj | null = isObj(raw.status) ? raw.status : null;
    const listingAlias = str(raw.listingAlias) ?? "";
    const applicants = (list && Array.isArray(list.applicants) ? list.applicants : []).map(listApplicant);

    const summaries: Obj = isObj(raw.summaries) ? raw.summaries : {};
    const summaryErrors: Obj = isObj(raw.summaryErrors) ? raw.summaryErrors : {};
    const attach = (uid: string, patch: Pick<ApplicantRecord, "summary"> | Pick<ApplicantRecord, "summaryError">, summary?: ApplicantSummary) => {
      let target = applicants.find((a) => a.applicantUserId === uid);
      if (!target && summary) {
        const k = nameKey(summary.firstName, summary.lastName);
        const byName = applicants.filter((a) => a.applicantUserId == null && nameKey(a.firstName, a.lastName) === k);
        if (byName.length === 1) target = byName[0];
      }
      if (!target) {
        target = {
          applicantUserId: uid,
          firstName: summary?.firstName ?? null,
          middleName: summary?.middleName ?? null,
          lastName: summary?.lastName ?? null,
          applicantStatus: summary?.status ?? null,
          submittedAt: summary?.submittedAt ?? null,
        };
        applicants.push(target);
      }
      target.applicantUserId = uid;
      Object.assign(target, patch);
    };
    for (const [uid, s] of Object.entries(summaries)) {
      const parsed = parseApplicantSummary(s);
      summariesFetched++;
      attach(uid, { summary: parsed }, parsed);
    }
    for (const [uid, e] of Object.entries(summaryErrors)) {
      summariesFailed++;
      attach(uid, { summaryError: String(e) });
    }

    const submittedIds = status && Array.isArray(status.submittedApplicantIds) ? status.submittedApplicantIds.map((x) => str(x)).filter((x): x is string => !!x) : [];
    // List rows carry no user id. When exactly one submitted id is still
    // unlinked and exactly one unlinked list applicant has completed, they are
    // the same person (live: 93/94 apps are 1 completed applicant, one app is
    // 1 completed + 1 invited). Anything more ambiguous stays null.
    const unlinkedIds = submittedIds.filter((id) => !applicants.some((a) => a.applicantUserId === id));
    const unlinkedDone = applicants.filter((a) => a.applicantUserId == null && /^(completed|submitted)$/i.test(a.applicantStatus ?? ""));
    if (unlinkedIds.length === 1 && unlinkedDone.length === 1) unlinkedDone[0].applicantUserId = unlinkedIds[0];

    const ts: Obj = status && isObj(status.statusTimestamps) ? status.statusTimestamps : {};
    applications.push({
      applicationId: str(raw.applicationId) ?? "",
      listingAlias,
      propertyText: textByAlias.get(listingAlias) ?? "",
      status: list ? str(list.status) : null,
      overallStatus: status ? str(status.overallStatus) : null,
      submittedAt: toDate(ts.submitted),
      isViewed: list ? bool(list.isViewed) : null,
      applicants,
      submittedApplicantIds: submittedIds,
      pendingCoapplicants: status && Array.isArray(status.pendingCoapplicants) ? status.pendingCoapplicants : [],
      invitedCoapplicants: status && Array.isArray(status.invitedCoapplicants) ? status.invitedCoapplicants : [],
      ...(typeof raw.statusError === "string" ? { statusError: raw.statusError } : {}),
      ...(raw.statusSkipped === true && !status && typeof raw.statusError !== "string" ? { statusSkipped: true as const } : {}),
      inList: list != null,
    });
  }

  return {
    listings,
    applications,
    partial: payload.partial === true,
    listingErrors: (Array.isArray(payload.listingErrors) ? payload.listingErrors : [])
      .filter(isObj)
      .map((e) => ({ listingAlias: str(e.listingAlias) ?? "", error: String(e.error ?? "") })),
    missingApplicationIds: (Array.isArray(payload.missing) ? payload.missing : []).map((x) => String(x)),
    summariesFetched,
    summariesFailed,
  };
}
