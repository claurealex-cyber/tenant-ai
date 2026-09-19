import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";

import {
  runApplicationsSegment,
  applicationIdsFromLeads,
  pickStatusIds,
  SUMMARY_CHUNK,
  DEFAULT_SWEEP_MIN,
  SEND_LIMIT,
  type ApplicationsSegmentDeps,
} from "../services/zillow-applications-segment.js";
import {
  ZillowApplicationsError,
  type ApplicationsExtractResult,
  type ApplicationRecord,
} from "../services/zillow-applications-extract.js";

/**
 * M4 segment tests. Every collaborator (extractor, ingest, sender, config, the
 * sweep clock and the stored-id lookup) is INJECTED, so nothing here touches
 * Safari. The one test that deliberately uses the real collaborators is the
 * disabled-lane test, which proves the off switch short-circuits BEFORE any of
 * them could run (a real extraction in this process would try osascript).
 */

const prisma = new PrismaClient();

beforeAll(async () => {
  await prisma.$connect();
});
afterAll(async () => {
  await prisma.$disconnect();
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const NOW = new Date("2026-09-18T15:00:00.000Z");

const extractResult = (over: Partial<ApplicationsExtractResult> = {}): ApplicationsExtractResult => ({
  listings: [],
  applications: [],
  partial: false,
  listingErrors: [],
  missingApplicationIds: [],
  summariesFetched: 0,
  summariesFailed: 0,
  rawJsonPath: "",
  ...over,
});

const listRow = (applicationId: string): ApplicationRecord => ({
  applicationId,
  listingAlias: "alias-1",
  propertyText: "5665 W 95th St",
  status: "SUBMITTED",
  overallStatus: null,
  submittedAt: null,
  isViewed: true,
  applicants: [],
  submittedApplicantIds: [],
  pendingCoapplicants: [],
  invitedCoapplicants: [],
  inList: true,
});

const ingestResult = (over: Record<string, unknown> = {}) => ({
  scrapeId: "scrape-1",
  newApps: 0,
  newCoApplicants: 0,
  statusChanges: 0,
  eventsCreated: 0,
  found: 0,
  baseline: false,
  baselineStamped: false,
  contacts: { leadLinked: 0, nameMatched: 0, eventsUpgraded: 0, eventsExpired: 0 },
  ...over,
});

const sendResult = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});

/** A raw leadManagementTable object that links an application. */
const leadWithApplication = (applicationId: string, alias: string | null = "alias-1") => ({
  statusLabel: { text: "APPLICATION RECEIVED" },
  renterInfo: { renterName: "Test Renter", renterPhoneNumber: "(224) 555-0111" },
  nextStep: {
    link: {
      url: `https://www.zillow.com/rental-manager/applications/${applicationId}${alias ? `?propertyId=${alias}` : ""}`,
    },
  },
});

const leadWithoutApplication = () => ({
  statusLabel: { text: "NEW LEAD" },
  renterInfo: { renterName: "Other Renter", renterPhoneNumber: "(224) 555-0112" },
});

type Cfg = Record<string, string | null>;

function spyDeps(cfg: Cfg, over: Record<string, unknown> = {}) {
  const base = {
    extract: vi.fn(async (..._a: unknown[]) => extractResult()),
    ingest: vi.fn(async (..._a: unknown[]) => ingestResult()),
    recordFailure: vi.fn(async (..._a: unknown[]) => "scrape-failed"),
    needsStatus: vi.fn(async (..._a: unknown[]) => [] as Array<{ applicationId: string; listingAlias: string; reason: "new" | "changed" | "retry" | "summary" }>),
    knownPairs: vi.fn(async (..._a: unknown[]) => [] as Array<{ applicationId: string; applicantUserId: string }>),
    send: vi.fn(async (..._a: unknown[]) => sendResult()),
    lastSweepAt: vi.fn(async (..._a: unknown[]) => null as Date | null),
    storedApplicationIds: vi.fn(async (..._a: unknown[]) => new Set<string>()),
    config: vi.fn(async (key: string) => cfg[key] ?? null),
    // M6 alerting is injected here too: the real one would read/write
    // SystemConfig and could text the owner from a unit test.
    observeRun: vi.fn(async (..._a: unknown[]) => ({
      scrape: { outcome: "idle", streak: 0, action: "none" },
      send: { outcome: "idle", streak: 0, action: "none" },
      delivered: [],
      error: null,
    })),
  };
  const merged = { ...base, ...over } as typeof base;
  return { deps: merged as unknown as ApplicationsSegmentDeps, ...merged };
}

const ON: Cfg = { applications_enabled: "true" };
const ON_ARMED: Cfg = { applications_enabled: "true", applications_joe_armed: "true", applications_applicant_armed: "true" };

// ── Pure helpers ────────────────────────────────────────────────────────────

describe("M4 pure helpers", () => {
  it("applicationIdsFromLeads dedupes and keeps the listing alias", () => {
    const out = applicationIdsFromLeads([
      leadWithApplication("111"),
      leadWithoutApplication(),
      leadWithApplication("111"),
      leadWithApplication("222", null),
      null,
      "nope",
    ]);
    expect(out).toEqual([
      { applicationId: "111", listingAlias: "alias-1" },
      { applicationId: "222", listingAlias: null },
    ]);
  });

  it("applicationIdsFromLeads on null/empty → []", () => {
    expect(applicationIdsFromLeads(null)).toEqual([]);
    expect(applicationIdsFromLeads([])).toEqual([]);
    expect(applicationIdsFromLeads(undefined)).toEqual([]);
  });

  it("pickStatusIds caps only the summary backfill; new/changed/retry are never dropped", () => {
    const needs = [
      { applicationId: "a", reason: "new" },
      ...Array.from({ length: 40 }, (_, i) => ({ applicationId: `s${i}`, reason: "summary" })),
      { applicationId: "b", reason: "changed" },
      { applicationId: "c", reason: "retry" },
    ];
    const { ids, deferredSummaries } = pickStatusIds(needs, 25);
    expect(ids).toHaveLength(1 + 25 + 2);
    expect(deferredSummaries).toBe(15);
    expect(ids).toContain("a");
    expect(ids).toContain("b");
    expect(ids).toContain("c");
    expect(ids).toContain("s24");
    expect(ids).not.toContain("s25");
  });

  it("defaults are the documented ones", () => {
    expect(SUMMARY_CHUNK).toBe(25);
    expect(DEFAULT_SWEEP_MIN).toBe(30);
    expect(SEND_LIMIT).toBe(25);
  });
});

// ── The off switch ──────────────────────────────────────────────────────────

describe("M4 segment — disabled lane", () => {
  it("disabled → zero Safari calls, zero DB writes, and only ONE config read", async () => {
    const before = await Promise.all([
      prisma.zillowApplication.count(),
      prisma.zillowApplicationEvent.count(),
      prisma.zillowApplicationScrape.count(),
    ]);
    // Only `config` is injected: extractor / ingest / sender are the REAL ones,
    // so anything past the gate would hit osascript or write rows.
    const config = vi.fn(async () => null);
    const res = await runApplicationsSegment(
      { now: NOW, trigger: "poll", rawLeads: [leadWithApplication("999")] },
      { config } as ApplicationsSegmentDeps,
    );
    expect(res).toEqual({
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
    expect(config).toHaveBeenCalledTimes(1);
    expect(config).toHaveBeenCalledWith("applications_enabled");
    const after = await Promise.all([
      prisma.zillowApplication.count(),
      prisma.zillowApplicationEvent.count(),
      prisma.zillowApplicationScrape.count(),
    ]);
    expect(after).toEqual(before);
  });

  it("explicit 'false' is still off", async () => {
    const { deps, extract, send } = spyDeps({ applications_enabled: "false" });
    const res = await runApplicationsSegment({ now: NOW, rawLeads: [leadWithApplication("999")] }, deps);
    expect(res.ran).toBe(false);
    expect(extract).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("a config read that THROWS → ran:false, error reported, nothing else runs", async () => {
    const config = vi.fn(async () => { throw new Error("db down"); });
    const { deps, extract, send } = spyDeps(ON, { config });
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(res.ran).toBe(false);
    expect(res.error).toMatch(/config: db down/);
    expect(extract).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

// ── Arming ──────────────────────────────────────────────────────────────────

describe("M4 segment — arming", () => {
  it("enabled + unarmed → stores (scrape+ingest ran) but the sender is called unarmed", async () => {
    const { deps, extract, ingest, send } = spyDeps(ON);
    const res = await runApplicationsSegment({ now: NOW, lastSweepAt: null }, deps);
    expect(res.ran).toBe(true);
    expect(extract).toHaveBeenCalled();
    expect(ingest).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ joeArmed: false, applicantArmed: false, limit: SEND_LIMIT });
  });

  it("armed flags are passed straight through", async () => {
    const { deps, send } = spyDeps(ON_ARMED);
    await runApplicationsSegment({ now: NOW, lastSweepAt: NOW }, deps);
    expect(send.mock.calls[0][0]).toMatchObject({ joeArmed: true, applicantArmed: true });
  });
});

// ── Fast trigger ────────────────────────────────────────────────────────────

describe("M4 segment — fast trigger", () => {
  it("fires ONLY for unknown application ids, with the listing alias hint", async () => {
    const { deps, extract, ingest, storedApplicationIds } = spyDeps(ON, {
      storedApplicationIds: vi.fn(async () => new Set(["111"])),
    });
    extract.mockResolvedValue(extractResult({ summariesFetched: 1 }));
    ingest.mockResolvedValue(ingestResult({ newApps: 1, found: 1 }));
    const res = await runApplicationsSegment(
      {
        now: NOW,
        lastSweepAt: NOW, // sweep NOT due — isolate the fast trigger
        rawLeads: [leadWithApplication("111"), leadWithApplication("222"), leadWithoutApplication()],
      },
      deps,
    );
    expect(storedApplicationIds).toHaveBeenCalledWith(["111", "222"]);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0][0]).toMatchObject({
      onlyApplicationIds: [{ applicationId: "222", listingAlias: "alias-1" }],
    });
    expect(ingest.mock.calls[0][1]).toMatchObject({ trigger: "fast" });
    expect(res.trigger).toBe("fast");
    expect(res.newApps).toBe(1);
    expect(res.summariesFetched).toBe(1);
  });

  it("skips entirely when every linked id is already stored", async () => {
    const { deps, extract } = spyDeps(ON, {
      storedApplicationIds: vi.fn(async () => new Set(["111"])),
    });
    const res = await runApplicationsSegment(
      { now: NOW, lastSweepAt: NOW, rawLeads: [leadWithApplication("111")] },
      deps,
    );
    expect(extract).not.toHaveBeenCalled();
    expect(res.trigger).toBeNull();
    expect(res.error).toBeNull();
  });

  it("skips when the cycle handed over no raw leads", async () => {
    const { deps, extract, storedApplicationIds } = spyDeps(ON);
    await runApplicationsSegment({ now: NOW, lastSweepAt: NOW, rawLeads: null }, deps);
    expect(storedApplicationIds).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });

  it("the raw leads are forwarded to ingest for contact resolution", async () => {
    const leads = [leadWithApplication("777")];
    const { deps, ingest } = spyDeps(ON);
    await runApplicationsSegment({ now: NOW, lastSweepAt: NOW, rawLeads: leads }, deps);
    expect(ingest.mock.calls[0][1]).toMatchObject({ rawLeads: leads });
  });
});

// ── Sweep ───────────────────────────────────────────────────────────────────

describe("M4 segment — sweep", () => {
  it("honors the interval: not due → no extraction at all", async () => {
    const { deps, extract, lastSweepAt } = spyDeps({ ...ON, applications_sweep_min: "30" }, {
      lastSweepAt: vi.fn(async () => new Date(NOW.getTime() - 10 * 60_000)),
    });
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(lastSweepAt).toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
    expect(res.trigger).toBeNull();
  });

  it("due (older than applications_sweep_min) → two-phase list-only then statusFor", async () => {
    const { deps, extract, needsStatus, ingest, knownPairs } = spyDeps(
      { ...ON, applications_sweep_min: "30" },
      { lastSweepAt: vi.fn(async () => new Date(NOW.getTime() - 31 * 60_000)) },
    );
    extract
      .mockResolvedValueOnce(extractResult({ applications: [listRow("a"), listRow("b")] }))
      .mockResolvedValueOnce(extractResult({ summariesFetched: 2 }));
    needsStatus.mockResolvedValue([
      { applicationId: "a", listingAlias: "alias-1", reason: "new" },
      { applicationId: "b", listingAlias: "alias-1", reason: "summary" },
    ]);
    knownPairs.mockResolvedValue([{ applicationId: "z", applicantUserId: "9" }]);
    ingest.mockResolvedValue(ingestResult({ found: 2, newApps: 1 }));

    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(extract).toHaveBeenCalledTimes(2);
    expect(extract.mock.calls[0][0]).toEqual({ statusFor: [] }); // NO status calls
    expect(extract.mock.calls[1][0]).toMatchObject({
      statusFor: ["a", "b"],
      known: [{ applicationId: "z", applicantUserId: "9" }],
    });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0][1]).toMatchObject({ trigger: "sweep" });
    expect(res.trigger).toBe("sweep");
    expect(res.found).toBe(2);
    expect(res.summariesFetched).toBe(2);
  });

  it("nothing needs a status call → the list-only result is ingested (clock still advances)", async () => {
    const { deps, extract, ingest } = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    extract.mockResolvedValue(extractResult({ applications: [listRow("a")] }));
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect((ingest.mock.calls[0][0] as ApplicationsExtractResult).applications).toHaveLength(1);
    expect(res.trigger).toBe("sweep");
  });

  it("the summary backfill is chunked: only `summaryChunk` summary rows per cycle", async () => {
    const { deps, extract, needsStatus } = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    const rows = Array.from({ length: 94 }, (_, i) => listRow(`app${i}`));
    extract.mockResolvedValueOnce(extractResult({ applications: rows })).mockResolvedValueOnce(extractResult());
    needsStatus.mockResolvedValue(rows.map((r) => ({ applicationId: r.applicationId, listingAlias: "alias-1", reason: "summary" as const })));
    await runApplicationsSegment({ now: NOW, summaryChunk: 25 }, deps);
    expect((extract.mock.calls[1][0] as { statusFor: string[] }).statusFor).toHaveLength(25);
  });

  it("a fast trigger and a due sweep both run in one cycle", async () => {
    const { deps, extract, ingest } = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    extract.mockResolvedValue(extractResult());
    const res = await runApplicationsSegment(
      { now: NOW, rawLeads: [leadWithApplication("555")] },
      deps,
    );
    expect(extract).toHaveBeenCalledTimes(2); // fast + sweep list-only
    expect(ingest.mock.calls.map((c) => (c[1] as { trigger: string }).trigger)).toEqual(["fast", "sweep"]);
    expect(res.trigger).toBe("sweep");
  });

  it("sweep_min = 0 → always due", async () => {
    const { deps, extract } = spyDeps({ ...ON, applications_sweep_min: "0" }, {
      lastSweepAt: vi.fn(async () => new Date(NOW.getTime() - 1_000)),
    });
    await runApplicationsSegment({ now: NOW }, deps);
    expect(extract).toHaveBeenCalled();
  });

  it("a garbage sweep_min falls back to the 30 min default", async () => {
    const { deps, extract } = spyDeps({ ...ON, applications_sweep_min: "banana" }, {
      lastSweepAt: vi.fn(async () => new Date(NOW.getTime() - 29 * 60_000)),
    });
    await runApplicationsSegment({ now: NOW }, deps);
    expect(extract).not.toHaveBeenCalled();
  });
});

// ── The sender always runs ──────────────────────────────────────────────────

describe("M4 segment — the sender", () => {
  it("runs even when the scrape part is entirely skipped", async () => {
    const { deps, extract, send } = spyDeps(ON, { lastSweepAt: vi.fn(async () => NOW) });
    send.mockResolvedValue(sendResult({ sent: 2, failed: 1, stuck: 1 }));
    const res = await runApplicationsSegment({ now: NOW, rawLeads: null }, deps);
    expect(extract).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ ran: true, trigger: null, sent: 2, failed: 1, stuck: 1, error: null });
  });

  it("runs even after the scrape FAILED", async () => {
    const { deps, extract, send, recordFailure } = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    extract.mockRejectedValue(new ZillowApplicationsError("no-tab", "no Safari tab"));
    send.mockResolvedValue(sendResult({ sent: 1 }));
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(recordFailure).toHaveBeenCalledTimes(1);
    expect(recordFailure.mock.calls[0][1]).toMatchObject({ trigger: "sweep" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(res.sent).toBe(1);
    expect(res.error).toMatch(/sweep: no-tab/);
  });

  it("needsLogin propagates from the sender and from the extractor", async () => {
    const a = spyDeps(ON, { lastSweepAt: vi.fn(async () => NOW) });
    a.send.mockResolvedValue(sendResult({ needsLogin: true }));
    expect((await runApplicationsSegment({ now: NOW }, a.deps)).needsLogin).toBe(true);

    const b = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    b.extract.mockRejectedValue(new ZillowApplicationsError("needs-login", "signed out"));
    expect((await runApplicationsSegment({ now: NOW }, b.deps)).needsLogin).toBe(true);
  });
});

// ── Never throws ────────────────────────────────────────────────────────────

describe("M4 segment — never throws", () => {
  it("extractor throw → error in the result, not an exception", async () => {
    const { deps, extract } = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    extract.mockRejectedValue(new Error("boom-extract"));
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(res.ran).toBe(true);
    expect(res.error).toMatch(/sweep: boom-extract/);
  });

  it("ingest throw → error in the result; a failure scrape row is recorded", async () => {
    const { deps, ingest, recordFailure } = spyDeps(ON, { lastSweepAt: vi.fn(async () => null) });
    ingest.mockRejectedValue(new Error("boom-ingest"));
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(res.error).toMatch(/sweep: boom-ingest/);
    expect(recordFailure).toHaveBeenCalledTimes(1);
  });

  it("sender throw → error in the result", async () => {
    const { deps, send } = spyDeps(ON, { lastSweepAt: vi.fn(async () => NOW) });
    send.mockRejectedValue(new Error("boom-send"));
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(res.error).toMatch(/send: boom-send/);
  });

  it("EVERY collaborator throwing at once still resolves with a summary", async () => {
    const { deps, extract, ingest, recordFailure, needsStatus, knownPairs, send, lastSweepAt, storedApplicationIds } =
      spyDeps(ON);
    for (const fn of [extract, ingest, recordFailure, needsStatus, knownPairs, send, lastSweepAt, storedApplicationIds]) {
      fn.mockRejectedValue(new Error("everything is on fire"));
    }
    const res = await runApplicationsSegment({ now: NOW, rawLeads: [leadWithApplication("1")] }, deps);
    expect(res.ran).toBe(true);
    expect(res.error).toMatch(/fast:.*sweep:.*send:/s);
    expect(res.sent).toBe(0);
  });

  it("a throwing sweep-clock read does not stop the sender", async () => {
    const { deps, send } = spyDeps(ON, { lastSweepAt: vi.fn(async () => { throw new Error("clock"); }) });
    const res = await runApplicationsSegment({ now: NOW }, deps);
    expect(send).toHaveBeenCalledTimes(1);
    expect(res.error).toMatch(/sweep: clock/);
  });
});
