import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { proxyToServer } from "@/lib/zillow-admin";

/**
 * POST { applicationId, queueOnly? }: forward one application's answers to
 * Mr. Joe — the table's "Send to Joe" / "Send again". This texts a real
 * person, so the UI confirms first and the action is always audited.
 *
 * queueOnly re-queues the event for the next cycle instead of sending inline.
 */
export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user || (session.user as any).role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const userId = (session.user as any).id ?? "admin";
  const body = await request.json().catch(() => ({}));
  const applicationId = typeof body.applicationId === "string" ? body.applicationId.trim() : "";
  if (!applicationId) {
    return NextResponse.json({ error: "applicationId (string) required" }, { status: 400 });
  }
  if (body.queueOnly !== undefined && typeof body.queueOnly !== "boolean") {
    return NextResponse.json({ error: "queueOnly must be a boolean" }, { status: 400 });
  }
  const queueOnly = body.queueOnly === true;

  try {
    const res = await proxyToServer("/internal/zillow-applications/send", {
      method: "POST",
      body: { applicationId, queueOnly },
      timeoutMs: 120_000,
    });
    const data = await res.json().catch(() => ({}));
    await prisma.auditLog
      .create({
        data: {
          userId,
          action: "zillow_application_forward",
          resourceType: "zillow_application",
          resourceId: applicationId,
          // Ids and outcome only — the message body and the applicant's fields
          // are never copied into the audit trail.
          metadata: {
            queueOnly,
            status: res.status,
            ok: (data as { ok?: boolean }).ok ?? null,
            sent: (data as { result?: { sent?: number } }).result?.sent ?? null,
            failed: (data as { result?: { failed?: number } }).result?.failed ?? null,
          },
        },
      })
      .catch(() => {});
    return NextResponse.json(data, { status: res.status });
  } catch (error) {
    console.error("Zillow application send proxy error:", error);
    return NextResponse.json({ error: "Send failed to reach the API server" }, { status: 502 });
  }
}
