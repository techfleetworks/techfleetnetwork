#!/usr/bin/env node
// ci-lane: critical
// Feature 1.1 (ADR 20261208-auth-rebuild-feature-1.1-settings-as-code) — the code-versus-repo +
// no-secret settings gate. Two rules, both scoped to the auth-rebuild surface so the pre-cutover
// old flow (src/features/auth/**, 6-digit by design until Feature 2.2) is untouched:
//
//   Rule S (AUTH-BDD-0944, D-4): the settings files may hold secret NAMES, never secret VALUES.
//           A secret-shaped literal (JWT, sk_ key, long hex) in the schema/registry reds CI —
//           the value belongs in Supabase Vault, not the repo.
//   Rule L (AUTH-BDD-0933/0934, TR-3, HB-3): any confirmation-code length literal in the rebuild
//           (a `\d{N}` digit-count regex, an N-slot OTP input, a `.length === N` check) must EQUAL
//           the one registry value `code.length`. The expected value is derived from the registry
//           file itself (single source), so this is a genuine code-versus-repo check, not a second
//           home. A "6-slot box while the file says 8" reds — exactly the HB-3 break.
//
// Scan / fail-closed / zero-scan / evidence come from the shared harness (_guard.mjs). The expected
// code length is read from the registry at startup; if it cannot be found, the guard fails CLOSED
// (exit 2) rather than pass without a source of truth.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runScanGuard, lineOf } from "./_guard.mjs";

const MODULE_ROOT = "src/features/auth-rebuild";
const SCHEMA = "src/features/auth-rebuild/domain/settings/auth-settings.schema.ts";
const REGISTRY = "src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
const SETTINGS_FILES = new Set([SCHEMA, REGISTRY]);

// Single source of truth: derive the expected OTP length from the registry file, never hardcode it.
function expectedCodeLength() {
  let src;
  try {
    src = readFileSync(join(process.cwd(), REGISTRY), "utf8");
  } catch (e) {
    console.error(
      `✖ check-auth-settings-source: cannot read the registry ${REGISTRY} — ${e.message}. Failing closed.`
    );
    process.exit(2);
  }
  // Match `code: { ... length: N ... }` (the registry's one code-length value).
  const m = src.match(/code\s*:\s*\{[^}]*?\blength\s*:\s*(\d+)/s);
  if (!m) {
    console.error(
      `✖ check-auth-settings-source: could not find code.length in ${REGISTRY} — the single source of the OTP length. Failing closed.`
    );
    process.exit(2);
  }
  return Number(m[1]);
}

const EXPECTED = expectedCodeLength();

// Rule S: secret-shaped VALUES (not names) — a JWT, an `sk_` key, or a long hex run.
const secretRe = /(eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{6,}|\bsk_[A-Za-z0-9]{12,}|\b[A-Fa-f0-9]{40,}\b)/g;

// Rule L: an OTP code-length literal. Captures N from a `\d{N}` regex, a `maxLength`/`slots`
// attribute, or a `.length === N` check. Only OTP-range lengths (4–10) are considered, so an
// unrelated length (a 255-char text field, a 4-digit year) is never mistaken for the OTP length.
const codeLenRe =
  /\\d\{(\d+)\}|maxLength\s*[=:]\s*\{?\s*(\d+)|slots?\s*[=:]\s*\{?\s*(\d+)|\.length\s*={2,3}\s*(\d+)/g;

runScanGuard({
  name: "check-auth-settings-source",
  roots: [MODULE_ROOT],
  rule(src, rel) {
    const out = [];

    // Rule S applies to the settings files (where values live).
    if (SETTINGS_FILES.has(rel)) {
      for (const m of src.matchAll(secretRe)) {
        out.push({
          line: lineOf(src, m.index),
          text: `a secret-shaped value ("${m[0].slice(0, 10)}…") is in the settings file — only secret NAMES may be stored (D-4, AUTH-BDD-0944); keep the value in Supabase Vault`,
        });
      }
      return out;
    }

    // Rule L applies to every other rebuild file (the consumers).
    for (const m of src.matchAll(codeLenRe)) {
      const n = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
      if (!Number.isFinite(n) || n < 4 || n > 10) continue;
      if (n !== EXPECTED) {
        out.push({
          line: lineOf(src, m.index),
          text: `hardcoded confirmation-code length ${n} disagrees with the registry (code.length=${EXPECTED}) — read AUTH_SETTINGS.code.length instead (TR-3, HB-3, AUTH-BDD-0933/0934)`,
        });
      }
    }
    return out;
  },
});
