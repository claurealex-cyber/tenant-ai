import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { proxyToServer } from "@/lib/zillow-admin";

/**
 * POST: force a full applications sweep NOW (the segment's manual trigger).
 * The server runs it inside the Zillow cycle mutex, so it queues behind an
 * in-flight poll instead of fighting it. ~20 s against a live Safari tab.
 *
 * Sending is NOT forced: the segment's own armed flags still decide whether
 * anything is texted, so this button is safe with the lane disarmed.
 */
export async function POST() {
  const session = await getServerSession(authOptions);
  if (!session?.user || (session.user as any).role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const userId = (session.user as any).id ?? "admin";
  try {
    const res = await proxyToServer("/internal/zillow-applications/scrape-now", {
      method: "POST",
      body: {},
      timeoutMs: 240_000,
    });
    const data = await res.json().catch(() => ({}));
    await prisma.auditLog
      .create({
        data: {
          userId,
          action: "zillow_applications_scrape_now",
          resourceType: "zillow_application_scrape",
          resourceId: "manual",
          // Counters only — never an applicant field.
          metadata: {
            status: res.status,
            ran: (data as { result?: { ran?: boolean } }).result?.ran ?? null,
            found: (data as { result?: { found?: number } }).result?.found ?? null,
            newApps: (data as { result?: { newApps?: number } }).result?.newApps ?? null,
            error: (data as { result?: { error?: string | null } }).result?.error ?? null,
          },
        },
      })
      .catch(() => {});
    return NextResponse.json(data, { status: res.status });
  } catch (error) {
    console.error("Zillow applications scrape-now proxy error:", error);
    return NextResponse.json(
      { error: "Scrape failed to reach the API server — is it running?" },
      { status: 502 },
    );
  }
}
