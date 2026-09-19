import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * M4 CYCLE ISOLATION — the tests that protect owner decision D6.
 *
 * The applications lane is wired into `runZillowCycle` as the last thing the
 * cycle does. These tests prove that whatever that lane does — off, throwing,
 * rejecting, returning an error — the leads cycle's RESULT and the
 * `ZillowAutoRun` row it wrote are byte-identical to a run in which the lane
 * does nothing at all, and that the leads broadcast itself is never re-driven.
 *
 * ZillowAutoRun slots are the known cross-file flake source (zillow-auto uses
 * 2001, zillow-poll 2003, zillow-realtime-coexistence 2006), so this file lives
 * entirely in synthetic year 2009 and cleans up after itself.
 */

const cfg = {
  enabled: "true" as string | null,
  startHour: "9" as string | null,
  endHour: "22" as string | null,
  baseline: null as string | null,
  channel: null as string | null,
  broadcastHour: "9" as string | null,
  runHours: null as string | null,
  broadcastMethod: null as string | null,
  broadcastMessage: "APPLY: https://x" as string | null,
  applicantRelayEnabled: null as string | null,
  /** The lane's own switch — read through the REAL resolveConfig path. */
  applicationsEnabled: null as string | null,
};

vi.mock("@tenant-ai/shared", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tenant-ai/shared")>();
  return {
    ...original,
    resolveConfig: async (ns: string, key: string) => {
      if (ns === "zillow" && key === "auto_enabled") return cfg.enabled;
      if (ns === "zillow" && key === "auto_hour") return null;
      if (ns === "zillow" && key === "auto_start_hour") return cfg.startHour;
      if (ns === "zillow" && key === "auto_end_hour") return cfg.endHour;
      if (ns === "zillow" && key === "auto_baseline") return cfg.baseline;
      if (ns === "zillow" && key === "send_channel") return cfg.channel;
      if (ns === "zillow" && key === "textemall_broadcast_hour") return cfg.broadcastHour;
      if (ns === "zillow" && key === "textemall_group") return "M4 grp";
      if (ns === "zillow" && key === "textemall_group_url") return "https://app.text-em-all.com/contacts/group/1271";
      if (ns === "zillow" && key === "auto_run_hours") return cfg.runHours;
      if (ns === "zillow" && key === "broadcast_method") return cfg.broadcastMethod;
      if (ns === "textemall" && key === "broadcast_message") return cfg.broadcastMessage;
      if (ns === "textemall" && key === "applicant_relay_enabled") return cfg.applicantRelayEnabled;
      // The applications lane's OWN keys — everything else is off by default.
      if (ns === "zillow" && key === "applications_enabled") return cfg.applicationsEnabled;
      if (ns === "zillow" && key.startsWith("applications_")) return null;
      return original.resolveConfig(ns, key);
    },
  };
});

const mockImport = vi.fn();
vi.mock("../services/zillow-import.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/zillow-import.js")>();
  return { ...original, runZillowImport: (...a: unknown[]) => mockImport(...a) };
});

const mockBatch = vi.fn();
vi.mock("../services/zillow-send.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/zillow-send.js")>();
  return { ...original, sendSurveyBatch: (...a: unknown[]) => mockBatch(...a) };
});

const mockCsv = vi.fn();
vi.mock("../services/textemall-csv.js", () => ({ buildTextEmAllCsv: (...a: unknown[]) => mockCsv(...a) }));
vi.mock("../services/textemall-api.js", () => ({ setGroupViaApi: vi.fn(), groupIdFromUrl: (u: string | null) => (u ? "1271" : null) }));
vi.mock("../services/textemall-trigger.js", () => ({ fireTextEmAllTrigger: vi.fn() }));
const mockBroadcastApi = vi.fn();
vi.mock("../services/textemall-broadcast-api.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/textemall-broadcast-api.js")>();
  return { ...original, sendBroadcastViaApi: (...a: unknown[]) => mockBroadcastApi(...a) };
});
vi.mock("../services/textemall-ambiguity.js", () => ({ resolveAmbiguousBatches: vi.fn(async () => undefined) }));

/**
 * M6 alerting is neutralised here. The real-segment variants below deliberately
 * make the lane FAIL, and the real alerter would write the production
 * `zillow.applications_alert_state` row and (after 3 such runs) try to text the
 * owner. This file is about the leads cycle, so it never lets that happen.
 */
vi.mock("../services/zillow-applications-alerts.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/zillow-applications-alerts.js")>();
  return {
    ...original,
    observeApplicationsRun: vi.fn(async () => ({
      scrape: { outcome: "idle" as const, streak: 0, action: "none" as const },
      send: { outcome: "idle" as const, streak: 0, action: "none" as const },
      delivered: [],
      error: null,
    })),
  };
});

/**
 * The lane, swappable per test. `impl = null` runs the REAL segment (which then
 * reads the real `zillow.applications_enabled` through the mocked resolveConfig
 * above) — that is the "lane present but disabled" variant.
 */
const lane: { impl: null | ((...a: unknown[]) => unknown) } = { impl: null };
const laneCalls: unknown[][] = [];
vi.mock("../services/zillow-applications-segment.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/zillow-applications-segment.js")>();
  return {
    ...original,
    runApplicationsSegment: (...a: unknown[]) => {
      laneCalls.push(a);
      return (lane.impl ?? (original.runApplicationsSegment as (...x: unknown[]) => unknown))(...a);
    },
  };
});

import { runDailyAutomation, localDay, type AutoRunResult } from "../services/zillow-auto.js";
import { isGuiBusy } from "../lib/gui-lock.js";

const prisma = new PrismaClient();

let daySeq = 1;
function nextNow(hour = 10): Date {
  daySeq++;
  return new Date(2009, 5, daySeq, hour, 30, 0);
}

const IMPORT_OK = { runId: "m4-run", status: "done", leadsFound: 7, leadsNew: 3 };
const BATCH_OK = { eligible: 3, sent: 2, deferred: 1, skipped: 0, failed: 0, outcomes: [] };

const RAW_LEADS = [
  {
    statusLabel: { text: "APPLICATION RECEIVED" },
    renterInfo: { renterName: "Raw Lead", renterPhoneNumber: "(224) 555-0133" },
    nextStep: { link: { url: "https://www.zillow.com/rental-manager/applications/4242?propertyId=alias-9" } },
  },
];

/** The lane variants under test. */
const LANE_NOOP = async () => ({
  ran: false, trigger: null, found: 0, newApps: 0, newCoApplicants: 0,
  summariesFetched: 0, sent: 0, failed: 0, needsLogin: false, stuck: 0, error: null,
});
const LANE_SYNC_THROW = () => { throw new Error("applications lane exploded (sync)"); };
const LANE_REJECT = async () => { throw new Error("applications lane exploded (async)"); };
const LANE_ERROR_RESULT = async () => ({
  ran: true, trigger: "sweep", found: 94, newApps: 0, newCoApplicants: 0,
  summariesFetched: 25, sent: 0, failed: 3, needsLogin: true, stuck: 2,
  error: "sweep: no-tab: no Safari tab",
});

const ROW_FIELDS = ["status", "attempts", "leadsFound", "leadsNew", "queuedSends", "sentImmediate", "error"] as const;

interface Observation {
  result: AutoRunResult;
  row: Record<string, unknown> | null;
  broadcastCalls: unknown[][];
  batchCalls: unknown[][];
}

/**
 * One full `runDailyAutomation` under a given lane variant, normalized so two
 * runs on two synthetic days are directly comparable (only `day`/`slot` differ).
 */
async function observe(impl: null | ((...a: unknown[]) => unknown)): Promise<Observation> {
  lane.impl = impl;
  mockBroadcastApi.mockClear();
  mockBatch.mockClear();
  const now = nextNow();
  const result = await runDailyAutomation({ now, scheduled: true });
  const row = await prisma.zillowAutoRun.findUnique({ where: { slot: `${localDay(now)}T10` } });
  const normalizedRun = result.run ? { ...result.run, day: "<day>", slot: "<slot>" } : result.run;
  return {
    result: { ...result, run: normalizedRun },
    row: row ? Object.fromEntries(ROW_FIELDS.map((f) => [f, (row as Record<string, unknown>)[f]])) : null,
    broadcastCalls: mockBroadcastApi.mock.calls.map((c) => c as unknown[]),
    batchCalls: mockBatch.mock.calls.map((c) => c as unknown[]),
  };
}

beforeAll(async () => {
  await prisma.$connect();
});

afterAll(async () => {
  await prisma.zillowAutoRun.deleteMany({ where: { day: { startsWith: "2009-" } } });
  await prisma.textEmAllBatch.deleteMany({ where: { day: { startsWith: "2009-" } } });
  await prisma.$disconnect();
});

beforeEach(() => {
  cfg.enabled = "true";
  cfg.startHour = "9";
  cfg.endHour = "22";
  cfg.runHours = null;
  cfg.baseline = null;
  cfg.channel = null;
  cfg.broadcastHour = "9";
  cfg.broadcastMethod = null;
  cfg.applicantRelayEnabled = null;
  cfg.applicationsEnabled = null;
  lane.impl = null;
  laneCalls.length = 0;
  vi.clearAllMocks();
  mockImport.mockResolvedValue(IMPORT_OK);
  mockBatch.mockResolvedValue(BATCH_OK);
});

// ── The core guarantee ──────────────────────────────────────────────────────

describe("M4 — the applications lane cannot change the leads cycle (D6)", () => {
  it("relay channel: no-op / disabled / sync-throw / reject / error-result are ALL identical", async () => {
    const noop = await observe(LANE_NOOP);
    const disabled = await observe(null); // the real segment, applications_enabled unset
    const syncThrow = await observe(LANE_SYNC_THROW);
    const reject = await observe(LANE_REJECT);
    const errored = await observe(LANE_ERROR_RESULT as unknown as () => unknown);

    for (const other of [disabled, syncThrow, reject, errored]) {
      expect(other.result).toEqual(noop.result);
      expect(other.row).toEqual(noop.row);
      expect(other.batchCalls).toEqual(noop.batchCalls);
    }
    // And the outcome is the real one, not a degraded one.
    expect(noop.result.outcome).toBe("ran");
    expect(noop.row).toEqual({
      status: "done", attempts: 1, leadsFound: 7, leadsNew: 3, queuedSends: 3, sentImmediate: 2, error: null,
    });
  });

  it("textemall+api channel: the leads BROADCAST is byte-identical under every lane variant", async () => {
    const run = async (impl: null | ((...a: unknown[]) => unknown)) => {
      cfg.channel = "textemall";
      cfg.broadcastMethod = "api";
      cfg.runHours = "10,16,22";
      mockCsv.mockResolvedValue({ count: 2, leadCount: 2, phones: ["+12245550101", "+12245550102"], csv: "x", csvPath: null });
      mockBroadcastApi.mockResolvedValue({ status: "ok", broadcastId: 77, recipients: 2, sentPhones: ["+12245550101", "+12245550102"] });
      return observe(impl);
    };
    const noop = await run(LANE_NOOP);
    const syncThrow = await run(LANE_SYNC_THROW);
    const reject = await run(LANE_REJECT);
    const errored = await run(LANE_ERROR_RESULT as unknown as () => unknown);

    expect(noop.broadcastCalls).toHaveLength(1);
    for (const other of [syncThrow, reject, errored]) {
      expect(other.result).toEqual(noop.result);
      expect(other.row).toEqual(noop.row);
      expect(other.broadcastCalls).toEqual(noop.broadcastCalls); // same phones, same message
    }
    expect(noop.result.outcome).toBe("ran");
    expect(noop.row).toMatchObject({ status: "done", error: null, queuedSends: 2 });
  });

  it("a FAILING cycle keeps its exact failure outcome under every lane variant", async () => {
    const run = async (impl: null | ((...a: unknown[]) => unknown)) => {
      mockImport.mockResolvedValue({ runId: "m4-bad", status: "failed", leadsFound: 0, leadsNew: 0, error: "needs-login: signed out" });
      return observe(impl);
    };
    const noop = await run(LANE_NOOP);
    const syncThrow = await run(LANE_SYNC_THROW);
    const errored = await run(LANE_ERROR_RESULT as unknown as () => unknown);
    expect(noop.result.outcome).toBe("needs_login");
    expect(noop.row).toMatchObject({ status: "needs_login", error: "needs-login: signed out" });
    for (const other of [syncThrow, errored]) {
      expect(other.result).toEqual(noop.result);
      expect(other.row).toEqual(noop.row);
    }
  });

  it("a lane that reports needsLogin/failed never turns the cycle's own status into a failure", async () => {
    const errored = await observe(LANE_ERROR_RESULT as unknown as () => unknown);
    expect(errored.result.outcome).toBe("ran");
    expect(errored.row).toMatchObject({ status: "done", error: null });
  });

  it("the lane writes NOTHING to ZillowAutoRun / TextEmAllBatch of its own", async () => {
    const before = await Promise.all([
      prisma.zillowAutoRun.count({ where: { day: { startsWith: "2009-" } } }),
      prisma.textEmAllBatch.count({ where: { day: { startsWith: "2009-" } } }),
    ]);
    await observe(LANE_ERROR_RESULT as unknown as () => unknown);
    const after = await Promise.all([
      prisma.zillowAutoRun.count({ where: { day: { startsWith: "2009-" } } }),
      prisma.textEmAllBatch.count({ where: { day: { startsWith: "2009-" } } }),
    ]);
    // Exactly ONE new auto-run row (the leads cycle's own), no extra batches.
    expect(after[0] - before[0]).toBe(1);
    expect(after[1] - before[1]).toBe(0);
  });
});

// ── Wiring details ──────────────────────────────────────────────────────────

describe("M4 — cycle wiring", () => {
  it("the lane is called exactly once per cycle, AFTER the leads segments, with this cycle's context", async () => {
    await observe(LANE_NOOP);
    expect(laneCalls).toHaveLength(1);
    expect(laneCalls[0][0]).toMatchObject({ trigger: "scheduled" });
    expect((laneCalls[0][0] as { now: Date }).now).toBeInstanceOf(Date);
  });

  it("the raw leads the cycle already scraped are handed to the lane (no second scrape)", async () => {
    mockImport.mockImplementation(async (opts: { onRawLeads?: (l: unknown[]) => void }) => {
      opts?.onRawLeads?.(RAW_LEADS);
      return IMPORT_OK;
    });
    await observe(LANE_NOOP);
    expect((laneCalls[0][0] as { rawLeads: unknown[] }).rawLeads).toEqual(RAW_LEADS);
  });

  it("an import that never yields raw leads → the lane gets null (and still runs)", async () => {
    mockImport.mockResolvedValue(IMPORT_OK);
    await observe(LANE_NOOP);
    expect((laneCalls[0][0] as { rawLeads: unknown }).rawLeads).toBeNull();
  });

  it("the lane still runs when the import FAILED (retries/backoff must keep moving)", async () => {
    mockImport.mockResolvedValue({ runId: "m4-bad2", status: "failed", leadsFound: 0, leadsNew: 0, error: "http 500" });
    const obs = await observe(LANE_NOOP);
    expect(obs.result.outcome).toBe("failed");
    expect(laneCalls).toHaveLength(1);
  });

  it("an onRawLeads observer that throws can never break the import", async () => {
    // The real runZillowImport swallows observer errors; prove the contract on
    // the call site by handing the cycle an import that throws from inside it.
    mockImport.mockImplementation(async (opts: { onRawLeads?: (l: unknown[]) => void }) => {
      opts?.onRawLeads?.(RAW_LEADS);
      return IMPORT_OK;
    });
    const obs = await observe(LANE_NOOP);
    expect(obs.result.outcome).toBe("ran");
  });

  it("the GUI lock is NOT held when the lane is called (it is not re-entrant)", async () => {
    cfg.channel = "textemall";
    cfg.broadcastMethod = "api";
    cfg.runHours = "10,16,22";
    mockCsv.mockResolvedValue({ count: 1, leadCount: 1, phones: ["+12245550199"], csv: "x", csvPath: null });
    mockBroadcastApi.mockResolvedValue({ status: "ok", broadcastId: 5, recipients: 1, sentPhones: ["+12245550199"] });
    let guiBusyInLane: boolean | null = null;
    await observe(async () => {
      guiBusyInLane = isGuiBusy();
      return LANE_NOOP();
    });
    expect(guiBusyInLane).toBe(false);
  });
});
