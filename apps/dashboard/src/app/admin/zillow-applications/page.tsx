"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import DashboardShell from "@/components/layout/DashboardShell";
import ControlsPanel from "./ControlsPanel";
import ScrapeHistory from "./ScrapeHistory";
import ApplicationDetailPanel from "./ApplicationDetail";
import {
  APPLICANT_TEXT_LABELS,
  BADGE_FILTERS,
  BADGE_STYLES,
  badgeLabel,
  scrapeSummary,
  shortTime,
  type ApplicationBadge,
  type ApplicationListRow,
  type ApplicationsStatus,
  type ScrapeRow,
  type SettingsPayload,
} from "@/lib/zillow-applications";

/**
 * "Zillow Applications" (plan M5) — the owner-facing view of the applications
 * lane: what was scraped, who applied, what was texted to Mr. Joe, and the
 * switches that control all of it.
 *
 * Purely additive (owner decision D6): this page reads the lane's own tables
 * and config keys and touches nothing the leads lanes use.
 */

const PAGE_SIZE = 25;

export default function ZillowApplicationsPage() {
  const [status, setStatus] = useState<ApplicationsStatus | null>(null);
  const [rows, setRows] = useState<ApplicationListRow[]>([]);
  const [scrapes, setScrapes] = useState<ScrapeRow[]>([]);
  const [total, setTotal] = useState(0);
  const [pageCount, setPageCount] = useState(1);
  const [page, setPage] = useState(1);
  const [badgeFilter, setBadgeFilter] = useState<"" | ApplicationBadge>("");
  const [listingFilter, setListingFilter] = useState("");
  const [scrapeFilter, setScrapeFilter] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [scraping, setScraping] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [confirmSend, setConfirmSend] = useState<ApplicationListRow | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/zillow-applications/status", { cache: "no-store" });
      if (res.ok) setStatus(await res.json());
    } catch {
      /* the banner below already reports a dead server on the list load */
    }
  }, []);

  const loadScrapes = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/zillow-applications/scrapes?limit=25", { cache: "no-store" });
      if (res.ok) setScrapes((await res.json()).scrapes ?? []);
    } catch {
      /* non-fatal */
    }
  }, []);

  const loadList = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (badgeFilter) params.set("status", badgeFilter);
    if (listingFilter) params.set("listingAlias", listingFilter);
    if (scrapeFilter) params.set("scrapeId", scrapeFilter);
    if (search.trim()) params.set("q", search.trim());
    try {
      const res = await fetch(`/api/admin/zillow-applications/list?${params.toString()}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner({ kind: "err", text: data.error || "Could not load applications." });
        return;
      }
      setRows(data.applications ?? []);
      setTotal(data.total ?? 0);
      setPageCount(data.pageCount ?? 1);
      setLastRefreshed(new Date());
    } catch {
      setBanner({ kind: "err", text: "Could not reach the API server." });
    } finally {
      setLoading(false);
    }
  }, [page, badgeFilter, listingFilter, scrapeFilter, search]);

  const loadAll = useCallback(async () => {
    await Promise.all([loadStatus(), loadList(), loadScrapes()]);
  }, [loadStatus, loadList, loadScrapes]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    loadStatus();
    loadScrapes();
  }, [loadStatus, loadScrapes]);

  // Refresh the (small) status block while the tab is visible. It carries the
  // live Safari tab health, which is exactly the thing that goes stale.
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (!interval) interval = setInterval(loadStatus, 120_000);
    };
    const stop = () => {
      if (interval) clearInterval(interval);
      interval = null;
    };
    const onVis = () => {
      if (document.visibilityState === "visible") {
        loadStatus();
        start();
      } else stop();
    };
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loadStatus]);

  const saveSettings = async (payload: SettingsPayload) => {
    setSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/admin/zillow-applications/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner({ kind: "err", text: data.error || `Save failed (${res.status}).` });
      } else {
        setBanner({ kind: "ok", text: `Saved: ${Object.keys(payload).join(", ")}.` });
      }
      await loadStatus();
    } catch {
      setBanner({ kind: "err", text: "Save failed — could not reach the API server." });
    } finally {
      setSaving(false);
    }
  };

  const scrapeNow = async () => {
    setScraping(true);
    setBanner(null);
    try {
      const res = await fetch("/api/admin/zillow-applications/scrape-now", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner({ kind: "err", text: data.error || `Scrape failed (${res.status}).` });
      } else {
        const summary = scrapeSummary(data.result);
        setBanner({ kind: data.result?.error || data.result?.needsLogin ? "err" : "ok", text: summary });
      }
      await loadAll();
    } catch {
      setBanner({ kind: "err", text: "Scrape failed — could not reach the API server." });
    } finally {
      setScraping(false);
    }
  };

  const sendToJoe = async (row: ApplicationListRow) => {
    setConfirmSend(null);
    setSendingId(row.id);
    setBanner(null);
    try {
      const res = await fetch("/api/admin/zillow-applications/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ applicationId: row.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBanner({ kind: "err", text: data.error || `Send failed (${res.status}).` });
      } else if (data.ok) {
        setBanner({ kind: "ok", text: "Sent to Joe — expand the row to see the broadcast id in its event history." });
      } else if (data.queued) {
        setBanner({ kind: "ok", text: "Queued — it goes out on the next cycle." });
      } else {
        setBanner({
          kind: "err",
          text: `Not sent: ${
            data.result?.needsLogin
              ? "Text-Em-All needs a signed-in Safari tab"
              : data.result?.stuck
                ? "this send is stuck and needs attention"
                : "expand the row to see why in its event history"
          }.`,
        });
      }
      await Promise.all([loadList(), loadStatus()]);
    } catch {
      setBanner({ kind: "err", text: "Send failed — could not reach the API server." });
    } finally {
      setSendingId(null);
    }
  };

  const resetPage = () => setPage(1);
  const badges = status?.counts.badges;

  return (
    <DashboardShell>
      <div className="mx-auto max-w-7xl">
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-gray-900">Zillow Applications</h1>
          <p className="mt-1 text-sm text-gray-500">
            Every rental application submitted on Zillow, with the answers the applicant filled in.
            New ones are forwarded to Mr. Joe and the applicant gets a follow-up text — the backlog
            is stored as <span className="font-medium">baseline</span> and nobody is texted for it.
          </p>
        </div>

        <ControlsPanel
          status={status}
          saving={saving}
          scraping={scraping}
          onSave={saveSettings}
          onScrapeNow={scrapeNow}
        />

        {banner && (
          <div
            className={`mt-4 rounded-md px-4 py-3 text-sm ${banner.kind === "ok" ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800"}`}
          >
            {banner.text}
          </div>
        )}

        {confirmSend && (
          <div className="mt-4 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <p className="font-medium">
              Text {confirmSend.badge === "sent" ? "Mr. Joe again" : "Mr. Joe"} about{" "}
              {confirmSend.applicantName ?? "this application"}?
            </p>
            <p className="mt-1">
              This sends a real text message now, to the number configured as the relay forward
              number (plus the owner check number when that toggle is on).
              {confirmSend.answersReady
                ? ""
                : " This application's answers have not been fetched yet, so the message will be sparse — run a scrape first if you want the full details."}
            </p>
            <div className="mt-3 flex gap-2">
              <button
                onClick={() => sendToJoe(confirmSend)}
                className="rounded-md bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700"
              >
                {confirmSend.badge === "sent" ? "Send again" : "Send to Joe"}
              </button>
              <button
                onClick={() => setConfirmSend(null)}
                className="rounded-md border border-amber-300 px-3 py-1.5 text-sm font-medium text-amber-900 hover:bg-amber-100"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        <div className="mt-6 space-y-4">
          {/* Counts */}
          <div className="rounded-lg border border-gray-200 bg-white p-4">
            <dl className="grid grid-cols-3 gap-6 sm:grid-cols-6">
              {[
                ["Total", status?.counts.total ?? 0],
                ["New", badges?.new ?? 0],
                ["Sent to Joe", badges?.sent ?? 0],
                ["Baseline", badges?.baseline ?? 0],
                ["Failed", badges?.failed ?? 0],
                ["Ambiguous", badges?.ambiguous ?? 0],
              ].map(([label, value]) => (
                <div key={String(label)}>
                  <dt className="text-xs text-gray-500">{label}</dt>
                  <dd className="mt-1 text-lg font-semibold text-gray-900">{value}</dd>
                </div>
              ))}
            </dl>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Status filter"
              value={badgeFilter}
              onChange={(e) => {
                setBadgeFilter(e.target.value as "" | ApplicationBadge);
                resetPage();
              }}
              className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
            >
              {BADGE_FILTERS.map((f) => (
                <option key={f.value || "all"} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Property filter"
              value={listingFilter}
              onChange={(e) => {
                setListingFilter(e.target.value);
                resetPage();
              }}
              className="max-w-xs rounded-md border border-gray-300 px-2 py-1.5 text-sm"
            >
              <option value="">All properties</option>
              {(status?.listings ?? []).map((l) => (
                <option key={l.listingAlias} value={l.listingAlias}>
                  {l.propertyText || l.listingAlias} ({l.count})
                </option>
              ))}
            </select>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setSearch(searchDraft);
                resetPage();
              }}
              className="flex items-center gap-2"
            >
              <input
                aria-label="Search by name"
                value={searchDraft}
                onChange={(e) => setSearchDraft(e.target.value)}
                placeholder="Search by applicant name"
                className="w-56 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
              />
              <button type="submit" className="rounded-md border border-gray-300 px-3 py-1.5 text-sm hover:bg-gray-50">
                Search
              </button>
              {search && (
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setSearchDraft("");
                    resetPage();
                  }}
                  className="text-xs text-blue-600 hover:underline"
                >
                  clear
                </button>
              )}
            </form>
            <span className="text-xs text-gray-500">
              {total} {total === 1 ? "application" : "applications"}
              {scrapeFilter ? " new in the selected scrape" : ""}
            </span>
            <button onClick={() => loadAll()} className="text-xs text-blue-600 hover:underline">
              refresh now
            </button>
            {lastRefreshed && (
              <span className="text-xs text-gray-400">
                updated {lastRefreshed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </span>
            )}
          </div>

          {/* Table */}
          {loading ? (
            <div className="flex justify-center py-12">
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-blue-500 border-t-transparent" />
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
              <table className="min-w-full divide-y divide-gray-200 text-sm">
                <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
                  <tr>
                    <th className="px-4 py-3">Applicant</th>
                    <th className="px-4 py-3">Property</th>
                    <th className="px-4 py-3">Submitted</th>
                    <th className="px-4 py-3">Joe</th>
                    <th className="px-4 py-3">Applicant text</th>
                    <th className="px-4 py-3">Phone</th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {rows.map((row) => (
                    <Fragment key={row.id}>
                      <tr className="align-top">
                        <td className="px-4 py-3">
                          <button
                            onClick={() => setExpanded(expanded === row.id ? null : row.id)}
                            className="text-left font-medium text-gray-900 hover:text-blue-700"
                            aria-expanded={expanded === row.id}
                          >
                            {expanded === row.id ? "▾ " : "▸ "}
                            {row.applicantName ?? "(no name yet)"}
                          </button>
                          {row.coApplicantCount > 0 && (
                            <div className="text-xs text-gray-500">+{row.coApplicantCount} co-applicant(s)</div>
                          )}
                        </td>
                        <td className="max-w-[220px] truncate px-4 py-3 text-gray-600" title={row.propertyText}>
                          {row.propertyText || row.listingAlias}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-gray-600">{shortTime(row.submittedAt)}</td>
                        <td className="px-4 py-3">
                          <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${BADGE_STYLES[row.badge]}`}>
                            {badgeLabel(row.badge, row.joeForwardedAt)}
                          </span>
                          {row.joeForwardError && (
                            <div className="mt-1 max-w-[200px] truncate text-xs text-red-600" title={row.joeForwardError}>
                              {row.joeForwardError}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-gray-600">
                          {APPLICANT_TEXT_LABELS[row.applicantText.status] ?? row.applicantText.status}
                          {row.applicantText.sentAt && (
                            <div className="text-gray-400">{shortTime(row.applicantText.sentAt)}</div>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-gray-600">
                          {row.contactPhone ?? "—"}
                          {row.contactSource && <div className="text-gray-400">{row.contactSource}</div>}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          <button
                            onClick={() => setConfirmSend(row)}
                            disabled={sendingId === row.id}
                            className="rounded-md border border-green-600 px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-50 disabled:opacity-50"
                          >
                            {sendingId === row.id ? "Sending…" : row.badge === "sent" ? "Send again" : "Send to Joe"}
                          </button>
                          <a
                            href={row.zillowUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ml-2 rounded-md border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                          >
                            Open in Zillow
                          </a>
                        </td>
                      </tr>
                      {expanded === row.id && (
                        <tr>
                          <td colSpan={7} className="p-0">
                            <ApplicationDetailPanel applicationId={row.id} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-sm text-gray-500">
                        No applications match these filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination */}
          {pageCount > 1 && (
            <div className="flex items-center justify-between text-sm">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="rounded-md border border-gray-300 px-3 py-1.5 disabled:opacity-40"
              >
                Previous
              </button>
              <span className="text-gray-500">
                Page {page} of {pageCount}
              </span>
              <button
                onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                disabled={page >= pageCount}
                className="rounded-md border border-gray-300 px-3 py-1.5 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}

          <ScrapeHistory
            scrapes={scrapes}
            selectedId={scrapeFilter}
            onSelect={(id) => {
              setScrapeFilter(id);
              resetPage();
            }}
          />
        </div>
      </div>
    </DashboardShell>
  );
}
