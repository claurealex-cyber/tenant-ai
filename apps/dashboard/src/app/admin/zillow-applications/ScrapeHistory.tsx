"use client";

import { shortTime, type ScrapeRow } from "@/lib/zillow-applications";

/**
 * Scrape history. Clicking a row filters the table above to exactly the
 * applications that were FIRST seen in that scrape (`firstScrapeId`), which is
 * the question the owner actually asks: "what did that run find?"
 */
export default function ScrapeHistory({
  scrapes,
  selectedId,
  onSelect,
}: {
  scrapes: ScrapeRow[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white">
      <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
        <h2 className="text-sm font-semibold text-gray-900">Scrape history</h2>
        {selectedId && (
          <button onClick={() => onSelect(null)} className="text-xs text-blue-600 hover:underline">
            clear scrape filter
          </button>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200 text-sm">
          <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
            <tr>
              <th className="px-4 py-2">Started</th>
              <th className="px-4 py-2">Trigger</th>
              <th className="px-4 py-2">Status</th>
              <th className="px-4 py-2">Found</th>
              <th className="px-4 py-2">New</th>
              <th className="px-4 py-2">Co-applicants</th>
              <th className="px-4 py-2">Sent</th>
              <th className="px-4 py-2">Failed</th>
              <th className="px-4 py-2">Error</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {scrapes.map((s) => (
              <tr
                key={s.id}
                onClick={() => onSelect(selectedId === s.id ? null : s.id)}
                className={`cursor-pointer hover:bg-blue-50 ${selectedId === s.id ? "bg-blue-50" : ""}`}
                title="Show the applications that were new in this scrape"
              >
                <td className="whitespace-nowrap px-4 py-2 text-gray-700">{shortTime(s.startedAt)}</td>
                <td className="px-4 py-2 text-gray-600">
                  {s.trigger}
                  {s.baseline && <span className="ml-1 text-xs text-gray-400">(baseline)</span>}
                  {s.partial && <span className="ml-1 text-xs text-amber-600">partial</span>}
                </td>
                <td className="px-4 py-2">
                  <span
                    className={
                      s.status === "done"
                        ? "text-green-700"
                        : s.status === "failed"
                          ? "font-medium text-red-700"
                          : "text-gray-500"
                    }
                  >
                    {s.status}
                  </span>
                </td>
                <td className="px-4 py-2 text-gray-700">{s.found}</td>
                <td className="px-4 py-2 text-gray-700">
                  {s.newApps}
                  {s.applicationsIntroduced !== s.newApps && (
                    <span className="ml-1 text-xs text-gray-400">({s.applicationsIntroduced} stored)</span>
                  )}
                </td>
                <td className="px-4 py-2 text-gray-700">{s.newCoApplicants}</td>
                <td className="px-4 py-2 text-gray-700">{s.sent}</td>
                <td className={`px-4 py-2 ${s.failed ? "font-medium text-red-700" : "text-gray-700"}`}>{s.failed}</td>
                <td className="max-w-[260px] truncate px-4 py-2 text-xs text-red-700" title={s.error ?? ""}>
                  {s.error ?? ""}
                </td>
              </tr>
            ))}
            {scrapes.length === 0 && (
              <tr>
                <td colSpan={9} className="px-4 py-6 text-center text-sm text-gray-500">
                  No scrapes yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
