#!/usr/bin/env node
// ci-lane: critical
// Fails CI if an auth-rebuild file grows its OWN copy of an auth setting instead of
// importing it from the registry (the settings-drift root cause, audit P1 / D-72).
//
// The one home for auth settings is the settings contract + values pair:
//   src/features/auth-rebuild/domain/settings/auth-settings.schema.ts   (the zod contract, D-71)
//   src/features/auth-rebuild/domain/settings/auth-settings.registry.ts (the values, D-72)
// Everyone else in src/features/auth-rebuild/** IMPORTS `AUTH_SETTINGS`; nobody hardcodes a
// duration. This guard keeps it that way:
//
//   Rule A — a millisecond-duration constant (an identifier ending in `Ms`/`MS` assigned a
//            number or time arithmetic) may be DECLARED only in the two settings files.
//   Rule B — a raw ms conversion literal (`* 1000`) must not appear outside the settings files
//            (hardcoding `5 * 60 * 1000` in a flow is exactly the drift we forbid).
//   Rule C — `AUTH_SETTINGS` may be DECLARED only in the registry owner; everyone else imports it.
//
// Scan / fail-closed / zero-scan / evidence are owned by the shared harness (_guard.mjs),
// so this guard cannot produce a false green.
import { runScanGuard, lineOf } from "./_guard.mjs";

const MODULE_ROOT = "src/features/auth-rebuild";
const SETTINGS_FILES = new Set([
  "src/features/auth-rebuild/domain/settings/auth-settings.schema.ts",
  "src/features/auth-rebuild/domain/settings/auth-settings.registry.ts",
]);

// Rule A: `const|let|var <name>Ms = <number or arithmetic>` (a hardcoded duration constant).
const msDeclRe = /\b(?:const|let|var)\s+([A-Za-z0-9_]*(?:Ms|MS))\s*=\s*[\d(]/g;
// Rule B: a raw ms-conversion literal, e.g. `* 1000`, `* 1_000`.
const msLiteralRe = /\*\s*1_?000\b/g;
// Rule C: redeclaring the registry export.
const settingsDeclRe = /\b(?:const|let|var)\s+AUTH_SETTINGS\b/g;

runScanGuard({
  name: "check-auth-rebuild-settings-single-source",
  roots: [MODULE_ROOT],
  rule(src, relPath) {
    const out = [];
    const isSettingsFile = SETTINGS_FILES.has(relPath);

    for (const m of src.matchAll(settingsDeclRe)) {
      if (relPath !== "src/features/auth-rebuild/domain/settings/auth-settings.registry.ts") {
        out.push({
          line: lineOf(src, m.index),
          text: `AUTH_SETTINGS is declared here — import it from the registry, don't redeclare it`,
        });
      }
    }

    if (!isSettingsFile) {
      for (const m of src.matchAll(msDeclRe)) {
        out.push({
          line: lineOf(src, m.index),
          text: `"${m[1]}" is a hardcoded duration — move it into the settings registry and import AUTH_SETTINGS`,
        });
      }
      for (const m of src.matchAll(msLiteralRe)) {
        out.push({
          line: lineOf(src, m.index),
          text: `raw ms conversion ("${m[0].trim()}") outside the settings registry — import the value from AUTH_SETTINGS`,
        });
      }
    }

    return out;
  },
});
