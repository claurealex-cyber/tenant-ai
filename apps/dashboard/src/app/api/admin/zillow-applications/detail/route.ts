import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, proxyToServer } from "@/lib/zillow-admin";

/** GET ?id= : one application with every stored field, its applicants' answers and its event history. */
export async function GET(request: NextRequest) {
  const forbidden = await requireAdmin();
  if (forbidden) return forbidden;
  const id = (request.nextUrl.searchParams.get("id") ?? "").trim();
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
  try {
    const res = await proxyToServer(`/internal/zillow-applications/detail?id=${encodeURIComponent(id)}`, { timeoutMs: 20_000 });
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (error) {
    console.error("Zillow applications detail proxy error:", error);
    return NextResponse.json({ error: "Could not reach the API server" }, { status: 502 });
  }
}
