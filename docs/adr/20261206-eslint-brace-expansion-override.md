# 20261206 — Scope the brace-expansion override so it stops breaking ESLint repo-wide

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

Keep the global `brace-expansion@5.0.12` pin for the modern consumers that need it
(notably `minimatch@10`, which requires `^5.0.5`), but **scope the eslint stack's
`brace-expansion` to the patched 1.x line, `1.1.12`**, via nested overrides. Nested
overrides are more specific than the top-level one, so they win within those subtrees:

```json
"overrides": {
  "brace-expansion": "5.0.12",
  "eslint": { "brace-expansion": "1.1.12" },
  "@eslint/eslintrc": { "brace-expansion": "1.1.12" },
  "@eslint/config-array": { "brace-expansion": "1.1.12" },
  "eslint-plugin-jsx-a11y": { "minimatch": "^3.1.2", "brace-expansion": "1.1.12" }
}
```

`1.1.12` is the **patched** release of the 1.x line (it carries the same ReDoS fix as
5.0.12), so the security intent of the original pin is preserved — the fix splits the
patch by major version instead of forcing one major onto consumers that cannot run it.

**What the regenerated tree actually does** (`[observed]` from the post-install lockfile):
pinning the eslint stack's `brace-expansion` to a compatible `1.1.12` clears the
dependency conflict that had been _blocking_ the repo's pre-existing
`"minimatch": { ".": "10.2.5" }` override from applying to the eslint stack. With the
conflict gone, `eslint`, `@eslint/eslintrc`, and `@eslint/config-array` consolidate onto
the hoisted `minimatch@10.2.5` (paired with `brace-expansion@5.0.12`, a compatible pair),
and `eslint-plugin-jsx-a11y` keeps its own `minimatch@3.1.5` now paired with the patched
`brace-expansion@1.1.12`. The invariant that matters holds: **no `minimatch@3` is left
paired with `brace-expansion@5`** anywhere in the tree, which is the exact combination that
threw `expand is not a function`. The four scoped entries are kept (not trimmed to just the
jsx-a11y one) as a guard: if a later bump reintroduces `minimatch@3` under any eslint-stack
package, the scoped `1.1.12` catches it instead of re-pairing it with `brace-expansion@5`.

## Considered options

1. **Scope the override to the eslint stack (chosen).** Minimal, keeps the ReDoS fix on
   every consumer, restores the function export `minimatch@3` needs. Cost: four extra
   override entries to maintain until the eslint stack drops `minimatch@3`.
2. **Remove the global pin entirely and let npm resolve naturally.** `^1.1.7` would
   resolve to `1.1.12` (patched) and `^5.0.5` to `5.0.12`. Rejected: it relies on npm
   picking the patched 1.x by default and silently drops the explicit, auditable record
   that the ReDoS advisory is addressed on the 5.x consumers.
3. **Upgrade the eslint stack's `minimatch@3` to `minimatch@10`.** Rejected: `minimatch@10`
   has a different API than `3.x`; forcing it under ESLint risks breaking ESLint's own
   glob behavior, a far larger blast radius than a scoped `brace-expansion` pin.

## Consequences

- **Good:** `npm run lint` (and the pre-commit / pre-push hooks) run again; the required
  `ci / gate` can pass; auto-merge is unblocked repo-wide. The ReDoS patch stays on every
  `brace-expansion` in the tree.
- **Cost / to watch:** the four scoped entries are maintenance debt. When the eslint stack
  no longer pulls `minimatch@3` (a future ESLint major), remove them. A Dependabot bump
  that re-flattens `brace-expansion` could reintroduce the crash — the verification below
  is the guard against a silent recurrence.

## Confirmation

- `[observed]` `npm install` regenerates `package-lock.json`; `node node_modules/eslint/bin/eslint.js <file>` exits 0 (was exit 2 / `TypeError: expand is not a function`).
- `npm run lint` (`eslint .`) completes without the `minimatch` TypeError.
- To prove the fix survives a clean CI install: `npm ci` then `npm run lint` from the committed lockfile.
