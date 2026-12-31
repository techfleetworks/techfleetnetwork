// Regression guard — DENO-ISOLATION-001.
//
// WHY: `deno check` auto-discovers the repo-root package.json (it has no `workspaces` field, so
// Deno treats the whole repo as ONE npm project) and resolves its FULL dependency tree +
// `overrides` when type-checking an edge function — even though edge functions import none of the
// frontend deps. On 2026-12-07 that made a freshly security-pinned frontend dep (`tar@^8.1.4`,
// PR #540) RED the whole `deno-check` gate for ~24h via Deno's minimum-dependency-age policy, with
// zero relation to the code under test. The structural fix is `DENO_NO_PACKAGE_JSON: "1"` on the
// deno-check job, so the type-check resolves ONLY what each function imports — exactly what
// `supabase functions deploy` already does. Min-dep-age still applies to the functions' real npm
// deps, so no supply-chain control is weakened (ADR 20261207-deno-functions-isolated).
//
// This guard fails CLOSED if that isolation is ever removed from ci.yml, so the whole class of
// "a frontend dependency change reds edge-function type-checking" cannot silently come back. It
// has a discriminating case (ISO-004): a ci.yml WITHOUT the env var must fail the same assertion,
// proving the check actually detects the regression (verifiable-quality-gates, decisions §6).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO = process.cwd();
const CI_YML = resolve(REPO, ".github/workflows/ci.yml");

/** The `deno-check:` job body, from its header to the next top-level (2-space) job key. */
function denoCheckJob(ci: string): string {
  const lines = ci.split("\n");
  const start = lines.findIndex((l) => /^ {2}deno-check:/.test(l));
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** True iff the deno-check job sets DENO_NO_PACKAGE_JSON to a non-empty value. */
function isolatesFromPackageJson(ci: string): boolean {
  const job = denoCheckJob(ci);
  return /^\s*DENO_NO_PACKAGE_JSON:\s*["']?\S+["']?\s*$/m.test(job);
}

describe("deno-check isolates edge functions from the frontend package.json (DENO-ISOLATION-001)", () => {
  const ci = readFileSync(CI_YML, "utf8");

  it("ISO-001: the real ci.yml has a deno-check job", () => {
    expect(denoCheckJob(ci)).not.toBe("");
  });

  it("ISO-002: the deno-check job sets DENO_NO_PACKAGE_JSON so the type-check skips the root package.json", () => {
    expect(isolatesFromPackageJson(ci)).toBe(true);
  });

  it('ISO-003: it is set to "1" (the value verified to disable package.json discovery)', () => {
    const job = denoCheckJob(ci);
    expect(/^\s*DENO_NO_PACKAGE_JSON:\s*["']?1["']?\s*$/m.test(job)).toBe(true);
  });

  it("ISO-004: DISCRIMINATION — a deno-check job missing the env var fails the isolation check", () => {
    // Prove the guard actually detects the regression it claims to: strip the env line and the
    // same predicate must now report "not isolated". A guard that passes on this fixture is vacuous.
    const neutralized = ci
      .split("\n")
      .filter((l) => !/^\s*DENO_NO_PACKAGE_JSON:/.test(l))
      .join("\n");
    expect(isolatesFromPackageJson(neutralized)).toBe(false);
  });
});
