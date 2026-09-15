import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";

// encrypt()/decrypt() for the real baseline-store test (isolated key only).
process.env.PII_ENCRYPTION_KEY ||= "ab".repeat(32);

import { PrismaClient } from "@prisma/client";
import { initConfigResolver, configDbKey, clearConfigCache } from "@tenant-ai/shared";
import { parseApplicantSummary, type ApplicationRecord, type ApplicationsExtractResult } from "../services/zillow-applications-extract.js";
import {
  applicationsNeedingStatus,
  configBaselineStore,
  ingestApplicationsScrape,
  knownApplicantPairs,
  listSignature,
  readApplicants,
  recordApplicationsScrapeFailure,
  resolveApplicationContacts,
  samePropertyText,
  CONTACT_EXPIRY_MS,
  type BaselineStore,
  type IngestOptions,
} from "../services/zillow-applications-ingest.js";

// All data is SYNTHETIC: fake names, example.com emails, 312-area numbers
// generated per run. Application ids carry TEST_PREFIX so cleanup is exact.

const prisma = new PrismaClient();
const TEST_PREFIX = `test_zapps_${Date.now()}`;
const TOK = Date.now().toString(36).replace(/[0-9]/g, "q"); // letters only → unique synthetic names
const PROP_TEXT = "4417 W Testview Ave #3, Chicago, IL 60629";
const LEAD_PROP_TEXT = "4417 W Testview Ave #3 Chicago, IL 60629";
const OTHER_PROP_TEXT = "9982 S Elsewhere Rd Chicago, IL 60629";
const BASELINE_TEST_FIELD = `${TEST_PREFIX}_baseline_at`;

let seq = 0;
const nextAppId = () => `${TEST_PREFIX}_a${++seq}`;
let phoneSeq = 0;
const PHONE_BASE = 2_000_000 + (Date.now() % 7_000_000);
const nextPhone = () => `+1312${String(PHONE_BASE + ++phoneSeq).padStart(7, "0")}`;
const person = (first: string, last: string) => ({ first: `${first}${TOK}`, last: `${last}${TOK}` });

const scrapeIds: string[] = [];
let importRunId = "";

function memStore(initial: string | null = null): BaselineStore & { value: string | null; stamps: number } {
  const s = {
    value: initial,
    stamps: 0,
    async get() {
      return s.value;
    },
    async stamp(iso: string) {
      s.value = iso;
      s.stamps++;
    },
  };
  return s;
}
const stamped = () => memStore("2026-09-01T00:00:00.000Z");

interface ApplicantSpec {
  first: string;
  last: string;
  uid?: string | null;
  status?: string;
  summary?: boolean;
}

function summaryFor(uid: string, a: ApplicantSpec) {
  // Live shape: contact MASKED without ID verification.
  return parseApplicantSummary({
    response: {
      id: uid,
      status: "completed",
      submittedTime: 1789488000000,
      answers: {
        firstName: a.first,
        lastName: a.last,
        phone: "***-***-****",
        email: "***@***",
        currentIncomes: [{ type: "EMPLOYMENT", monthlyAmountCents: 420000 }],
        pets: { smallDogs: 0, mediumDogs: 0, largeDogs: 0, cats: 1, other: 0, description: null },
        isSmoker: false,
        occupants: 2,
        moveInDate: { year: 2026, month: 10, day: 1 },
        isMoveInDateFlexible: true,
      },
    },
  });
}

function app(
  applicationId: string,
  applicants: ApplicantSpec[],
  opts: { overall?: string; listStatus?: string; statusError?: string; statusSkipped?: boolean; propertyText?: string; invited?: ApplicantSpec[] } = {},
): ApplicationRecord {
  const statusKnown = !opts.statusError && !opts.statusSkipped;
  const recs = [...applicants, ...(opts.invited ?? []).map((i) => ({ ...i, status: "invited", uid: null }))].map((a) => ({
    applicantUserId: statusKnown ? (a.uid ?? null) : null,
    firstName: a.first,
    middleName: null,
    lastName: a.last,
    applicantStatus: a.status ?? "completed",
    submittedAt: a.status === "invited" ? null : new Date(1789488000000),
    ...(statusKnown && a.uid && a.summary !== false ? { summary: summaryFor(a.uid, a) } : {}),
  }));
  return {
    applicationId,
    listingAlias: "LTEST1",
    propertyText: opts.propertyText ?? PROP_TEXT,
    status: opts.listStatus ?? "SUBMITTED",
    overallStatus: statusKnown ? (opts.overall ?? "SUBMITTED") : null,
    submittedAt: statusKnown ? new Date(1789488000000) : null,
    isViewed: true,
    applicants: recs,
    submittedApplicantIds: statusKnown ? applicants.filter((a) => a.uid && (a.status ?? "completed") !== "invited").map((a) => a.uid!) : [],
    pendingCoapplicants: [],
    invitedCoapplicants: statusKnown ? (opts.invited ?? []).map((i, k) => ({ firstName: i.first, lastName: i.last, inviteId: `inv${k}` })) : [],
    ...(opts.statusError ? { statusError: opts.statusError } : {}),
    ...(opts.statusSkipped ? { statusSkipped: true as const } : {}),
    inList: true,
  };
}

function result(apps: ApplicationRecord[], opts: Partial<Pick<ApplicationsExtractResult, "partial" | "listingErrors" | "missingApplicationIds">> = {}): ApplicationsExtractResult {
  return {
    listings: [{ listingAlias: "LTEST1", isActive: true, name: "Test", status: "ACTIVE", propertyText: PROP_TEXT }],
    applications: apps,
    partial: opts.partial ?? false,
    listingErrors: opts.listingErrors ?? [],
    missingApplicationIds: opts.missingApplicationIds ?? [],
    summariesFetched: apps.reduce((n, a) => n + a.applicants.filter((x) => x.summary).length, 0),
    summariesFailed: 0,
    rawJsonPath: "",
  };
}

async function ingest(res: ApplicationsExtractResult, opts: Partial<IngestOptions> & { baselineStore: BaselineStore }) {
  const out = await ingestApplicationsScrape(res, { trigger: "sweep", ...opts });
  scrapeIds.push(out.scrapeId);
  return out;
}

const rowOf = (zid: string) => prisma.zillowApplication.findUniqueOrThrow({ where: { zillowApplicationId: zid } });
const eventsOf = async (zid: string) =>
  prisma.zillowApplicationEvent.findMany({ where: { application: { zillowApplicationId: zid } }, orderBy: [{ kind: "asc" }, { applicantUserId: "asc" }] });

function rawLead(appId: string, name: string, phone: string | null, email = `relay-${TOK}@example.com`) {
  return {
    renterInfo: { renterName: name, renterPhoneNumber: phone ?? "", renterRelayEmailAddress: email },
    listingDetails: { address: { streetAddress: "4417 W Testview Ave #3", cityStateZip: "Chicago, IL 60629" } },
    statusLabel: { text: "APPLICATION RECEIVED" },
    applicationInfo: { isApplicationCompleted: true },
    nextStep: { link: { url: `https://www.zillow.com/rental-manager/applications/${appId}?propertyId=LTEST1` } },
  };
}

async function makeLead(name: string, phone: string, propertyText = LEAD_PROP_TEXT) {
  return prisma.zillowLead.create({
    data: { name, nameKey: name.toLowerCase(), phone, email: `${TOK}-${phoneSeq}@example.com`, propertyText, status: "new", importRunId },
  });
}

beforeAll(async () => {
  importRunId = (await prisma.zillowImportRun.create({ data: { status: "done" } })).id;
});

afterAll(async () => {
  const where = { zillowApplicationId: { startsWith: TEST_PREFIX } };
  await prisma.zillowApplicationEvent.deleteMany({ where: { application: where } });
  await prisma.zillowApplication.deleteMany({ where });
  if (scrapeIds.length) await prisma.zillowApplicationScrape.deleteMany({ where: { id: { in: scrapeIds } } });
  await prisma.zillowLead.deleteMany({ where: { importRunId } });
  await prisma.zillowImportRun.deleteMany({ where: { id: importRunId } });
  await prisma.systemConfig.deleteMany({ where: { key: configDbKey("zillow", BASELINE_TEST_FIELD) } });
  await prisma.$disconnect();
});

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe("pure helpers", () => {
  it("samePropertyText: street number + name must match; unit ignored", () => {
    expect(samePropertyText(PROP_TEXT, LEAD_PROP_TEXT)).toBe(true);
    expect(samePropertyText("4417 W Testview Ave, Chicago, IL 60629", LEAD_PROP_TEXT)).toBe(true);
    expect(samePropertyText(PROP_TEXT, OTHER_PROP_TEXT)).toBe(false);
    expect(samePropertyText("Chicago, IL", LEAD_PROP_TEXT)).toBe(false);
    expect(samePropertyText("", LEAD_PROP_TEXT)).toBe(false);
  });

  it("listSignature changes with list status / applicant count / applicant statuses only", () => {
    const p = person("Sig", "Nature");
    const a = app("x", [{ ...p, uid: "1" }]);
    const b = app("x", [{ ...p, uid: "1" }]);
    b.isViewed = false;
    expect(listSignature(a)).toBe(listSignature(b));
    expect(listSignature(app("x", [{ ...p, uid: "1" }], { listStatus: "PARTIALLY_SUBMITTED" }))).not.toBe(listSignature(a));
    expect(listSignature(app("x", [{ ...p, uid: "1" }], { invited: [person("Inv", "Ited")] }))).not.toBe(listSignature(a));
  });

  it("the ingest module never touches the existing lanes' tables or senders (D4/D6)", async () => {
    const src = await readFile(path.join(__dirname, "../services/zillow-applications-ingest.ts"), "utf8");
    for (const banned of ["textEmAllBatch", "textEmAllFire", "sendBroadcastViaApi", "withGuiLock", "zillowLead.update", "zillowLead.create"]) {
      expect(src).not.toContain(banned);
    }
  });
});

// ─── Baseline ───────────────────────────────────────────────────────────────

describe("baseline", () => {
  it("first run: every row baseline, zero events, baseline stamped", async () => {
    const store = memStore(null);
    const ids = [nextAppId(), nextAppId(), nextAppId()];
    const res = result(ids.map((id, i) => app(id, [{ ...person(`Base${i}`, "Line"), uid: `9${i}001` }])));
    const out = await ingest(res, { baselineStore: store });
    expect(out.baseline).toBe(true);
    expect(out.baselineStamped).toBe(true);
    expect(out.eventsCreated).toBe(0);
    expect(out.newApps).toBe(3);
    expect(store.stamps).toBe(1);
    for (const id of ids) {
      const row = await rowOf(id);
      expect(row.baseline).toBe(true);
      expect(row.joeForwardStatus).toBe("baseline");
      expect(await eventsOf(id)).toHaveLength(0);
    }
    const scrape = await prisma.zillowApplicationScrape.findUniqueOrThrow({ where: { id: out.scrapeId } });
    expect(scrape).toMatchObject({ status: "done", baseline: true, baselineStamped: true, found: 3, eventsCreated: 0 });

    // After the stamp, a new application is NOT baseline and gets events.
    const fresh = nextAppId();
    const out2 = await ingest(result([...res.applications, app(fresh, [{ ...person("After", "Stamp"), uid: "92001" }])]), { baselineStore: store });
    expect(out2.baseline).toBe(false);
    expect(out2.newApps).toBe(1);
    expect((await rowOf(fresh)).baseline).toBe(false);
    expect((await eventsOf(fresh)).map((e) => e.kind)).toEqual(["applicant_followup", "joe_forward"]);
    for (const id of ids) expect(await eventsOf(id)).toHaveLength(0);
  });

  it("partial / listing-error / missing-id / fast first runs store baseline rows but never stamp", async () => {
    const store = memStore(null);
    const cases: Array<[ApplicationsExtractResult, IngestOptions["trigger"]]> = [
      [result([app(nextAppId(), [{ ...person("Part", "Ial"), uid: "93001" }])], { partial: true }), "sweep"],
      [result([app(nextAppId(), [{ ...person("List", "Err"), uid: "93002" }])], { listingErrors: [{ listingAlias: "LTEST2", error: "http-500" }] }), "sweep"],
      [result([app(nextAppId(), [{ ...person("Miss", "Ing"), uid: "93003" }])], { missingApplicationIds: ["zzz"] }), "manual"],
      [result([app(nextAppId(), [{ ...person("Fast", "Only"), uid: "93004" }])]), "fast"],
    ];
    for (const [res, trigger] of cases) {
      const out = await ingest(res, { baselineStore: store, trigger });
      expect(out.baseline).toBe(true);
      expect(out.baselineStamped).toBe(false);
      expect(out.eventsCreated).toBe(0);
      expect((await rowOf(res.applications[0].applicationId)).baseline).toBe(true);
    }
    expect(store.value).toBeNull();
    expect(store.stamps).toBe(0);

    // The next complete sweep stamps; the earlier partial rows stay baseline (never texted).
    const all = cases.map(([r]) => r.applications[0]);
    const out = await ingest(result(all), { baselineStore: store });
    expect(out.baselineStamped).toBe(true);
    expect(out.newApps).toBe(0);
    expect(out.eventsCreated).toBe(0);
    for (const a of all) expect(await eventsOf(a.applicationId)).toHaveLength(0);
  });

  it("a failed first scrape is recorded and does not stamp", async () => {
    const store = memStore(null);
    const id = await recordApplicationsScrapeFailure(new Error("needs-login: signed out"), { trigger: "sweep" });
    scrapeIds.push(id);
    const row = await prisma.zillowApplicationScrape.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("failed");
    expect(row.error).toContain("needs-login");
    expect(row.baselineStamped).toBe(false);
    expect(store.stamps).toBe(0);
  });

  it("an ingest that throws marks its scrape failed and leaves the baseline unstamped", async () => {
    const store = memStore(null);
    store.stamp = async () => {
      throw new Error(`config write failed ${TEST_PREFIX}`);
    };
    const bad = result([app(nextAppId(), [{ ...person("Throw", "Er"), uid: "93100" }])]);
    await expect(ingestApplicationsScrape(bad, { trigger: "manual", baselineStore: store })).rejects.toThrow("config write failed");
    const scrape = await prisma.zillowApplicationScrape.findFirstOrThrow({ where: { status: "failed", error: { contains: TEST_PREFIX } } });
    scrapeIds.push(scrape.id);
    expect(scrape.error).toMatch(/^ingest failed/);
    expect(scrape.baselineStamped).toBe(false);
    expect(store.value).toBeNull();
    expect(await eventsOf(bad.applications[0].applicationId)).toHaveLength(0);
  });

  it("the real config store writes an encrypted SystemConfig row (isolated key)", async () => {
    initConfigResolver({ get: async (key) => (await prisma.systemConfig.findUnique({ where: { key } }))?.value ?? null });
    clearConfigCache();
    const store = configBaselineStore(BASELINE_TEST_FIELD);
    expect(await store.get()).toBeNull();
    await store.stamp("2026-09-15T15:00:00.000Z");
    expect(await store.get()).toBe("2026-09-15T15:00:00.000Z");
    const raw = await prisma.systemConfig.findUniqueOrThrow({ where: { key: configDbKey("zillow", BASELINE_TEST_FIELD) } });
    expect(raw.value.startsWith("v1:")).toBe(true);
    expect(raw.value).not.toContain("2026");
  });
});

// ─── Diff + events ──────────────────────────────────────────────────────────

describe("diff and events", () => {
  it("the same scrape twice creates nothing the second time", async () => {
    const store = stamped();
    const res = result([app(nextAppId(), [{ ...person("Twice", "Same"), uid: "94001" }]), app(nextAppId(), [{ ...person("Twice", "Other"), uid: "94002" }])]);
    const first = await ingest(res, { baselineStore: store });
    expect(first.newApps).toBe(2);
    expect(first.eventsCreated).toBe(4);
    const second = await ingest(res, { baselineStore: store });
    expect(second).toMatchObject({ newApps: 0, newCoApplicants: 0, statusChanges: 0, eventsCreated: 0 });
    for (const a of res.applications) expect(await eventsOf(a.applicationId)).toHaveLength(2);
  });

  it("one added application → exactly 1 new with joe_forward + applicant_followup", async () => {
    const store = stamped();
    const existing = app(nextAppId(), [{ ...person("Old", "Timer"), uid: "95001" }]);
    await ingest(result([existing]), { baselineStore: store });
    const addedId = nextAppId();
    const out = await ingest(result([existing, app(addedId, [{ ...person("New", "Comer"), uid: "95002" }])]), { baselineStore: store });
    expect(out.newApps).toBe(1);
    expect(out.eventsCreated).toBe(2);
    const evs = await eventsOf(addedId);
    expect(evs.map((e) => [e.kind, e.applicantUserId, e.status])).toEqual([
      ["applicant_followup", "95002", "pending_contact"], // no lead yet → waits for a phone
      ["joe_forward", "", "pending"],
    ]);
    const row = await rowOf(addedId);
    expect(row.joeForwardStatus).toBe("pending");
    expect(row.baseline).toBe(false);
    expect(row.submittedApplicantIds).toEqual(["95002"]);
    expect(row.firstScrapeId).toBe(out.scrapeId);
    const stored = readApplicants(row.applicants);
    expect(stored[0].answers?.incomes).toEqual([{ type: "EMPLOYMENT", monthlyCents: 420000 }]);
  });

  it("co-applicant added → joe_coapplicant + applicant_followup for that applicant only", async () => {
    const store = stamped();
    const id = nextAppId();
    const primary = { ...person("Prim", "Ary"), uid: "96001" };
    const co = { ...person("Co", "App"), uid: "96002" };
    await ingest(result([app(id, [primary], { overall: "PARTIALLY_SUBMITTED", invited: [co] })]), { baselineStore: store });
    const out = await ingest(result([app(id, [primary, co])]), { baselineStore: store });
    expect(out.newApps).toBe(0);
    expect(out.newCoApplicants).toBe(1);
    expect(out.eventsCreated).toBe(2);
    const evs = await eventsOf(id);
    expect(evs.map((e) => [e.kind, e.applicantUserId])).toEqual([
      ["applicant_followup", "96001"],
      ["applicant_followup", "96002"],
      ["joe_coapplicant", "96002"],
      ["joe_forward", ""],
    ]);
    const row = await rowOf(id);
    expect(row.submittedApplicantIds).toEqual(["96001", "96002"]);
    expect(readApplicants(row.applicants).map((a) => a.applicantUserId)).toEqual(["96001", "96002"]);
    // Re-ingesting the same state adds nothing.
    expect((await ingest(result([app(id, [primary, co])]), { baselineStore: store })).eventsCreated).toBe(0);
  });

  it("a co-applicant on a BASELINE application still gets the co-applicant events (new submission after go-live)", async () => {
    const id = nextAppId();
    const primary = { ...person("Back", "Log"), uid: "96101" };
    const co = { ...person("Late", "Co"), uid: "96102" };
    await ingest(result([app(id, [primary], { invited: [co] })]), { baselineStore: memStore(null), trigger: "fast" });
    expect((await rowOf(id)).baseline).toBe(true);
    const out = await ingest(result([app(id, [primary, co])]), { baselineStore: stamped() });
    expect(out.newCoApplicants).toBe(1);
    expect((await eventsOf(id)).map((e) => [e.kind, e.applicantUserId])).toEqual([
      ["applicant_followup", "96102"],
      ["joe_coapplicant", "96102"],
    ]);
  });

  it("status flip → recorded, 0 events", async () => {
    const store = stamped();
    const id = nextAppId();
    const p = { ...person("Flip", "Flop"), uid: "97001" };
    await ingest(result([app(id, [p])]), { baselineStore: store });
    const out = await ingest(result([app(id, [p], { overall: "DECLINED", listStatus: "DECLINED" })]), { baselineStore: store });
    expect(out.statusChanges).toBe(1);
    expect(out.eventsCreated).toBe(0);
    const row = await rowOf(id);
    expect(row.status).toBe("DECLINED");
    expect(row.listStatus).toBe("DECLINED");
    expect(await eventsOf(id)).toHaveLength(2); // only the original new-app events
  });

  it("missing from a later non-partial scrape → row kept, lastSeenAt goes stale", async () => {
    const store = stamped();
    const a = app(nextAppId(), [{ ...person("Gone", "Away"), uid: "97101" }]);
    const b = app(nextAppId(), [{ ...person("Still", "Here"), uid: "97102" }]);
    const t1 = new Date("2026-09-15T14:00:00Z");
    const t2 = new Date("2026-09-15T14:30:00Z");
    await ingest(result([a, b]), { baselineStore: store, now: t1 });
    await ingest(result([b]), { baselineStore: store, now: t2 });
    expect((await rowOf(a.applicationId)).lastSeenAt.toISOString()).toBe(t1.toISOString());
    expect((await rowOf(b.applicationId)).lastSeenAt.toISOString()).toBe(t2.toISOString());
  });

  it("concurrent double-ingest of the same new id → one row, one event per kind", async () => {
    const store = stamped();
    const id = nextAppId();
    const res = result([app(id, [{ ...person("Race", "Condition"), uid: "98001" }])]);
    const outs = await Promise.all([
      ingestApplicationsScrape(res, { trigger: "sweep", baselineStore: store }),
      ingestApplicationsScrape(res, { trigger: "fast", baselineStore: store }),
    ]);
    scrapeIds.push(...outs.map((o) => o.scrapeId));
    expect(await prisma.zillowApplication.count({ where: { zillowApplicationId: id } })).toBe(1);
    const evs = await eventsOf(id);
    expect(evs.map((e) => e.kind)).toEqual(["applicant_followup", "joe_forward"]);
    expect(outs[0].eventsCreated + outs[1].eventsCreated).toBe(2);
    expect(outs[0].newApps + outs[1].newApps).toBe(1); // the loser fell back to the diff path
    // Many-way race over several ids at once.
    const ids = [nextAppId(), nextAppId(), nextAppId()];
    const many = result(ids.map((x, i) => app(x, [{ ...person(`Herd${i}`, "Race"), uid: `9810${i}` }])));
    const outs2 = await Promise.all([0, 1, 2, 3].map(() => ingestApplicationsScrape(many, { trigger: "sweep", baselineStore: store })));
    scrapeIds.push(...outs2.map((o) => o.scrapeId));
    expect(outs2.reduce((n, o) => n + o.newApps, 0)).toBe(3);
    for (const x of ids) {
      expect(await prisma.zillowApplication.count({ where: { zillowApplicationId: x } })).toBe(1);
      expect((await eventsOf(x)).map((e) => e.kind)).toEqual(["applicant_followup", "joe_forward"]);
    }
  });

  it("statusError item → stored + retryable, no events until its applicants are known", async () => {
    const store = stamped();
    const id = nextAppId();
    const p = { ...person("Err", "Status"), uid: "99001" };
    const out1 = await ingest(result([app(id, [p], { statusError: "http-500" })]), { baselineStore: store });
    expect(out1.newApps).toBe(1);
    expect(out1.eventsCreated).toBe(0);
    let row = await rowOf(id);
    expect(row.statusError).toBe("http-500");
    expect(row.statusFetchedAt).toBeNull();
    expect(row.joeForwardStatus).toBe("waiting");
    expect(row.submittedApplicantIds).toEqual([]);
    expect(await applicationsNeedingStatus([app(id, [p], { statusSkipped: true })])).toEqual([{ applicationId: id, listingAlias: "LTEST1", reason: "retry" }]);

    // Still failing → still no events.
    expect((await ingest(result([app(id, [p], { statusError: "timeout" })]), { baselineStore: store })).eventsCreated).toBe(0);
    expect((await rowOf(id)).statusError).toBe("timeout");

    // Status succeeds → the NEW-app events are created now (not co-applicant events).
    const out3 = await ingest(result([app(id, [p])]), { baselineStore: store });
    expect(out3.newApps).toBe(0);
    expect(out3.newCoApplicants).toBe(0);
    expect(out3.statusChanges).toBe(0);
    expect(out3.eventsCreated).toBe(2);
    expect((await eventsOf(id)).map((e) => e.kind)).toEqual(["applicant_followup", "joe_forward"]);
    row = await rowOf(id);
    expect(row.statusError).toBeNull();
    expect(row.joeForwardStatus).toBe("pending");
    expect(row.submittedApplicantIds).toEqual(["99001"]);
  });

  it("list-only rows (statusSkipped): new → waiting; known → only lastSeenAt moves", async () => {
    const store = stamped();
    const id = nextAppId();
    const p = { ...person("List", "Only"), uid: "99101" };
    const t1 = new Date("2026-09-15T15:00:00Z");
    await ingest(result([app(id, [p])]), { baselineStore: store, now: t1 });
    const t2 = new Date("2026-09-15T15:30:00Z");
    await ingest(result([app(id, [p, { ...person("Sneak", "Co"), uid: null }], { statusSkipped: true, listStatus: "PARTIALLY_SUBMITTED" })]), { baselineStore: store, now: t2 });
    const row = await rowOf(id);
    expect(row.lastSeenAt.toISOString()).toBe(t2.toISOString());
    expect(row.listStatus).toBe("SUBMITTED"); // unchanged until a status call confirms
    expect(readApplicants(row.applicants)).toHaveLength(1);

    const fresh = nextAppId();
    const out = await ingest(result([app(fresh, [{ ...person("Skip", "Ped") }], { statusSkipped: true })]), { baselineStore: store });
    expect(out.eventsCreated).toBe(0);
    expect((await rowOf(fresh)).joeForwardStatus).toBe("waiting");
  });
});

// ─── applicationsNeedingStatus ──────────────────────────────────────────────

describe("applicationsNeedingStatus", () => {
  it("new / changed / summary-missing need status; unchanged does not", async () => {
    const store = stamped();
    const unchanged = app(nextAppId(), [{ ...person("Un", "Changed"), uid: "10101" }]);
    const willChange = app(nextAppId(), [{ ...person("Will", "Change"), uid: "10102" }]);
    const noSummary = app(nextAppId(), [{ ...person("No", "Summary"), uid: "10103", summary: false }]);
    await ingest(result([unchanged, willChange, noSummary]), { baselineStore: store });

    const newId = nextAppId();
    const listRows = [
      app(unchanged.applicationId, [{ ...person("Un", "Changed") }], { statusSkipped: true }),
      app(willChange.applicationId, [{ ...person("Will", "Change") }, { ...person("Extra", "Person"), status: "invited" }], { statusSkipped: true }),
      app(noSummary.applicationId, [{ ...person("No", "Summary") }], { statusSkipped: true }),
      app(newId, [{ ...person("Brand", "New") }], { statusSkipped: true }),
    ];
    const needs = await applicationsNeedingStatus(listRows);
    expect(needs.sort((a, b) => a.applicationId.localeCompare(b.applicationId))).toEqual(
      [
        { applicationId: willChange.applicationId, listingAlias: "LTEST1", reason: "changed" },
        { applicationId: noSummary.applicationId, listingAlias: "LTEST1", reason: "summary" },
        { applicationId: newId, listingAlias: "LTEST1", reason: "new" },
      ].sort((a, b) => a.applicationId.localeCompare(b.applicationId)),
    );
    expect(await applicationsNeedingStatus([])).toEqual([]);

    const pairs = (await knownApplicantPairs()).filter((p) => p.applicationId.startsWith(TEST_PREFIX));
    expect(pairs).toContainEqual({ applicationId: unchanged.applicationId, applicantUserId: "10101" });
    expect(pairs).not.toContainEqual({ applicationId: noSummary.applicationId, applicantUserId: "10103" });
  });
});

// ─── Contact resolution ─────────────────────────────────────────────────────

describe("contact resolution", () => {
  it("masked summary contact is never stored", async () => {
    const id = nextAppId();
    await ingest(result([app(id, [{ ...person("Mask", "Ed"), uid: "11001" }])]), { baselineStore: stamped() });
    const row = await rowOf(id);
    expect(JSON.stringify(row)).not.toContain("***");
    const a = readApplicants(row.applicants)[0];
    expect(a.answers?.phone).toBeNull();
    expect(a.answers?.phoneRaw).toBeNull();
    expect(a.answers?.email).toBeNull();
    expect(a.contactPhone).toBeNull();
    expect(row.contactPhone).toBeNull();
    expect(row.contactSource).toBeNull();
  });

  it("lead link: phone + relay email + ZillowLead id; applicant follow-up is pending with the phone", async () => {
    const id = nextAppId();
    const p = person("Link", "Ed");
    const phone = nextPhone();
    const lead = await makeLead(`${p.first} ${p.last}`, phone);
    const out = await ingest(result([app(id, [{ ...p, uid: "12001" }])]), { baselineStore: stamped(), rawLeads: [rawLead(id, `${p.first} ${p.last}`, phone.slice(2))] });
    expect(out.contacts.leadLinked).toBeGreaterThanOrEqual(1);
    const row = await rowOf(id);
    expect(row).toMatchObject({ contactPhone: phone, contactSource: "lead_link", contactLeadId: lead.id, contactEmail: `relay-${TOK}@example.com` });
    const a = readApplicants(row.applicants)[0];
    expect(a).toMatchObject({ contactPhone: phone, contactSource: "lead_link" });
    const fu = (await eventsOf(id)).find((e) => e.kind === "applicant_followup")!;
    expect(fu.status).toBe("pending");
    expect(fu.phones).toEqual([phone]);
  });

  it("the lone linked lead is the primary even when the names differ", async () => {
    const id = nextAppId();
    const phone = nextPhone();
    await ingest(result([app(id, [{ ...person("Real", "Name"), uid: "12101" }])]), {
      baselineStore: stamped(),
      rawLeads: [rawLead(id, `Nick${TOK} Name`, phone)],
    });
    expect(await rowOf(id)).toMatchObject({ contactPhone: phone, contactSource: "lead_link", contactLeadId: null });
  });

  it("co-applicant with their own linked lead gets their own phone; primary keeps theirs", async () => {
    const id = nextAppId();
    const prim = person("Two", "Leads");
    const co = person("Second", "Lead");
    const p1 = nextPhone();
    const p2 = nextPhone();
    await ingest(result([app(id, [{ ...prim, uid: "12201" }, { ...co, uid: "12202" }])]), {
      baselineStore: stamped(),
      rawLeads: [rawLead(id, `${prim.first} ${prim.last}`, p1), rawLead(id, `${co.first} ${co.last}`, p2)],
    });
    const row = await rowOf(id);
    expect(row.contactPhone).toBe(p1);
    const as = readApplicants(row.applicants);
    expect(as.find((a) => a.applicantUserId === "12202")?.contactPhone).toBe(p2);
    const fus = (await eventsOf(id)).filter((e) => e.kind === "applicant_followup");
    expect(fus.map((e) => [e.applicantUserId, e.status, e.phones])).toEqual([
      ["12201", "pending", [p1]],
      ["12202", "pending", [p2]],
    ]);
  });

  it("name match: used only when exactly one same-name lead exists at the same property", async () => {
    const store = stamped();
    // Unique → matched.
    const uniq = person("Uniq", "Match");
    const phone = nextPhone();
    const lead = await makeLead(`${uniq.first} ${uniq.last}`, phone);
    await makeLead(`${uniq.first} ${uniq.last}`, nextPhone(), OTHER_PROP_TEXT); // same name, other property → ignored
    const id1 = nextAppId();
    await ingest(result([app(id1, [{ ...uniq, uid: "13001" }])]), { baselineStore: store });
    expect(await rowOf(id1)).toMatchObject({ contactPhone: phone, contactSource: "name_match", contactLeadId: lead.id });

    // Two different phones with the same name at the same property → ambiguous → none.
    const dup = person("Dup", "Name");
    await makeLead(`${dup.first} ${dup.last}`, nextPhone());
    await makeLead(`${dup.first} ${dup.last}`, nextPhone());
    const id2 = nextAppId();
    await ingest(result([app(id2, [{ ...dup, uid: "13002" }])]), { baselineStore: store });
    expect(await rowOf(id2)).toMatchObject({ contactPhone: null, contactSource: null });
    expect((await eventsOf(id2)).find((e) => e.kind === "applicant_followup")!.status).toBe("pending_contact");

    // Same name only at another property → none.
    const far = person("Far", "Away");
    await makeLead(`${far.first} ${far.last}`, nextPhone(), OTHER_PROP_TEXT);
    const id3 = nextAppId();
    await ingest(result([app(id3, [{ ...far, uid: "13003" }])]), { baselineStore: store });
    expect((await rowOf(id3)).contactSource).toBeNull();
  });

  it("lead link wins over (and upgrades) an earlier name match", async () => {
    const store = stamped();
    const p = person("Both", "Ways");
    const namePhone = nextPhone();
    await makeLead(`${p.first} ${p.last}`, namePhone);
    const id = nextAppId();
    const a = app(id, [{ ...p, uid: "14001" }]);
    await ingest(result([a]), { baselineStore: store });
    expect(await rowOf(id)).toMatchObject({ contactPhone: namePhone, contactSource: "name_match" });

    const linkPhone = nextPhone();
    await ingest(result([a]), { baselineStore: store, rawLeads: [rawLead(id, `${p.first} ${p.last}`, linkPhone)] });
    expect(await rowOf(id)).toMatchObject({ contactPhone: linkPhone, contactSource: "lead_link" });
  });

  it("pending_contact is upgraded when a phone appears on a later ingest", async () => {
    const store = stamped();
    const id = nextAppId();
    const p = person("Later", "Phone");
    const a = app(id, [{ ...p, uid: "15001" }]);
    await ingest(result([a]), { baselineStore: store });
    let fu = (await eventsOf(id)).find((e) => e.kind === "applicant_followup")!;
    expect(fu.status).toBe("pending_contact");
    expect(fu.phones).toEqual([]);

    const phone = nextPhone();
    const out = await ingest(result([a]), { baselineStore: store, rawLeads: [rawLead(id, `${p.first} ${p.last}`, phone)] });
    expect(out.contacts.eventsUpgraded).toBeGreaterThanOrEqual(1);
    fu = (await eventsOf(id)).find((e) => e.kind === "applicant_followup")!;
    expect(fu.status).toBe("pending");
    expect(fu.phones).toEqual([phone]);
    // Joe's forward was never held back by the missing phone.
    expect((await eventsOf(id)).find((e) => e.kind === "joe_forward")!.status).toBe("pending");
  });

  it("an applicant follow-up with no phone after 7 days → skipped / no_phone (Joe's event untouched)", async () => {
    const id = nextAppId();
    await ingest(result([app(id, [{ ...person("Never", "Found"), uid: "16001" }])]), { baselineStore: stamped() });
    const fu = (await eventsOf(id)).find((e) => e.kind === "applicant_followup")!;
    const now = new Date();
    await prisma.zillowApplicationEvent.update({ where: { id: fu.id }, data: { createdAt: new Date(now.getTime() - CONTACT_EXPIRY_MS + 60_000) } });
    await resolveApplicationContacts({ now });
    expect((await prisma.zillowApplicationEvent.findUniqueOrThrow({ where: { id: fu.id } })).status).toBe("pending_contact"); // 6d23h: not yet

    await prisma.zillowApplicationEvent.update({ where: { id: fu.id }, data: { createdAt: new Date(now.getTime() - CONTACT_EXPIRY_MS - 60_000) } });
    const sum = await resolveApplicationContacts({ now });
    expect(sum.eventsExpired).toBeGreaterThanOrEqual(1);
    const after = await prisma.zillowApplicationEvent.findUniqueOrThrow({ where: { id: fu.id } });
    expect(after.status).toBe("skipped");
    expect(after.error).toBe("no_phone");
    expect((await eventsOf(id)).find((e) => e.kind === "joe_forward")!.status).toBe("pending");
  });
});
