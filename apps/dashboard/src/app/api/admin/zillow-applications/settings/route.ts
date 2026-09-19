import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { proxyToServer } from "@/lib/zillow-admin";
import { validateSettings } from "@/lib/zillow-applications";
import { clearConfigCache } from "@tenant-ai/shared";

/**
 * POST — the dashboard's only writer of the `zillow.applications_*` settings.
 *
 *   { enabled?, joeArmed?, applicantArmed?, ccOwner?: boolean,
 *     sweepMin?: number, applicantMessage?: string }
 *
 * The SystemConfig rows themselves are written by the SERVER
 * (`/internal/zillow-applications/settings`), which encrypts them and clears
 * its own 60 s config cache in the same request — so arming or disarming is
 * live before the reply instead of up to a minute later. This route owns the
 * session gate, the validation and the audit row, and clears the dashboard
 * process's cache.
 *
 * POST-only: the current values come from the tab's status load, which reads
 * the server's single source of truth.
 */
export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user || (session.user as any).role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const userId = (session.user as any).id ?? "admin";
  const body = await request.json().catch(() => ({}));
  const { payload, errors } = validateSettings((body ?? {}) as Record<string, unknown>);
  if (errors.length) {
    return NextResponse.json({ error: errors.join("; "), errors }, { status: 400 });
  }

  let res: Response;
  try {
    res = await proxyToServer("/internal/zillow-applications/settings", {
      method: "POST",
      body: { ...payload, updatedBy: userId },
      timeoutMs: 10_000,
    });
  } catch (error) {
    console.error("Zillow applications settings proxy error:", error);
    return NextResponse.json({ error: "Could not reach the API server — nothing was changed" }, { status: 502 });
  }
  const data = (await res.json().catch(() => ({}))) as { before?: Record<string, string | null> };
  if (!res.ok) return NextResponse.json(data, { status: res.status });

  await prisma.auditLog
    .create({
      data: {
        userId,
        action: "zillow_applications_settings",
        resourceType: "system_config",
        resourceId: "zillow.applications_*",
        metadata: { before: data.before ?? null, after: { ...payload } },
      },
    })
    .catch(() => {});

  clearConfigCache(); // dashboard process; the server cleared its own in the same call
  // The server's own `applied` echo is the stringified SystemConfig values;
  // the tab wants the typed payload, so it is spread LAST and wins.
  return NextResponse.json({ ...data, ok: true, applied: payload });
}
