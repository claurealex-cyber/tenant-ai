import { resolveConfig } from "@tenant-ai/shared";
import { prisma } from "../lib/prisma.js";
import { withGuiLock } from "../lib/gui-lock.js";
import { resolveSurveyLink, buildIntakeReply } from "../handlers/survey-intake.js";
import { relaySendWithGuards } from "./relay-guards.js";
import { rewriteForRelay } from "../routes/telnyx-sms.js";
import { setGroupViaApi, groupIdFromUrl } from "./textemall-api.js";
import { sendBroadcastViaApi } from "./textemall-broadcast-api.js";
import { fireIndividualTrigger } from "./individual-trigger.js";
import { claimFire, recordFire } from "./fire-ledger.js";
import { resolveBroadcastMethod } from "./delivery-method.js";

const E164 = /^\+1\d{10}$/;

export interface IndividualRelayJobData {
  propertyId: string;
  callerPhone: string;
  source: string;
}
export type IndividualRelayOutcome =
  | { via: "textemall"; status: number }
  | { via: "relay-fallback"; reason: string }
  | { via: "skipped"; reason: string };

/**
 * Pre-check used at WIRING time to decide enqueue-vs-relay (R1 truth table, cheap
 * half): the individual Text-Em-All path is attempted only when the channel is on,
 * the trigger is ARMED, and (if a test-whitelist is set) the number is on it.
 * Every other case → deliver via relay directly (no enqueue).
 */
export interface IndividualChannelState {
  on: boolean;        // sms_relay.individual_channel === "textemall"
  armed: boolean;     // textemall.individual_trigger_armed === "true"
  whitelist: string[]; // textemall.individual_test_numbers (empty = all callers)
}

/** Channel-level individual state — the SINGLE source both the eligibility gate
 *  and the routing-status readout read (M1/P2), so they cannot drift. */
export async function individualChannelState(): Promise<IndividualChannelState> {
  const on = (await resolveConfig("sms_relay", "individual_channel")) === "textemall";
  const armed = (await resolveConfig("textemall", "individual_trigger_armed")) === "true";
  const wl = (await resolveConfig("textemall", "individual_test_numbers"))?.trim();
  const whitelist = wl ? wl.split(",").map((x) => x.trim()).filter(Boolean) : [];
  return { on, armed, whitelist };
}

export async function individualTextEmAllEligible(phone: string): Promise<boolean> {
  const st = await individualChannelState();
  if (!st.on || !st.armed) return false;
  if (st.whitelist.length && !st.whitelist.includes(phone)) return false;
  return true;
}

/** True if this phone already got an individual Text-Em-All fire within the cooldown. */
async function firedRecently(phone: string, now: Date): Promise<boolean> {
  const mins = parseInt((await resolveConfig("textemall", "individual_cooldown_min")) || "60", 10);
  const since = new Date(now.getTime() - mins * 60_000);
  const row = await prisma.textEmAllFire.findFirst({
    where: { path: "individual", ref: phone, createdAt: { gte: since } },
    select: { id: true },
  });
  return !!row;
}

/**
 * The job body (M2). GUI-locked Iris sets the individual group to exactly this
 * number, then fires the trigger — and on ANY non-fire outcome (opted-out aside)
 * falls back to the RELAY so the caller always gets exactly one link (R1). Never
 * throws; returns the outcome. `deps` injectable for tests.
 */
export async function runIndividualRelay(
  data: IndividualRelayJobData,
  deps: {
    now?: Date;
    setGroup?: typeof setGroupViaApi;
    fire?: typeof fireIndividualTrigger;
    relay?: typeof relaySendWithGuards;
  } = {},
): Promise<IndividualRelayOutcome> {
  const now = deps.now ?? new Date();
  const setGroup = deps.setGroup ?? setGroupViaApi;
  const fire = deps.fire ?? fireIndividualTrigger;
  const relay = deps.relay ?? relaySendWithGuards;
  const phone = data.callerPhone;

  const property = await prisma.property.findUnique({
    where: { id: data.propertyId },
    select: { id: true, userId: true, name: true, twilioPhone: true },
  });
  if (!property) return { via: "skipped", reason: "property not found" };
  if (!E164.test(phone)) return { via: "skipped", reason: "no textable phone" };

  // Respect STOP on BOTH channels — never deliver a marketing link to an opt-out.
  if (await prisma.smsOptOut.findFirst({ where: { phone } })) return { via: "skipped", reason: "opted out" };
  // Business dedupe (F6/D): one individual delivery per phone per cooldown window.
  if (await firedRecently(phone, now)) return { via: "skipped", reason: "cooldown" };

  const group = (await resolveConfig("textemall", "individual_group")) ?? "2. leads 08-28-2026";
  const groupUrl = (await resolveConfig("textemall", "individual_group_url")) ?? undefined;
  const groupId = groupIdFromUrl(groupUrl);
  const { url, invite } = await resolveSurveyLink(property, phone);
  const text = buildIntakeReply({ name: property.name, intakeAutoReply: null }, url);
  const relayText = rewriteForRelay(text, property.name, property.twilioPhone ?? property.name);
  const doRelay = async (reason: string): Promise<IndividualRelayOutcome> => {
    await relay(phone, relayText, { kind: "caller", inviteId: invite.id });
    return { via: "relay-fallback", reason };
  };

  // Always include the owner's check number (owner: text me every time it texts an
  // individual) so the owner gets a copy of every caller's link as a live delivery check.
  const ownerCheck = ((await resolveConfig("textemall", "always_include_phone")) ?? "+17084158984").trim();
  const digits = (s: string) => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  const phones = ownerCheck && digits(ownerCheck) !== digits(phone) ? [phone, ownerCheck] : [phone];

  // broadcast_method="api": send the broadcast DIRECTLY to [caller, owner] by phone
  // (no group edit → no 422 existing-contact bug, no Zapier). Records the fire for
  // the cooldown. "form" (default) → the group-edit + individual Google-Form trigger.
  if ((await resolveBroadcastMethod("individual")) === "api") {
    const message = (await resolveConfig("textemall", "broadcast_message")) ??
      "Hello, thank you for reaching out to Ghem Properties. Please fill out our application and we will get back to you shortly.";
    // Per-lane broadcast name (rev.5 U5): keeps individual broadcasts
    // distinguishable from zillow-lane ones in TEA and in ambiguity resolution.
    const indName = (await resolveConfig("textemall", "individual_broadcast_name")) || "Individual Messaged";
    const bc = await withGuiLock("individual-relay", () => sendBroadcastViaApi({ phones, message, name: indName }));
    if (bc.status !== "ok") return doRelay(`broadcast ${bc.status}`);
    // Verify the CALLER's number actually made it into the broadcast — if only the
    // owner-check got added, the caller didn't get the link, so relay-fallback.
    const callerDigits = phone.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
    const sent = new Set(bc.sentPhones.map((p) => p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "")));
    if (!sent.has(callerDigits)) return doRelay("caller not in broadcast");
    await recordFire("individual", { ref: phone, now }).catch(() => {}); // cooldown only; no Zapier cap on the API path
    return { via: "textemall", status: 200 };
  }

  // Attempt Text-Em-All (form path): GUI-locked group edit → verify → cap → fire.
  if (!groupId) return doRelay("no individual_group_url configured");
  const edit = await withGuiLock("individual-relay", () => setGroup({ groupId, phones }));
  if (edit.status !== "ok") return doRelay(`group-set ${edit.status}`);

  const claim = await claimFire("individual", { ref: phone, now });
  if (!claim.allowed) return doRelay(`monthly cap ${claim.count}/${claim.cap}`);

  const res = await fire({ phone, dryRun: false });
  if (!res.fired) {
    // Armed-check flipped since enqueue, etc. — fall back so the link still lands.
    return doRelay(`trigger not fired (${(res as { reason?: string }).reason})`);
  }

  // Fired: settle briefly (F1 floor; instant Zap consumes the response) before the
  // queue lets the next caller re-point the group. Bounded + concurrency=1.
  const settleSec = parseInt((await resolveConfig("textemall", "individual_settle_sec")) || "30", 10);
  if (settleSec > 0) await new Promise((r) => setTimeout(r, settleSec * 1000));
  return { via: "textemall", status: res.status };
}

/**
 * Text-path helper (M4/F4): if the individual Text-Em-All path is eligible for
 * this number, enqueue the link delivery and return an EMPTY reply. Returns null
 * when not eligible, so the caller builds its normal link reply unchanged.
 *
 * Why empty and not an acknowledgement: this used to answer "…We're texting you
 * the application link now." That line was delivered by the Messages.app relay —
 * i.e. it arrived at the prospect FROM THE OWNER'S PERSONAL NUMBER — while the
 * link itself went out over Text-Em-All moments later. So every first contact
 * produced one text from the owner's phone plus the real link from Text-Em-All
 * (observed live 2026-09-08: relay `ai` at 20:48:34, TextEmAllFire at 20:48:36).
 * Owner decision: drop the acknowledgement. The prospect now gets exactly one
 * message — the Text-Em-All link — and nothing from the owner's number.
 *
 * `shouldRespond: false` is what suppresses the send: the delivery seam in
 * processTelnyxInbound returns early on `!shouldRespond || !replies.length`, so
 * no relay message is built at all. Returning `{ replies: [] }` with
 * shouldRespond TRUE would be equivalent today but relies on the seam's second
 * condition — this states the intent directly.
 *
 * The relay remains the fallback for the LINK itself: if the Text-Em-All send
 * fails, the individual-relay job's doRelay() still delivers it, so a prospect
 * can never end up with no link at all.
 */
export async function maybeIndividualLinkReply(
  property: { id: string; name: string },
  callerPhone: string,
  _greeting: string | null,
): Promise<{ replies: string[]; shouldRespond: false } | null> {
  const E164local = /^\+1\d{10}$/;
  if (!E164local.test(callerPhone)) return null;
  if (!(await individualTextEmAllEligible(callerPhone))) return null;
  const { addJob } = await import("../jobs/scheduler.js");
  const minute = Math.floor(Date.now() / 60_000);
  await addJob(
    "individual-relay",
    { propertyId: property.id, callerPhone, source: "text" },
    { jobId: `ind:${callerPhone}:${minute}` },
  );
  return { replies: [], shouldRespond: false };
}

/**
 * Q&A-path helper (Option B): if the individual Text-Em-All path is eligible for
 * this number, enqueue the link delivery and return true (the caller then OMITS
 * the link from its relay reply). Returns false when not eligible → caller keeps
 * its normal behavior. Same eligibility + E164 + jobId-dedupe as the first-contact
 * wiring; the job itself handles cooldown, cap, opt-out, and relay-fallback.
 */
export async function enqueueIndividualIfEligible(
  propertyId: string,
  callerPhone: string,
  source: string,
): Promise<boolean> {
  const E164 = /^\+1\d{10}$/;
  if (!E164.test(callerPhone)) return false;
  if (!(await individualTextEmAllEligible(callerPhone))) return false;
  const { addJob } = await import("../jobs/scheduler.js");
  const minute = Math.floor(Date.now() / 60_000);
  await addJob(
    "individual-relay",
    { propertyId, callerPhone, source },
    { jobId: `ind:${callerPhone}:${minute}` },
  );
  return true;
}
