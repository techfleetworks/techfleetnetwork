# 20261207 — Isolate edge-function type-checking from the frontend package.json

- Status: Accepted
- Date: 2026-12-07
- Deciders: product owner (mdenner), engineering
- Ticket: (session) PR 02 CI remediation — `deno-check` reddened by a frontend dependency the edge functions do not use
- Related: 20261206-dependency-advisory-freeze-structural (the security pin that surfaced this), 20261110-deno-test-coverage (the sibling deno gate), 20261207-auth-reason-code-closed-list / 20261108-auth-activity-log (the PR 02 features this unblocked)

## Context

The blocking `deno-check` CI job type-checks every edge function with
`deno check supabase/functions/<fn>/index.ts`. Deno auto-discovers the repo-root `package.json`
(which has **no `workspaces` field**, so Deno treats the whole repository as a single npm project)
and resolves its **entire** dependency tree plus its `overrides` — eslint, emotion, babel, `tar`,
and the rest of the frontend toolchain — even though edge functions import none of it. They import
only `npm:@supabase/supabase-js` and URL/`npm:` specifiers `[observed: deno check on
record-auth-activity resolved only tslib/ws/@types/*; the frontend tree disappears under
DENO_NO_PACKAGE_JSON=1]`.

On 2026-12-07 this turned a **frontend** security pin into an edge-function CI failure: PR #540
added `"tar": "^8.1.4"` to `package.json` `overrides`. `tar@8.1.4` had been published
`2026-12-06T22:04:59Z`, so for ~24h Deno's **minimum-dependency-age policy** (default 24h, a
supply-chain control that refuses freshly published versions) refused it with
`Could not find npm package 'tar' matching '^8.1.4'`. The `deno-retry` helper misclassified this as
a transient registry blip and retried 5× to a 10-minute timeout. The failure had **zero** relation
to the code under test, and it would recur for every function-touching PR whose window overlaps a
fresh frontend pin `[observed: reproduced locally with Deno 2.9.4; deno-check green on main/dependabot
branches that do not change functions]`.

The production path does **not** have this problem: `supabase functions deploy <name>` bundles each
function with Deno's own per-function resolution and never reads the root `package.json`. Only the
CI type-check diverged from how functions actually run.

## Considered options

1. **Set `DENO_NO_PACKAGE_JSON=1` on the deno-check job (chosen).** Deno skips `package.json`
   discovery, so the type-check resolves only what each function imports — matching the deploy path.
2. **Relax Deno's min-dep-age on the type-check (`--min-dep-age 0`).** Rejected: it disables a
   supply-chain control to force green — the exact "weaken a gate" move the architecture gate forbids
   (the auto-mode classifier also refused it).
3. **Wait for the pinned version to age past 24h.** Rejected: not structural; the failure recurs on
   the next fresh pin, and a ~7h red gate blocks unrelated work meanwhile.
4. **A functions-scoped `deno.json` / `nodeModulesDir: "none"` / local `minimumDependencyAge`.**
   Rejected: does not isolate — Deno still walks up to the root `package.json` and applies its
   `overrides` regardless `[observed: all three tried locally, each still resolved tar]`.

## Decision

Add `DENO_NO_PACKAGE_JSON: "1"` to the `deno-check` job env in `.github/workflows/ci.yml`. The
edge-function type-check now resolves only each function's real imports, exactly as
`supabase functions deploy` does.

## Consequences

- **No supply-chain control is weakened.** Deno's minimum-dependency-age policy still applies to the
  packages the functions actually import; we only stop resolving frontend packages they never use or
  ship. The frontend's own supply chain is still gated by `dependency-advisories`, `dependency-review`,
  `CodeQL`, `secret-scan`, and `stryker` on the real build.
- **The whole failure class is gone.** No frontend dependency change can red edge-function
  type-checking again, for any of the ~128 functions — not just the one in this PR.
- **The type-check still catches real defects.** A planted type error still fails under isolation
  `[observed: `const n: number = "not a number"` → "Type checking failed", exit 1]`.
- **Cost / limit.** `deno-check` no longer validates edge functions against the root `package.json`
  overrides — acceptable, because functions do not consume those deps. A function that itself pins a
  <24h-old `npm:` package it genuinely imports could still be age-blocked; that is correct, rare, and
  now legible rather than hidden behind a frontend dependency.
- **Confirmation.** `src/test/regression/deno-functions-isolated.test.ts` fails closed if the env var
  is removed from `ci.yml`, and carries a discrimination case (ISO-004) proving the check detects the
  regression (verifiable-quality-gates). Follow-up (not in this change): teach `deno-retry` to treat a
  minimum-dependency-age block as non-transient so it fails fast instead of retrying to timeout.
