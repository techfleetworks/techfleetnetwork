# ADR 20261213 — Generated BDD datastore is derived in CI, not committed

- Status: Accepted
- Date: 2026-12-13
- Deciders: TechFleet (owner), relayed via the auth-rebuild session group
- Related: ADR 20261213-arch-review-log-per-file (the sibling acute fix — same conflict class, the
  shared arch-review ledger); ADR 20261110-gherkin-executable-runner (introduced `bdd-index.json`);
  ADR 20261207-auth-requirement-traceability (`requirement-map.json` / `requirements-snapshot.json`,
  named below as the tracked remaining magnets); `check-bdd-runner.mjs`;
  `check-generated-bdd-index-uncommitted.mjs`; `check-no-bom.mjs` (the `git ls-files` guard precedent).

## Context

The arch-review ledger (sibling ADR) was one instance of a broader class the owner asked us to fix at
the root, not band-aid: **every PR writes to the same shared bookkeeping file, so each PR that merges
mechanically re-conflicts every other open PR on that file** — a *manufactured* cascade with no
real source disagreement behind it. We inventoried the conflict-magnet non-source files across the
open auth wave and classified each by its **nature**, because the right de-contention differs by kind:

- **Generated / derived artifact** → do not commit it; regenerate and validate in CI.
- **Append-only ledger** → one file per entry (the sibling ADR's fix).
- **Hand-edited shared registry** → split by ticket/owner so parallel tickets touch different files.

`features/bdd-index.json` is squarely the **generated** kind. It is derived from the `.feature` files
by `scripts/ci/emit-bdd-index.mjs` (`buildIndex()`), and it has **no runtime consumer** — the
cucumber runner globs `.feature` files and filters by tag; it never reads the index (the only
references in `cucumber.mjs` and the step definitions are comments). Its sole code consumers were
`check-bdd-runner.mjs` (a byte-for-byte drift compare against a fresh derivation) and that guard's
smoke-test fixture. So every feature PR regenerated it, committed a different copy, and re-conflicted
every other open feature PR on it — a conflict with **zero** information in it, because the file is a
pure function of the `.feature` files that are themselves in the diff.

## Decision

1. **Stop committing `features/bdd-index.json`.** Add it to `.gitignore` and `git rm --cached` it.
   Remove its `.prettierignore` and `.gitattributes` entries (both existed only to keep the *committed*
   copy byte-stable). Regenerate on demand with `npm run emit:bdd-index` (a thin redirect over the
   existing `--json` mode — no new generator code).
2. **CI derives and validates it in memory.** `check-bdd-runner.mjs` no longer reads a committed file.
   It derives the index fresh via `buildIndex()` (the single source of truth) and validates that
   derivation directly — audience enumeration, the auth-surface-live rule, the non-vacuous-executable
   rule — and still reconciles it against the one committed human view, `features/INDEX.md`. Removing
   the committed copy removes the byte-drift class entirely: there is nothing to drift, no
   formatter-rewrite trap, and no "stale index" build break on parallel PRs.
3. **Forbid re-committing it.** A new blocking guard `check-generated-bdd-index-uncommitted.mjs`
   (`ci-lane: bespoke`, in the `bdd` job) fails CI if `features/bdd-index.json` appears in
   `git ls-files`. `.gitignore` stops it *entering* a clean checkout; this guard stops it *re-entering*
   — a branch cut before the removal still tracks it, or someone `git add -f`s it. The guard is a list
   (`FORBIDDEN`), so a future de-committed generated artifact is forbidden by adding one path.

## Tracked remaining conflict-magnets (the root fix is complete *by plan*, not in this PR)

This PR de-contends the **one truly-generated** magnet. Three hand-edited magnets remain and are named
here so their deferral is tracked, not silent. **This session owns the follow-up PR that resolves
them**, scheduled for after the auth wave settles.

- **`features/auth-rebuild/requirement-map.json`** and
  **`features/auth-rebuild/requirements-snapshot.json`** — hand-edited auth-traceability registries,
  the source of truth for `check-auth-requirement-traceability.mjs` (ADR 20261207). Every auth ticket
  edits them, so parallel auth PRs collide on them.
- **`features/INDEX.md`** — reclassified. It was assumed generated, but it is **hand-authored**: a
  derivable feature table embedded in editorial prose (run instructions, status vocabulary, a
  per-release pending-backlog narrative) that `emit-bdd-index.mjs` does not and should not produce.
  Its *table* churns like a generated file; its *prose* is human. It therefore belongs with the
  hand-edited batch, not the generated one.

**Why sequenced after the wave, not now:** 5+ auth PRs are open and actively write these three files.
Splitting the registries per-ticket and refactoring `check-auth-requirement-traceability.mjs` —
the guard that gates the *entire* auth rebuild — mid-wave would itself re-conflict every one of those
open PRs and churn an auth-critical guard while it is load-bearing. That is the precise risk the owner
flagged ("do not refactor the auth-critical traceability guard or split its registries mid-wave").
De-contending them now would manufacture the very conflicts we are removing.

**The owned post-wave PR (this session) will:**
1. Split `requirement-map.json` + `requirements-snapshot.json` into **one shard per AUTH-BDD ticket /
   owner**, under a directory, so parallel tickets write different files.
2. Refactor `check-auth-requirement-traceability.mjs` to read and merge the shards in memory (no
   behaviour change to its rules), with its own discrimination test proving the merge is non-vacuous.
3. Extract `INDEX.md`'s derived table into a generated, gitignored fragment (or regenerate the whole
   table section), keep the editorial prose committed, and retire `check-bdd-runner.mjs`'s INDEX.md
   reconciliation check accordingly.

Both **PR #565** (sibling arch-review ADR) and **this PR** are marked **"merge after the auth wave"**
in their PR bodies, to avoid re-homing churn on the open auth PRs.

## Considered options

- **(chosen) Do not commit the derived datastore; derive + validate in CI; guard against re-commit.**
  Removes the conflict by construction (nothing committed to conflict on), loses nothing (the file has
  no runtime consumer and is a pure function of the committed `.feature` files), and is enforced so it
  cannot silently regress. Cost: a developer who wants the file locally runs `npm run emit:bdd-index`.
- **Keep it committed, keep the byte-drift gate.** Rejected — the committed copy *is* the magnet; the
  drift gate makes it worse (every parallel PR must regenerate to stay green, guaranteeing the
  conflict). The derivation is validated directly without a committed copy.
- **Keep it committed but add a `.gitattributes merge=union` driver.** Rejected for the same reason as
  the sibling ADR: **GitHub ignores merge drivers when computing a PR's mergeability**, so the PR still
  shows conflicting, and a blind union of two regenerated JSON blobs is garbage anyway.
- **Fully generate `INDEX.md` into the emitter now.** Rejected — it is hand-authored prose, not a pure
  derivation; generating it would drop the editorial content, and editing it mid-wave re-conflicts open
  PRs. Deferred to the owned post-wave PR above.

## Scope limit (honest)

This kills the **manufactured** cascade for the generated BDD datastore: parallel feature PRs no longer
collide merely because each regenerated the same committed index. It does **not** — and must not —
stop two PRs that edit the same real source line (the same `.feature`, the same registry entry) from
conflicting; that is correct version control. The three named hand-edited magnets above are not solved
by *this* PR; they are solved by plan, in the tracked owned follow-up, deliberately sequenced after the
auth wave. Until then they remain conflict-prone, which is the lesser, bounded risk.

## Consequences

- **Positive:** parallel feature PRs can never again conflict on `features/bdd-index.json`. CI still
  fully validates the index (it derives it), so coverage is unchanged. One of the broader class's
  instances is removed by construction and guarded against regression.
- **Negative / trade-offs:** `features/bdd-index.json` is no longer in the repo, so a reader browsing
  GitHub must run `npm run emit:bdd-index` to see it (the human view `features/INDEX.md` stays
  committed). A PR branched before this removal that still tracks the file will fail the new guard and
  must `git rm --cached` it (the guard's message says exactly that). The three hand-edited magnets stay
  conflict-prone until the owned post-wave PR lands.

## Confirmation

- `src/test/smoke/check-generated-bdd-index-uncommitted.smoke.test.ts` builds real throwaway git repos
  and asserts the guard's exit codes: datastore untracked → 0; datastore tracked → 1 for the right
  reason (exit 1 + the "COMMITTED" message); nothing tracked → 2 (fail-closed). It is pinned by the
  discrimination meta-gate (`verify-guard-test-discrimination.mjs`), which reverts the guard to a no-op
  and requires the test to fail — the mechanical red-on-revert proof.
- `check-generated-bdd-index-uncommitted.mjs` runs in the blocking `bdd` job; `check-guards-wired.mjs`
  proves it is wired. `check-bdd-runner.mjs`'s own smoke test (minus the removed drift / `.prettierignore`
  cases) still proves it derives and validates the index and reconciles `features/INDEX.md`.
