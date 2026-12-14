# Arch review — infra/decontend-bdd-index (de-commit the generated BDD datastore)

Companion to `entries/20261213T130000Z-generated-bdd-index-not-committed.json` (the machine record).

**Verdict: PASS.** Fresh-context judge-arch over the full diff. 5 code files × 4 questions, every cell
cleared. One medium finding resolved, one low accepted.

## What changed

`features/bdd-index.json` is generated from the `.feature` files and has no runtime consumer, yet it was
committed — so every parallel feature PR regenerated and committed a different copy and re-conflicted
every other open PR on it (the manufactured cascade; sibling of the #565 arch-review-ledger fix). This
change stops committing it (gitignore + `git rm --cached`), derives and validates it in-memory in
`check-bdd-runner.mjs`, and adds `check-generated-bdd-index-uncommitted.mjs` (blocking, `bdd` job) to
forbid re-committing it. ADR: `docs/adr/20261213-generated-bdd-index-not-committed.md`.

## Findings

- **F1 (medium, boundary) — RESOLVED.** `decisions.md` §6 still documented the committed-datastore +
  "index drift" mechanism and pre-cutover auth language. Rewrote the paragraph: derived-in-CI not
  committed, auth-surface-live (≥1 `@auth` executes), the forbid-recommit guard, and ADR pointers.
- **F2 (low, ownership) — CLEARED (accepted).** The `features/bdd-index.json` literal is named in the
  guard's `FORBIDDEN` list, `.gitignore`, and the ADR. Inherent to the de-commit pattern (no clean
  single-source); matches the `check-no-bom.mjs` precedent. Mild rename-risk noted only.

## Evidence

- Auth-surface-live NOT weakened: `check-bdd-runner.mjs` still runs `buildIndex()` and enforces the
  must-exist + "NONE execute" auth branches (CLAUDE.md prime directive #5).
- No runtime consumer: `rg bdd-index` hits are all comments/prose/the new emit script.
- Gates: `npm run check:architecture` PASS; typecheck/eslint exit 0; both guards exit 0; smoke 9/9;
  red-on-revert proven for both guards.

Scope note: three hand-edited magnets (`requirement-map.json`, `requirements-snapshot.json`,
`features/INDEX.md`) are deferred to a session-owned post-wave PR; this PR is marked "merge after the
auth wave" (like #565). See the ADR.
