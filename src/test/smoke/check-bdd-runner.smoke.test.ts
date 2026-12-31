// Smoke + discrimination coverage for scripts/ci/check-bdd-runner.mjs — the executable-Gherkin
// gate (docs/adr/20261110-gherkin-executable-runner.md, re-audit RP-G / BDD-1·BDD-2).
//
// The machine datastore is DERIVED in-memory, not committed (ADR 20261213-generated-bdd-index-not-
// committed): the guard derives the index from the .feature files and validates that derivation
// directly, then reconciles it against the one committed view, features/INDEX.md. It fails closed if a
// feature has no declared audience, the executable set is empty (vacuous green), the human view omits
// or misreports a feature, or — since ADR 20261206-auth-rebuild-test-cutover — the auth contract goes
// dark (any @auth feature exists but none executes). The old "an auth feature would execute" rule is
// RETIRED; auth now runs in this gate. (The committed-datastore byte-drift and .prettierignore checks
// were removed with the committed file — committing it is now its own guard,
// check-generated-bdd-index-uncommitted.mjs, with its own smoke test.)
//
// This test (a) execs the REAL guard against the real repo so check-guard-has-test credits it, and
// (b) proves the gate actually DETECTS, as the verifiable-quality-gates property requires:
//   - a fixture whose features are all @pending (empty executable set) reds (vacuous green),
//   - the auth surface going dark reds for the RIGHT reason — exit 1 + the auth-live message, not
//     merely non-zero (BDD-R5), and the positive control passes (BDD-R6),
//   - an UNTAGGED but pending auth-rebuild feature still reds, so the auth-live rule detects auth by
//     PATH too (BDD-R7).
// A neutralized guard (always exit 0) would make every discrimination case fail.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-bdd-runner.mjs");
const EMITTER = resolve(REPO, "scripts/ci/emit-bdd-index.mjs");

const tmps: string[] = [];
afterAll(() => {
  for (const t of tmps) rmSync(t, { recursive: true, force: true });
});

function run(args: string[], env?: NodeJS.ProcessEnv): number {
  try {
    execFileSync("node", args, { stdio: "pipe", env: { ...process.env, ...env } });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

// Like run(), but returns the exit code AND the captured output, so a discrimination test can assert
// the guard failed for the RIGHT reason (exit 1 + the rule's message), not merely "non-zero" — which
// a die() (exit 2) or a fixture error would also satisfy.
function runCapture(args: string[], env?: NodeJS.ProcessEnv): { code: number; out: string } {
  try {
    const stdout = execFileSync("node", args, { stdio: "pipe", env: { ...process.env, ...env } });
    return { code: 0, out: stdout.toString() };
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

// Build a throwaway fixture repo containing the named real feature files (copied at their real
// relative paths so the hard-coded FEATURE_AUDIENCES map resolves), then generate a matching
// (non-stale) datastore into it. Returns the fixture root. `overrides` lets a test substitute the
// CONTENT of a real-path feature (e.g. tag an @auth feature @pending to make it non-executable) while
// keeping its real path so FEATURE_AUDIENCES still resolves — needed to isolate one rule.
function makeFixture(featureRelPaths: string[], overrides: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "bdd-fixture-"));
  tmps.push(root);
  for (const rel of featureRelPaths) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    const content = rel in overrides ? overrides[rel] : readFileSync(join(REPO, rel), "utf8");
    writeFileSync(dest, content);
  }
  const env = { BDD_INDEX_ROOT: root };
  // The datastore is DERIVED in-memory, not committed (ADR 20261213-generated-bdd-index-not-committed):
  // the guard no longer reads a committed features/bdd-index.json, so the fixture does not write one.
  // We still run the emitter to build a faithful INDEX.md (the one committed view the guard reconciles).
  const json = execFileSync("node", [EMITTER, "--json"], {
    env: { ...process.env, ...env },
  }).toString();
  mkdirSync(join(root, "features"), { recursive: true });
  // INDEX.md must list every feature path AND its status + `<exec> / <total>` count (the guard
  // reconciles the human view too). Build a faithful row per feature from the generated datastore.
  const idx = JSON.parse(json) as {
    features: {
      path: string;
      status: string;
      scenarios: { executable: number; total: number };
      audiences: string[] | null;
    }[];
  };
  const rows = idx.features
    .map(
      (f) =>
        `| ${f.status} | ${f.scenarios.executable} / ${f.scenarios.total} | ${(f.audiences ?? []).join(", ")} | ${f.path} |`
    )
    .join("\n");
  writeFileSync(join(root, "features/INDEX.md"), "# fixture\n\n" + rows + "\n");
  return root;
}

describe("check-bdd-runner (smoke)", () => {
  it("BDD-R1: the real repo's datastore reconciles with the .feature files (exec'd directly so check-guard-has-test credits scripts/ci/check-bdd-runner.mjs)", () => {
    try {
      execFileSync("node", [GUARD], { cwd: REPO, stdio: "pipe" });
      expect(true).toBe(true);
    } catch (e) {
      throw new Error(
        "real-repo check-bdd-runner failed — the BDD datastore is out of sync: " +
          String((e as { stdout?: Buffer }).stdout ?? "")
      );
    }
  });

  it("BDD-R2: a fixture with an executable feature + a freshly generated index PASSES", () => {
    const root = makeFixture(["supabase/functions/_shared/html-to-text.feature"]);
    expect(run([GUARD], { BDD_INDEX_ROOT: root })).toBe(0);
  });

  it("BDD-R4: an ALL-PENDING fixture (empty executable set) makes the guard RED — proves the anti-vacuous-green check", () => {
    // figma-extract is @pending at the feature level → zero executable scenarios.
    const root = makeFixture(["supabase/functions/_shared/figma-extract.feature"]);
    expect(run([GUARD], { BDD_INDEX_ROOT: root })).not.toBe(0);
  });

  it("BDD-R5: the AUTH SURFACE GOING DARK makes the guard RED for the right reason — proves the inverted rule 3 (ADR 20261206-auth-rebuild-test-cutover)", () => {
    // A non-auth executable feature keeps the overall executable set non-empty (rule 4 satisfied), so
    // the ONLY thing wrong is that the lone @auth feature is @pending → zero auth-executable scenarios.
    // That isolates rule 3. We assert exit code 1 AND the rule-3 message, so a die() (exit 2) or a
    // fixture error cannot masquerade as this detection (verifiable-quality-gates: fail for the right reason).
    const AUTH = "src/features/auth-rebuild/auth-settings-registry.feature";
    const real = readFileSync(join(REPO, AUTH), "utf8");
    const pendingAuth = real.replace(/^@auth\b/m, "@auth @pending");
    expect(pendingAuth).not.toBe(real); // guard against a silent no-op substitution
    const root = makeFixture(["supabase/functions/_shared/html-to-text.feature", AUTH], {
      [AUTH]: pendingAuth,
    });
    const { code, out } = runCapture([GUARD], { BDD_INDEX_ROOT: root });
    expect(code).toBe(1); // a rule violation, not a die (exit 2) or a fixture error
    expect(out).toMatch(/NONE execute/); // failed because rule 3 fired, not for some other reason
  });

  it("BDD-R6: an executable @auth feature alongside a non-auth one PASSES — the live auth surface is accepted", () => {
    // The positive case for rule 3: the real (executable) auth feature satisfies 'auth surface live'.
    const root = makeFixture([
      "supabase/functions/_shared/html-to-text.feature",
      "src/features/auth-rebuild/auth-settings-registry.feature",
    ]);
    expect(run([GUARD], { BDD_INDEX_ROOT: root })).toBe(0);
  });

  it("BDD-R7: an UNTAGGED auth-rebuild feature that is pending still reds — rule 3 detects auth by PATH, not only the @auth tag", () => {
    // Strip the @auth TAG and make the registry feature @pending. It is now an auth feature ONLY by its
    // path (src/features/auth-rebuild/**) and contributes no executable scenario. The guard must still
    // red — a new auth feature cannot dodge the live-surface rule by omitting the tag.
    const AUTH = "src/features/auth-rebuild/auth-settings-registry.feature";
    const real = readFileSync(join(REPO, AUTH), "utf8");
    const untaggedPending = real.replace(/^@auth\b/m, "@pending"); // replaces the tag line, not the comment
    expect(untaggedPending).not.toBe(real);
    const root = makeFixture(["supabase/functions/_shared/html-to-text.feature", AUTH], {
      [AUTH]: untaggedPending,
    });
    const { code, out } = runCapture([GUARD], { BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/NONE execute/);
  });
});
