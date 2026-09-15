import { describe, it, expect, beforeAll, afterAll } from "vitest";
import bcrypt from "bcrypt";
import { PrismaClient } from "@prisma/client";
import { handleIncomingSms } from "../handlers/sms-handler.js";
import {
  createOrReuseSurveyInvite,
  handleSurveyIntake,
} from "../handlers/survey-intake.js";

const prisma = new PrismaClient();
const TEST_PREFIX = `test_survey_${Date.now()}`;

function testEmail(name: string) {
  return `${TEST_PREFIX}_${name}@test.com`;
}

let userId: string;
let propertyId: string;
const twilioPhone = `+1312777${Date.now().toString().slice(-4)}`;
const callerPhone = "+13125559099";

beforeAll(async () => {
  await prisma.$connect();

  const user = await prisma.user.create({
    data: {
      email: testEmail("owner"),
      name: "Survey Test Owner",
      passwordHash: await bcrypt.hash("password123", 12),
      role: "client",
      onboarded: true,
    },
  });
  userId = user.id;

  const property = await prisma.property.create({
    data: {
      name: "Survey Test Property",
      address: "500 Survey Ave, Chicago IL 60601",
      userId,
      isActive: true,
      twilioPhone,
      twilioPhoneSid: `PN_survey_${Date.now()}`,
      smsIntakeEnabled: true,
    },
  });
  propertyId = property.id;
});

afterAll(async () => {
  await prisma.surveyInvite.deleteMany({ where: { propertyId } });
  await prisma.smsConversation.deleteMany({ where: { propertyId } });
  await prisma.smsOptOut.deleteMany({ where: { propertyId } });
  await prisma.application.deleteMany({ where: { propertyId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe("survey-intake", () => {
  it("createOrReuseSurveyInvite creates then reuses the same unused invite", async () => {
    const first = await createOrReuseSurveyInvite(propertyId, callerPhone);
    expect(first.token).toBeTruthy();
    expect(first.usedAt).toBeNull();

    const second = await createOrReuseSurveyInvite(propertyId, callerPhone);
    expect(second.id).toBe(first.id); // reused, not a new invite

    const count = await prisma.surveyInvite.count({
      where: { propertyId, phone: callerPhone },
    });
    expect(count).toBe(1);
  });

  it("handleSurveyIntake replies with the survey link and opt-out notice", async () => {
    const phone = "+13125559100";
    const res = await handleSurveyIntake(
      { id: propertyId, userId, name: "Survey Test Property", intakeAutoReply: null },
      phone
    );
    expect(res.shouldRespond).toBe(true);
    expect(res.replies).toHaveLength(1);

    const invite = await prisma.surveyInvite.findFirst({
      where: { propertyId, phone },
    });
    expect(invite).not.toBeNull();
    expect(res.replies[0]).toContain(`/survey/${invite!.token}`);
    expect(res.replies[0].toLowerCase()).toContain("stop");
  });

  it("handleIncomingSms returns the survey link when intake is enabled", async () => {
    const res = await handleIncomingSms(
      "+13125559200",
      twilioPhone,
      "Hi, I'd like to apply"
    );
    expect(res.shouldRespond).toBe(true);
    expect(res.replies[0]).toContain("/survey/");
  });

  it("honors STOP opt-out even with intake enabled", async () => {
    const optOutPhone = "+13125559300";
    const stop = await handleIncomingSms(optOutPhone, twilioPhone, "STOP");
    expect(stop.replies[0].toLowerCase()).toContain("unsubscribed");

    const after = await handleIncomingSms(optOutPhone, twilioPhone, "Hello");
    expect(after.shouldRespond).toBe(false); // silenced — no link sent
  });

  // ── Regression: the 2026-09-03 → 09-08 "no application link" outage ──
  // The partial unique index is `WHERE "usedAt" IS NULL` with no expiry term,
  // so an unused-but-EXPIRED invite still owns the slot. When the reuse lookup
  // additionally required `expiresAt > now` it skipped that row, the create
  // collided (P2002), and the error escaped all the way out of the SMS handler
  // — every returning texter/caller silently got nothing.
  it("renews an expired unused invite instead of colliding on the unique index", async () => {
    const phone = "+13125559401";

    const first = await createOrReuseSurveyInvite(propertyId, phone);
    // Force it into the exact broken state: unused, but lapsed.
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await prisma.surveyInvite.update({ where: { id: first.id }, data: { expiresAt: past } });

    const second = await createOrReuseSurveyInvite(propertyId, phone);

    expect(second.id).toBe(first.id); // renewed in place, not duplicated
    expect(second.token).toBe(first.token); // an already-sent link keeps working
    expect(second.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const rows = await prisma.surveyInvite.findMany({ where: { propertyId, phone } });
    expect(rows).toHaveLength(1);
  });

  it("still sends the application link to a texter whose invite has expired", async () => {
    const phone = "+13125559402";

    const firstReply = await handleIncomingSms(phone, twilioPhone, "Is this available?");
    expect(firstReply.replies[0]).toContain("/survey/");

    await prisma.surveyInvite.updateMany({
      where: { propertyId, phone },
      data: { expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });

    // Before the fix this threw PrismaClientKnownRequestError P2002.
    const laterReply = await handleIncomingSms(phone, twilioPhone, "Is this still available?");
    expect(laterReply.shouldRespond).toBe(true);
    expect(laterReply.replies[0]).toContain("/survey/");
  });
});
