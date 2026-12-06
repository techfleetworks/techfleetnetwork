# 20261206 — Eliminate minimatch@3 so the brace-expansion pin stops breaking ESLint repo-wide

- Status: Accepted
- Date: 2026-12-06
- Deciders: product owner (mdenner), engineering
- Related: Dependabot bump #537 (HEAD d8c71c423) that introduced the global override; CI `ci / gate` → `gate-verify` (the `npm run lint` step this unblocks).

## Context and problem statement

A Dependabot security bump added a top-level npm override pinning **every**
`brace-expansion` in the tree to `5.0.12`:

```json
"overrides": { "brace-expansion": "5.0.12" }
```

The pin carries the brace-expansion ReDoS fix, which is correct intent. But it is
applied with no version scope, and the tree contains four `minimatch@3.1.5` copies
(`eslint`, `@eslint/eslintrc`, `@eslint/config-array`, `eslint-plugin-jsx-a11y`) whose
`package.json` declares `brace-expansion: ^1.1.7`. `minimatch@3` is CommonJS and does
`const expand = require("brace-expansion")`, expecting the module export to be a
**function**. `brace-expansion@5` is ESM-first and its CommonJS entry exports an
**object**, so the call throws:

```
TypeError: expand is not a function
    at Minimatch.braceExpand (@eslint/config-array/node_modules/minimatch/minimatch.js:271)
```

This fires during ESLint's config-to-file matching, so **any** `eslint` invocation
crashes (exit 2) — including `npm run lint` (`eslint .`), which runs in the required
`ci / gate` → `gate-verify` job. The effect is repo-wide: lint cannot pass in CI, so no
PR can satisfy the required gate, and the fork-free pre-commit / pre-push hooks (which
run ESLint on changed files) also crash locally. It was masked only because the `CI`
workflow had not re-run on `main` since 2026-11-25 (the cache key busts on any
`package.json` change, so the next real `npm ci` run would have surfaced it).

`[observed]` the crash reproduces on `node node_modules/eslint/bin/eslint.js .` and on a
single file; `[observed]` the lockfile resolves all four `minimatch@3.1.5` copies'
`brace-expansion` to the single hoisted `5.0.12`.

## Decision

**Remove every `minimatch@3` from the tree by forcing a single flat `minimatch@10.2.5`
override, and keep `brace-expansion@5.0.12` global.** With no CommonJS `minimatch@3` left,
nothing in the tree calls `require("brace-expansion")` expecting a function, so the object
export of `brace-expansion@5` can never throw — and `brace-expansion` stays at `5.0.12`
everywhere, which is the version that carries the full 2026 ReDoS/DoS patch set:

```json
"overrides": {
  "minimatch": "10.2.5",
  "brace-expansion": "5.0.12"
}
```

(The prior `"minimatch": { ".": "10.2.5" }` pinned only the top-level copy; the flat form
`"minimatch": "10.2.5"` applies to every nested copy, which is what eliminates the
`minimatch@3.1.5` copies under `eslint-plugin-jsx-a11y` and the rest of the eslint stack.)

**What the regenerated tree actually does** (`[observed]` from the post-install lockfile):
exactly **one** `minimatch` package remains, at `10.2.5`; **zero** `minimatch@3`; and every
`brace-expansion` resolves to `5.0.12`. `minimatch@10` requires `brace-expansion@^5.0.5`, so
`minimatch@10` + `brace-expansion@5.0.12` is the single compatible pair across the whole
tree. ESLint, `@eslint/*`, `eslint-plugin-jsx-a11y`, and `glob` all consume `minimatch@10`.
`[observed]` `npm run lint` (`eslint .`) completes (exit 0, 739 pre-existing warnings, 0
errors) and ESLint's config-to-file matching — the code path that threw — runs clean.

**Why not the scoped `brace-expansion@1.1.12` approach.** The first cut of this fix kept
`minimatch@3` and scoped the eslint stack's `brace-expansion` to the patched 1.x release
`1.1.12`. It restored the function export and fixed the crash, but `1.1.12` is **not**
patched for the seven 2026 `brace-expansion` advisories that `5.0.12` fixes (GHSA-3jxr,
GHSA-mh99, GHSA-rgw5, GHSA-qhr7, GHSA-6j4f, GHSA-f886, GHSA-q2hr). Introducing `be@1.1.12`
therefore added seven advisories to `npm audit`, which the **required** `dependency-advisories`
ruleset check (`.github/workflows/security.yml`) fails on. Fixing one required gate by
breaking another is not a fix. Eliminating `minimatch@3` keeps `brace-expansion` at the
fully-patched `5.0.12`, so this approach fixes the crash **and** adds no advisories.
`[observed]` `main`'s own `npm audit` reports zero `brace-expansion` advisories on `5.0.12`.

## Considered options

1. **Force `minimatch@10` everywhere; keep `brace-expansion@5.0.12` (chosen).** Removes the
   crash at its root (no CJS `minimatch@3` to mis-call `brace-expansion`), keeps the full
   ReDoS/DoS patch set on every `brace-expansion`, and adds no advisories. Cost: relies on
   the eslint stack and `eslint-plugin-jsx-a11y` working on `minimatch@10`'s API —
   `[observed]` they do (full-project `eslint .` runs clean, jsx-a11y rules evaluate over the
   real `.tsx` tree). This option was _rejected in the first draft_ on an unverified fear of
   API breakage; verification showed the fear was unfounded, and it is strictly better than
   the scoped-`be` option because it introduces no advisories.
2. **Scope the eslint stack's `brace-expansion` to the patched 1.x `1.1.12`.** Fixes the
   crash but reintroduces seven 2026 `brace-expansion` advisories (above), failing the
   required `dependency-advisories` gate. Rejected: trades one required-gate failure for
   another.
3. **Remove the global `brace-expansion` pin and let npm resolve naturally.** Rejected: drops
   the explicit, auditable record that the advisory is addressed, and still leaves
   `minimatch@3` present (so the crash can reappear on any re-flatten).

## Consequences

- **Good:** `npm run lint` (and the pre-commit / pre-push hooks) run again; the required
  `ci / gate` can pass; `brace-expansion` stays fully patched at `5.0.12`, so this change
  adds **zero** advisories to `dependency-advisories`. `[observed]` the branch's unwaived
  advisory set is **identical to `main`'s** (set-diff of the gate's GHSA list, empty both
  ways) — so this PR is advisory-neutral. (It does **not** clear the two pre-existing
  `minimatch` advisories: `minimatch@10.2.5` is still flagged for GHSA-g3hv-75wg-m249 and
  GHSA-c859-jr93-m5j4, which remain the separate advisory-freeze work.)
- **Cost / to watch:** the flat `minimatch@10` override forces every consumer onto
  `minimatch@10`'s API. `[observed]` the current tree (ESLint, jsx-a11y, glob) works on it;
  a future dependency that needs `minimatch@3` semantics would break and must be handled
  explicitly. A Dependabot bump that reintroduces `minimatch@3` **and** re-flattens
  `brace-expansion` could revive the crash — the regression guard below is the defense.

## Confirmation

- `[observed]` `npm install` regenerates `package-lock.json`; the lockfile holds exactly one
  `minimatch` (10.2.5), zero `minimatch@3`, and `brace-expansion` uniformly `5.0.12`.
- `[observed]` `npm run lint` (`eslint .`) exits 0 (739 pre-existing warnings, 0 errors) —
  was exit 2 / `TypeError: expand is not a function`.
- `[observed]` the regression guard `scripts/ci/check-eslint-minimatch-brace-expansion-compat.mjs`
  exits 0, and its 9-case smoke test passes; the guard fails closed if any `minimatch@3` is
  ever re-paired with `brace-expansion@>=3`.
- To prove the fix survives a clean CI install: `npm ci` then `npm run lint` from the
  committed lockfile.
