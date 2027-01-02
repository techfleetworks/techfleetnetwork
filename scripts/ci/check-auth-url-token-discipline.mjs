#!/usr/bin/env node
// ci-lane: critical
// Fails CI if the Supabase client is configured to consume a session from the URL
// (`detectSessionInUrl: true`). Closes audit finding SEC-3 against regression and enforces
// decision D-43 (server-side session store, opaque device-bound reference, NO token in the
// browser). See ticket 3.3 "Sessions that last", Task 6, and the hardened-C session ADR.
//
// The attack SEC-3 records: with detectSessionInUrl enabled, Supabase auto-reads
// `#access_token=…&refresh_token=…` from the page address and installs it as the session. A
// crafted link (CSRF / session-fixation) then plants or replaces a member's session, and the
// token also leaks into history, logs, and referrer headers (AUTH-BDD-0469/0470/0508/0743/0830).
//
// Correct posture (already live at src/integrations/supabase/client.ts): detectSessionInUrl is
// false, so the SDK ignores URL tokens; the app strips the fragment with history.replaceState
// before anything reads it. This guard makes the `false` permanent: a flip back to `true` — the
// exact regression — cannot merge.
//
// Scan/fail-closed/zero-scan/evidence are owned by the shared harness (_guard.mjs). Test files are
// excluded so a fixture that plants the violation does not trip the real-repo scan.
// Escape hatch (written justification): put `// @safe-url-token` in the file.
import { runScanGuard } from "./_guard.mjs";

// detectSessionInUrl set to the literal true, any whitespace. The comments in the tree say
// "detectSessionInUrl:false", which this does not match.
const DETECT_IN_URL_TRUE = /\bdetectSessionInUrl\s*:\s*true\b/;

runScanGuard({
  name: "check-auth-url-token-discipline",
  roots: ["src", "supabase/functions"],
  include: /\.tsx?$/,
  exclude: /\.test\.tsx?$/,
  rule(src) {
    if (/\/\/\s*@safe-url-token/.test(src)) return [];
    if (DETECT_IN_URL_TRUE.test(src)) {
      return [
        {
          text: "detectSessionInUrl: true re-enables consuming a session from the URL fragment (SEC-3 / D-43). The browser must hold no token and must ignore `#access_token=…` in the address. Keep it false.",
        },
      ];
    }
    return [];
  },
});
