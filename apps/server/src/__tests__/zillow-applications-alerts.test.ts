import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";

// encrypt()/decrypt() for the real SystemConfig-backed store this file exercises.
process.env.PII_ENCRYPTION_KEY ||= "ab".repeat(32);

import { PrismaClient } from "@prisma/client";
import { initConfigResolver, clearConfigCache, encrypt, configDbKey } from "@tenant-ai/shared";

import {
  ALERT_BROADCAST_NAME,
  ALERT_STATE_KEY,
  ALERT_THRESHOLD,
  advanceLane,
  agoLabel,
  alertReasonLines,
  classifyRun,
  configAlertStore,
  emptyAlertState,
  emptyLaneState,
  formatAlertText,
  formatRecoveryText,
  observeApplicationsRun,
  OWNER_ALERT_FALLBACK_PHONE,
  parseAlertState,
  readAlertState,
  resolveOwnerAlertPhone,
  serializeAlertState,
  type AlertDeps,
  type AlertState,
  type AlertStore,
  type ApplicationsRunFacts,
} from "../services/zillow-applications-alerts.js";
import { runApplicationsSegment, type ApplicationsSegmentDeps } from "../services/zillow-applications-segment.js";

/**
 * M6 gate — failure alerting for the applications lane (the 09-14 lesson).
 *
 * NOTHING here touches Safari: `sendBroadcastViaApi`, `notifyOnMac`, the GUI
 * lock and the Text-Em-All tab probe are all injected. The real
 * SystemConfig-backed store IS exercised, but only under an isolated field key
 * (`applications_alert_state_test_<ts>`), which is deleted in afterAll — the
 * production key is never written. One synthetic `ZillowApplication` row with
 * obvious fake PII is created to prove no applicant field can reach an alert;
 * it is deleted too, and the 97 real baseline rows are never touched.
 */

const prisma = new PrismaClient();
const OWNER = "+17084158984";
const JOE = "+17735621795";
const TEST_KEY = `${ALERT_STATE_KEY}_test_${Date.now()}`;
const TEST_DB_KEY = configDbKey("zillow", TEST_KEY);
const TEST_APP_ID = `test_m6_${Date.now()}`;

// Synthetic applicant PII — if any of this ever reaches an alert, the no-PII
// test fails loudly.
const PII = {
  first: "Zaphodina",
  last: "Quibblesworth",
  phone: "+13125550147",
  email: "zaphodina.quibblesworth@example-fake.test",
};

const NOW = new Date("2026-09-18T14:14:00.000Z"); // 09:14 America/Chicago

beforeAll(async () => {
  await prisma.$connect();
  await prisma.zillowApplication.create({
    data: {
      zillowApplicationId: TEST_APP_ID,
      listingAlias: "test-alias-m6",
      propertyText: "9999 W Nowhere Ave #1, Chicago",
      applicants: [
        { applicantUserId: `${TEST_APP_ID}_u1`, firstName: PII.first, lastName: PII.last, phone: PII.phone, email: PII.email },
      ] as never,
      contactPhone: PII.phone,
      contactEmail: PII.email,
      baseline: false,
    },
  });
});

afterAll(async () => {
  await prisma.zillowApplication.deleteMany({ where: { zillowApplicationId: TEST_APP_ID } });
  await prisma.systemConfig.deleteMany({ where: { key: TEST_DB_KEY } });
  await prisma.$disconnect();
});

// ── Facts fixtures ──────────────────────────────────────────────────────────

const CLEAN_SEND = { sent: 0, failed: 0, stuck: 0, needsLogin: false, threw: false };
const CLEAN_SCRAPE = { attempted: false, failed: false, needsLogin: false };

const facts = (over: Partial<ApplicationsRunFacts> = {}): ApplicationsRunFacts => ({
  scrape: { ...CLEAN_SCRAPE, ...(over.scrape ?? {}) },
  send: { ...CLEAN_SEND, ...(over.send ?? {}) },
});

const scrapeFail = (needsLogin = false) => facts({ scrape: { attempted: true, failed: true, needsLogin } });
const scrapeOk = () => facts({ scrape: { attempted: true, failed: false, needsLogin: false } });
const sendFail = (needsLogin = false) =>
  facts({ send: { ...CLEAN_SEND, failed: needsLogin ? 0 : 1, needsLogin } });
const sendOk = () => facts({ send: { ...CLEAN_SEND, sent: 1 } });
const idleRun = () => facts();

// ── A memory store + a mocked sender ────────────────────────────────────────

function memStore(initial: AlertState = emptyAlertState()) {
  const cell = { raw: serializeAlertState(initial) };
  /** A FRESH store object over the same bytes — a simulated process restart. */
  const open = (): AlertStore => ({
    read: async () => parseAlertState(cell.raw),
    write: async (s) => {
      cell.raw = serializeAlertState(s);
    },
  });
  return { cell, open };
}

function harness(store: AlertStore, over: Partial<AlertDeps> = {}) {
  let nextId = 9000;
  const send = vi.fn(async (opts: { phones: string[]; message: string; name?: string }) => ({
    status: "ok" as const,
    broadcastId: ++nextId,
    recipients: opts.phones.length,
    sentPhones: opts.phones,
  }));
  const notify = vi.fn();
  const teaTab = vi.fn(async () => "no_tab" as const);
  const deps: AlertDeps = {
    store,
    send: send as unknown as AlertDeps["send"],
    notify: notify as unknown as AlertDeps["notify"],
    guiLock: <T,>(_l: string, fn: () => Promise<T>) => fn(),
    ownerPhone: async () => OWNER,
    teaTab: teaTab as unknown as AlertDeps["teaTab"],
    ...over,
  };
  return { deps, send, notify, teaTab };
}

const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe("M6 pure helpers", () => {
  it("classifyRun keeps the two halves independent and knows what `idle` means", () => {
    expect(classifyRun(idleRun())).toEqual({
      scrape: { outcome: "idle", cause: null },
      send: { outcome: "idle", cause: null },
    });
    expect(classifyRun(scrapeFail()).scrape).toEqual({ outcome: "fail", cause: "error" });
    expect(classifyRun(scrapeFail(true)).scrape).toEqual({ outcome: "fail", cause: "needs_login" });
    expect(classifyRun(scrapeOk()).scrape).toEqual({ outcome: "ok", cause: null });
    // A sender-only cycle says NOTHING about the scrape half.
    expect(classifyRun(sendOk()).scrape.outcome).toBe("idle");
    expect(classifyRun(scrapeOk()).send.outcome).toBe("idle");
  });

  it("classifyRun's send rules: needs-login, stuck, all-failed and a throw are failures", () => {
    expect(classifyRun(sendFail(true)).send).toEqual({ outcome: "fail", cause: "needs_login" });
    expect(classifyRun(facts({ send: { ...CLEAN_SEND, failed: 3 } })).send.outcome).toBe("fail");
    expect(classifyRun(facts({ send: { ...CLEAN_SEND, stuck: 2 } })).send.outcome).toBe("fail");
    expect(classifyRun(facts({ send: { ...CLEAN_SEND, threw: true } })).send.outcome).toBe("fail");
    // A PARTIAL success is not a lane failure — the channel demonstrably works.
    expect(classifyRun(facts({ send: { ...CLEAN_SEND, sent: 2, failed: 1 } })).send.outcome).toBe("ok");
    expect(classifyRun(sendOk()).send.outcome).toBe("ok");
  });

  it("advanceLane: 3 strikes → alert; idle changes nothing; ok clears", () => {
    let s = emptyLaneState();
    const fail = { outcome: "fail" as const, cause: "error" as const };
    for (const expected of [1, 2]) {
      const step = advanceLane(s, fail, NOW);
      expect(step.action).toBe("none");
      expect(step.next.streak).toBe(expected);
      s = step.next;
    }
    const third = advanceLane(s, fail, NOW);
    expect(third.action).toBe("alert");
    expect(third.next.streak).toBe(ALERT_THRESHOLD);
    expect(third.next.alertedAt).toBe(NOW.toISOString());
    // `since` stays pinned to the FIRST failure, not the alert.
    expect(third.next.since).toBe(NOW.toISOString());

    const idle = advanceLane(third.next, { outcome: "idle", cause: null }, at(5));
    expect(idle.action).toBe("none");
    expect(idle.next).toBe(third.next);

    const ok = advanceLane(third.next, { outcome: "ok", cause: null }, at(10));
    expect(ok.action).toBe("recover");
    expect(ok.next).toEqual(emptyLaneState());
  });

  it("advanceLane: needs-login alerts on the FIRST failure, and the label sticks", () => {
    const first = advanceLane(emptyLaneState(), { outcome: "fail", cause: "needs_login" }, NOW);
    expect(first.action).toBe("alert");
    expect(first.next.streak).toBe(1);
    // A later plain error does not downgrade the cause.
    const second = advanceLane(first.next, { outcome: "fail", cause: "error" }, at(3));
    expect(second.next.cause).toBe("needs_login");
    expect(second.action).toBe("none");
  });

  it("advanceLane never recovers a lane that was never alerted", () => {
    const two = advanceLane(advanceLane(emptyLaneState(), { outcome: "fail", cause: "error" }, NOW).next, { outcome: "fail", cause: "error" }, at(3));
    expect(two.next.streak).toBe(2);
    const ok = advanceLane(two.next, { outcome: "ok", cause: null }, at(6));
    expect(ok.action).toBe("none");
    expect(ok.next).toEqual(emptyLaneState());
  });

  it("parseAlertState is tolerant: junk, partial and corrupt all degrade to healthy", () => {
    expect(parseAlertState(null)).toEqual(emptyAlertState());
    expect(parseAlertState("")).toEqual(emptyAlertState());
    expect(parseAlertState("{not json")).toEqual(emptyAlertState());
    expect(parseAlertState('{"scrape":{"streak":"7","since":"nope","cause":"weird"}}')).toEqual({
      scrape: { streak: 7, since: null, alertedAt: null, cause: null },
      send: emptyLaneState(),
    });
    const round: AlertState = {
      scrape: { streak: 4, since: NOW.toISOString(), alertedAt: at(6).toISOString(), cause: "needs_login" },
      send: emptyLaneState(),
    };
    expect(parseAlertState(serializeAlertState(round))).toEqual(round);
  });

  it("agoLabel and the banner reason lines read like the owner expects", () => {
    expect(agoLabel(null, NOW)).toBe("recently");
    expect(agoLabel(NOW.toISOString(), NOW)).toBe("just now");
    expect(agoLabel(NOW.toISOString(), at(5))).toBe("5m ago");
    expect(agoLabel(NOW.toISOString(), at(120))).toBe("2h ago");
    expect(agoLabel(NOW.toISOString(), at(60 * 72))).toBe("3d ago");

    expect(alertReasonLines(emptyAlertState(), NOW)).toEqual([]);
    const state: AlertState = {
      scrape: { streak: 7, since: NOW.toISOString(), alertedAt: NOW.toISOString(), cause: "error" },
      send: emptyLaneState(),
    };
    const [line] = alertReasonLines(state, at(120));
    expect(line).toBe("Owner alerted 2h ago — scrape failing for 7 runs (since Sep 18, 9:14 AM)");
  });
});

// ─── Streaks → exactly one alert ────────────────────────────────────────────

describe("M6 streak → one alert per streak", () => {
  it("2 failures send nothing; the 3rd sends exactly ONE alert", async () => {
    const { open } = memStore();
    const { deps, send, notify } = harness(open());

    for (const i of [0, 1]) {
      const r = await observeApplicationsRun(scrapeFail(), { now: at(i * 3) }, deps);
      expect(r.scrape).toEqual({ outcome: "fail", streak: i + 1, action: "none" });
      expect(r.delivered).toEqual([]);
    }
    expect(send).not.toHaveBeenCalled();

    const third = await observeApplicationsRun(scrapeFail(), { now: at(6) }, deps);
    expect(third.scrape.action).toBe("alert");
    expect(send).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(third.delivered).toHaveLength(1);
    expect(third.delivered[0]).toMatchObject({ lane: "scrape", kind: "alert", channel: "textemall" });
    expect(send.mock.calls[0][0]).toMatchObject({ phones: [OWNER], name: ALERT_BROADCAST_NAME });
  });

  it("failures 4 through 50 in the SAME streak send nothing more", async () => {
    const { open } = memStore();
    const { deps, send } = harness(open());
    for (let i = 0; i < 50; i++) await observeApplicationsRun(scrapeFail(), { now: at(i * 3) }, deps);
    expect(send).toHaveBeenCalledTimes(1);
    const state = await open().read();
    expect(state.scrape.streak).toBe(50);
    expect(state.scrape.alertedAt).toBe(at(6).toISOString()); // the 3rd failure
  });

  it("a success after alerting sends exactly ONE recovery note, resets, and the NEXT streak alerts again", async () => {
    const { open } = memStore();
    const { deps, send } = harness(open());
    for (let i = 0; i < 4; i++) await observeApplicationsRun(scrapeFail(), { now: at(i * 3) }, deps);
    expect(send).toHaveBeenCalledTimes(1);

    const recovered = await observeApplicationsRun(scrapeOk(), { now: at(20) }, deps);
    expect(recovered.scrape).toEqual({ outcome: "ok", streak: 0, action: "recover" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(recovered.delivered[0]).toMatchObject({ lane: "scrape", kind: "recovery" });
    expect(recovered.delivered[0].text).toContain("RECOVERED");
    expect(await open().read()).toEqual(emptyAlertState());

    // A second success is silent — one note per streak, not one per success.
    await observeApplicationsRun(scrapeOk(), { now: at(23) }, deps);
    expect(send).toHaveBeenCalledTimes(2);

    // A brand new streak gets its own alert.
    for (let i = 0; i < 3; i++) await observeApplicationsRun(scrapeFail(), { now: at(30 + i * 3) }, deps);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0].message).toContain("failed 3 runs in a row");
  });

  it("needs-login on the ZILLOW tab alerts immediately, then never again in that streak", async () => {
    const { open } = memStore();
    const { deps, send } = harness(open());
    const first = await observeApplicationsRun(scrapeFail(true), { now: NOW }, deps);
    expect(first.scrape).toEqual({ outcome: "fail", streak: 1, action: "alert" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].message).toContain("Zillow Rental Manager tab in Safari is signed out");
    for (let i = 1; i < 10; i++) await observeApplicationsRun(scrapeFail(true), { now: at(i * 3) }, deps);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("needs-login on the TEXT-EM-ALL tab alerts immediately — the 09-14 root cause", async () => {
    const { open } = memStore();
    const { deps, send } = harness(open());
    const first = await observeApplicationsRun(sendFail(true), { now: NOW }, deps);
    expect(first.send).toEqual({ outcome: "fail", streak: 1, action: "alert" });
    expect(first.scrape.action).toBe("none");
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0][0].message as string;
    expect(text).toContain("Text-Em-All is signed out in Safari");
    expect(text).toContain("open the Text-Em-All tab in Safari and sign in");
  });

  it("the scrape and send streaks are fully independent", async () => {
    const { open } = memStore();
    const { deps, send } = harness(open());
    // Scrape fails three times while sends are fine every time.
    for (let i = 0; i < 3; i++) {
      await observeApplicationsRun(
        facts({ scrape: { attempted: true, failed: true, needsLogin: false }, send: { ...CLEAN_SEND, sent: 2 } }),
        { now: at(i * 3) },
        deps,
      );
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].message).toContain("Zillow application scraping");
    let state = await open().read();
    expect(state.scrape.streak).toBe(3);
    expect(state.send).toEqual(emptyLaneState());

    // Now the SEND half starts failing while the scrape recovers: one recovery
    // for scrape, then its own alert for send.
    for (let i = 0; i < 3; i++) {
      await observeApplicationsRun(
        facts({ scrape: { attempted: true, failed: false, needsLogin: false }, send: { ...CLEAN_SEND, failed: 2 } }),
        { now: at(20 + i * 3) },
        deps,
      );
    }
    state = await open().read();
    expect(state.scrape).toEqual(emptyLaneState());
    expect(state.send.streak).toBe(3);
    const kinds = send.mock.calls.map((c) => c[0].message as string);
    expect(kinds).toHaveLength(3);
    expect(kinds[1]).toContain("RECOVERED");
    expect(kinds[2]).toContain("application texts have failed to send 3 runs in a row");
  });

  it("an idle send lane that already alerted about a signed-out tab recovers off the tab probe", async () => {
    const { open } = memStore();
    const { deps, send, teaTab } = harness(open());
    await observeApplicationsRun(sendFail(true), { now: NOW }, deps);
    expect(send).toHaveBeenCalledTimes(1);

    // Idle cycle, tab still dead → nothing changes, nothing sent.
    await observeApplicationsRun(idleRun(), { now: at(3) }, deps);
    expect(teaTab).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await open().read()).send.alertedAt).toBeTruthy();

    // Tab is back and there is still nothing to send → exactly one recovery.
    teaTab.mockResolvedValue("ok" as never);
    const rec = await observeApplicationsRun(idleRun(), { now: at(6) }, deps);
    expect(rec.send.action).toBe("recover");
    expect(send).toHaveBeenCalledTimes(2);
    expect((await open().read()).send).toEqual(emptyLaneState());
  });
});

// ─── Persistence across a restart ───────────────────────────────────────────

describe("M6 persistence", () => {
  beforeEach(async () => {
    await prisma.systemConfig.deleteMany({ where: { key: TEST_DB_KEY } });
  });

  it("streaks survive a process restart — two failures, restart, third failure alerts ONCE", async () => {
    // "Process 1": two failures, no alert.
    const a = harness(configAlertStore(TEST_KEY));
    await observeApplicationsRun(scrapeFail(), { now: NOW }, a.deps);
    await observeApplicationsRun(scrapeFail(), { now: at(3) }, a.deps);
    expect(a.send).not.toHaveBeenCalled();

    // "Process 2": a brand-new store instance over the same SystemConfig row.
    const b = harness(configAlertStore(TEST_KEY));
    const third = await observeApplicationsRun(scrapeFail(), { now: at(6) }, b.deps);
    expect(third.scrape).toEqual({ outcome: "fail", streak: 3, action: "alert" });
    expect(b.send).toHaveBeenCalledTimes(1);

    // "Process 3": the streak is remembered as ALREADY alerted — no spam.
    const c = harness(configAlertStore(TEST_KEY));
    await observeApplicationsRun(scrapeFail(), { now: at(9) }, c.deps);
    expect(c.send).not.toHaveBeenCalled();
    const persisted = await configAlertStore(TEST_KEY).read();
    expect(persisted.scrape.streak).toBe(4);
    expect(persisted.scrape.alertedAt).toBe(at(6).toISOString());
  });

  it("the row is encrypted at rest and readAlertState never throws on a corrupt one", async () => {
    await configAlertStore(TEST_KEY).write({
      scrape: { streak: 2, since: NOW.toISOString(), alertedAt: null, cause: "error" },
      send: emptyLaneState(),
    });
    const row = await prisma.systemConfig.findUnique({ where: { key: TEST_DB_KEY } });
    expect(row?.value.startsWith("v1:")).toBe(true);
    expect(row?.value).not.toContain("streak");
    expect(row?.updatedBy).toBe("zillow-applications-alerts");

    await prisma.systemConfig.update({ where: { key: TEST_DB_KEY }, data: { value: "not-encrypted-garbage" } });
    await expect(readAlertState(configAlertStore(TEST_KEY))).resolves.toEqual(emptyAlertState());
    await expect(readAlertState({ read: async () => { throw new Error("db down"); }, write: async () => undefined })).resolves.toEqual(emptyAlertState());
  });
});

// ─── Recipient + PII ────────────────────────────────────────────────────────

describe("M6 recipient and PII", () => {
  it("the local owner fallback is pinned to the forward module's copy", async () => {
    const { DEFAULT_OWNER_CHECK_PHONE } = await import("../services/zillow-application-forward.js");
    expect(OWNER_ALERT_FALLBACK_PHONE).toBe(DEFAULT_OWNER_CHECK_PHONE);
    expect(OWNER_ALERT_FALLBACK_PHONE).toBe(OWNER);
    expect(OWNER_ALERT_FALLBACK_PHONE).not.toBe(JOE);
  });

  it("resolves the OWNER check number, never sms_relay.forward_to (Joe)", async () => {
    const cfg: Record<string, string> = {
      "textemall.always_include_phone": OWNER,
      "sms_relay.forward_to": JOE,
    };
    initConfigResolver({ get: async (key: string) => (cfg[key] ? encrypt(cfg[key]) : null) });
    clearConfigCache();
    await expect(resolveOwnerAlertPhone()).resolves.toBe(OWNER);

    // A garbage owner number falls back to the hard-coded owner, never to Joe.
    cfg["textemall.always_include_phone"] = "not-a-number";
    clearConfigCache();
    await expect(resolveOwnerAlertPhone()).resolves.toBe(OWNER);
    clearConfigCache();
  });

  it("no applicant PII can reach an alert or a recovery note", async () => {
    // The row exists in the DB (created in beforeAll) with all four fields.
    const row = await prisma.zillowApplication.findUnique({ where: { zillowApplicationId: TEST_APP_ID } });
    expect(row?.contactPhone).toBe(PII.phone);

    const { open } = memStore();
    const { deps, send } = harness(open());
    for (let i = 0; i < 3; i++) await observeApplicationsRun(sendFail(), { now: at(i * 3) }, deps);
    await observeApplicationsRun(sendOk(), { now: at(20) }, deps);
    for (let i = 0; i < 3; i++) await observeApplicationsRun(scrapeFail(), { now: at(30 + i * 3) }, deps);
    await observeApplicationsRun(scrapeOk(), { now: at(50) }, deps);

    const texts = send.mock.calls.map((c) => c[0].message as string);
    expect(texts).toHaveLength(4); // send alert + send recovery + scrape alert + scrape recovery
    const needles = [PII.first, PII.last, PII.phone, PII.email, "3125550147", TEST_APP_ID, "9999 W Nowhere"];
    for (const text of texts) {
      for (const needle of needles) expect(text).not.toContain(needle);
      expect(text.length).toBeLessThanOrEqual(1600);
      // Every recipient of a broadcast is the owner alone.
      expect(text).toMatch(/^Ghem Applications/);
    }
    for (const call of send.mock.calls) expect(call[0].phones).toEqual([OWNER]);
  });

  it("the wording says what is broken, for how long, since when, and what to do", () => {
    const state = { streak: 7, since: NOW.toISOString(), alertedAt: NOW.toISOString(), cause: "error" as const };
    const alert = formatAlertText("scrape", state);
    expect(alert).toContain("failed 7 runs in a row");
    expect(alert).toContain("since Sep 18, 9:14 AM");
    expect(alert).toContain("open the Zillow Rental Manager tab in Safari");
    const rec = formatRecoveryText("send", { ...state, cause: "needs_login" }, at(90));
    expect(rec).toContain("RECOVERED");
    expect(rec).toContain("had failed 7 runs since Sep 18, 9:14 AM");
  });
});

// ─── Delivery failure + never throwing ──────────────────────────────────────

describe("M6 delivery is never allowed to hurt anything", () => {
  it("TEA down (needs_login) → notifyOnMac fallback, still exactly one alert, no throw", async () => {
    const { open } = memStore();
    const { deps, notify } = harness(open(), {
      send: vi.fn(async () => ({ status: "needs_login" as const })) as unknown as AlertDeps["send"],
    });
    const r = await observeApplicationsRun(sendFail(true), { now: NOW }, deps);
    expect(r.send.action).toBe("alert");
    expect(r.error).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toBe("Tenant AI Applications");
    expect(r.delivered[0]).toMatchObject({ channel: "mac", detail: "text-em-all needs login" });

    // The alert is still recorded, so the dead channel cannot cause spam.
    expect((await open().read()).send.alertedAt).toBe(NOW.toISOString());
    const again = await observeApplicationsRun(sendFail(true), { now: at(3) }, deps);
    expect(again.delivered).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("a sender that REJECTS falls back to the desktop banner instead of throwing", async () => {
    const { open } = memStore();
    const { deps, notify } = harness(open(), {
      send: vi.fn(async () => {
        throw new Error("osascript exploded");
      }) as unknown as AlertDeps["send"],
    });
    const r = await observeApplicationsRun(scrapeFail(true), { now: NOW }, deps);
    expect(r.error).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(r.delivered[0]).toMatchObject({ channel: "mac" });
    expect(r.delivered[0].detail).toContain("osascript exploded");
  });

  it("no owner phone, and even a notifier that throws, still cannot throw out", async () => {
    const { open } = memStore();
    const { deps } = harness(open(), {
      ownerPhone: async () => null,
      notify: vi.fn(() => {
        throw new Error("no gui session");
      }) as unknown as AlertDeps["notify"],
    });
    const r = await observeApplicationsRun(scrapeFail(true), { now: NOW }, deps);
    expect(r.scrape.action).toBe("alert");
    expect(r.delivered[0]).toMatchObject({ channel: "none", detail: "no owner phone configured" });
    expect(r.error).toBeNull();
  });

  it("a store that throws is reported, never raised", async () => {
    const r = await observeApplicationsRun(scrapeFail(true), { now: NOW }, {
      store: { read: async () => { throw new Error("db down"); }, write: async () => undefined },
    });
    expect(r.error).toBe("db down");
    expect(r.delivered).toEqual([]);
  });
});

// ─── Segment-level: M4 isolation still holds ────────────────────────────────

describe("M6 inside the M4 segment", () => {
  const segmentDeps = (over: Record<string, unknown> = {}): ApplicationsSegmentDeps =>
    ({
      config: vi.fn(async (k: string) => (k === "applications_enabled" ? "true" : null)),
      extract: vi.fn(async () => ({
        listings: [], applications: [], partial: false, listingErrors: [], missingApplicationIds: [],
        summariesFetched: 0, summariesFailed: 0, rawJsonPath: "",
      })),
      ingest: vi.fn(async () => ({
        scrapeId: "s1", newApps: 0, newCoApplicants: 0, statusChanges: 0, eventsCreated: 0, found: 0,
        baseline: false, baselineStamped: false,
        contacts: { leadLinked: 0, nameMatched: 0, eventsUpgraded: 0, eventsExpired: 0 },
      })),
      recordFailure: vi.fn(async () => "sf"),
      needsStatus: vi.fn(async () => []),
      knownPairs: vi.fn(async () => []),
      send: vi.fn(async () => ({
        claimed: 0, sent: 0, failed: 0, skipped: 0, ambiguous: 0, retried: 0, resolved: 0, stuck: 0,
        broadcasts: 0, needsLogin: false,
      })),
      lastSweepAt: vi.fn(async () => null),
      storedApplicationIds: vi.fn(async () => new Set<string>()),
      ...over,
    }) as unknown as ApplicationsSegmentDeps;

  it("the segment hands the alerter this run's facts and echoes the outcome", async () => {
    const observeRun = vi.fn(async (..._a: unknown[]) => ({
      scrape: { outcome: "ok" as const, streak: 0, action: "none" as const },
      send: { outcome: "idle" as const, streak: 0, action: "none" as const },
      delivered: [],
      error: null,
    }));
    const res = await runApplicationsSegment({ now: NOW }, segmentDeps({ observeRun }));
    expect(res.ran).toBe(true);
    expect(res.error).toBeNull();
    expect(observeRun).toHaveBeenCalledTimes(1);
    expect(observeRun.mock.calls[0][0]).toEqual({
      scrape: { attempted: true, failed: false, needsLogin: false },
      send: { sent: 0, failed: 0, stuck: 0, needsLogin: false, threw: false },
    });
    expect(res.alert?.scrape.outcome).toBe("ok");
  });

  it("a failing scrape+send cycle is reported to the alerter exactly as it happened", async () => {
    const observeRun = vi.fn(async (..._a: unknown[]) => ({
      scrape: { outcome: "fail" as const, streak: 3, action: "alert" as const },
      send: { outcome: "fail" as const, streak: 1, action: "alert" as const },
      delivered: [],
      error: null,
    }));
    const res = await runApplicationsSegment(
      { now: NOW },
      segmentDeps({
        extract: vi.fn(async () => {
          throw new Error("needs-login: rental manager");
        }),
        send: vi.fn(async () => ({
          claimed: 1, sent: 0, failed: 1, skipped: 0, ambiguous: 0, retried: 1, resolved: 0, stuck: 0,
          broadcasts: 1, needsLogin: true,
        })),
        observeRun,
      }),
    );
    expect(observeRun.mock.calls[0][0]).toEqual({
      scrape: { attempted: true, failed: true, needsLogin: true },
      send: { sent: 0, failed: 1, stuck: 0, needsLogin: true, threw: false },
    });
    expect(res.needsLogin).toBe(true);
    expect(res.alert?.send.action).toBe("alert");
  });

  it("a sender-only cycle reports the scrape half as NOT attempted (streaks must not reset)", async () => {
    const observeRun = vi.fn(async (..._a: unknown[]) => ({
      scrape: { outcome: "idle" as const, streak: 0, action: "none" as const },
      send: { outcome: "ok" as const, streak: 0, action: "none" as const },
      delivered: [],
      error: null,
    }));
    await runApplicationsSegment(
      { now: NOW, lastSweepAt: NOW, rawLeads: null },
      segmentDeps({
        observeRun,
        send: vi.fn(async () => ({
          claimed: 1, sent: 1, failed: 0, skipped: 0, ambiguous: 0, retried: 0, resolved: 0, stuck: 0,
          broadcasts: 1, needsLogin: false,
        })),
      }),
    );
    expect(observeRun.mock.calls[0][0]).toMatchObject({ scrape: { attempted: false }, send: { sent: 1 } });
  });

  it("alerting that THROWS cannot break the cycle — the segment still returns its result", async () => {
    const observeRun = vi.fn(async (..._a: unknown[]) => {
      throw new Error("alerting exploded");
    });
    const res = await runApplicationsSegment({ now: NOW }, segmentDeps({ observeRun }));
    expect(res.ran).toBe(true);
    expect(res.trigger).toBe("sweep");
    expect(res.error).toContain("alerts: alerting exploded");
    expect(res.alert).toBeUndefined();
  });

  it("an alerter that reports its own error surfaces it without losing the run", async () => {
    const observeRun = vi.fn(async (..._a: unknown[]) => ({
      scrape: { outcome: "ok" as const, streak: 0, action: "none" as const },
      send: { outcome: "idle" as const, streak: 0, action: "none" as const },
      delivered: [],
      error: "db down",
    }));
    const res = await runApplicationsSegment({ now: NOW }, segmentDeps({ observeRun }));
    expect(res.error).toBe("alerts: db down");
    expect(res.alert?.error).toBe("db down");
  });

  it("the DISABLED lane never even asks the alerter (gate 0 is still first)", async () => {
    const observeRun = vi.fn();
    const config = vi.fn(async () => null);
    const res = await runApplicationsSegment({ now: NOW }, { config, observeRun } as unknown as ApplicationsSegmentDeps);
    expect(res.ran).toBe(false);
    expect(observeRun).not.toHaveBeenCalled();
    expect(config).toHaveBeenCalledTimes(1);
  });
});
