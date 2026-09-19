import { NextResponse } from "next/server";
import { requireAdmin, proxyToServer } from "@/lib/zillow-admin";

/**
 * GET: config flags, counts, sweep clock and live Safari tab health for the
 * Zillow Applications lane. Read-only — the tab probes are URL reads, so this
 * is safe to poll while the page is visible.
 */
export async function GET() {
  const forbidden = await requireAdmin();
  if (forbidden) return forbidden;
  try {
    const res = await proxyToServer("/internal/zillow-applications/status", { timeoutMs: 20_000 });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (error) {
    console.error("Zillow applications status proxy error:", error);
    return NextResponse.json({ error: "Could not reach the API server" }, { status: 502 });
  }
}
