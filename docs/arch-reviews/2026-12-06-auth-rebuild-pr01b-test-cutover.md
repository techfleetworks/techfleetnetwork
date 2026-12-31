# Arch review — Auth rebuild PR 01b (test cutover)

- Date: 2026-12-06
- Ref: `feat/auth-rebuild-test-cutover` (vs `feat/auth-rebuild-foundation`)
- Review mode: fresh-context subagent (general-purpose), relayed by `judge-arch`
- Verdict: **PASS** — 6 findings (0 high), all applied and re-verified this session; 0 open.
- ADR: `docs/adr/20261206-auth-rebuild-test-cutover.md`

## Scope

Make the auth BDD executable in CI (drop `not @auth` from `cucumber.mjs`), retire the 20-file
old-implementation auth suite wholesale, and replace its coverage with design-accurate tests:

- strengthen the executable settings-registry tests to `ASR-001..014` (full strict + boundary
  discrimination against the D-72 value registry);
- author the live flows (sign in/up, confirm, password reset request/complete, recovery link, sign
  out, session lifecycle, two-step, Google OAuth, enumeration resistance) as **committed `@pending`
  BDD** under `src/features/auth-rebuild/flows/**`, from the Decision Record (D-1..D-80);
- **invert** `check-bdd-runner.mjs` rule 3: the auth BDD surface must stay LIVE (>=1 auth feature
  executes) and can never silently revert to zero;
- update `CLAUDE.md`, `.github/workflows/ci.yml`, and the datastore (`features/bdd-index.json` +
  `INDEX.md`).

The owner directed the wholesale retirement + new-from-requirements coverage three times in this
session, each time with the live-flow regression-gap evidence (recorded in the ADR Consequences).

## The four questions (matrix verdicts)

- **Boundary** — cleared. Guard logic lives in `scripts/ci`; BDD specs in `auth-rebuild/flows`; no
  business rule moved into a handler/UI. Deletions remove tests only; live `src/features/auth/**`
  flow code is untouched aside from two comment-only edits.
- **Data ownership** — cleared. `emit-bdd-index.mjs` stays the single source deriving
  `bdd-index.json`; `INDEX.md` is the hand-view reconciled by rule 5 (status + count + audiences).
  The coupling snapshots (`auth-warn-snapshot.json`, `raw-invoke-grandfather.json`) **shrank** as the
  deleted tests' entries were removed — budget 48 -> 32.
- **Dependency direction** — cleared. `check-bdd-runner` imports `buildIndex` (no hand-rolled walk);
  guards read only committed files; no web concern in the guard or the domain BDD.
- **Error handling** — cleared. F5 fixed: `collectFeatures`/`statSync` catch is now ENOENT-only and
  fails closed (`die`) on every other error.

## Findings (all fixed + re-verified)

| ID  | Q              | Sev | Fix                                                                                                                                                                   |
| --- | -------------- | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | under-eng      | med | Rule 3 detects auth by `@auth` tag **or** `src/features/auth-rebuild/` path; real repo must contain >=1 auth feature (fixture runs exempt). Discrimination: `BDD-R7`. |
| F2  | boundary       | med | Guard message/header/success reworded — "surface RUNS, not that any specific flow is covered"; success shows auth executable count.                                   |
| F3  | error-handling | med | `BDD-R5` now asserts exit **1** AND `/NONE execute/` (fails for the right reason) via `runCapture()`.                                                                 |
| F4  | ownership      | low | Rule 5 also reconciles the INDEX.md **audiences** column; `makeFixture` emits it.                                                                                     |
| F5  | error-handling | low | `emit-bdd-index` catch is ENOENT-only; all other errors `die` (fail-closed).                                                                                          |
| F6  | under-eng      | low | All 5 live source comments pointing at deleted tests reworded to cite the ADR and where coverage is re-established; ADRs/audit snapshots left immutable.              |

## Evidence (re-runnable)

- `node scripts/ci/arch-gate.mjs --changed` -> PASS, 13 files, exit 0
- `npm run check:architecture` -> PASS, exit 0
- `node scripts/ci/check-bdd-runner.mjs` -> exit 0: 26 features reconciled, 11 executable, auth
  surface live (3 executable across 12 auth features), 220 pending
- `npx vitest run check-bdd-runner.smoke` -> `BDD-R1..R7` 7/7 passed
- `npx vitest run auth-settings.registry.test.ts` -> `ASR-001..014` 14/14 passed
- `npx vitest run src/test/lib/security-redirect.test.ts` -> passed
- `npm run typecheck` -> exit 0 (no broken imports after the 20 deletions)
- `npx eslint <changed .ts/.tsx>` -> exit 0 (`flows/*.feature` and `*.md` are not eslint-lintable)

## Honest limit

The guard enforces that **an** auth feature runs, which is necessary but not sufficient: it cannot
tell "settings covered" from "login covered". Until each live flow is rebuilt (PRs 06-22), a change
to the old `src/features/auth/**` flow code has **no executable gate** — the re-coverage worklist is
the 11 committed `@pending` specs, and CLAUDE.md now requires old-flow changes to be proven by a
fresh repro. Owner-accepted (3x, this session).
