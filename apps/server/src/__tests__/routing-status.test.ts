import { describe, it, expect, vi, beforeEach } from "vitest";
const cfg: Record<string, string | null> = {};
vi.mock("@tenant-ai/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tenant-ai/shared")>();
  return { ...actual, resolveConfig: async (ns: string, k: string) => cfg[`${ns}.${k}`] ?? null };
});
// The Text-Em-All tab probe shells out to osascript. Mock it so these tests
// never touch Safari and stay deterministic; default "ok" = tab present and
// signed in, which is the precondition the pre-existing cases assume.
let teaTab: "ok" | "no_tab" | "needs_login" = "ok";
vi.mock("../services/tea-tab.js", () => ({ teaTabState: async () => teaTab }));
import { resolveRoutingStatus } from "../services/routing-status.js";
beforeEach(() => { for (const k of Object.keys(cfg)) delete cfg[k]; cfg["sms_relay.enabled"] = "true"; teaTab = "ok"; });

describe("resolveRoutingStatus (M1 effective path + caveats)", () => {
  it("defaults: both lanes = iMessage relay", async () => {
    const s = await resolveRoutingStatus();
    expect(s.zillow.effective).toBe("Apple iMessage relay");
    expect(s.individual.effective).toBe("Apple iMessage relay");
  });

  it("zillow api + auto on → direct API, no blocker caveats", async () => {
    cfg["zillow.send_channel"] = "textemall"; cfg["zillow.broadcast_method"] = "api"; cfg["zillow.auto_enabled"] = "true";
    const s = await resolveRoutingStatus();
    expect(s.zillow.effective).toBe("Text-Em-All (direct API)");
    expect(s.zillow.caveats).toEqual([]);
  });

  it("zillow FORM + not armed → Zapier with 'not armed' caveat", async () => {
    cfg["zillow.send_channel"] = "textemall"; cfg["zillow.broadcast_method"] = "form"; cfg["zillow.auto_enabled"] = "true";
    const s = await resolveRoutingStatus();
    expect(s.zillow.effective).toContain("Zapier");
    expect(s.zillow.caveats.join(" ")).toContain("NOT armed");
  });

  it("zillow api does NOT show 'not armed' (arming is form-path only, P3)", async () => {
    cfg["zillow.send_channel"] = "textemall"; cfg["zillow.broadcast_method"] = "api";
    cfg["zillow.auto_enabled"] = "true"; cfg["textemall.trigger_armed"] = "false";
    const s = await resolveRoutingStatus();
    expect(s.zillow.caveats.join(" ")).not.toContain("armed");
  });

  it("zillow auto OFF → idle caveat", async () => {
    cfg["zillow.send_channel"] = "textemall"; cfg["zillow.broadcast_method"] = "api"; cfg["zillow.auto_enabled"] = "false";
    const s = await resolveRoutingStatus();
    expect(s.zillow.caveats.join(" ")).toContain("auto-run is OFF");
  });

  it("individual on+armed+api → direct API with iMessage-fallback caveat (calls & texts)", async () => {
    cfg["sms_relay.individual_channel"] = "textemall"; cfg["textemall.individual_trigger_armed"] = "true";
    cfg["sms_relay.broadcast_method"] = "api";
    const s = await resolveRoutingStatus();
    expect(s.individual.effective).toBe("Text-Em-All (direct API)");
    expect(s.individual.caveats.join(" ")).toContain("guaranteed fallback");
  });

  it("individual on but NOT armed → relay + caveat", async () => {
    cfg["sms_relay.individual_channel"] = "textemall"; cfg["textemall.individual_trigger_armed"] = "false";
    const s = await resolveRoutingStatus();
    expect(s.individual.effective).toBe("Apple iMessage relay");
    expect(s.individual.caveats.join(" ")).toContain("NOT armed");
  });

  it("individual whitelist set → RESTRICTED caveat (P4)", async () => {
    cfg["sms_relay.individual_channel"] = "textemall"; cfg["textemall.individual_trigger_armed"] = "true";
    cfg["sms_relay.broadcast_method"] = "api"; cfg["textemall.individual_test_numbers"] = "+13125550001,+13125550002";
    const s = await resolveRoutingStatus();
    expect(s.individual.caveats.join(" ")).toContain("RESTRICTED to 2");
  });

  it("relay disabled → label is Telnyx SMS, not iMessage (S5)", async () => {
    cfg["sms_relay.enabled"] = "false";
    const s = await resolveRoutingStatus();
    expect(s.zillow.effective).toContain("Telnyx");
    expect(s.individual.effective).toContain("Telnyx");
  });

  it("survey_mode/message mismatch flagged on api (S6)", async () => {
    cfg["zillow.send_channel"] = "textemall"; cfg["zillow.broadcast_method"] = "api"; cfg["zillow.auto_enabled"] = "true";
    cfg["sms_relay.survey_mode"] = "google_form"; cfg["textemall.broadcast_message"] = "Apply here: https://example.com/apply";
    const s = await resolveRoutingStatus();
    expect(s.zillow.caveats.join(" ")).toContain("survey mode");
  });

  // ── The Text-Em-All tab is the shared prerequisite for EVERY Text-Em-All send.
  // Live 2026-09-08: the tab had been gone since 09-03, so `sendBroadcastViaApi`
  // returned "no text-em-all tab open" and the individual relay fell back to the
  // iMessage relay on every caller — while this readout cheerfully said
  // "Text-Em-All (direct API)" with no hint anything was wrong.
  it("individual api + NO tab → says so, loudly, before the fallback note", async () => {
    cfg["sms_relay.individual_channel"] = "textemall";
    cfg["textemall.individual_trigger_armed"] = "true";
    cfg["sms_relay.broadcast_method"] = "api";
    teaTab = "no_tab";
    const s = await resolveRoutingStatus();
    expect(s.teaTab).toBe("no_tab");
    expect(s.individual.caveats[0]).toContain("NO Text-Em-All tab");
    expect(s.individual.caveats[0]).toContain("falls back to the relay");
  });

  it("individual api + SIGNED OUT tab → sign-in caveat", async () => {
    cfg["sms_relay.individual_channel"] = "textemall";
    cfg["textemall.individual_trigger_armed"] = "true";
    cfg["sms_relay.broadcast_method"] = "api";
    teaTab = "needs_login";
    const s = await resolveRoutingStatus();
    expect(s.individual.caveats[0]).toContain("SIGNED OUT");
  });

  it("zillow lane carries the same caveat on BOTH sub-methods", async () => {
    cfg["zillow.send_channel"] = "textemall";
    cfg["zillow.auto_enabled"] = "true";
    teaTab = "no_tab";
    for (const method of ["api", "form"]) {
      cfg["zillow.broadcast_method"] = method;
      const s = await resolveRoutingStatus();
      expect(s.zillow.caveats.join(" ")).toContain("NO Text-Em-All tab");
    }
  });

  it("a healthy tab adds NO caveat (no false alarm on the happy path)", async () => {
    cfg["zillow.send_channel"] = "textemall";
    cfg["zillow.broadcast_method"] = "api";
    cfg["zillow.auto_enabled"] = "true";
    teaTab = "ok";
    const s = await resolveRoutingStatus();
    expect(s.teaTab).toBe("ok");
    expect(s.zillow.caveats).toEqual([]);
  });

  it("the relay lane never mentions the tab — it does not use one", async () => {
    teaTab = "no_tab"; // both lanes default to relay
    const s = await resolveRoutingStatus();
    expect(s.zillow.caveats.join(" ")).not.toContain("Text-Em-All tab");
    expect(s.individual.caveats.join(" ")).not.toContain("Text-Em-All tab");
  });
});
