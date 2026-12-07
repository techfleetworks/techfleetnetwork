# ADR 20261206 — Clear the dependency-advisory merge freeze by upgrade (not waiver), and wire the baseline-drift signal into the main-failure alert so it can never silently re-freeze

- Status: Proposed
- Date: 2026-12-06
- Deciders: Morgan Denner (owner) — "make this structurally impossible to fail again"
- Epic: Security / Supply-chain / CI gates
- Related:
  - `scripts/ci/check-dependency-advisories.mjs` — the blocking `dependency-advisories` gate (FULL on push/schedule/local, DELTA on PRs).
  - `security-advisories.waivers.json` — the expiring waiver allow-list (the ONLY bypass).
  - `package.json` (`overrides`) + `package-lock.json` — the fix surface.
  - `.github/workflows/main-failure-alert.yml` + `scripts/ci/check-alert-coverage.mjs` — the structural half (drift now alerts).
  - ADR-0041 (gate + waiver model), **ADR-0066** (fix-via-override precedent), **ADR-0068** (delta gate; its "someone must watch the red push/weekly build" limit is what this ADR closes), ADR 20261110-alerting-cannot-go-dark (the alert this extends).

## Context

The required `dependency-advisories` check was RED on `main`'s push and weekly-schedule runs from 2026-11-25
onward (6 consecutive FULL-mode failures, incl. the 2026-11-30 scheduled run on HEAD `d8c71c423`). `npm audit`
runs against a **live, ever-growing** advisory database, so the same unchanged lockfile had drifted to **39
unwaived advisories** with no code change: `tar` ×21, `vite` ×5, `dompurify` ×5, `cross-spawn` ×3, `glob` ×3,
`minimatch` ×2 (the 7 `brace-expansion` advisories are owned by PR #539 and are out of scope here).

ADR-0068's delta gate already stops this drift from blocking **unrelated PRs** — confirmed by the run history
(every dep-unchanged PR's `dependency-advisories` check is green; only the `push`/`schedule` runs on `main` are
red). But ADR-0068 named one honest limit: _"`main`'s dependency-advisory health is now signaled by a red
push/weekly build … someone must watch that signal."_ **Nobody did, for ~2 weeks,** so the baseline rotted — a
red required check on `main` and a growing backlog. That is the structural failure this ADR fixes, on two axes:
burn the baseline to zero **by upgrade**, and make the drift signal **page a human automatically** so it can
never again accumulate silently.

## Decision drivers

- **Real fix over waiver** (`CLAUDE.md`, ADR-0066): where a patched version exists, upgrade; reserve waivers for
  genuine no-upstream-fix cases. A waiver hides a _fixable_ vulnerability.
- **Never weaken the gate.** The FULL gate stays fully blocking on `main`; coverage and severity are unchanged.
  "Structurally impossible to fail again" is achieved by **removing the vulnerable code** and **surfacing drift**,
  not by making the gate report-only.
- **Smallest change; match the surrounding code.** `overrides` is already this repo's transitive-pin mechanism;
  `main-failure-alert.yml` is already this repo's "a main failure must reach a human" mechanism.
- **Close the human-dependency loop.** A signal that depends on a person remembering to look is not structural.

## Decision

### 1. Burn the baseline to zero — by upgrade (37 of the 39), waiver for none that has a patch

All 39 in-scope advisories have a patched upstream version, so **every one is fixed via npm `overrides`** (floors
raised above the vuln range, re-resolved into the lockfile). **No new waiver was added.**

```jsonc
// package.json > overrides  (changed/added)
"glob": "^14.0.8",        // was ^13.0.6 — 13.x is <=14.0.5 (vuln); 14.0.8 clears glob ×3
"minimatch": "11.0.10",   // was { ".": "10.2.5" } — 10.2.5 is in 7.0.0–11.0.7 (vuln); 11.0.8+ patches ×2.
                          //   FLAT (not { "." }) + dropping the eslint-plugin-jsx-a11y nested ^3.1.2 pin forces
                          //   ONE minimatch everywhere, eliminating the minimatch@3.x copies that crash eslint
                          //   against brace-expansion@5 ("expand is not a function"). See §Cross-cutting.
"cross-spawn": "^7.1.2",  // new — 7.0.0–7.1.0 vuln; 7.1.2 patches ×3 (stays in major 7)
"tar": "^8.1.4",          // new — <=8.0.1 vuln; 8.1.4 patches the node-tar ×21
"dompurify": "^3.5.1",    // was ^3.4.16 — <=3.4.18 vuln; 3.5.1 patches ×5 (RUNTIME sanitizer — must be fixed)
"vitepress": { "vite": "^6.4.6" } // was ^6.4.3 — vite <=6.4.3 vuln; 6.4.4+ patches vite ×5 and stays in the
                                  //   vite 6.x line vitepress 1.6.4 supports (a real fix, not a waiver)
```

The `vite` ×5 initially looked unpatchable (`npm audit` reported `fixAvailable:false` because the main fix path is
vite 7, which vitepress can't take). Checking the GitHub advisory DB per-GHSA showed **all five are also patched in
`vite@6.4.4`** (`<= 6.4.3 → 6.4.4`), inside vitepress's supported range — so it is an upgrade, not a waiver.

### 2. Housekeeping on the pre-existing waivers (remove the 25-day re-freeze landmine)

Both standing waivers expired **2026-12-31** — 25 days out — and the FULL gate **fails on any expired waiver,
needed or not**. Left alone, that is a scheduled re-freeze. So:

- **`braces` (GHSA-vfj7-8cjw-p6xm): removed.** `npm audit` no longer reports `braces` anywhere in the tree
  (verified: `braces present: false`) — the waiver is dead, and a dead-but-expired waiver fails the gate. Pruned
  per the ADR-0066 addendum precedent.
- **`quill` (GHSA-v3m3-f69x-jf25): renewed to 2027-06-30.** Still genuinely unpatchable — `react-quill-new@3.8.3`
  (the latest) still depends on `quill@~2.0.3`, and the advisory's `first_patched_version` is **NONE** as of
  2026-12-06. Runtime, but mitigated defense-in-depth (DOMPurify strict allow-list in `src/lib/security.ts` +
  `sanitize_user_html` DB trigger). The expiry is extended so the still-valid waiver does not lapse into a
  spurious freeze in 25 days.

### 3. Structural: wire the baseline-drift signal into the main-failure alert

Add **"Security"** to the watched workflows in `.github/workflows/main-failure-alert.yml` (and to `DEFAULT_CRITICAL`
in its lockstep guard `scripts/ci/check-alert-coverage.mjs`). A FULL-mode `dependency-advisories` (or secret-scan)
failure on `main` — the push build or the Monday schedule — now fires the existing Discord→GitHub-issue alert
(ADR 20261110), exactly as a Deploy/CI failure does. This closes ADR-0068's "someone must watch the red build"
limit: the watch is now automatic, so a newly-published advisory on an unchanged dep is **surfaced to a human as a
tracked alert within a week**, never left to silently accumulate into a freeze.

## Cross-cutting: the eslint / minimatch / brace-expansion crash

`npm run lint` crashed on `main` with `TypeError: expand is not a function` (the ESLint failure PR #539 is open to
fix). Cause: the eslint toolchain (`eslint`, `@eslint/config-array`, `@eslint/eslintrc`, `eslint-plugin-jsx-a11y`)
pinned `minimatch@3.1.5`, whose CJS `minimatch.js` does `require('brace-expansion')()` — but `brace-expansion@5`
(a repo-wide override) exports a named `.expand`, not a callable default. The `minimatch: { "." }` form plus the
`eslint-plugin-jsx-a11y: { minimatch: "^3.1.2" }` nested pin kept those 3.x copies alive. Moving to a **flat**
`minimatch: "11.0.10"` and **removing** the jsx-a11y nested pin forces a single minimatch across the tree,
eliminating every 3.x copy, so `brace-expansion@5` only ever meets `minimatch@10/11` (which import `{ expand }`
correctly). This is the same mechanism as PR #539 (flat minimatch + drop the nested pin) but at `11.0.10` — the
**patched** floor — so it fixes the ESLint crash **and** the minimatch ×2 advisory at once, whereas #539's `10.2.5`
would re-introduce the advisory. See §Coordination.

**Regression guard (so the crash cannot silently return).** The flat `minimatch@11` fix is correct but could be
undone by a future override/Dependabot change that reintroduces a `minimatch@3` while `brace-expansion@5` is
global. To make that structurally impossible, this PR also lands a committed critical-lane guard
`scripts/ci/check-eslint-minimatch-brace-expansion-compat.mjs` (`// ci-lane: critical`, auto-wired into the derived
lint-arch matrix) with a 9-case discrimination smoke test
(`src/test/smoke/check-eslint-minimatch-brace-expansion-compat.smoke.test.ts`, BEC-001..009). It reads the
committed `package-lock.json`, finds every `minimatch@3.x`, resolves the `brace-expansion` each would load, and
**fails CI** if any pairs with `brace-expansion@>=3` (the object-export crash combo) — failing closed if the
lockfile is missing/unparseable or contains no minimatch. BEC-009 asserts the real committed lockfile passes.
(Ported from PR #539, which is closed in favour of this PR; the version-agnostic guard protects both the
`minimatch@11` approach here and any future patched-brace-expansion scoping.)

## Security model — why this is not a weakening

- **Vulnerable code removed, not annotated.** 37 advisories cleared by pinning patched versions; the installed
  tree no longer contains the vulnerable code (stronger than a reachability waiver).
- **No gate weakening.** FULL stays fully blocking on `main`; DELTA still blocks any PR-introduced advisory; the
  whole tree is still audited at every severity. The added alert is a _detection_ channel, not a bypass.
- **Waiver file shrinks, not grows.** Net −1 waiver (braces pruned; quill renewed; zero added).
- **`vite ×5` are dev/docs-only anyway** (defense-in-depth): the flagged `vite@6.4.6` is under `vitepress` (a
  devDependency docs site). `npm ls --omit=dev` lists no `vitepress`/`vite@6`, and this app ships a static Vite
  bundle served by nginx with no prod Node server (`CLAUDE.md` §Commands) — but they are **fixed**, not waived.

## Alternatives considered

- **Waive the 39 as dev/build-only.** Rejected: patched versions exist for all; ADR-0066's rule is upgrade, not
  waive. `dompurify` is a runtime sanitizer — waiving it would be indefensible.
- **Waive the `vite ×5` (npm said `fixAvailable:false`).** Rejected after checking the advisory DB per-GHSA:
  `vite@6.4.4` patches all five inside vitepress's range. `fixAvailable:false` was npm pointing at the vite-7 path.
- **Make the FULL run report-only so `main` is never red.** Rejected — that weakens the baseline gate
  (`CLAUDE.md` forbids). "Impossible to fail" is delivered by removing the vulns + auto-alerting drift, not by
  blinding the gate.
- **A scheduled job that auto-raises override floors / opens a remediation PR.** Rejected as over-engineering now
  (`CLAUDE.md`: don't build for a future you don't have). Dependabot covers direct-dep patches; transitive
  override-floor bumps (the class that drifted here) are surfaced by the new alert and done by hand, as here. Noted
  as a possible future step, not built.
- **Keep `minimatch 10.2.5` (PR #539) to minimize churn.** Rejected: `10.2.5` is in the vulnerable range; it would
  re-red this gate. `11.0.10` fixes the crash and the advisory together.

## Consequences

**Good**

- `dependency-advisories` is green locally in FULL mode (0 unwaived); `main`'s push/schedule run goes green.
- The vulnerable code is gone from the tree; the runtime `dompurify` path is on a patched sanitizer.
- Baseline drift can no longer rot silently — it pages a human within a week (the structural guarantee).
- `npm run lint` is unblocked (the ESLint crash is fixed in-branch).

**Trade-offs / honest limits**

- `overrides` floors still need occasional maintenance when upstream patches land; the gate going red is the
  feedback loop that catches a stale floor — now amplified into an actual alert instead of a silent badge.
- Forcing a single `minimatch@11` across the eslint toolchain is a 3.x→11 jump for those consumers; validated by a
  clean `npm run lint` (exit 0) + the full unit suite in CI. If a future eslint plugin needs 3.x, it surfaces at
  install.
- The weekly-schedule alert can only fire for a repo that can open issues / reach Discord — same bound as
  ADR 20261110 (its Limitations section).

**Rollout (`release-deployment-safety`)**

- `package.json` + `package-lock.json` + `security-advisories.waivers.json` + two CI files. No app-code, schema, or
  edge-function change; no deploy-behavior change for users (dev/CI/build deps + a docs-site vite). Rollback = revert.

## Coordination (PR #539)

PR #539 (`fix/eslint-brace-expansion-override`) fixes the same ESLint crash with flat `minimatch: 10.2.5`. That
value is **vulnerable** to the two minimatch GHSAs this ADR clears, so the two branches must not both land their
own minimatch value. Resolution: **this PR's `minimatch: 11.0.10` supersedes #539's `10.2.5`** (fixes crash +
advisory); whichever merges second rebases onto the other, keeping `11.0.10`. The #539 session has been notified.

## Confirmation

- **Gate (the deliverable):** `node scripts/ci/check-dependency-advisories.mjs` exits **0** (FULL) —
  "1 advisory examined across 2 vulnerable package path(s); 1 waived, 0 introduced" (only the renewed `quill`).
  Before: 39 unwaived. After: 0 unwaived.
- **Alert coverage:** `node scripts/ci/check-alert-coverage.mjs` exits 0 — "7 critical workflows watched … live
  GitHub-issue fallback present"; its smoke test (`check-alert-coverage.smoke.test.ts`) stays green.
- **Lint / build:** `npm run lint` exits 0 — 739 warnings, **0 errors** (the `expand is not a function` ESLint
  crash is gone; minimatch is a single `11.0.10` copy, no `3.x` left). `npm run build` succeeds (`✓ built in
2m 32s`; post-build smoke passed; prerender wrote 3 routes).
- **Architecture gate (both halves):** `npm run check:architecture` exits 0 ("scanned 4 file(s), PASS"); `judge-arch`
  returns **PASS, 0 findings** (fresh-context subagent, full 6-file × 4-question matrix; dependency-config + CI-workflow
  change only; no boundary/data-ownership/dependency-direction/error-handling surface moved). Logged in
  `docs/arch-reviews/log.jsonl`.
