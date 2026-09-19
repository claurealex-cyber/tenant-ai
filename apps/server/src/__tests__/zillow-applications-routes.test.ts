import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";

// encrypt()/decrypt() for the config store this file installs.
process.env.PII_ENCRYPTION_KEY ||= "ab".repeat(32);

import { PrismaClient } from "@prisma/client";
import { initConfigResolver, clearConfigCache, encrypt, decrypt, configDbKey } from "@tenant-ai/shared";

/**
 * M5 gate — `/internal/zillow-applications/*`.
 *
 * Runs against the real `tenant_ai_wt` DB with TEST_PREFIX-scoped synthetic
 * rows (fake names, generated 312 numbers) and deletes every one of them in
 * afterAll. The 97 real baseline applications are only ever *counted*, never
 * written. Safari is never touched: both tab probes, the scrape segment and
 * the sender are mocked, so nothing here can scrape or text.
 *
 * The routes are mounted through the REAL `internalRoutes`, so the shared
 * secret guard under test is the one production uses.
 */

const SECRET = "test-m5-internal-secret";
const TEST_PREFIX = `test_zappsroutes_${Date.now()}`;
const TOK = Date.now().toString(36).replace(/[0-9]/g, "q");

// ── Mocks: nothing may reach Safari ──

const mockTeaTab = vi.fn(async (): Promise<string> => "ok");
vi.mock("../services/tea-tab.js", () => ({
  teaTabState: () => mockTeaTab(),
  classifyTeaTabUrl: () => "ok",
}));

const mockZillowTab = vi.fn(async (): Promise<string> => "ok");
vi.mock("../services/zillow-tab.js", () => ({
  zillowTabState: () => mockZillowTab(),
  classifyZillowTabUrl: () => "ok",
}));

const mockSegment = vi.fn();
vi.mock("../services/zillow-applications-segment.js", () => ({
  runApplicationsSegment: (...a: unknown[]) => mockSegment(...a),
  DEFAULT_SWEEP_MIN: 30,
  SUMMARY_CHUNK: 25,
  SEND_LIMIT: 25,
  applicationIdsFromLeads: () => [],
  pickStatusIds: () => [],
}));

const mockResend = vi.fn();
const mockSendBaseline = vi.fn();
vi.mock("../services/zillow-application-forward.js", () => ({
  resendJoeForward: (...a: unknown[]) => mockResend(...a),
  sendJoeForwardForBaseline: (...a: unknown[]) => mockSendBaseline(...a),
  runApplicationSends: vi.fn(),
  DEFAULT_APPLICANT_MESSAGE: "DEFAULT FOLLOW-UP",
  STUCK_ATTEMPTS: 10,
}));

const { internalRoutes } = await import("../routes/internal.js");
const {
  applicationBadge,
  badgeWhere,
  zillowApplicationUrl,
  parsePaging,
  nextSweepAt,
  parseSweepMin,
  parseSettings,
  applicantTextSummary,
  rowMatchesSearch,
  SETTINGS_KEYS,
  MAX_SWEEP_MIN,
} = await import("../routes/zillow-applications.js");
const { ALERT_STATE_KEY } = await import("../services/zillow-applications-alerts.js");

const prisma = new PrismaClient();

// ── Fixtures ──

let seq = 0;
const nextZid = () => `${TEST_PREFIX}_z${++seq}`;
const LISTING_A = `${TEST_PREFIX}_la`;
const LISTING_B = `${TEST_PREFIX}_lb`;
const PROP_A = `101 W Testview St, Oak Lawn, IL 60453 [${TEST_PREFIX}]`;
const PROP_B = `202 S Probeton Ave, Oak Lawn, IL 60453 [${TEST_PREFIX}]`;

const createdAppIds: string[] = [];
const createdScrapeIds: string[] = [];

function applicants(first: string, last: string, extra: Record<string, unknown> = {}) {
  return [
    {
      applicantUserId: `${TEST_PREFIX}_u${first}`,
      firstName: first,
      middleName: null,
      lastName: last,
      applicantStatus: "SUBMITTED",
      submittedAt: "2026-09-16T15:00:00.000Z",
      answers: { occupants: 2, isSmoker: false, incomes: [], pets: [] },
      summaryFetchedAt: "2026-09-16T15:05:00.000Z",
      summaryError: null,
      contactPhone: "+13125550142",
      contactEmail: null,
      contactSource: "lead_link",
      contactLeadId: null,
      ...extra,
    },
  ];
}

async function makeApp(over: Record<string, unknown> = {}) {
  const row = await prisma.zillowApplication.create({
    data: {
      zillowApplicationId: nextZid(),
      listingAlias: LISTING_A,
      propertyText: PROP_A,
      status: "SUBMITTED",
      submittedAt: new Date("2026-09-16T15:00:00.000Z"),
      applicants: applicants(`Ada${TOK}`, `Sample${TOK}`),
      submittedApplicantIds: [`${TEST_PREFIX}_uAda${TOK}`],
      baseline: true,
      joeForwardStatus: "baseline",
      contactPhone: "+13125550142",
      contactSource: "lead_link",
      firstSeenAt: new Date("2026-09-16T15:01:00.000Z"),
      ...over,
    },
  });
  createdAppIds.push(row.id);
  return row;
}

let app: FastifyInstance;

const get = (path: string, secret: string | null = SECRET): Promise<LightMyRequestResponse> =>
  app.inject({ method: "GET", url: path, headers: secret ? { "x-relay-secret": secret } : {} });
const post = (path: string, body: Record<string, unknown> = {}, secret: string | null = SECRET): Promise<LightMyRequestResponse> =>
  app.inject({ method: "POST", url: path, payload: body, headers: secret ? { "x-relay-secret": secret } : {} });

beforeAll(async () => {
  // Real SystemConfig values, except the internal secret which is pinned so the
  // guard is deterministic regardless of what this DB happens to hold.
  initConfigResolver({
    async get(key: string) {
      if (key === configDbKey("sms_relay", "internal_secret")) return encrypt(SECRET);
      const row = await prisma.systemConfig.findUnique({ where: { key } });
      return row?.value ?? null;
    },
  });
  clearConfigCache();

  app = Fastify();
  await app.register(internalRoutes);
  await app.ready();
});

afterAll(async () => {
  await prisma.zillowApplicationEvent.deleteMany({ where: { applicationId: { in: createdAppIds } } });
  await prisma.zillowApplication.deleteMany({ where: { id: { in: createdAppIds } } });
  await prisma.zillowApplicationScrape.deleteMany({ where: { id: { in: createdScrapeIds } } });
  await prisma.systemConfig.deleteMany({
    where: { key: { in: Object.values(SETTINGS_KEYS).map((k) => configDbKey("zillow", k)) } },
  });
  clearConfigCache();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(() => {
  mockTeaTab.mockReset().mockResolvedValue("ok");
  mockZillowTab.mockReset().mockResolvedValue("ok");
  mockSegment.mockReset();
  mockResend.mockReset();
  mockSendBaseline.mockReset();
});

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe("badge rules", () => {
  it("an outcome always beats baseline", () => {
    expect(applicationBadge({ baseline: true, joeForwardStatus: "baseline" })).toBe("baseline");
    expect(applicationBadge({ baseline: true, joeForwardStatus: "sent" })).toBe("sent");
    expect(applicationBadge({ baseline: true, joeForwardStatus: "failed" })).toBe("failed");
    expect(applicationBadge({ baseline: true, joeForwardStatus: "ambiguous" })).toBe("ambiguous");
    expect(applicationBadge({ baseline: false, joeForwardStatus: "pending" })).toBe("new");
    expect(applicationBadge({ baseline: false, joeForwardStatus: "waiting" })).toBe("new");
  });

  it("badgeWhere mirrors the badge rule and ignores junk", () => {
    expect(badgeWhere("sent")).toEqual({ joeForwardStatus: "sent" });
    expect(badgeWhere("baseline")).toEqual({ baseline: true, joeForwardStatus: { notIn: ["sent", "failed", "ambiguous"] } });
    expect(badgeWhere("new")).toEqual({ baseline: false, joeForwardStatus: { notIn: ["sent", "failed", "ambiguous"] } });
    expect(badgeWhere("nonsense")).toBeNull();
    expect(badgeWhere(undefined)).toBeNull();
  });

  it("builds the Zillow deep link", () => {
    expect(zillowApplicationUrl("123456789012345678901234567890", "abc123")).toBe(
      "https://www.zillow.com/rental-manager/applications/123456789012345678901234567890?propertyId=abc123",
    );
    expect(zillowApplicationUrl("9", null)).toBe("https://www.zillow.com/rental-manager/applications/9");
  });
});

describe("paging + sweep clock", () => {
  it("defaults, clamps and floors paging", () => {
    expect(parsePaging({})).toEqual({ page: 1, pageSize: 25 });
    expect(parsePaging({ page: "3", pageSize: "10" })).toEqual({ page: 3, pageSize: 10 });
    expect(parsePaging({ page: "0", pageSize: "-4" })).toEqual({ page: 1, pageSize: 25 });
    expect(parsePaging({ page: "x", pageSize: "9999" })).toEqual({ page: 1, pageSize: 100 });
  });

  it("nextSweepAt is lastSweep + interval; null before the first sweep", () => {
    const last = new Date("2026-09-18T10:00:00.000Z");
    expect(nextSweepAt(last, 30)?.toISOString()).toBe("2026-09-18T10:30:00.000Z");
    expect(nextSweepAt(null, 30)).toBeNull();
  });

  it("parseSweepMin falls back to the 30-minute default", () => {
    expect(parseSweepMin("45")).toBe(45);
    expect(parseSweepMin("0")).toBe(30);
    expect(parseSweepMin("garbage")).toBe(30);
    expect(parseSweepMin(null)).toBe(30);
  });
});

describe("parseSettings", () => {
  it("accepts booleans, an interval and a message", () => {
    const { writes, errors } = parseSettings({ enabled: true, joeArmed: false, sweepMin: 45, applicantMessage: "  hi  " });
    expect(errors).toEqual([]);
    expect(Object.fromEntries(writes.map((w) => [w.field, w.value]))).toEqual({
      enabled: "true",
      joeArmed: "false",
      sweepMin: "45",
      applicantMessage: "hi",
    });
    expect(writes.every((w) => w.key.startsWith("zillow.applications_"))).toBe(true);
  });

  it("rejects wrong types, out-of-range intervals, empty messages and empty payloads", () => {
    expect(parseSettings({ enabled: "yes" }).errors).toEqual(["enabled must be a boolean"]);
    expect(parseSettings({ sweepMin: 0 }).errors[0]).toContain("sweepMin must be");
    expect(parseSettings({ sweepMin: MAX_SWEEP_MIN + 1 }).errors).toHaveLength(1);
    expect(parseSettings({ applicantMessage: "   " }).errors).toEqual(["applicantMessage cannot be empty"]);
    expect(parseSettings({ applicantMessage: "x".repeat(1601) }).errors).toHaveLength(1);
    expect(parseSettings({}).errors).toEqual(["no settings provided"]);
    expect(parseSettings({}).writes).toEqual([]);
    expect(parseSettings({ enabled: "yes" }).writes).toEqual([]);
  });
});

describe("applicantTextSummary", () => {
  const ev = (status: string, sentAt: Date | null = null) => ({ kind: "applicant_followup", status, sentAt });

  it("is 'none' with no applicant events and ignores Joe events", () => {
    expect(applicantTextSummary([]).status).toBe("none");
    expect(applicantTextSummary([{ kind: "joe_forward", status: "sent", sentAt: new Date() }]).status).toBe("none");
  });

  it("the worst state wins and the newest sentAt is reported", () => {
    const early = new Date("2026-09-18T10:00:00.000Z");
    const late = new Date("2026-09-18T12:00:00.000Z");
    expect(applicantTextSummary([ev("sent", early), ev("sent", late)])).toEqual({
      status: "sent",
      total: 2,
      sent: 2,
      sentAt: late.toISOString(),
    });
    expect(applicantTextSummary([ev("sent", early), ev("failed")]).status).toBe("failed");
    expect(applicantTextSummary([ev("sent", early), ev("ambiguous")]).status).toBe("ambiguous");
    expect(applicantTextSummary([ev("sent", early), ev("pending")]).status).toBe("pending");
    expect(applicantTextSummary([ev("pending_contact")]).status).toBe("waiting_contact");
    expect(applicantTextSummary([ev("skipped")]).status).toBe("skipped");
  });
});

describe("rowMatchesSearch", () => {
  const row = {
    propertyText: "101 W Testview St",
    zillowApplicationId: "987654321",
    applicants: applicants("Marisol", "Okonkwo") as unknown as never,
  };
  it("matches names case-insensitively, plus property and Zillow id", () => {
    expect(rowMatchesSearch(row, "marisol")).toBe(true);
    expect(rowMatchesSearch(row, "OKON")).toBe(true);
    expect(rowMatchesSearch(row, "testview")).toBe(true);
    expect(rowMatchesSearch(row, "98765")).toBe(true);
    expect(rowMatchesSearch(row, "")).toBe(true);
    expect(rowMatchesSearch(row, "nobody-here")).toBe(false);
  });
});

// ─── The guard ──────────────────────────────────────────────────────────────

describe("requireInternalSecret covers every applications route", () => {
  const routes: Array<[string, "GET" | "POST"]> = [
    ["/internal/zillow-applications/status", "GET"],
    ["/internal/zillow-applications/list", "GET"],
    ["/internal/zillow-applications/detail?id=x", "GET"],
    ["/internal/zillow-applications/scrapes", "GET"],
    ["/internal/zillow-applications/scrape-now", "POST"],
    ["/internal/zillow-applications/send", "POST"],
    ["/internal/zillow-applications/settings", "POST"],
  ];

  it("401s with no header and with a wrong secret; never touches a collaborator", async () => {
    for (const [path, method] of routes) {
      const none = method === "GET" ? await get(path, null) : await post(path, {}, null);
      expect(none.statusCode, `${method} ${path} without a secret`).toBe(401);
      const wrong = method === "GET" ? await get(path, "nope") : await post(path, {}, "nope");
      expect(wrong.statusCode, `${method} ${path} with a wrong secret`).toBe(401);
    }
    expect(mockSegment).not.toHaveBeenCalled();
    expect(mockSendBaseline).not.toHaveBeenCalled();
    expect(mockResend).not.toHaveBeenCalled();
  });
});

// ─── list ───────────────────────────────────────────────────────────────────

describe("GET /internal/zillow-applications/list", () => {
  let oldest: { id: string };
  let newest: { id: string };
  let sentRow: { id: string };
  let scrapeId: string;

  beforeAll(async () => {
    const scrape = await prisma.zillowApplicationScrape.create({
      data: { trigger: "sweep", status: "done", listings: 2, found: 3, newApps: 1, startedAt: new Date("2026-09-17T10:00:00.000Z"), finishedAt: new Date("2026-09-17T10:00:20.000Z") },
    });
    scrapeId = scrape.id;
    createdScrapeIds.push(scrape.id);

    oldest = await makeApp({ firstSeenAt: new Date("2026-09-16T10:00:00.000Z") });
    sentRow = await makeApp({
      firstSeenAt: new Date("2026-09-16T11:00:00.000Z"),
      joeForwardStatus: "sent",
      joeForwardedAt: new Date("2026-09-16T11:05:00.000Z"),
      joeBroadcastId: 424242,
      applicants: applicants(`Bo${TOK}`, `Searchme${TOK}`),
      submittedApplicantIds: [`${TEST_PREFIX}_uBo${TOK}`],
    });
    newest = await makeApp({
      firstSeenAt: new Date("2026-09-16T12:00:00.000Z"),
      listingAlias: LISTING_B,
      propertyText: PROP_B,
      baseline: false,
      joeForwardStatus: "pending",
      firstScrapeId: scrapeId,
    });
    await prisma.zillowApplicationEvent.create({
      data: { kind: "applicant_followup", applicationId: newest.id, applicantUserId: "u1", status: "sent", sentAt: new Date("2026-09-16T12:10:00.000Z"), phones: ["+13125550142"] },
    });
  });

  it("returns this listing's rows newest-first with badges, counts and the Zillow link", async () => {
    const res = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(2);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(25);
    expect(body.pageCount).toBe(1);
    expect(body.applications.map((a: { id: string }) => a.id)).toEqual([sentRow.id, oldest.id]);
    const sent = body.applications[0];
    expect(sent.badge).toBe("sent");
    expect(sent.joeBroadcastId).toBe(424242);
    expect(sent.applicantName).toBe(`Bo${TOK} Searchme${TOK}`);
    expect(sent.applicantCount).toBe(1);
    expect(sent.answersReady).toBe(true);
    expect(sent.zillowUrl).toContain(`?propertyId=${LISTING_A}`);
    expect(sent.applicantText).toEqual({ status: "none", total: 0, sent: 0, sentAt: null });
  });

  it("filters by badge status, by scrape and by applicant name", async () => {
    const onlySent = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&status=sent`);
    expect(onlySent.json().total).toBe(1);
    expect(onlySent.json().applications[0].id).toBe(sentRow.id);

    const onlyBaseline = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&status=baseline`);
    expect(onlyBaseline.json().total).toBe(1);
    expect(onlyBaseline.json().applications[0].badge).toBe("baseline");

    const byScrape = await get(`/internal/zillow-applications/list?scrapeId=${scrapeId}`);
    expect(byScrape.json().total).toBe(1);
    expect(byScrape.json().applications[0].id).toBe(newest.id);
    expect(byScrape.json().applications[0].badge).toBe("new");
    expect(byScrape.json().applications[0].applicantText.status).toBe("sent");

    const byName = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&q=Searchme${TOK}`);
    expect(byName.json().total).toBe(1);
    expect(byName.json().applications[0].id).toBe(sentRow.id);

    const noMatch = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&q=zzz-nobody-${TOK}`);
    expect(noMatch.json().total).toBe(0);
    expect(noMatch.json().applications).toEqual([]);
  });

  it("paginates", async () => {
    const first = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&pageSize=1`);
    expect(first.json()).toMatchObject({ total: 2, pageCount: 2, page: 1 });
    expect(first.json().applications).toHaveLength(1);
    expect(first.json().applications[0].id).toBe(sentRow.id);

    const second = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&pageSize=1&page=2`);
    expect(second.json().applications.map((a: { id: string }) => a.id)).toEqual([oldest.id]);

    const past = await get(`/internal/zillow-applications/list?listingAlias=${LISTING_A}&pageSize=1&page=9`);
    expect(past.json().applications).toEqual([]);
    expect(past.json().total).toBe(2);
  });

  it("rejects an unknown status filter instead of silently ignoring it", async () => {
    const res = await get("/internal/zillow-applications/list?status=whatever");
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("status must be one of");
  });
});

// ─── detail ─────────────────────────────────────────────────────────────────

describe("GET /internal/zillow-applications/detail", () => {
  it("400s without an id and 404s on an unknown id", async () => {
    expect((await get("/internal/zillow-applications/detail")).statusCode).toBe(400);
    const missing = await get("/internal/zillow-applications/detail?id=does-not-exist");
    expect(missing.statusCode).toBe(404);
  });

  it("returns every stored field, the applicants' answers and the event history", async () => {
    const row = await makeApp({ statusError: "prior failure", joeForwardStatus: "failed", joeForwardError: "tea down" });
    await prisma.zillowApplicationEvent.create({
      data: { kind: "joe_forward", applicationId: row.id, applicantUserId: "", status: "failed", attempts: 2, error: "tea down", phones: ["+17084158984"] },
    });
    const res = await get(`/internal/zillow-applications/detail?id=${row.id}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.application.badge).toBe("failed");
    expect(body.application.statusError).toBe("prior failure");
    expect(body.application.applicants).toHaveLength(1);
    expect(body.application.applicants[0].answers.occupants).toBe(2);
    expect(body.application.submittedApplicantIds).toEqual([`${TEST_PREFIX}_uAda${TOK}`]);
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ kind: "joe_forward", status: "failed", attempts: 2, error: "tea down" });
  });
});

// ─── scrapes ────────────────────────────────────────────────────────────────

describe("GET /internal/zillow-applications/scrapes", () => {
  it("lists scrapes newest-first and counts what each one introduced", async () => {
    const res = await get("/internal/zillow-applications/scrapes?limit=100");
    expect(res.statusCode).toBe(200);
    const scrapes = res.json().scrapes as Array<{ id: string; applicationsIntroduced: number; startedAt: string }>;
    const mine = scrapes.find((s) => s.id === createdScrapeIds[0]);
    expect(mine?.applicationsIntroduced).toBe(1);
    const times = scrapes.map((s) => new Date(s.startedAt).getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });
});

// ─── status ─────────────────────────────────────────────────────────────────

describe("GET /internal/zillow-applications/status", () => {
  it("reports config, counts, the sweep clock and BOTH tab probes", async () => {
    const res = await get("/internal/zillow-applications/status");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.config).toMatchObject({ enabled: false, joeArmed: false, applicantArmed: false, ccOwner: true, sweepMin: 30 });
    expect(body.config.applicantMessage).toBe("DEFAULT FOLLOW-UP");
    expect(body.config.applicantMessageIsDefault).toBe(true);
    // The 97 real baseline rows plus this file's synthetic ones.
    expect(body.counts.total).toBeGreaterThanOrEqual(97);
    expect(body.counts.badges.baseline).toBeGreaterThanOrEqual(97);
    expect(body.counts.badges.sent).toBeGreaterThanOrEqual(1);
    expect(body.tabs).toEqual({ zillow: "ok", textEmAll: "ok" });
    expect(mockZillowTab).toHaveBeenCalledTimes(1);
    expect(mockTeaTab).toHaveBeenCalledTimes(1);
    expect(body.lastSweepAt).toBeTruthy();
    expect(new Date(body.nextSweepAt).getTime() - new Date(body.lastSweepAt).getTime()).toBe(30 * 60_000);
  });

  it("turns a dead tab into a red banner reason without hiding anything else", async () => {
    mockZillowTab.mockResolvedValue("needs_login");
    mockTeaTab.mockResolvedValue("no_tab");
    const body = (await get("/internal/zillow-applications/status")).json();
    expect(body.health.ok).toBe(false);
    expect(body.health.reasons).toEqual(
      expect.arrayContaining([
        "Zillow Rental Manager is signed out in Safari",
        "No Text-Em-All tab open in Safari",
      ]),
    );
    // The controls' own data is still there — the banner never replaces it.
    expect(body.config.sweepMin).toBe(30);
    expect(body.counts.total).toBeGreaterThan(0);
  });

  it("M6: reports the persisted streaks and says the owner has already been told", async () => {
    const key = configDbKey("zillow", ALERT_STATE_KEY);
    const original = await prisma.systemConfig.findUnique({ where: { key } });
    // Healthy first: no streak reason, and the counters are zero.
    const clean = (await get("/internal/zillow-applications/status")).json();
    expect(clean.health.scrapeStreak).toBe(0);
    expect(clean.health.sendStreak).toBe(0);
    expect(clean.health.alertedAt).toBeNull();
    expect(clean.health.reasons.some((r: string) => r.startsWith("Owner alerted"))).toBe(false);

    const alertedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const value = encrypt(
      JSON.stringify({
        scrape: { streak: 7, since: new Date(Date.now() - 3 * 3_600_000).toISOString(), alertedAt, cause: "error" },
        send: { streak: 0, since: null, alertedAt: null, cause: null },
      }),
    );
    try {
      await prisma.systemConfig.upsert({ where: { key }, create: { key, value, updatedBy: "test" }, update: { value } });
      const body = (await get("/internal/zillow-applications/status")).json();
      expect(body.health.scrapeStreak).toBe(7);
      expect(body.health.sendStreak).toBe(0);
      expect(body.health.alertedAt).toBe(alertedAt);
      expect(body.health.ok).toBe(false);
      expect(body.health.reasons).toEqual(
        expect.arrayContaining([expect.stringMatching(/^Owner alerted 2h ago — scrape failing for 7 runs \(since /)]),
      );
      // Still purely additive: the rest of the payload is unchanged.
      expect(body.counts.total).toBeGreaterThanOrEqual(97);
      expect(body.tabs).toEqual({ zillow: "ok", textEmAll: "ok" });
    } finally {
      if (original) await prisma.systemConfig.update({ where: { key }, data: { value: original.value } });
      else await prisma.systemConfig.deleteMany({ where: { key } });
    }
  });
});

// ─── scrape-now ─────────────────────────────────────────────────────────────

describe("POST /internal/zillow-applications/scrape-now", () => {
  it("delegates a forced manual sweep to the segment and echoes its result", async () => {
    const result = { ran: true, trigger: "sweep", found: 89, newApps: 3, newCoApplicants: 0, summariesFetched: 28, sent: 0, failed: 0, needsLogin: false, stuck: 0, error: null };
    mockSegment.mockResolvedValue(result);
    const res = await post("/internal/zillow-applications/scrape-now");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, result });
    expect(mockSegment).toHaveBeenCalledTimes(1);
    const arg = mockSegment.mock.calls[0][0] as { trigger: string; rawLeads: unknown; lastSweepAt: unknown; now: Date };
    expect(arg.trigger).toBe("manual");
    expect(arg.rawLeads).toBeNull();
    expect(arg.lastSweepAt).toBeNull(); // forces the sweep regardless of the interval
    expect(arg.now).toBeInstanceOf(Date);
  });

  it("reports the segment's own error without a 500 (it never throws)", async () => {
    mockSegment.mockResolvedValue({ ran: true, trigger: null, found: 0, newApps: 0, newCoApplicants: 0, summariesFetched: 0, sent: 0, failed: 0, needsLogin: true, stuck: 0, error: "needs-login" });
    const res = await post("/internal/zillow-applications/scrape-now");
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(false);
    expect(res.json().result.error).toBe("needs-login");
  });
});

// ─── send ───────────────────────────────────────────────────────────────────

describe("POST /internal/zillow-applications/send", () => {
  it("requires an applicationId", async () => {
    const res = await post("/internal/zillow-applications/send", {});
    expect(res.statusCode).toBe(400);
    expect(mockSendBaseline).not.toHaveBeenCalled();
  });

  it("sends now by default and queues only when asked", async () => {
    mockSendBaseline.mockResolvedValue({ eventId: "ev1", created: true, result: { sent: 1, failed: 0, needsLogin: false, stuck: 0 } });
    const sent = await post("/internal/zillow-applications/send", { applicationId: "app-1" });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ ok: true, queued: false, eventId: "ev1", created: true });
    expect(mockSendBaseline).toHaveBeenCalledWith("app-1");
    expect(mockResend).not.toHaveBeenCalled();

    mockResend.mockResolvedValue({ eventId: "ev2", created: false });
    const queued = await post("/internal/zillow-applications/send", { applicationId: "app-2", queueOnly: true });
    expect(queued.json()).toMatchObject({ ok: true, queued: true, eventId: "ev2" });
    expect(mockResend).toHaveBeenCalledWith("app-2");
    expect(mockSendBaseline).toHaveBeenCalledTimes(1);
  });

  it("reports a send that did not go out as ok:false, and an unknown id as 404", async () => {
    mockSendBaseline.mockResolvedValue({ eventId: "ev3", created: false, result: { sent: 0, failed: 1, needsLogin: true, stuck: 0 } });
    const failed = await post("/internal/zillow-applications/send", { applicationId: "app-3" });
    expect(failed.statusCode).toBe(200);
    expect(failed.json().ok).toBe(false);

    mockSendBaseline.mockRejectedValue(new Error("no such application: app-x"));
    const missing = await post("/internal/zillow-applications/send", { applicationId: "app-x" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toContain("no such application");
  });
});

// ─── settings ───────────────────────────────────────────────────────────────

describe("POST /internal/zillow-applications/settings", () => {
  const keyOf = (field: keyof typeof SETTINGS_KEYS) => configDbKey("zillow", SETTINGS_KEYS[field]);

  it("refuses bad input and writes nothing", async () => {
    const before = await prisma.systemConfig.count({ where: { key: keyOf("sweepMin") } });
    const res = await post("/internal/zillow-applications/settings", { sweepMin: 0, enabled: "yes" });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors).toHaveLength(2);
    expect(await prisma.systemConfig.count({ where: { key: keyOf("sweepMin") } })).toBe(before);

    expect((await post("/internal/zillow-applications/settings", {})).statusCode).toBe(400);
  });

  it("round-trips: writes ENCRYPTED values, reports the previous ones, and reads back through the status route", async () => {
    // Deliberately only ever writes "false" for the arming flags — this test
    // must never leave a lane armed in a shared database.
    const res = await post("/internal/zillow-applications/settings", {
      enabled: false,
      joeArmed: false,
      applicantArmed: false,
      ccOwner: false,
      sweepMin: 45,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().applied).toEqual({ enabled: "false", joeArmed: "false", applicantArmed: "false", ccOwner: "false", sweepMin: "45" });
    expect(res.json().before).toMatchObject({ enabled: null, sweepMin: null });

    const stored = await prisma.systemConfig.findUnique({ where: { key: keyOf("sweepMin") } });
    expect(stored?.value).toMatch(/^v1:/); // encrypted at rest
    expect(decrypt(stored!.value)).toBe("45");
    expect(stored?.updatedBy).toBe("dashboard");

    const status = (await get("/internal/zillow-applications/status")).json();
    expect(status.config).toMatchObject({ enabled: false, joeArmed: false, applicantArmed: false, ccOwner: false, sweepMin: 45 });
    expect(new Date(status.nextSweepAt).getTime() - new Date(status.lastSweepAt).getTime()).toBe(45 * 60_000);

    // A second save reports the first one as `before` and is attributed.
    const again = await post("/internal/zillow-applications/settings", { sweepMin: 30, updatedBy: "admin-42" });
    expect(again.json().before).toEqual({ sweepMin: "45" });
    const reStored = await prisma.systemConfig.findUnique({ where: { key: keyOf("sweepMin") } });
    expect(reStored?.updatedBy).toBe("admin-42");
    expect(decrypt(reStored!.value)).toBe("30");
  });
});
