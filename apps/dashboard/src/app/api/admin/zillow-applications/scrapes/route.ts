import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, proxyToServer } from "@/lib/zillow-admin";

/** GET: scrape history, newest first (proxied; optional ?limit=). */
export async function GET(request: NextRequest) {
  const forbidden = await requireAdmin();
  if (forbidden) return forbidden;
  const limit = request.nextUrl.searchParams.get("limit");
  const qs = limit ? `?limit=${encodeURIComponent(limit)}` : "";
  try {
    const res = await proxyToServer(`/internal/zillow-applications/scrapes${qs}`, { timeoutMs: 20_000 });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (error) {
    console.error("Zillow applications scrapes proxy error:", error);
    return NextResponse.json({ error: "Could not reach the API server" }, { status: 502 });
  }
}
