import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

process.env.SERVER_PORT = "3001";
process.env.PII_ENCRYPTION_KEY = "a".repeat(64);

const mockGetServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...args: any[]) => mockGetServerSession(...args) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const mockAudit = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { auditLog: { create: (...a: any[]) => mockAudit(...a) } },
}));

const mockClearCache = vi.fn();
vi.mock("@tenant-ai/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tenant-ai/shared")>();
  return {
    ...actual,
    resolveConfig: async (_ns: string, key: string) => (key === "internal_secret" ? "secret-x" : null),
    clearConfigCache: () => mockClearCache(),
  };
});

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { GET as statusGet } from "../app/api/admin/zillow-applications/status/route";
import { GET as listGet } from "../app/api/admin/zillow-applications/list/route";
import { GET as detailGet } from "../app/api/admin/zillow-applications/detail/route";
import { GET as scrapesGet } from "../app/api/admin/zillow-applications/scrapes/route";
import { POST as scrapeNowPost } from "../app/api/admin/zillow-applications/scrape-now/route";
import { POST as sendPost } from "../app/api/admin/zillow-applications/send/route";
import { POST as settingsPost } from "../app/api/admin/zillow-applications/settings/route";
import {
  badgeLabel,
  scrapeSummary,
  tabLabel,
  validateSettings,
  MAX_SWEEP_MIN,
} from "@/lib/zillow-applications";

/**
 * M5 dashboard routes. Everything below the session gate is proxied to the
 * API server's `/internal/zillow-applications/*`; `fetch` is stubbed, so no
 * server, no database and no Safari are involved.
 */

const admin = { user: { role: "admin", id: "admin-1" } };
const client = { user: { role: "client", id: "c-1" } };

const getReq = (path: string) => new NextRequest(`http://x/api/admin/zillow-applications/${path}`);
const postReq = (path: string, body: unknown) =>
  new NextRequest(`http://x/api/admin/zillow-applications/${path}`, { method: "POST", body: JSON.stringify(body) });

const ok = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });

const proxyCall = (n = 0) => {
  const [url, init] = mockFetch.mock.calls[n];
  return { url: String(url), init: init as { method?: string; headers: Record<string, string>; body?: string } };
};

beforeEach(() => {
  mockGetServerSession.mockReset().mockResolvedValue(admin);
  mockAudit.mockReset().mockResolvedValue({});
  mockClearCache.mockReset();
  mockFetch.mockReset().mockResolvedValue(ok({ ok: true }));
});

// ─── Auth ───────────────────────────────────────────────────────────────────

describe("every Zillow Applications admin route is admin-only", () => {
  it("403s for a client session and never reaches the API server", async () => {
    mockGetServerSession.mockResolvedValue(client);
    const results = await Promise.all([
      statusGet(),
      listGet(getReq("list")),
      detailGet(getReq("detail?id=a1")),
      scrapesGet(getReq("scrapes")),
      scrapeNowPost(),
      sendPost(postReq("send", { applicationId: "a1" })),
      settingsPost(postReq("settings", { enabled: true })),
    ]);
    expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403]);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("403s when there is no session at all", async () => {
    mockGetServerSession.mockResolvedValue(null);
    expect((await statusGet()).status).toBe(403);
    expect((await sendPost(postReq("send", { applicationId: "a1" }))).status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ─── Reads ──────────────────────────────────────────────────────────────────

describe("GET status / scrapes", () => {
  it("proxies with the internal secret and passes the body through", async () => {
    mockFetch.mockResolvedValue(ok({ counts: { total: 97 }, tabs: { zillow: "ok", textEmAll: "no_tab" } }));
    const res = await statusGet();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ counts: { total: 97 } });
    const { url, init } = proxyCall();
    expect(url).toBe("http://127.0.0.1:3001/internal/zillow-applications/status");
    expect(init.headers["x-relay-secret"]).toBe("secret-x");
    expect(init.method ?? "GET").toBe("GET");
  });

  it("forwards the scrape limit and keeps the server's status code", async () => {
    mockFetch.mockResolvedValue(ok({ error: "boom" }, 500));
    const res = await scrapesGet(getReq("scrapes?limit=10"));
    expect(res.status).toBe(500);
    expect(proxyCall().url).toBe("http://127.0.0.1:3001/internal/zillow-applications/scrapes?limit=10");
  });

  it("reports a dead API server as a 502 instead of throwing", async () => {
    mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));
    const res = await statusGet();
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("Could not reach");
  });
});

describe("GET list", () => {
  it("forwards only the known filters, in a stable order", async () => {
    mockFetch.mockResolvedValue(ok({ applications: [], total: 0 }));
    await listGet(getReq("list?page=2&pageSize=10&listingAlias=abc&status=sent&scrapeId=s1&q=ada&evil=1"));
    const { url } = proxyCall();
    expect(url).toBe(
      "http://127.0.0.1:3001/internal/zillow-applications/list?page=2&pageSize=10&listingAlias=abc&status=sent&scrapeId=s1&q=ada",
    );
    expect(url).not.toContain("evil");
  });

  it("drops empty params so a cleared filter is not sent as an empty string", async () => {
    await listGet(getReq("list?status=&q="));
    expect(proxyCall().url).toBe("http://127.0.0.1:3001/internal/zillow-applications/list");
  });
});

describe("GET detail", () => {
  it("requires an id and never proxies without one", async () => {
    const res = await detailGet(getReq("detail"));
    expect(res.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("URL-encodes the id", async () => {
    await detailGet(getReq("detail?id=a%2Fb"));
    expect(proxyCall().url).toBe("http://127.0.0.1:3001/internal/zillow-applications/detail?id=a%2Fb");
  });
});

// ─── Mutations ──────────────────────────────────────────────────────────────

describe("POST scrape-now", () => {
  it("proxies, audits the COUNTERS only, and returns the segment result", async () => {
    mockFetch.mockResolvedValue(ok({ ok: true, result: { ran: true, found: 89, newApps: 3, error: null } }));
    const res = await scrapeNowPost();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: { found: 89 } });

    const { url, init } = proxyCall();
    expect(url).toBe("http://127.0.0.1:3001/internal/zillow-applications/scrape-now");
    expect(init.method).toBe("POST");
    expect(init.headers["x-relay-secret"]).toBe("secret-x");

    expect(mockAudit).toHaveBeenCalledTimes(1);
    const audited = mockAudit.mock.calls[0][0].data;
    expect(audited).toMatchObject({
      userId: "admin-1",
      action: "zillow_applications_scrape_now",
      resourceType: "zillow_application_scrape",
      metadata: { ran: true, found: 89, newApps: 3, error: null },
    });
    // No applicant field may ever land in the audit trail.
    expect(JSON.stringify(audited.metadata)).not.toMatch(/name|phone|email/i);
  });

  it("502s when the API server is unreachable and writes no audit row", async () => {
    mockFetch.mockRejectedValue(new Error("down"));
    expect((await scrapeNowPost()).status).toBe(502);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe("POST send", () => {
  it("rejects a missing or non-string applicationId before proxying", async () => {
    for (const body of [{}, { applicationId: "" }, { applicationId: "   " }, { applicationId: 7 }]) {
      const res = await sendPost(postReq("send", body));
      expect(res.status).toBe(400);
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean queueOnly", async () => {
    const res = await sendPost(postReq("send", { applicationId: "a1", queueOnly: "yes" }));
    expect(res.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("proxies the send and audits ids + outcome only", async () => {
    mockFetch.mockResolvedValue(ok({ ok: true, queued: false, eventId: "ev1", result: { sent: 1, failed: 0 } }));
    const res = await sendPost(postReq("send", { applicationId: "app-7" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, eventId: "ev1" });

    const { url, init } = proxyCall();
    expect(url).toBe("http://127.0.0.1:3001/internal/zillow-applications/send");
    expect(JSON.parse(init.body!)).toEqual({ applicationId: "app-7", queueOnly: false });

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][0].data).toMatchObject({
      action: "zillow_application_forward",
      resourceType: "zillow_application",
      resourceId: "app-7",
      metadata: { queueOnly: false, ok: true, sent: 1, failed: 0 },
    });
  });

  it("passes queueOnly through and still audits", async () => {
    mockFetch.mockResolvedValue(ok({ ok: true, queued: true, eventId: "ev2" }));
    await sendPost(postReq("send", { applicationId: "app-8", queueOnly: true }));
    expect(JSON.parse(proxyCall().init.body!)).toEqual({ applicationId: "app-8", queueOnly: true });
    expect(mockAudit.mock.calls[0][0].data.metadata.queueOnly).toBe(true);
  });

  it("keeps the server's 404 for an unknown application", async () => {
    mockFetch.mockResolvedValue(ok({ error: "no such application: app-x" }, 404));
    const res = await sendPost(postReq("send", { applicationId: "app-x" }));
    expect(res.status).toBe(404);
  });
});

describe("POST settings", () => {
  it("rejects bad input without touching the API server", async () => {
    const bad = await settingsPost(postReq("settings", { enabled: "yes", sweepMin: 0 }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).errors).toHaveLength(2);

    expect((await settingsPost(postReq("settings", {}))).status).toBe(400);
    expect((await settingsPost(postReq("settings", { applicantMessage: "  " }))).status).toBe(400);
    expect((await settingsPost(postReq("settings", { applicantMessage: "x".repeat(1601) }))).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockClearCache).not.toHaveBeenCalled();
  });

  it("round-trips a valid save: proxies the cleaned payload, audits before/after, clears the dashboard cache", async () => {
    mockFetch.mockResolvedValue(ok({ ok: true, before: { joeArmed: "false", sweepMin: "30" }, applied: { joeArmed: "true", sweepMin: "45" } }));
    const res = await settingsPost(postReq("settings", { joeArmed: true, sweepMin: "45", applicantMessage: "  Thanks!  " }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, applied: { joeArmed: true, sweepMin: 45, applicantMessage: "Thanks!" } });
    expect(body.before).toEqual({ joeArmed: "false", sweepMin: "30" });

    const { url, init } = proxyCall();
    expect(url).toBe("http://127.0.0.1:3001/internal/zillow-applications/settings");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body!)).toEqual({
      joeArmed: true,
      sweepMin: 45,
      applicantMessage: "Thanks!",
      updatedBy: "admin-1",
    });

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][0].data).toMatchObject({
      userId: "admin-1",
      action: "zillow_applications_settings",
      resourceType: "system_config",
      resourceId: "zillow.applications_*",
      metadata: { before: { joeArmed: "false", sweepMin: "30" }, after: { joeArmed: true, sweepMin: 45 } },
    });
    expect(mockClearCache).toHaveBeenCalledTimes(1);
  });

  it("does not audit or clear the cache when the server refuses the write", async () => {
    mockFetch.mockResolvedValue(ok({ error: "no settings provided" }, 400));
    const res = await settingsPost(postReq("settings", { enabled: true }));
    expect(res.status).toBe(400);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockClearCache).not.toHaveBeenCalled();
  });

  it("502s when the API server is unreachable — nothing was changed", async () => {
    mockFetch.mockRejectedValue(new Error("down"));
    const res = await settingsPost(postReq("settings", { enabled: false }));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("nothing was changed");
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

// ─── UI helpers ─────────────────────────────────────────────────────────────

describe("tab helpers", () => {
  it("validateSettings matches the server's rules", () => {
    expect(validateSettings({ enabled: true, joeArmed: false, sweepMin: 45, applicantMessage: " hi " })).toEqual({
      payload: { enabled: true, joeArmed: false, sweepMin: 45, applicantMessage: "hi" },
      errors: [],
    });
    expect(validateSettings({ sweepMin: MAX_SWEEP_MIN + 1 }).errors).toHaveLength(1);
    expect(validateSettings({ ccOwner: 1 }).errors).toEqual(["ccOwner must be a boolean"]);
    expect(validateSettings({}).errors).toEqual(["no settings provided"]);
  });

  it("badgeLabel carries the send time only for SENT", () => {
    expect(badgeLabel("new", null)).toBe("NEW");
    expect(badgeLabel("baseline", null)).toBe("BASELINE");
    expect(badgeLabel("failed", null)).toBe("FAILED");
    expect(badgeLabel("ambiguous", null)).toBe("AMBIGUOUS");
    expect(badgeLabel("sent", null)).toBe("SENT TO JOE");
    expect(badgeLabel("sent", "2026-09-18T15:04:00.000Z")).toMatch(/^SENT TO JOE \w/);
  });

  it("tabLabel names the two failures that actually happen", () => {
    expect(tabLabel("Zillow", "ok")).toBe("Zillow: signed in");
    expect(tabLabel("Zillow", "needs_login")).toContain("signed out");
    expect(tabLabel("Zillow", "no_tab")).toContain("no Safari tab");
  });

  it("scrapeSummary explains every outcome in plain words", () => {
    expect(scrapeSummary(null)).toContain("nothing");
    expect(scrapeSummary({ ran: false })).toContain("lane is off");
    expect(scrapeSummary({ ran: true, needsLogin: true })).toContain("signed-in Safari tab");
    expect(scrapeSummary({ ran: true, found: 89, newApps: 3, newCoApplicants: 0, summariesFetched: 28 })).toBe(
      "Scrape done: 89 application(s) seen, 3 new, 0 new co-applicant(s), 28 answer set(s) fetched.",
    );
    expect(scrapeSummary({ ran: true, found: 1, newApps: 0, failed: 2, error: "tea down" })).toContain("Problems: tea down");
  });
});
