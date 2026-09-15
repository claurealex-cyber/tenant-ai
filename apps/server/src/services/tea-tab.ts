import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pExecFile = promisify(execFile);

/**
 * Is the Text-Em-All browser session actually usable right now?
 *
 * EVERY Text-Em-All send — the direct API (`textemall-broadcast-api.ts`) *and*
 * the Google-Form/Zapier group edit (`textemall-api.ts`) — is an authenticated
 * XHR run inside a logged-in Safari tab via `do JavaScript`. Both locate that
 * tab with the same predicate: `URL of t contains "text-em-all"`. With no such
 * tab they return `no text-em-all tab open`, the send reports failed, and the
 * individual relay quietly falls back to the Apple iMessage relay.
 *
 * That is invisible from configuration: every toggle reads ON, the routing
 * readout says "Text-Em-All (direct API)", and nothing is sent over it. This
 * probe exists so the dashboard can say so out loud (live 2026-09-08: the tab
 * had been gone since 09-03 and every individual send fell back silently).
 *
 * Deliberately URL-only — no XHR. It runs on a status request, so it must be
 * fast and must never send anything; a URL read distinguishes the two failures
 * that actually happen (tab missing, session signed out) in milliseconds.
 */
export type TeaTabState = "ok" | "no_tab" | "needs_login";

const TAB_URL_SCRIPT = `tell application "Safari"
  repeat with w in windows
    repeat with t in tabs of w
      if URL of t contains "text-em-all" then return URL of t
    end repeat
  end repeat
  return ""
end tell`;

/** Never throws: any failure to ask Safari is reported as "no_tab", because a
 *  send would fail for that same reason. */
export async function teaTabState(timeoutMs = 5_000): Promise<TeaTabState> {
  try {
    const { stdout } = await pExecFile("osascript", ["-e", TAB_URL_SCRIPT], { timeout: timeoutMs });
    return classifyTeaTabUrl(stdout.trim());
  } catch {
    // Safari not running, automation not permitted, or osascript timed out.
    return "no_tab";
  }
}

/** Exported for tests: URL → state. */
export function classifyTeaTabUrl(href: string): TeaTabState {
  if (!href) return "no_tab";
  if (/login|signin|sign-in|auth0|\/account\/log/i.test(href)) return "needs_login";
  return "ok";
}
