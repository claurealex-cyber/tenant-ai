import { describe, it, expect } from "vitest";
import vm from "node:vm";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  APPLICATIONS_READ_ENDPOINTS,
  applicationsJobJs,
  applicationIdFromLead,
  applicantKey,
  normalizeUsPhone,
  parseApplicantSummary,
  runApplicationsExtraction,
  ZillowApplicationsError,
} from "../services/zillow-applications-extract.js";

// All fixtures are SYNTHETIC — fake names, example.com emails, 555-01xx numbers.

const EP = APPLICATIONS_READ_ENDPOINTS;

interface FakeResp {
  status?: number;
  contentType?: string;
  body?: unknown;
  redirectedTo?: string;
  hang?: boolean;
}
type Route = (url: URL) => FakeResp | undefined;

function summaryFixture(id: string, first: string, last: string) {
  return {
    response: {
      id,
      status: "SUBMITTED",
      submittedTime: 1757944980000,
      answers: {
        firstName: `  ${first} `,
        middleName: "Q",
        lastName: last,
        phone: "(312) 555-0123",
        email: ` ${first.toUpperCase()}@Example.com `,
        currentIncomes: [
          { id: "inc1", type: "EMPLOYMENT", monthlyAmountCents: 420000, documentIds: ["doc-a", "doc-b"] },
          { id: "inc2", type: "OTHER", monthlyAmountCents: 60000, documentIds: [] },
        ],
        pets: { smallDogs: 1, mediumDogs: 0, largeDogs: 0, cats: 2, other: 0, description: " a tiny terrier " },
        backgroundReportComment: " none ",
        creditReportComment: "",
        isSmoker: false,
        occupants: 3,
        moveInDate: { year: 2026, month: 10, day: 1 },
        isMoveInDateFlexible: true,
      },
    },
    success: true,
    httpStatus: 200,
  };
}

/** Default synthetic Zillow: 3 listings (2 active), apps A1(2 applicants) + A2 on L1, B1 on L2. */
function defaultRoutes(overrides: Partial<Record<string, Route>> = {}): Route {
  return (url) => {
    const p = url.pathname;
    const q = url.searchParams;
    for (const [k, r] of Object.entries(overrides)) {
      if (p.endsWith(k)) {
        const out = r!(url);
        if (out) return out;
      }
    }
    if (p === EP.propertiesList) {
      return {
        body: {
          response: {
            listings: [
              { listingAlias: "L1", isActive: true, name: "Maple", status: "ACTIVE", address: { street: "100 Fake St", unit: "2", city: "Springfield", state: "IL", zip: "60000" } },
              { listingAlias: "L2", isActive: true, name: "Oak", status: "ACTIVE", address: "200 Test Ave, Springfield" },
              { listingAlias: "L3", isActive: false, name: "Old", status: "INACTIVE", address: "300 Gone Rd" },
            ],
          },
        },
      };
    }
    if (p === EP.activeApplications) {
      const alias = q.get("listingAlias");
      if (alias === "L1") {
        return {
          body: {
            response: {
              total: 2,
              applications: [
                {
                  id: "A1",
                  status: "NEW",
                  isViewed: false,
                  applicants: [
                    { firstName: "Alice", middleName: "", lastName: "Example", applicantStatus: "SUBMITTED", submittedDateTime: "2026-09-10T15:00:00Z" },
                    { firstName: "Bob", lastName: "Sample", applicantStatus: "SUBMITTED", submittedDateTime: "2026-09-11T15:00:00Z" },
                  ],
                },
                { id: "A2", status: "NEW", isViewed: true, applicants: [{ firstName: "Cara", lastName: "Demo", applicantStatus: "SUBMITTED", submittedDateTime: 1757944980000 }] },
              ],
            },
            success: true,
            httpStatus: 200,
          },
        };
      }
      if (alias === "L2") {
        return { body: { response: { total: 1, applications: [{ id: "B1", status: "NEW", isViewed: false, applicants: [{ firstName: "Dan", lastName: "Fixture", applicantStatus: "SUBMITTED" }] }] }, success: true } };
      }
      return { body: { response: { total: 0, applications: [] }, success: true } };
    }
    if (p === EP.applicationStatus) {
      const id = q.get("applicationId");
      const ids: Record<string, string[]> = { A1: ["u-alice", "u-bob"], A2: ["u-cara"], B1: ["u-dan"], X9: ["u-xena"] };
      return {
        body: {
          response: {
            id,
            overallStatus: "SUBMITTED",
            statusTimestamps: { submitted: "2026-09-10T15:00:00Z" },
            submittedApplicantIds: ids[id ?? ""] ?? [],
            pendingCoapplicants: id === "A1" ? [{ placeholder: true }] : [],
            invitedCoapplicants: [],
            declineReasons: [],
          },
          success: true,
        },
      };
    }
    if (p === EP.applicantSummary) {
      const uid = q.get("applicantUserId") ?? "";
      const names: Record<string, [string, string]> = {
        "u-alice": ["Alice", "Example"],
        "u-bob": ["Bob", "Sample"],
        "u-cara": ["Cara", "Demo"],
        "u-dan": ["Dan", "Fixture"],
        "u-xena": ["Xena", "Placeholder"],
      };
      const n = names[uid];
      return n ? { body: summaryFixture(uid, n[0], n[1]) } : { status: 404, body: {} };
    }
    return { status: 404, contentType: "text/html", body: "<html>nope</html>" };
  };
}

/**
 * A fake Safari tab: every JS snippet the extractor sends is evaluated in a vm
 * context with a mocked same-origin fetch — so the REAL generated in-page job
 * runs, and we can inspect exactly which URLs it requested.
 */
function fakeTab(route: Route, opts: { href?: string; readyState?: string; noTab?: boolean } = {}) {
  const fetched: string[] = [];
  const methods: string[] = [];
  const window: Record<string, unknown> = {};
  const fakeFetch = async (input: string, init?: { method?: string; signal?: AbortSignal }) => {
    fetched.push(input);
    methods.push(init?.method ?? "GET");
    const url = new URL(input);
    const r = route(url) ?? { status: 404 };
    if (r.hang) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }
    const status = r.status ?? 200;
    const ct = r.contentType ?? (typeof r.body === "string" ? "text/html" : "application/json;charset=UTF-8");
    return {
      status,
      redirected: !!r.redirectedTo,
      url: r.redirectedTo ?? input,
      headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? ct : null) },
      json: async () => (typeof r.body === "string" ? JSON.parse(r.body) : JSON.parse(JSON.stringify(r.body ?? {}))),
    };
  };
  const ctx = vm.createContext({
    window,
    document: { readyState: opts.readyState ?? "complete" },
    location: { href: opts.href ?? "https://www.zillow.com/rental-manager/lead-management" },
    fetch: fakeFetch,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  const scripts: string[] = [];
  const run = async (js: string): Promise<string> => {
    scripts.push(js);
    if (opts.noTab) return "__NO_TAB__";
    return String(vm.runInContext(js, ctx));
  };
  return { run, fetched, methods, scripts, window };
}

const tick = () => new Promise<void>((r) => setImmediate(r));
const deps = (tab: ReturnType<typeof fakeTab>, extra: { chunkSize?: number } = {}) => ({ run: tab.run, sleep: tick, ...extra });
const summaryCalls = (tab: ReturnType<typeof fakeTab>) =>
  tab.fetched.filter((u) => u.includes(EP.applicantSummary)).map((u) => {
    const q = new URL(u).searchParams;
    return applicantKey(q.get("applicationId")!, q.get("applicantUserId")!);
  });

const WRITE_WORDS = ["approve", "decline", "invite", "assign", "create", "update", "setname", "conditionally", "delete", "archive", "remove"];

describe("read allowlist", () => {
  const variants = [
    applicationsJobJs({ known: [], only: null, summaries: true, perCallMs: 1000, concurrency: 3 }),
    applicationsJobJs({ known: ["A1:u-alice"], only: [{ applicationId: "A1", listingAlias: "L1" }], summaries: false, perCallMs: 1000, concurrency: 1 }),
  ];

  it("contains no write-endpoint vocabulary", () => {
    for (const js of variants) {
      const lower = js.toLowerCase();
      for (const w of WRITE_WORDS) expect(lower, `generated JS contains "${w}"`).not.toContain(w);
    }
  });

  it("references only the four allowlisted endpoint paths, all GET", () => {
    expect(Object.keys(EP)).toHaveLength(4);
    for (const js of variants) {
      const paths = js.match(/\/(?:rental|rental-manager-api)\/[A-Za-z0-9/_-]+/g) ?? [];
      expect(paths.length).toBeGreaterThan(0);
      for (const p of paths) expect(Object.values(EP)).toContain(p);
      expect(js).not.toMatch(/'(POST|PUT|PATCH|DELETE)'/i);
      expect(js).toContain("method: 'GET'");
      // Exactly one fetch call site: the GET-only helper.
      expect(js.match(/fetch\(/g)).toHaveLength(1);
      // Never the leads scraper's global.
      expect(js).not.toContain("__zx");
    }
  });

  it("uses the /rental/capps base (not bare /capps)", () => {
    for (const p of Object.values(EP).slice(1)) expect(p.startsWith("/rental/capps/api/")).toBe(true);
  });

  it("a full live-shaped run only ever GETs allowlisted paths and cleans up its global", async () => {
    const tab = fakeTab(defaultRoutes());
    await runApplicationsExtraction({}, deps(tab));
    expect(tab.methods.every((m) => m === "GET")).toBe(true);
    for (const u of tab.fetched) expect(Object.values(EP)).toContain(new URL(u).pathname);
    expect(tab.window.__zapps).toBeUndefined();
  });
});

describe("runApplicationsExtraction", () => {
  it("lists active listings only, fetches status for every app, summaries for all unknown pairs", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({}, deps(tab));
    const listCalls = tab.fetched.filter((u) => u.includes(EP.activeApplications)).map((u) => new URL(u).searchParams.get("listingAlias"));
    expect(listCalls.sort()).toEqual(["L1", "L2"]);
    expect(tab.fetched.filter((u) => u.includes(EP.applicationStatus))).toHaveLength(3);
    expect(summaryCalls(tab).sort()).toEqual(["A1:u-alice", "A1:u-bob", "A2:u-cara", "B1:u-dan"]);

    expect(res.listings).toHaveLength(3);
    expect(res.listings.filter((l) => l.isActive)).toHaveLength(2);
    expect(res.listings[0].propertyText).toBe("100 Fake St #2, Springfield, IL 60000");
    expect(res.applications.map((a) => a.applicationId).sort()).toEqual(["A1", "A2", "B1"]);
    expect(res.partial).toBe(false);
    expect(res.summariesFetched).toBe(4);
    expect(res.rawJsonPath).toBe("");

    const a1 = res.applications.find((a) => a.applicationId === "A1")!;
    expect(a1.listingAlias).toBe("L1");
    expect(a1.propertyText).toBe("100 Fake St #2, Springfield, IL 60000");
    expect(a1.status).toBe("NEW");
    expect(a1.overallStatus).toBe("SUBMITTED");
    expect(a1.isViewed).toBe(false);
    expect(a1.submittedAt?.toISOString()).toBe("2026-09-10T15:00:00.000Z");
    expect(a1.submittedApplicantIds).toEqual(["u-alice", "u-bob"]);
    expect(a1.pendingCoapplicants).toHaveLength(1);
    expect(a1.inList).toBe(true);
    // List applicants carry no user id → summaries are matched in by name.
    expect(a1.applicants).toHaveLength(2);
    expect(a1.applicants.map((a) => a.applicantUserId)).toEqual(["u-alice", "u-bob"]);
    expect(a1.applicants[0].summary?.phone).toBe("+13125550123");
    expect(a1.applicants[0].summary?.email).toBe("alice@example.com");
  });

  it("never requests a summary for a known pair (known as objects or as a key set)", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction(
      { known: [{ applicationId: "A1", applicantUserId: "u-alice" }, { applicationId: "A2", applicantUserId: "u-cara" }, { applicationId: "B1", applicantUserId: "u-dan" }] },
      deps(tab),
    );
    expect(summaryCalls(tab)).toEqual(["A1:u-bob"]);
    expect(res.summariesFetched).toBe(1);
    const a1 = res.applications.find((a) => a.applicationId === "A1")!;
    expect(a1.applicants.find((a) => a.firstName === "Bob")?.summary?.lastName).toBe("Sample");
    expect(a1.applicants.find((a) => a.firstName === "Alice")?.summary).toBeUndefined();

    const tab2 = fakeTab(defaultRoutes());
    await runApplicationsExtraction({ known: new Set(["A1:u-alice", "A1:u-bob", "A2:u-cara", "B1:u-dan"]) }, deps(tab2));
    expect(summaryCalls(tab2)).toEqual([]);
  });

  it("summaries:false reads list + status only", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({ summaries: false }, deps(tab));
    expect(summaryCalls(tab)).toEqual([]);
    expect(res.summariesFetched).toBe(0);
    expect(res.applications).toHaveLength(3);
    const b1 = res.applications.find((a) => a.applicationId === "B1")!;
    expect(b1.submittedApplicantIds).toEqual(["u-dan"]);
    // 1 submitted id + 1 completed list applicant → linked without a summary.
    expect(b1.applicants[0].applicantUserId).toBe("u-dan");
    // 2 ids + 2 completed applicants, no summaries → ambiguous, left unlinked.
    expect(res.applications.find((a) => a.applicationId === "A1")!.applicants.map((a) => a.applicantUserId)).toEqual([null, null]);
  });

  it("statusFor: [] is a list-only run — zero status calls (no isViewed flips), rows marked statusSkipped", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({ statusFor: [] }, deps(tab));
    expect(tab.fetched.filter((u) => u.includes(EP.applicationStatus))).toHaveLength(0);
    expect(summaryCalls(tab)).toEqual([]);
    expect(res.applications).toHaveLength(3);
    for (const a of res.applications) {
      expect(a.statusSkipped).toBe(true);
      expect(a.statusError).toBeUndefined();
      expect(a.overallStatus).toBeNull();
      expect(a.submittedApplicantIds).toEqual([]);
    }
    // List-level data is still there for the change check.
    expect(res.applications.find((a) => a.applicationId === "A1")!.applicants).toHaveLength(2);
  });

  it("statusFor: [ids] calls status (and summaries) only for those applications", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({ statusFor: ["A2"] }, deps(tab));
    const statusIds = tab.fetched.filter((u) => u.includes(EP.applicationStatus)).map((u) => new URL(u).searchParams.get("applicationId"));
    expect(statusIds).toEqual(["A2"]);
    expect(summaryCalls(tab)).toEqual(["A2:u-cara"]);
    const a2 = res.applications.find((a) => a.applicationId === "A2")!;
    expect(a2.statusSkipped).toBeUndefined();
    expect(a2.submittedApplicantIds).toEqual(["u-cara"]);
    expect(res.applications.find((a) => a.applicationId === "A1")!.statusSkipped).toBe(true);
    expect(res.applications.find((a) => a.applicationId === "B1")!.statusSkipped).toBe(true);
  });

  it("no statusFor → no row is statusSkipped (M1 behavior unchanged)", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({ summaries: false }, deps(tab));
    for (const a of res.applications) expect("statusSkipped" in a).toBe(false);
  });

  it("links the lone completed applicant of a partially-submitted app (live shape: completed + invited)", async () => {
    const tab = fakeTab(
      defaultRoutes({
        getActiveApplications: (u) =>
          u.searchParams.get("listingAlias") === "L2"
            ? {
                body: {
                  response: {
                    total: 1,
                    applications: [
                      {
                        id: "B1",
                        status: "PARTIALLY_SUBMITTED",
                        isViewed: false,
                        applicants: [
                          { firstName: "Dan", lastName: "Fixture", applicantStatus: "completed", submittedDateTime: 1757944980000 },
                          { firstName: "Eve", lastName: "Invitee", applicantStatus: "invited" },
                        ],
                      },
                    ],
                  },
                  success: true,
                },
              }
            : undefined,
      }),
    );
    const res = await runApplicationsExtraction({ summaries: false }, deps(tab));
    const b1 = res.applications.find((a) => a.applicationId === "B1")!;
    expect(b1.status).toBe("PARTIALLY_SUBMITTED");
    expect(b1.applicants.map((a) => [a.firstName, a.applicantUserId, a.applicantStatus])).toEqual([
      ["Dan", "u-dan", "completed"],
      ["Eve", null, "invited"],
    ]);
    expect(b1.applicants[0].submittedAt?.getTime()).toBe(1757944980000);
    expect(b1.applicants[1].submittedAt).toBeNull();
  });

  it("onlyApplicationIds (bare id) scans active listings but reads status/summaries only for that app", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({ onlyApplicationIds: ["A2"] }, deps(tab));
    expect(res.applications.map((a) => a.applicationId)).toEqual(["A2"]);
    const statusIds = tab.fetched.filter((u) => u.includes(EP.applicationStatus)).map((u) => new URL(u).searchParams.get("applicationId"));
    expect(statusIds).toEqual(["A2"]);
    expect(summaryCalls(tab)).toEqual(["A2:u-cara"]);
  });

  it("onlyApplicationIds with a listing alias lists only that listing, and reaches an app the list hasn't surfaced", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction(
      { onlyApplicationIds: [{ applicationId: "B1", listingAlias: "L2" }, { applicationId: "X9", listingAlias: "L2" }], known: new Set(["B1:u-dan"]) },
      deps(tab),
    );
    const listCalls = tab.fetched.filter((u) => u.includes(EP.activeApplications)).map((u) => new URL(u).searchParams.get("listingAlias"));
    expect(listCalls).toEqual(["L2"]);
    expect(summaryCalls(tab)).toEqual(["X9:u-xena"]);
    const x9 = res.applications.find((a) => a.applicationId === "X9")!;
    expect(x9.inList).toBe(false);
    expect(x9.status).toBeNull();
    expect(x9.applicants).toHaveLength(1);
    expect(x9.applicants[0]).toMatchObject({ applicantUserId: "u-xena", firstName: "Xena" });
    expect(res.missingApplicationIds).toEqual([]);
  });

  it("only-mode id with no alias that isn't found is reported missing", async () => {
    const tab = fakeTab(defaultRoutes());
    const res = await runApplicationsExtraction({ onlyApplicationIds: ["ZZ"] }, deps(tab));
    expect(res.applications).toEqual([]);
    expect(res.missingApplicationIds).toEqual(["ZZ"]);
  });

  it("sets partial when total > applications.length", async () => {
    const tab = fakeTab(
      defaultRoutes({
        getActiveApplications: (u) =>
          u.searchParams.get("listingAlias") === "L2" ? { body: { response: { total: 5, applications: [{ id: "B1", status: "NEW", isViewed: false, applicants: [] }] }, success: true } } : undefined,
      }),
    );
    const res = await runApplicationsExtraction({ summaries: false }, deps(tab));
    expect(res.partial).toBe(true);
  });

  it("a failed listing list marks partial and continues with the others", async () => {
    const tab = fakeTab(defaultRoutes({ getActiveApplications: (u) => (u.searchParams.get("listingAlias") === "L1" ? { status: 500, body: {} } : undefined) }));
    const res = await runApplicationsExtraction({ summaries: false }, deps(tab));
    expect(res.partial).toBe(true);
    expect(res.listingErrors).toEqual([{ listingAlias: "L1", error: "http-500" }]);
    expect(res.applications.map((a) => a.applicationId)).toEqual(["B1"]);
  });

  it("isolates per-item failures: a bad status or summary is recorded on that item only", async () => {
    const tab = fakeTab(
      defaultRoutes({
        getApplicationStatus: (u) => (u.searchParams.get("applicationId") === "A2" ? { status: 500, body: {} } : undefined),
        getApplicantSummary: (u) =>
          u.searchParams.get("applicantUserId") === "u-bob"
            ? { body: { success: false, message: "Landlord is not ID verified" } }
            : u.searchParams.get("applicantUserId") === "u-dan"
              ? { status: 200, contentType: "text/html", body: "<html></html>" }
              : undefined,
      }),
    );
    const res = await runApplicationsExtraction({}, deps(tab));
    const a2 = res.applications.find((a) => a.applicationId === "A2")!;
    expect(a2.statusError).toBe("http-500");
    expect(a2.overallStatus).toBeNull();
    expect(a2.applicants[0].summary).toBeUndefined(); // no status → no summary attempted
    expect(summaryCalls(tab)).not.toContain("A2:u-cara");

    const a1 = res.applications.find((a) => a.applicationId === "A1")!;
    expect(a1.statusError).toBeUndefined();
    expect(a1.applicants.find((a) => a.applicantUserId === "u-alice")?.summary?.firstName).toBe("Alice");
    expect(a1.applicants.find((a) => a.applicantUserId === "u-bob")?.summaryError).toBe("api: Landlord is not ID verified");
    const b1 = res.applications.find((a) => a.applicationId === "B1")!;
    expect(b1.applicants.find((a) => a.applicantUserId === "u-dan")?.summaryError).toBe("http-nonjson");
    expect(res.summariesFetched).toBe(1);
    expect(res.summariesFailed).toBe(2);
  });

  it("matches summaries by user id when list rows carry one", async () => {
    const tab = fakeTab(
      defaultRoutes({
        getActiveApplications: (u) =>
          u.searchParams.get("listingAlias") === "L2"
            ? { body: { response: { total: 1, applications: [{ id: "B1", status: "NEW", isViewed: false, applicants: [{ applicantUserId: "u-dan", firstName: "D", lastName: "F" }] }] } } }
            : undefined,
      }),
    );
    const res = await runApplicationsExtraction({}, deps(tab));
    const b1 = res.applications.find((a) => a.applicationId === "B1")!;
    expect(b1.applicants).toHaveLength(1);
    expect(b1.applicants[0].firstName).toBe("D");
    expect(b1.applicants[0].summary?.firstName).toBe("Dan");
  });
});

describe("classification", () => {
  it("no rental-manager tab → no-tab, and never opens or navigates one", async () => {
    const tab = fakeTab(defaultRoutes(), { noTab: true });
    await expect(runApplicationsExtraction({}, deps(tab))).rejects.toMatchObject({ kind: "no-tab" });
    expect(tab.scripts).toHaveLength(1);
    expect(tab.scripts.join("\n")).not.toMatch(/location\.(href|assign|replace)\s*=|make new tab/);
  });

  it("signed-out page → needs-login without starting the job", async () => {
    const tab = fakeTab(defaultRoutes(), { href: "https://www.zillow.com/user/acct/login?redirect=%2Frental-manager" });
    await expect(runApplicationsExtraction({}, deps(tab))).rejects.toMatchObject({ kind: "needs-login" });
    expect(tab.fetched).toEqual([]);
  });

  it("401/403 from the API mid-run → needs-login", async () => {
    const tab = fakeTab(defaultRoutes({ getApplicationStatus: () => ({ status: 401, body: {} }) }));
    const err = await runApplicationsExtraction({}, deps(tab)).catch((e) => e);
    expect(err).toBeInstanceOf(ZillowApplicationsError);
    expect(err.kind).toBe("needs-login");
    expect(tab.window.__zapps).toBeUndefined();
  });

  it("a redirect to the login flow → needs-login", async () => {
    const tab = fakeTab(defaultRoutes({ "properties/list": () => ({ redirectedTo: "https://www.zillow.com/user/acct/login", contentType: "text/html", body: "<html/>" }) }));
    await expect(runApplicationsExtraction({}, deps(tab))).rejects.toMatchObject({ kind: "needs-login" });
  });

  it("non-JSON 200 from properties/list → http-nonjson", async () => {
    const tab = fakeTab(defaultRoutes({ "properties/list": () => ({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html>" }) }));
    await expect(runApplicationsExtraction({}, deps(tab))).rejects.toMatchObject({ kind: "http-nonjson" });
  });

  it("non-200 from properties/list → http", async () => {
    const tab = fakeTab(defaultRoutes({ "properties/list": () => ({ status: 503, body: {} }) }));
    await expect(runApplicationsExtraction({}, deps(tab))).rejects.toMatchObject({ kind: "http" });
  });

  it("a hung fetch → fetch-timeout, and the job is cancelled + cleaned up", async () => {
    const tab = fakeTab(defaultRoutes({ getApplicationStatus: () => ({ hang: true }) }));
    await expect(runApplicationsExtraction({ fetchTimeoutMs: 30, perCallTimeoutMs: 200 }, deps(tab))).rejects.toMatchObject({ kind: "fetch-timeout" });
    expect(tab.window.__zapps).toBeUndefined();
    expect(tab.scripts.at(-1)).toContain("cancel = true");
  });

  it("the run lock rejects a concurrent run with busy", async () => {
    const tab = fakeTab(defaultRoutes());
    const first = runApplicationsExtraction({}, deps(tab));
    await expect(runApplicationsExtraction({}, deps(tab))).rejects.toMatchObject({ kind: "busy" });
    await first;
  });
});

describe("chunked readback", () => {
  it("reassembles across many chunks, non-ASCII names intact", async () => {
    const tab = fakeTab(
      defaultRoutes({
        getApplicantSummary: (u) => (u.searchParams.get("applicantUserId") === "u-alice" ? { body: summaryFixture("u-alice", "Zoë 😀", "Núñez") } : undefined),
      }),
    );
    const chunks: string[] = [];
    const run = async (js: string) => {
      const out = await tab.run(js);
      if (js.includes("__zapps.json.slice(")) chunks.push(out);
      return out;
    };
    const res = await runApplicationsExtraction({}, { run, sleep: tick, chunkSize: 7 });
    expect(chunks.length).toBeGreaterThan(50);
    // Every chunk the tab handed back is pure ASCII (safe to split anywhere).
    for (const c of chunks) expect(/^[\x20-\x7e]*$/.test(c)).toBe(true);
    const alice = res.applications.find((a) => a.applicationId === "A1")!.applicants.find((a) => a.applicantUserId === "u-alice")!;
    expect(alice.summary?.firstName).toBe("Zoë 😀");
    expect(alice.summary?.lastName).toBe("Núñez");
  });

  it("a short chunk → bad-json reassembly mismatch", async () => {
    const tab = fakeTab(defaultRoutes());
    let n = 0;
    const run = async (js: string) => {
      const out = await tab.run(js);
      if (js.includes("__zapps.json.slice(") && ++n === 2) return out.slice(0, -1);
      return out;
    };
    const err = await runApplicationsExtraction({}, { run, sleep: tick, chunkSize: 100 }).catch((e) => e);
    expect(err).toBeInstanceOf(ZillowApplicationsError);
    expect(err.kind).toBe("bad-json");
    expect(err.message).toMatch(/chunk reassembly mismatch/);
  });

  it("persistRaw writes an audit copy only when asked", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "zapps-test-"));
    try {
      const tab = fakeTab(defaultRoutes());
      const res = await runApplicationsExtraction({ persistRaw: true, outDir: dir, summaries: false }, deps(tab));
      expect(res.rawJsonPath.startsWith(dir)).toBe(true);
      expect(path.basename(res.rawJsonPath)).toMatch(/^applications-raw-.*\.json$/);
      const saved = JSON.parse(await readFile(res.rawJsonPath, "utf8"));
      expect(saved.apps).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseApplicantSummary", () => {
  it("normalizes a full summary (envelope or bare response), dropping document ids", () => {
    const full = summaryFixture("u-1", "Alice", "Example");
    for (const input of [full, full.response]) {
      const s = parseApplicantSummary(input);
      expect(s).toEqual({
        applicantUserId: "u-1",
        status: "SUBMITTED",
        submittedAt: new Date(1757944980000),
        firstName: "Alice",
        middleName: "Q",
        lastName: "Example",
        phone: "+13125550123",
        phoneRaw: "(312) 555-0123",
        email: "alice@example.com",
        incomes: [
          { type: "EMPLOYMENT", monthlyCents: 420000 },
          { type: "OTHER", monthlyCents: 60000 },
        ],
        pets: { smallDogs: 1, mediumDogs: 0, largeDogs: 0, cats: 2, other: 0, description: "a tiny terrier" },
        isSmoker: false,
        occupants: 3,
        moveInDate: "2026-10-01",
        isMoveInDateFlexible: true,
        backgroundComment: "none",
        creditComment: null,
      });
      expect(JSON.stringify(s)).not.toContain("doc-a");
    }
  });

  it("tolerates a sparse summary", () => {
    const s = parseApplicantSummary({ id: 12345, answers: { firstName: "Solo", phone: "12", moveInDate: { year: 2026, month: 13, day: 1 }, pets: {} } });
    expect(s.applicantUserId).toBe("12345");
    expect(s.firstName).toBe("Solo");
    expect(s.lastName).toBeNull();
    expect(s.phone).toBeNull();
    expect(s.phoneRaw).toBe("12");
    expect(s.email).toBeNull();
    expect(s.incomes).toEqual([]);
    expect(s.pets).toEqual({ smallDogs: 0, mediumDogs: 0, largeDogs: 0, cats: 0, other: 0, description: null });
    expect(s.isSmoker).toBeNull();
    expect(s.occupants).toBeNull();
    expect(s.moveInDate).toBeNull();
    expect(s.submittedAt).toBeNull();
    expect(parseApplicantSummary(null).firstName).toBeNull();
    expect(parseApplicantSummary({}).pets).toBeNull();
  });

  it("phone normalization: 10 / 11-with-1 digits only", () => {
    expect(normalizeUsPhone("312.555.0123")).toBe("+13125550123");
    expect(normalizeUsPhone("+1 (312) 555-0123")).toBe("+13125550123");
    expect(normalizeUsPhone("23125550123")).toBeNull();
    expect(normalizeUsPhone("555-0123")).toBeNull();
    expect(normalizeUsPhone(undefined)).toBeNull();
  });
});

describe("applicationIdFromLead", () => {
  const lead = (label: string, url: string | undefined, completed?: boolean) => ({
    statusLabel: { text: label },
    applicationInfo: completed === undefined ? undefined : { isApplicationCompleted: completed },
    nextStep: url === undefined ? undefined : { link: { url } },
  });

  it("extracts the id + listing alias from an APPLICATION RECEIVED lead", () => {
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", "https://www.zillow.com/rental-manager/applications/abc123-XYZ?propertyId=2x9k7q&aliasEncoded=true"))).toEqual({
      applicationId: "abc123-XYZ",
      listingAlias: "2x9k7q",
    });
    expect(applicationIdFromLead(lead("Messaged", "/rental-manager/applications/9876?propertyId=L1", true))).toEqual({ applicationId: "9876", listingAlias: "L1" });
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", "https://www.zillow.com/rental-manager/applications/9876"))).toEqual({ applicationId: "9876", listingAlias: null });
  });

  it("returns null for anything else", () => {
    expect(applicationIdFromLead(lead("NEW LEAD", "https://www.zillow.com/rental-manager/applications/9876?propertyId=L1"))).toBeNull();
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", undefined))).toBeNull();
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", "https://www.zillow.com/rental-manager/applications/id-verification"))).toBeNull();
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", "https://www.zillow.com/rental-manager/inbox/9876?propertyId=L1"))).toBeNull();
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", "https://evil.example.com/rental-manager/applications/9876"))).toBeNull();
    expect(applicationIdFromLead(lead("APPLICATION RECEIVED", "not a url at all ::"))).toBeNull();
    expect(applicationIdFromLead(null)).toBeNull();
    expect(applicationIdFromLead({})).toBeNull();
  });
});
