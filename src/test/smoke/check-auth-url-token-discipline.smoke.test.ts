// Smoke coverage for scripts/ci/check-auth-url-token-discipline.mjs — the SEC-3 / D-43 guard that
// keeps the Supabase client from consuming a session out of the URL fragment. It fails CI if any
// auth path sets detectSessionInUrl: true (the regression that re-opens the CSRF / session-fixation
// / token-leak finding). These tests run the REAL guard against throwaway fixtures and assert exit
// codes: a client pinned to false passes, each true form fails, the escape hatch passes, and a
// missing scan root fails CLOSED. The guard scans the relative roots src + supabase/functions, so
// fixtures steer it by running the real guard with cwd = the fixture root.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-auth-url-token-discipline.mjs");

afterAll(cleanupGuardFixtures);

function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

// Both scan roots must exist or the shared harness fails closed.
const base = {
  "src/_ok.ts": "export const ok = true;\n",
  "supabase/functions/_ok/index.ts": "export const ok = true;\n",
};

describe("check-auth-url-token-discipline guard (smoke)", () => {
  it("URLTOK-001: passes a client pinned to detectSessionInUrl: false", () => {
    const r = guardFixture({
      ...base,
      "src/integrations/supabase/client.ts":
        "export const supabase = createClient(url, key, { auth: { detectSessionInUrl: false, flowType: 'pkce' } });\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("URLTOK-002: FLAGS detectSessionInUrl: true", () => {
    const r = guardFixture({
      ...base,
      "src/integrations/supabase/client.ts":
        "export const supabase = createClient(url, key, { auth: { detectSessionInUrl: true } });\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("URLTOK-003: FLAGS detectSessionInUrl:true with no space", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/x/index.ts":
        "const c = createClient(u, k, { auth: { detectSessionInUrl:true } });\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("URLTOK-004: does NOT flag a comment that says detectSessionInUrl:false", () => {
    const r = guardFixture({
      ...base,
      "src/contexts/AuthContext.tsx":
        "// With detectSessionInUrl:false the SDK will not auto-consume #access_token fragments\nexport const x = 1;\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("URLTOK-005: the written-justification escape hatch (@safe-url-token) passes", () => {
    const r = guardFixture({
      ...base,
      "src/legacy/import-tool.ts":
        "// @safe-url-token — offline migration client, never mounted in the browser app\nconst c = createClient(u, k, { auth: { detectSessionInUrl: true } });\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("URLTOK-006: fails CLOSED when a scan root is missing", () => {
    const r = guardFixture({ "src/_ok.ts": "export const ok = true;\n" });
    expect(runGuard(r)).not.toBe(0);
  });

  it("URLTOK-007: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
