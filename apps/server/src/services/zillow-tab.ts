import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { classifyPageState } from "./zillow-extract.js";

const pExecFile = promisify(execFile);

/**
 * Is the Zillow Rental Manager browser session actually usable right now?
 *
 * The twin of `tea-tab.ts` for the OTHER tab this lane depends on. Every
 * applications scrape (`zillow-applications-extract.ts`) is a same-origin
 * `fetch` run inside a signed-in Safari tab on `zillow.com/rental-manager`;
 * with no such tab the extractor fails `no-tab`, and with a login-bounced tab
 * it fails `needs-login`. Neither is visible from configuration — every toggle
 * still reads ON. This probe exists so the dashboard health banner can say so
 * out loud before the owner wonders why nothing was scraped.
 *
 * Deliberately URL-only — no `do JavaScript`, no XHR, no navigation. It runs on
 * a status request, so it must be fast and must never touch the page the leads
 * scraper owns.
 */
export type ZillowTabState = "ok" | "no_tab" | "needs_login";

const TAB_URL_SCRIPT = `tell application "Safari"
  repeat with w in windows
    repeat with t in tabs of w
      if URL of t contains "zillow.com/rental-manager" then return URL of t
    end repeat
  end repeat
  repeat with w in windows
    repeat with t in tabs of w
      if URL of t contains "zillow.com" then return URL of t
    end repeat
  end repeat
  return ""
end tell`;

/** Never throws: any failure to ask Safari is reported as "no_tab", because a
 *  scrape would fail for that same reason. */
export async function zillowTabState(timeoutMs = 5_000): Promise<ZillowTabState> {
  try {
    const { stdout } = await pExecFile("osascript", ["-e", TAB_URL_SCRIPT], { timeout: timeoutMs });
    return classifyZillowTabUrl(stdout.trim());
  } catch {
    // Safari not running, automation not permitted, or osascript timed out.
    return "no_tab";
  }
}

/** Exported for tests: URL → state. Reuses the extractor's own classifier so
 *  the banner and the scraper can never disagree about what "signed in" means. */
export function classifyZillowTabUrl(href: string): ZillowTabState {
  if (!href) return "no_tab";
  const state = classifyPageState(href);
  // "loading" (about:blank on a session-restored tab) is the zombie-tab case —
  // the tab exists but is not usable yet, which for a banner is "no tab".
  if (state === "loading") return "no_tab";
  return state === "ok" ? "ok" : "needs_login";
}
