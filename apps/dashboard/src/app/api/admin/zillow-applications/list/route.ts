import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, proxyToServer } from "@/lib/zillow-admin";

/** Query params forwarded verbatim; anything else is dropped. */
const ALLOWED = ["page", "pageSize", "listingAlias", "status", "scrapeId", "q"] as const;

/** GET: paginated applications with filters (proxied). */
export async function GET(request: NextRequest) {
  const forbidden = await requireAdmin();
  if (forbidden) return forbidden;
  const params = new URLSearchParams();
  for (const key of ALLOWED) {
    const value = request.nextUrl.searchParams.get(key);
    if (value !== null && value !== "") params.set(key, value);
  }
  const qs = params.toString();
  try {
    const res = await proxyToServer(`/internal/zillow-applications/list${qs ? `?${qs}` : ""}`, { timeoutMs: 20_000 });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (error) {
    console.error("Zillow applications list proxy error:", error);
    return NextResponse.json({ error: "Could not reach the API server" }, { status: 502 });
  }
}
