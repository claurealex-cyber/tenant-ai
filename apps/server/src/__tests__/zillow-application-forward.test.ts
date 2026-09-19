import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";

// encrypt() for the fake config store (resolveConfig decrypts what a store returns).
process.env.PII_ENCRYPTION_KEY ||= "ab".repeat(32);

import { PrismaClient, type Prisma } from "@prisma/client";
import { initConfigResolver, clearConfigCache, encrypt, configDbKey } from "@tenant-ai/shared";
import type { BroadcastResult, ProbeResult } from "../services/textemall-broadcast-api.js";
import { prisma as appPrisma } from "../lib/prisma.js";
import { EVENT_KIND, EVENT_STATUS, type StoredAnswers, type StoredApplicant } from "../services/zillow-applications-ingest.js";
import {
  APPLICANT_BROADCAST_NAME,
  DEFAULT_APPLICANT_MESSAGE,
  JOE_BROADCAST_NAME,
  MAX_MESSAGE_CHARS,
  backoffMs,
  formatApplicantFollowup,
  formatChicago,
  formatCoApplicantMessage,
  formatJoeMessage,
  formatMoveIn,
  formatPhone,
  formatUsd,
  resendJoeForward,
  resolveJoeRecipients,
  runApplicationSends,
  sendJoeForwardForBaseline,
  type ForwardApplication,
  type ForwardDeps,
} from "../services/zillow-application-forward.js";

/**
 * M3 gate. All data is SYNTHETIC (fake names, example.com emails, generated
 * 312-area numbers). Text-Em-All is mocked through `deps` — no broadcast, no
 * Safari, no GUI lock is ever taken. Every row created here is deleted in
 * afterAll (events → applications), and the 94 real baseline rows in
 * tenant_ai_wt are never touched (TEST_PREFIX-scoped ids + eventIds-scoped runs).
 */

const prisma = new PrismaClient();
const TEST_PREFIX = `test_zappsend_${Date.now()}`;
const TOK = Date.now().toString(36).replace(/[0-9]/g, "z");
const PROP_TEXT = "5665 W Testview St #2, Oak Lawn, IL 60453";

let seq = 0;
const nextAppId = () => `${TEST_PREFIX}_a${++seq}`;
let phoneSeq = 0;
const PHONE_BASE = 3_000_000 + (Date.now() % 6_000_000);
const nextPhone = () => `+1312${String(PHONE_BASE + ++phoneSeq).padStart(7, "0")}`;

const JOE = `+1312${String(PHONE_BASE).slice(0, 4)}100`;
const RENTER_PHONE = `+1708${String(PHONE_BASE).slice(0, 4)}123`;
const OWNER = "+17084158984";

// ─── Fake config store (never reads or writes the real SystemConfig table) ───

const cfg = new Map<string, string>();
const setCfg = (integration: string, key: string, value: string | null) => {
  const k = configDbKey(integration, key);
  if (value == null) cfg.delete(k);
  else cfg.set(k, value);
  clearConfigCache();
};

// ─── Synthetic rows ──────────────────────────────────────────────────────────

function answers(over: Record<string, unknown> = {}): StoredAnswers {
  return {
    status: "completed",
    submittedAt: "2026-09-15T14:03:00.000Z",
    firstName: `Alba${TOK}`,
    middleName: `Mira${TOK}`,
    lastName: `Quint${TOK}`,
    phone: null,
    phoneRaw: null,
    email: null,
    incomes: [
      { type: "EMPLOYMENT", monthlyCents: 420000 },
      { type: "OTHER_INCOME", monthlyCents: 60000 },
    ],
    pets: { smallDogs: 1, mediumDogs: 0, largeDogs: 0, cats: 2, other: 0, description: "One poodle and two indoor cats" },
    isSmoker: false,
    occupants: 3,
    moveInDate: "2026-10-01",
    isMoveInDateFlexible: true,
    backgroundComment: "No issues to report.",
    creditComment: "Score around 700.",
    ...over,
  } as StoredAnswers;
}

function applicant(over: Partial<StoredApplicant> = {}): StoredApplicant {
  return {
    applicantUserId: `u${++seq}`,
    firstName: `Alba${TOK}`,
    middleName: `Mira${TOK}`,
    lastName: `Quint${TOK}`,
    applicantStatus: "completed",
    submittedAt: "2026-09-15T14:03:00.000Z",
    answers: answers(),
    summaryFetchedAt: "2026-09-15T15:00:00.000Z",
    summaryError: null,
    contactPhone: null,
    contactEmail: null,
    contactSource: null,
    contactLeadId: null,
    ...over,
  };
}

function fixtureApp(over: Partial<ForwardApplication> = {}): ForwardApplication {
  const a = applicant();
  return {
    propertyText: PROP_TEXT,
    submittedAt: new Date("2026-09-15T14:03:00.000Z"),
    contactPhone: RENTER_PHONE,
    contactEmail: `renter-${TOK}@example.com`,
    applicants: [a],
    submittedApplicantIds: [a.applicantUserId!],
    ...over,
  };
}

const createdApps: string[] = [];
const createdEvents: string[] = [];
const createdOptOuts: string[] = [];

async function makeRow(over: Partial<{ applicants: StoredApplicant[]; contactPhone: string | null; baseline: boolean; joeForwardStatus: string }> = {}) {
  const applicants = over.applicants ?? [applicant()];
  const row = await prisma.zillowApplication.create({
    data: {
      zillowApplicationId: nextAppId(),
      listingAlias: "LTESTM3",
      propertyText: PROP_TEXT,
      status: "SUBMITTED",
      submittedAt: new Date("2026-09-15T14:03:00.000Z"),
      applicants: applicants as unknown as Prisma.InputJsonValue,
      submittedApplicantIds: applicants.map((a) => a.applicantUserId!).filter(Boolean),
      contactPhone: over.contactPhone === undefined ? nextPhone() : over.contactPhone,
      baseline: over.baseline ?? false,
      joeForwardStatus: over.joeForwardStatus ?? "pending",
    },
  });
  createdApps.push(row.id);
  return row;
}

async function makeEvent(applicationId: string, kind: string, over: Partial<{ applicantUserId: string; phones: string[]; status: string; attempts: number }> = {}) {
  const ev = await prisma.zillowApplicationEvent.create({
    data: {
      kind,
      applicationId,
      applicantUserId: over.applicantUserId ?? "",
      phones: (over.phones ?? []) as unknown as Prisma.InputJsonValue,
      status: over.status ?? EVENT_STATUS.pending,
      attempts: over.attempts ?? 0,
    },
  });
  createdEvents.push(ev.id);
  return ev;
}

// ─── Text-Em-All mocks ───────────────────────────────────────────────────────

interface SendCall {
  phones: string[];
  message: string;
  name?: string;
}
let sendCalls: SendCall[] = [];
let probeCalls: string[] = [];

function depsWith(
  sender: (call: SendCall) => BroadcastResult | Promise<BroadcastResult>,
  prober?: (name: string) => ProbeResult | Promise<ProbeResult>,
): ForwardDeps {
  return {
    send: async (opts) => {
      sendCalls.push({ phones: opts.phones, message: opts.message, name: opts.name });
      return sender({ phones: opts.phones, message: opts.message, name: opts.name });
    },
    probe: async (opts) => {
      probeCalls.push(opts.name);
      return prober ? prober(opts.name) : { status: "failed", detail: "no probe configured" };
    },
    // Never take the real process-wide GUI mutex in tests.
    guiLock: (_label, fn) => fn(),
  };
}

const okSend = (broadcastId: number, sent?: string[]) => (c: SendCall): BroadcastResult => ({
  status: "ok",
  broadcastId,
  recipients: (sent ?? c.phones).length,
  sentPhones: sent ?? c.phones,
});

const eventById = (id: string) => prisma.zillowApplicationEvent.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  initConfigResolver({ get: async (key) => (cfg.has(key) ? encrypt(cfg.get(key)!) : null) });
  setCfg("sms_relay", "forward_to", JOE);
  setCfg("textemall", "always_include_phone", OWNER);
  setCfg("zillow", "applications_cc_owner", "true");
});

beforeEach(() => {
  sendCalls = [];
  probeCalls = [];
});

afterAll(async () => {
  if (createdEvents.length) await prisma.zillowApplicationEvent.deleteMany({ where: { id: { in: createdEvents } } });
  await prisma.zillowApplicationEvent.deleteMany({ where: { application: { zillowApplicationId: { startsWith: TEST_PREFIX } } } });
  await prisma.zillowApplication.deleteMany({ where: { zillowApplicationId: { startsWith: TEST_PREFIX } } });
  if (createdOptOuts.length) await prisma.smsOptOut.deleteMany({ where: { id: { in: createdOptOuts } } });
  await prisma.$disconnect();
});

// ─── Formatters ──────────────────────────────────────────────────────────────

describe("formatters", () => {
  it("full Joe message: header, contact, USD incomes + total, Chicago time, pets, notes, co-applicants", () => {
    const msg = formatJoeMessage(fixtureApp());
    expect(msg).toContain("New Zillow application — 5665 W Testview St #2, Oak Lawn");
    expect(msg).toMatch(/^Name: Alba\w+ M\. Quint\w+$/m);
    expect(msg).toMatch(/^Phone: \(\d{3}\) \d{3}-\d{4}  Email: renter-\w+@example\.com$/m);
    expect(msg).toContain("Submitted: Sep 15, 9:03 AM"); // 14:03Z → America/Chicago
    expect(msg).toContain("Income: Employment $4,200/mo; Other Income $600/mo (total $4,800/mo)");
    expect(msg).toContain("Move-in: Oct 1 (flexible)  Occupants: 3  Smoker: No");
    expect(msg).toContain('Pets: 1 small dog, 2 cats — "One poodle and two indoor cats"');
    expect(msg).toContain('Background note: "No issues to report."');
    expect(msg).toContain('Credit note: "Score around 700."');
    expect(msg).toContain("Co-applicants: 0");
    expect(msg.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });

  it("minimal application: omits every empty field — no undefined/null/$NaN", () => {
    const bare = applicant({ middleName: null, answers: null });
    const msg = formatJoeMessage(fixtureApp({ applicants: [bare], submittedApplicantIds: [bare.applicantUserId!], contactEmail: null }));
    expect(msg).not.toMatch(/undefined|null|NaN|\$NaN/);
    expect(msg).not.toContain("Income:");
    expect(msg).not.toContain("Pets:");
    expect(msg).not.toContain("Move-in:");
    expect(msg).not.toContain("Background note");
    expect(msg).not.toContain("Email:");
    expect(msg.split("\n")).toHaveLength(5); // header, name, phone, submitted, co-applicants
  });

  it("an income with no amount never renders $NaN, and a lone income has no total", () => {
    const a = applicant({ answers: answers({ incomes: [{ type: "EMPLOYMENT", monthlyCents: null }, { type: null, monthlyCents: 125050 }] }) });
    const msg = formatJoeMessage(fixtureApp({ applicants: [a], submittedApplicantIds: [a.applicantUserId!] }));
    expect(msg).toContain("Income: Employment; Income $1,250.50/mo");
    expect(msg).not.toContain("total");
    expect(msg).not.toContain("NaN");
  });

  it("no contactPhone → 'not available yet (see Zillow)'", () => {
    const a = applicant({ contactPhone: null });
    const msg = formatJoeMessage(fixtureApp({ applicants: [a], submittedApplicantIds: [a.applicantUserId!], contactPhone: null, contactEmail: null }));
    expect(msg).toContain("Phone: not available yet (see Zillow)");
    expect(msg).not.toContain("Email:");
  });

  it("co-applicant count comes from the submitted applicant ids", () => {
    const a = applicant();
    const b = applicant();
    const msg = formatJoeMessage(fixtureApp({ applicants: [a, b], submittedApplicantIds: [a.applicantUserId!, b.applicantUserId!] }));
    expect(msg).toContain("Co-applicants: 1");
  });

  it("over 1,600 chars: comments are trimmed FIRST, then the pets description, then a hard truncate", () => {
    const longComment = "c".repeat(1200);
    const petsDesc = "p".repeat(300);
    const a = applicant({
      answers: answers({
        backgroundComment: longComment,
        creditComment: longComment,
        pets: { smallDogs: 1, mediumDogs: 0, largeDogs: 0, cats: 0, other: 0, description: petsDesc },
      }),
    });
    const msg = formatJoeMessage(fixtureApp({ applicants: [a], submittedApplicantIds: [a.applicantUserId!] }));
    expect(msg.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    // Comments shrank (ellipsis) while the pets description survived in full.
    expect(msg).toContain("…");
    expect(msg).toContain(`"${petsDesc}"`);
    expect(msg).toContain("Co-applicants: 0"); // structure intact — not a blind truncate

    // Now the pets description alone blows the budget → comments are dropped
    // entirely and the description is the thing that gets trimmed.
    const a2 = applicant({
      answers: answers({
        backgroundComment: longComment,
        creditComment: longComment,
        pets: { smallDogs: 1, mediumDogs: 0, largeDogs: 0, cats: 0, other: 0, description: "q".repeat(1600) },
      }),
    });
    const msg2 = formatJoeMessage(fixtureApp({ applicants: [a2], submittedApplicantIds: [a2.applicantUserId!] }));
    expect(msg2.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(msg2).not.toContain("Background note");
    expect(msg2).not.toContain("Credit note");
    expect(msg2).toContain("Pets: 1 small dog — \"qqq");

    // Nothing trimmable left (a huge structured income list) → hard truncate.
    const a3 = applicant({
      answers: answers({
        backgroundComment: null,
        creditComment: null,
        pets: null,
        incomes: Array.from({ length: 120 }, () => ({ type: "EMPLOYMENT", monthlyCents: 420000 })),
      }),
    });
    const msg3 = formatJoeMessage(fixtureApp({ applicants: [a3], submittedApplicantIds: [a3.applicantUserId!] }));
    expect(msg3.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(msg3.endsWith("…")).toBe(true);
  });

  it("co-applicant message names the address and the primary applicant", () => {
    const a = applicant();
    const b = applicant({ firstName: `Bo${TOK}`, middleName: null, lastName: `Rell${TOK}`, contactPhone: `+1708${String(PHONE_BASE).slice(0, 4)}188`, answers: answers({ firstName: `Bo${TOK}`, middleName: null, lastName: `Rell${TOK}`, occupants: 1 }) });
    const app = fixtureApp({ applicants: [a, b], submittedApplicantIds: [a.applicantUserId!, b.applicantUserId!] });
    const msg = formatCoApplicantMessage(app, b);
    expect(msg).toMatch(/^Co-applicant added to the 5665 W Testview St #2, Oak Lawn application \(Alba\w+ M\. Quint\w+\)$/m);
    expect(msg).toContain(`Name: Bo${TOK} Rell${TOK}`);
    expect(msg).toContain("Occupants: 1");
    expect(msg).not.toContain("Co-applicants:");
    expect(msg.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });

  it("small pure helpers: USD, phone, Chicago time, move-in year", () => {
    expect(formatUsd(420000)).toBe("$4,200");
    expect(formatUsd(125050)).toBe("$1,250.50");
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(null)).toBeNull();
    expect(formatUsd(Number.NaN)).toBeNull();
    expect(formatPhone("+17084158984")).toBe("(708) 415-8984");
    expect(formatPhone(null)).toBeNull();
    expect(formatChicago("2026-01-15T14:03:00.000Z")).toBe("Jan 15, 8:03 AM"); // CST
    expect(formatChicago("2026-07-15T14:03:00.000Z")).toBe("Jul 15, 9:03 AM"); // CDT
    expect(formatChicago("nonsense")).toBeNull();
    expect(formatMoveIn("2026-10-01", "2026-09-15T14:03:00.000Z")).toBe("Oct 1");
    expect(formatMoveIn("2027-03-05", "2026-09-15T14:03:00.000Z")).toBe("Mar 5, 2027");
    expect(formatMoveIn(null)).toBeNull();
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(3)).toBe(240_000);
    expect(backoffMs(20)).toBe(30 * 60_000);
  });

  it("applicant follow-up: config text wins, otherwise the shared default", async () => {
    expect(await formatApplicantFollowup()).toBe(DEFAULT_APPLICANT_MESSAGE);
    setCfg("zillow", "applications_applicant_message", "Thanks!\nWe got it.");
    expect(await formatApplicantFollowup()).toBe("Thanks! We got it."); // sanitized like the other lanes
    setCfg("zillow", "applications_applicant_message", null);
    expect(await formatApplicantFollowup()).toBe(DEFAULT_APPLICANT_MESSAGE);
  });
});

// ─── Recipients / CC toggle ──────────────────────────────────────────────────

describe("joe recipients", () => {
  it("cc_owner on adds the owner check number; off leaves just forward_to", async () => {
    setCfg("zillow", "applications_cc_owner", "true");
    expect(await resolveJoeRecipients()).toEqual({ phones: [JOE, OWNER], skipReason: null });
    setCfg("zillow", "applications_cc_owner", "false");
    expect(await resolveJoeRecipients()).toEqual({ phones: [JOE], skipReason: null });
    setCfg("zillow", "applications_cc_owner", "true");
  });

  it("forward_to == the owner check number is not duplicated", async () => {
    setCfg("sms_relay", "forward_to", OWNER);
    expect((await resolveJoeRecipients()).phones).toEqual([OWNER]);
    setCfg("sms_relay", "forward_to", JOE);
  });

  it("missing / malformed forward_to yields a skip reason", async () => {
    setCfg("sms_relay", "forward_to", null);
    expect((await resolveJoeRecipients()).skipReason).toContain("not set");
    setCfg("sms_relay", "forward_to", "708-415");
    expect((await resolveJoeRecipients()).skipReason).toContain("not E.164");
    setCfg("sms_relay", "forward_to", JOE);
  });
});

// ─── Sending ─────────────────────────────────────────────────────────────────

describe("joe forward sends", () => {
  it("ok: one broadcast to [joe, owner], event sent + broadcastId, row mirrored, phones/message written back", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    const now = new Date();
    const res = await runApplicationSends({ eventIds: [ev.id], now }, depsWith(okSend(90001)));

    expect(res).toMatchObject({ claimed: 1, sent: 1, failed: 0, skipped: 0, broadcasts: 1 });
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].name).toBe(JOE_BROADCAST_NAME);
    expect(sendCalls[0].phones).toEqual([JOE, OWNER]);
    expect(sendCalls[0].message).toContain("New Zillow application");

    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.sent);
    expect(after.broadcastId).toBe(90001);
    expect(after.sentAt).toBeTruthy();
    expect(after.attempts).toBe(1);
    expect(after.phones).toEqual([JOE, OWNER]);
    expect(after.message).toContain("New Zillow application");

    const appRow = await prisma.zillowApplication.findUniqueOrThrow({ where: { id: row.id } });
    expect(appRow.joeForwardStatus).toBe("sent");
    expect(appRow.joeBroadcastId).toBe(90001);
    expect(appRow.joeForwardedAt).toBeTruthy();
  });

  it("cc_owner=false sends to forward_to only", async () => {
    setCfg("zillow", "applications_cc_owner", "false");
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(90002)));
    expect(sendCalls[0].phones).toEqual([JOE]);
    setCfg("zillow", "applications_cc_owner", "true");
  });

  it("missing forward_to → skipped with a reason, nothing sent", async () => {
    setCfg("sms_relay", "forward_to", null);
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    const res = await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(90003)));
    expect(res.skipped).toBe(1);
    expect(sendCalls).toHaveLength(0);
    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.skipped);
    expect(after.error).toContain("forward_to");
    expect((await prisma.zillowApplication.findUniqueOrThrow({ where: { id: row.id } })).joeForwardStatus).toBe("skipped");
    setCfg("sms_relay", "forward_to", JOE);
  });

  it("a co-applicant event sends the short note and does NOT overwrite the row's joe_forward mirror", async () => {
    const a = applicant();
    const b = applicant({ firstName: `Cy${TOK}`, middleName: null, lastName: `Dorn${TOK}`, answers: answers({ firstName: `Cy${TOK}`, middleName: null, lastName: `Dorn${TOK}` }) });
    const row = await makeRow({ applicants: [a, b] });
    await prisma.zillowApplication.update({ where: { id: row.id }, data: { joeForwardStatus: "sent", joeBroadcastId: 77 } });
    const ev = await makeEvent(row.id, EVENT_KIND.joeCoapplicant, { applicantUserId: b.applicantUserId! });
    await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(90004)));
    expect(sendCalls[0].message).toContain("Co-applicant added to the");
    expect(sendCalls[0].message).toContain(`Cy${TOK}`);
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.sent);
    const appRow = await prisma.zillowApplication.findUniqueOrThrow({ where: { id: row.id } });
    expect(appRow.joeBroadcastId).toBe(77); // untouched
  });

  it("a phone Text-Em-All dropped fails the event with a clear error", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    const res = await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(90005, [OWNER])));
    expect(res.failed).toBe(1);
    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.failed);
    expect(after.error).toContain("dropped 1/2");
    expect((await prisma.zillowApplication.findUniqueOrThrow({ where: { id: row.id } })).joeForwardStatus).toBe("failed");
  });
});

describe("failure handling", () => {
  it("needs_login → back to pending with a backoff, event never lost", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    const now = new Date();
    const res = await runApplicationSends({ eventIds: [ev.id], now }, depsWith(() => ({ status: "needs_login" })));
    expect(res).toMatchObject({ retried: 1, sent: 0, failed: 0, needsLogin: true });
    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.pending);
    expect(after.attempts).toBe(1);
    expect(after.error).toContain("needs login");
    expect(after.nextAttemptAt!.getTime()).toBe(now.getTime() + 60_000);
  });

  it("a retryable (definitely-unsent) failure → pending + exponential backoff, no resend in the same run", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward, { attempts: 2 });
    const now = new Date();
    const res = await runApplicationSends({ eventIds: [ev.id], now }, depsWith(() => ({ status: "failed", detail: "draft 503" })));
    expect(res.retried).toBe(1);
    expect(sendCalls).toHaveLength(1);
    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.pending);
    expect(after.attempts).toBe(3);
    expect(after.nextAttemptAt!.getTime()).toBe(now.getTime() + backoffMs(3));
  });

  it("a backed-off event is not picked up before nextAttemptAt, and is after", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    const t0 = new Date();
    await runApplicationSends({ eventIds: [ev.id], now: t0 }, depsWith(() => ({ status: "failed", detail: "draft 500" })));
    const early = await runApplicationSends({ eventIds: [ev.id], now: new Date(t0.getTime() + 30_000) }, depsWith(okSend(90010)));
    expect(early.claimed).toBe(0);
    expect(sendCalls).toHaveLength(1); // only the first, failing, attempt
    const late = await runApplicationSends({ eventIds: [ev.id], now: new Date(t0.getTime() + 120_000) }, depsWith(okSend(90010)));
    expect(late.sent).toBe(1);
  });

  it("past 10 attempts the event stays PENDING and is surfaced — never silently dropped", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward, { attempts: 11 });
    const res = await runApplicationSends({ eventIds: [ev.id] }, depsWith(() => ({ status: "failed", detail: "draft 500" })));
    expect(res.stuck).toBe(1);
    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.pending);
    expect(after.error).toContain("NEEDS ATTENTION");
    expect(after.error).toContain("12 attempts");
  });
});

describe("ambiguity", () => {
  it("an ambiguous send parks the event, then the next run's probe proves it and marks it sent", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    const res1 = await runApplicationSends({ eventIds: [ev.id] }, depsWith(() => ({ status: "failed", detail: "send 500 gateway" })));
    expect(res1.ambiguous).toBe(1);
    const parked = await eventById(ev.id);
    expect(parked.status).toBe(EVENT_STATUS.ambiguous);
    expect(parked.phones).toEqual([JOE, OWNER]);
    expect((await prisma.zillowApplication.findUniqueOrThrow({ where: { id: row.id } })).joeForwardStatus).toBe("ambiguous");

    const tenDigit = (p: string) => p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
    const probe = (): ProbeResult => ({
      status: "ok",
      broadcasts: [{ id: 91001, createdAtMs: Date.now(), phones: [JOE, OWNER].map(tenDigit) }],
    });
    sendCalls = [];
    const res2 = await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(99999), probe));
    expect(res2.resolved).toBe(1);
    expect(sendCalls).toHaveLength(0); // the resolving run never sends
    expect(probeCalls).toEqual([JOE_BROADCAST_NAME]);
    const after = await eventById(ev.id);
    expect(after.status).toBe(EVENT_STATUS.sent);
    expect(after.broadcastId).toBe(91001);
    expect((await prisma.zillowApplication.findUniqueOrThrow({ where: { id: row.id } })).joeBroadcastId).toBe(91001);
  });

  it("an unprovable ambiguous event stays ambiguous and is never resent", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    await runApplicationSends({ eventIds: [ev.id] }, depsWith(() => ({ status: "failed", detail: "osascript timed out" })));
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.ambiguous);

    // (a) no broadcasts at all
    sendCalls = [];
    let res = await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(1), () => ({ status: "ok", broadcasts: [] })));
    expect(res.resolved).toBe(0);
    expect(sendCalls).toHaveLength(0);
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.ambiguous);

    // (b) a broadcast with a DIFFERENT recipient set
    res = await runApplicationSends(
      { eventIds: [ev.id] },
      depsWith(okSend(1), () => ({ status: "ok", broadcasts: [{ id: 91002, createdAtMs: Date.now(), phones: ["7084158984"] }] })),
    );
    expect(res.resolved).toBe(0);
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.ambiguous);

    // (c) the probe itself fails
    res = await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(1), () => ({ status: "failed", detail: "list 500" })));
    expect(res.resolved).toBe(0);
    expect(sendCalls).toHaveLength(0);
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.ambiguous);
  });
});

describe("applicant follow-ups", () => {
  it("one broadcast for the whole batch, deduped phones, per-event outcomes", async () => {
    const shared = nextPhone();
    const other = nextPhone();
    const rowA = await makeRow();
    const rowB = await makeRow();
    const rowC = await makeRow();
    const evA = await makeEvent(rowA.id, EVENT_KIND.applicantFollowup, { applicantUserId: "ua", phones: [shared] });
    const evB = await makeEvent(rowB.id, EVENT_KIND.applicantFollowup, { applicantUserId: "ub", phones: [shared] });
    const evC = await makeEvent(rowC.id, EVENT_KIND.applicantFollowup, { applicantUserId: "uc", phones: [other] });

    const res = await runApplicationSends({ eventIds: [evA.id, evB.id, evC.id] }, depsWith(okSend(92001)));
    expect(res).toMatchObject({ claimed: 3, sent: 3, broadcasts: 1 });
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].name).toBe(APPLICANT_BROADCAST_NAME);
    expect(sendCalls[0].phones).toEqual([shared, other]); // the shared number appears ONCE
    expect(sendCalls[0].message).toBe(DEFAULT_APPLICANT_MESSAGE);
    for (const id of [evA.id, evB.id, evC.id]) {
      const e = await eventById(id);
      expect(e.status).toBe(EVENT_STATUS.sent);
      expect(e.broadcastId).toBe(92001);
    }
  });

  it("partial sentPhones: only the numbers TEA added are sent, the rest fail", async () => {
    const p1 = nextPhone();
    const p2 = nextPhone();
    const ev1 = await makeEvent((await makeRow()).id, EVENT_KIND.applicantFollowup, { applicantUserId: "u1", phones: [p1] });
    const ev2 = await makeEvent((await makeRow()).id, EVENT_KIND.applicantFollowup, { applicantUserId: "u2", phones: [p2] });
    const res = await runApplicationSends({ eventIds: [ev1.id, ev2.id] }, depsWith(okSend(92002, [p1])));
    expect(res).toMatchObject({ sent: 1, failed: 1 });
    expect((await eventById(ev1.id)).status).toBe(EVENT_STATUS.sent);
    const failed = await eventById(ev2.id);
    expect(failed.status).toBe(EVENT_STATUS.failed);
    expect(failed.error).toContain("dropped 1/1");
  });

  it("an opted-out number is skipped and never enters the broadcast", async () => {
    const optOut = nextPhone();
    const keep = nextPhone();
    const property = await prisma.property.findFirst({ select: { id: true } });
    const oo = await prisma.smsOptOut.create({ data: { phone: optOut, propertyId: property?.id ?? `${TEST_PREFIX}_prop` } });
    createdOptOuts.push(oo.id);
    const evOut = await makeEvent((await makeRow()).id, EVENT_KIND.applicantFollowup, { applicantUserId: "uo", phones: [optOut] });
    const evKeep = await makeEvent((await makeRow()).id, EVENT_KIND.applicantFollowup, { applicantUserId: "uk", phones: [keep] });
    const res = await runApplicationSends({ eventIds: [evOut.id, evKeep.id] }, depsWith(okSend(92003)));
    expect(res).toMatchObject({ skipped: 1, sent: 1 });
    expect(sendCalls[0].phones).toEqual([keep]);
    const skipped = await eventById(evOut.id);
    expect(skipped.status).toBe(EVENT_STATUS.skipped);
    expect(skipped.error).toBe("opted out");
  });

  it("an event with no sendable phone is skipped, not sent", async () => {
    const ev = await makeEvent((await makeRow()).id, EVENT_KIND.applicantFollowup, { applicantUserId: "un", phones: [] });
    const res = await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(92004)));
    expect(res.skipped).toBe(1);
    expect(sendCalls).toHaveLength(0);
    expect((await eventById(ev.id)).error).toContain("E.164");
  });

  it("only `pending` is picked up — pending_contact / sent / skipped are left alone", async () => {
    const row = await makeRow();
    const evWaiting = await makeEvent(row.id, EVENT_KIND.applicantFollowup, { applicantUserId: "uw", phones: [nextPhone()], status: EVENT_STATUS.pendingContact });
    const evSent = await makeEvent(row.id, EVENT_KIND.applicantFollowup, { applicantUserId: "us", phones: [nextPhone()], status: EVENT_STATUS.sent });
    const evSkip = await makeEvent(row.id, EVENT_KIND.applicantFollowup, { applicantUserId: "uk2", phones: [nextPhone()], status: EVENT_STATUS.skipped });
    const res = await runApplicationSends({ eventIds: [evWaiting.id, evSent.id, evSkip.id] }, depsWith(okSend(92005)));
    expect(res.claimed).toBe(0);
    expect(sendCalls).toHaveLength(0);
    expect((await eventById(evWaiting.id)).status).toBe(EVENT_STATUS.pendingContact);
  });

  it("an unarmed lane is not picked up", async () => {
    const ev = await makeEvent((await makeRow()).id, EVENT_KIND.applicantFollowup, { applicantUserId: "ua2", phones: [nextPhone()] });
    const res = await runApplicationSends({ eventIds: [ev.id], applicantArmed: false }, depsWith(okSend(92006)));
    expect(res.claimed).toBe(0);
    expect(sendCalls).toHaveLength(0);
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.pending);
  });
});

describe("exactly once", () => {
  it("two concurrent runs send each event exactly once (conditional claim)", async () => {
    const rows = await Promise.all([makeRow(), makeRow(), makeRow()]);
    const evs = await Promise.all(rows.map((r) => makeEvent(r.id, EVENT_KIND.joeForward)));
    const ids = evs.map((e) => e.id);
    let n = 93000;
    const deps = depsWith(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { status: "ok", broadcastId: ++n, recipients: 2, sentPhones: [JOE, OWNER] };
    });
    const [r1, r2] = await Promise.all([runApplicationSends({ eventIds: ids }, deps), runApplicationSends({ eventIds: ids }, deps)]);
    expect(r1.claimed + r2.claimed).toBe(3);
    expect(sendCalls).toHaveLength(3); // one broadcast per event, never two
    for (const id of ids) expect((await eventById(id)).attempts).toBe(1);
    expect(r1.sent + r2.sent).toBe(3);
  });
});

describe("manual resend (M5 buttons)", () => {
  it("resendJoeForward resets the single unique-keyed event instead of creating a second one", async () => {
    const row = await makeRow();
    const ev = await makeEvent(row.id, EVENT_KIND.joeForward);
    await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(94001)));
    expect((await eventById(ev.id)).status).toBe(EVENT_STATUS.sent);

    const again = await resendJoeForward(row.id);
    expect(again.created).toBe(false);
    expect(again.eventId).toBe(ev.id);
    const reset = await eventById(ev.id);
    expect(reset.status).toBe(EVENT_STATUS.pending);
    expect(reset.broadcastId).toBeNull();
    expect(reset.sentAt).toBeNull();
    expect(await prisma.zillowApplicationEvent.count({ where: { applicationId: row.id, kind: EVENT_KIND.joeForward } })).toBe(1);

    await runApplicationSends({ eventIds: [ev.id] }, depsWith(okSend(94002)));
    expect((await eventById(ev.id)).broadcastId).toBe(94002);
  });

  it("sendJoeForwardForBaseline creates the missing event on a baseline row and sends just it", async () => {
    const baselineRow = await makeRow({ baseline: true, joeForwardStatus: "baseline" });
    const otherPending = await makeEvent((await makeRow()).id, EVENT_KIND.joeForward);
    const out = await sendJoeForwardForBaseline(baselineRow.id, {}, depsWith(okSend(94003)));
    createdEvents.push(out.eventId);
    expect(out.created).toBe(true);
    expect(out.result.sent).toBe(1);
    expect(sendCalls).toHaveLength(1);
    expect((await eventById(out.eventId)).status).toBe(EVENT_STATUS.sent);
    // The unrelated pending event was NOT swept up by the single-row button.
    expect((await eventById(otherPending.id)).status).toBe(EVENT_STATUS.pending);
    expect((await prisma.zillowApplication.findUniqueOrThrow({ where: { id: baselineRow.id } })).joeForwardStatus).toBe("sent");
  });
});

// ─── D4 / D6 guards ──────────────────────────────────────────────────────────

describe("D4/D6 guards", () => {
  it("no TextEmAllBatch / TextEmAllFire rows are ever written", async () => {
    // Call-level guard on the SINGLETON the service actually uses. (A global
    // row COUNT would be flaky here: several other zillow test files write
    // TextEmAllBatch rows in parallel workers — M4, 2026-09-18.)
    const touched: string[] = [];
    const client = appPrisma as unknown as Record<string, unknown>;
    const models = ["textEmAllBatch", "textEmAllFire"];
    const originals = models.map((m) => [m, client[m]] as const);
    for (const [m] of originals) {
      Object.defineProperty(client, m, {
        configurable: true,
        get() {
          touched.push(m);
          throw new Error(`D4/D6 violation: the applications lane touched prisma.${m}`);
        },
      });
    }
    try {
      const row = await makeRow();
      const joe = await makeEvent(row.id, EVENT_KIND.joeForward);
      const appl = await makeEvent(row.id, EVENT_KIND.applicantFollowup, { applicantUserId: "ud", phones: [nextPhone()] });
      await runApplicationSends({ eventIds: [joe.id, appl.id] }, depsWith(okSend(95001)));
      await runApplicationSends({ eventIds: [joe.id] }, depsWith(() => ({ status: "failed", detail: "send 500" })));
    } finally {
      for (const [m, value] of originals) {
        Object.defineProperty(client, m, { configurable: true, writable: true, enumerable: true, value });
      }
    }
    expect(touched).toEqual([]);
  });

  it("the module never references the other lanes' tables, senders or caps (static)", async () => {
    const src = await readFile(path.join(__dirname, "../services/zillow-application-forward.ts"), "utf8");
    for (const banned of [
      "textEmAllBatch",
      "textEmAllFire",
      "claimFire",
      "recordFire",
      "fireIndividualTrigger",
      "setGroupViaApi",
      "max_broadcasts_per_day",
      "monthly_fire_cap",
      "relaySendWithGuards",
      "zillowLead.",
    ]) {
      expect(src).not.toContain(banned);
    }
    // It CALLS the broadcast API — it must not re-implement or modify it.
    expect(src).toContain("sendBroadcastViaApi");
    expect(src).toContain("probeRecentBroadcasts");
    expect(src).not.toContain("/proxy/");
  });
});
