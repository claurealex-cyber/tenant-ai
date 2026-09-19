"use client";

import { useEffect, useState } from "react";
import { shortTime, type ApplicationDetail, type ApplicationEventRow, type StoredApplicantView } from "@/lib/zillow-applications";

/**
 * The expanded row: every stored field, each applicant's answers, where the
 * contact phone came from, and the send ledger for this application. Loaded on
 * demand — the list route deliberately does not ship answers for 97 rows.
 */

function Field({ label, value }: { label: string; value: unknown }) {
  if (value === null || value === undefined || value === "" ) return null;
  const text =
    typeof value === "boolean" ? (value ? "Yes" : "No") : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (!text || text === "[]" || text === "{}") return null;
  return (
    <div>
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="break-words text-sm text-gray-900">{text}</dd>
    </div>
  );
}

function money(cents: number | null | undefined): string | null {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return null;
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
}

function ApplicantCard({ applicant, isPrimary }: { applicant: StoredApplicantView; isPrimary: boolean }) {
  const a = applicant;
  const answers = (a.answers ?? null) as Record<string, unknown> | null;
  const incomes = (answers?.incomes ?? []) as Array<{ type?: string | null; amountCents?: number | null; amount?: number | null }>;
  const pets = (answers?.pets ?? []) as Array<{ type?: string | null; size?: string | null; description?: string | null; count?: number | null }>;
  return (
    <div className="rounded-md border border-gray-200 p-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-sm font-semibold text-gray-900">
          {[a.firstName, a.middleName, a.lastName].filter(Boolean).join(" ") || "(no name)"}
        </span>
        <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600">
          {isPrimary ? "primary" : "co-applicant"}
        </span>
        {a.applicantStatus && <span className="text-xs text-gray-500">{a.applicantStatus}</span>}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
        <Field label="Applicant id" value={a.applicantUserId} />
        <Field label="Submitted" value={shortTime(a.submittedAt)} />
        <Field label="Phone" value={a.contactPhone} />
        <Field label="Email" value={a.contactEmail ?? (answers?.email as string | undefined)} />
        <Field label="Contact source" value={a.contactSource} />
        <Field label="Occupants" value={answers?.occupants} />
        <Field label="Smoker" value={answers?.isSmoker} />
        <Field label="Move-in" value={answers?.moveInDate} />
        <Field label="Move-in flexible" value={answers?.isMoveInDateFlexible} />
        <Field
          label="Income"
          value={
            incomes.length
              ? incomes
                  .map((i) => `${i.type ?? "income"}${money(i.amountCents ?? i.amount) ? ` ${money(i.amountCents ?? i.amount)}/mo` : ""}`)
                  .join("; ")
              : null
          }
        />
        <Field
          label="Pets"
          value={pets.length ? pets.map((p) => [p.count, p.size, p.type, p.description].filter(Boolean).join(" ")).join("; ") : null}
        />
        <Field label="Background note" value={answers?.backgroundComment} />
        <Field label="Credit note" value={answers?.creditComment} />
        <Field label="Answers fetched" value={shortTime(a.summaryFetchedAt)} />
        <Field label="Answers error" value={a.summaryError} />
      </dl>
      {!a.summaryFetchedAt && !a.summaryError && (
        <p className="mt-2 text-xs text-gray-500">
          Answers not fetched yet — the next sweep backfills them (25 per cycle).
        </p>
      )}
    </div>
  );
}

function EventList({ events }: { events: ApplicationEventRow[] }) {
  if (!events.length) return <p className="text-xs text-gray-500">No send events yet (a baseline row has none until you send).</p>;
  return (
    <table className="min-w-full divide-y divide-gray-200 text-xs">
      <thead className="text-left uppercase tracking-wide text-gray-500">
        <tr>
          <th className="py-1 pr-3">Kind</th>
          <th className="py-1 pr-3">Status</th>
          <th className="py-1 pr-3">Recipients</th>
          <th className="py-1 pr-3">Attempts</th>
          <th className="py-1 pr-3">Broadcast</th>
          <th className="py-1 pr-3">Created</th>
          <th className="py-1 pr-3">Sent</th>
          <th className="py-1 pr-3">Error</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-100">
        {events.map((e) => (
          <tr key={e.id}>
            <td className="py-1 pr-3 text-gray-900">{e.kind}</td>
            <td className={`py-1 pr-3 ${e.status === "sent" ? "text-green-700" : e.status === "failed" ? "text-red-700" : "text-gray-600"}`}>
              {e.status}
            </td>
            <td className="py-1 pr-3 text-gray-600">{Array.isArray(e.phones) ? (e.phones as string[]).join(", ") : ""}</td>
            <td className="py-1 pr-3 text-gray-600">{e.attempts}</td>
            <td className="py-1 pr-3 text-gray-600">{e.broadcastId ?? ""}</td>
            <td className="py-1 pr-3 text-gray-600">{shortTime(e.createdAt)}</td>
            <td className="py-1 pr-3 text-gray-600">{shortTime(e.sentAt)}</td>
            <td className="max-w-[240px] truncate py-1 pr-3 text-red-700" title={e.error ?? ""}>
              {e.error ?? ""}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function ApplicationDetailPanel({ applicationId }: { applicationId: string }) {
  const [detail, setDetail] = useState<ApplicationDetail | null>(null);
  const [events, setEvents] = useState<ApplicationEventRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/admin/zillow-applications/detail?id=${encodeURIComponent(applicationId)}`, { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setError(data.error || `Could not load this application (${res.status}).`);
          return;
        }
        setDetail(data.application ?? null);
        setEvents(data.events ?? []);
      } catch {
        if (!cancelled) setError("Could not load this application.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applicationId]);

  if (error) return <div className="px-4 py-3 text-sm text-red-700">{error}</div>;
  if (!detail) return <div className="px-4 py-3 text-sm text-gray-500">Loading application…</div>;

  const submitted = new Set(detail.submittedApplicantIds ?? []);
  return (
    <div className="space-y-4 bg-gray-50 px-4 py-4">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        <Field label="Zillow application id" value={detail.zillowApplicationId} />
        <Field label="Listing alias" value={detail.listingAlias} />
        <Field label="Property" value={detail.propertyText} />
        <Field label="Matched property id" value={detail.propertyId} />
        <Field label="Zillow status" value={detail.status} />
        <Field label="List status" value={detail.listStatus} />
        <Field label="Submitted" value={shortTime(detail.submittedAt)} />
        <Field label="Viewed on Zillow" value={detail.isViewed} />
        <Field label="Baseline row" value={detail.baseline} />
        <Field label="Joe forward" value={detail.joeForwardStatus} />
        <Field label="Joe forwarded at" value={shortTime(detail.joeForwardedAt)} />
        <Field label="Joe broadcast" value={detail.joeBroadcastId} />
        <Field label="Joe error" value={detail.joeForwardError} />
        <Field label="Contact phone" value={detail.contactPhone} />
        <Field label="Contact email" value={detail.contactEmail} />
        <Field label="Contact source" value={detail.contactSource} />
        <Field label="Linked lead" value={detail.contactLeadId} />
        <Field label="Status fetched" value={shortTime(detail.statusFetchedAt)} />
        <Field label="Status error" value={detail.statusError} />
        <Field label="First seen" value={shortTime(detail.firstSeenAt)} />
        <Field label="Last seen" value={shortTime(detail.lastSeenAt)} />
        <Field label="First scrape" value={detail.firstScrapeId} />
        <Field label="Last scrape" value={detail.lastScrapeId} />
      </dl>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-gray-900">
          Applicants ({detail.applicants.length})
        </h3>
        <div className="space-y-2">
          {detail.applicants.map((a, i) => (
            <ApplicantCard
              key={a.applicantUserId || `applicant-${i}`}
              applicant={a}
              isPrimary={!!a.applicantUserId && submitted.has(a.applicantUserId) && i === 0}
            />
          ))}
          {detail.applicants.length === 0 && (
            <p className="text-xs text-gray-500">No applicants stored yet — the status call has not succeeded for this row.</p>
          )}
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-gray-900">Event history</h3>
        <EventList events={events} />
      </div>
    </div>
  );
}
