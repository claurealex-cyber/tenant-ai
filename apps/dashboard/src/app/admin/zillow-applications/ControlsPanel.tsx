"use client";

import { useEffect, useState } from "react";
import {
  MAX_APPLICANT_MESSAGE_CHARS,
  MAX_SWEEP_MIN,
  shortTime,
  tabLabel,
  type ApplicationsStatus,
  type SettingsPayload,
} from "@/lib/zillow-applications";

/**
 * Controls + health for the applications lane.
 *
 * The owner lesson from the real-time interval editor (rev.1 bug): the editor
 * must exist in EVERY state. Nothing here is hidden behind the state it
 * controls — a dead Safari tab, a failed scrape and a disabled lane all still
 * render the same toggles, so the way out is always visible.
 */

function Toggle({
  label,
  hint,
  checked,
  disabled,
  danger,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  danger?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-3">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border-gray-300"
      />
      <span>
        <span className={`block text-sm font-medium ${danger && checked ? "text-red-700" : "text-gray-900"}`}>
          {label} {checked ? <span className="text-xs font-normal text-green-700">ON</span> : <span className="text-xs font-normal text-gray-400">OFF</span>}
        </span>
        <span className="block text-xs text-gray-500">{hint}</span>
      </span>
    </label>
  );
}

export default function ControlsPanel({
  status,
  saving,
  scraping,
  onSave,
  onScrapeNow,
}: {
  status: ApplicationsStatus | null;
  saving: boolean;
  scraping: boolean;
  onSave: (payload: SettingsPayload) => Promise<void>;
  onScrapeNow: () => Promise<void>;
}) {
  const cfg = status?.config;
  const [sweepDraft, setSweepDraft] = useState("");
  const [messageDraft, setMessageDraft] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (cfg) {
      setSweepDraft(String(cfg.sweepMin));
      setMessageDraft(cfg.applicantMessage);
    }
  }, [cfg?.sweepMin, cfg?.applicantMessage]); // eslint-disable-line react-hooks/exhaustive-deps

  const disabled = saving || !status;
  const sweepDirty = !!cfg && sweepDraft.trim() !== String(cfg.sweepMin);
  const messageDirty = !!cfg && messageDraft !== cfg.applicantMessage;

  const saveSweep = async () => {
    const n = Number.parseInt(sweepDraft.trim(), 10);
    if (!Number.isFinite(n) || n < 1 || n > MAX_SWEEP_MIN) {
      setLocalError(`Sweep interval must be 1–${MAX_SWEEP_MIN} minutes.`);
      return;
    }
    setLocalError(null);
    await onSave({ sweepMin: n });
  };

  const saveMessage = async () => {
    const text = messageDraft.trim();
    if (!text) {
      setLocalError("The applicant message cannot be empty.");
      return;
    }
    if (text.length > MAX_APPLICANT_MESSAGE_CHARS) {
      setLocalError(`The applicant message must be ${MAX_APPLICANT_MESSAGE_CHARS} characters or fewer.`);
      return;
    }
    setLocalError(null);
    await onSave({ applicantMessage: text });
  };

  const health = status?.health;
  const bannerTone = !status
    ? "border-gray-300 bg-gray-50 text-gray-700"
    : health?.ok
      ? "border-emerald-300 bg-emerald-50 text-emerald-900"
      : health?.scrapeFailing || health?.sendsFailing
        ? "border-red-300 bg-red-50 text-red-900"
        : "border-amber-300 bg-amber-50 text-amber-900";

  return (
    <div className="space-y-4">
      {/* Health banner — always rendered, never hides the controls below it. */}
      <div className={`rounded-md border px-4 py-3 text-sm ${bannerTone}`} data-testid="applications-health">
        <div className="font-medium">
          {!status
            ? "Loading lane health…"
            : health?.ok
              ? "Applications lane healthy"
              : "Applications lane needs attention"}
        </div>
        {status && (
          <ul className="mt-1 space-y-0.5 text-xs">
            <li>{tabLabel("Zillow Rental Manager tab", status.tabs.zillow)}</li>
            <li>{tabLabel("Text-Em-All tab", status.tabs.textEmAll)}</li>
            <li>
              Last scrape:{" "}
              {status.lastScrape
                ? `${status.lastScrape.trigger} · ${status.lastScrape.status} · ${status.lastScrape.found} found, ${status.lastScrape.newApps} new · ${shortTime(status.lastScrape.startedAt)}${status.lastScrape.error ? ` · ${status.lastScrape.error}` : ""}`
                : "none yet"}
            </li>
            <li>
              Next sweep:{" "}
              {status.config.enabled
                ? status.nextSweepAt
                  ? `${shortTime(status.nextSweepAt)} (every ${status.config.sweepMin} min)`
                  : `as soon as the next cycle runs (every ${status.config.sweepMin} min)`
                : "never — the lane is off"}
            </li>
            {health?.reasons.map((r) => (
              <li key={r} className="font-medium">
                ⚠ {r}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="rounded-lg border border-gray-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Toggle
              label="Enabled"
              hint="Scrape + store applications each poll cycle. Storing never texts anyone."
              checked={!!cfg?.enabled}
              disabled={disabled}
              onChange={(v) => onSave({ enabled: v })}
            />
            <Toggle
              label="Joe armed"
              hint="Text each NEW application's answers to Mr. Joe."
              checked={!!cfg?.joeArmed}
              disabled={disabled}
              danger
              onChange={(v) => onSave({ joeArmed: v })}
            />
            <Toggle
              label="Applicant armed"
              hint="Text each new applicant (including co-applicants) the follow-up."
              checked={!!cfg?.applicantArmed}
              disabled={disabled}
              danger
              onChange={(v) => onSave({ applicantArmed: v })}
            />
            <Toggle
              label="Copy the owner on Joe's texts"
              hint="Adds the owner check number to every forward as a delivery check."
              checked={cfg ? cfg.ccOwner : true}
              disabled={disabled}
              onChange={(v) => onSave({ ccOwner: v })}
            />
          </div>

          <div className="flex flex-col items-end gap-1">
            <button
              onClick={onScrapeNow}
              disabled={scraping}
              title="Run a full all-listings sweep right now. Queues behind any in-flight poll cycle."
              className="rounded-md bg-purple-600 px-4 py-2 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50"
            >
              {scraping ? "Scraping…" : "Scrape now"}
            </button>
            <span className="text-xs text-gray-500">
              {status?.scrapeRunning ? "a Zillow cycle is running" : "takes ~20 s against the live tab"}
            </span>
          </div>
        </div>

        <div className="mt-6 grid gap-6 sm:grid-cols-2">
          <div>
            <label htmlFor="sweep-min" className="block text-sm font-medium text-gray-900">
              Full sweep interval
            </label>
            <p className="mt-0.5 text-xs text-gray-500">
              Minutes between all-listings sweeps. New applications still arrive within about one
              poll through the fast trigger.
            </p>
            <div className="mt-2 flex items-center gap-2">
              <input
                id="sweep-min"
                type="number"
                min={1}
                max={MAX_SWEEP_MIN}
                value={sweepDraft}
                disabled={disabled}
                onChange={(e) => setSweepDraft(e.target.value)}
                className="w-24 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
              />
              <span className="text-sm text-gray-500">minutes</span>
              <button
                onClick={saveSweep}
                disabled={disabled || !sweepDirty}
                className="rounded-md border border-blue-600 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40"
              >
                Save
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="applicant-message" className="block text-sm font-medium text-gray-900">
              Applicant follow-up message
            </label>
            <p className="mt-0.5 text-xs text-gray-500">
              Sent to every new applicant once Applicant armed is on.{" "}
              {cfg?.applicantMessageIsDefault ? "Currently the built-in default." : "Customized."}
            </p>
            <textarea
              id="applicant-message"
              rows={4}
              maxLength={MAX_APPLICANT_MESSAGE_CHARS}
              value={messageDraft}
              disabled={disabled}
              onChange={(e) => setMessageDraft(e.target.value)}
              className="mt-2 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
            />
            <div className="mt-1 flex items-center justify-between">
              <span className="text-xs text-gray-400">
                {messageDraft.length}/{MAX_APPLICANT_MESSAGE_CHARS}
              </span>
              <button
                onClick={saveMessage}
                disabled={disabled || !messageDirty}
                className="rounded-md border border-blue-600 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40"
              >
                Save message
              </button>
            </div>
          </div>
        </div>

        {localError && <p className="mt-3 text-sm text-red-700">{localError}</p>}
      </div>
    </div>
  );
}
