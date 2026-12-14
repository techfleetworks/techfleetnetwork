# ADR 20261213 — Architecture-review ledger: one file per entry, not one shared log

- Status: Accepted
- Date: 2026-12-13
- Deciders: TechFleet (owner), relayed via the auth-rebuild session group
- Related: ADR-0025 (adversarial arch review as an advisory CI action); `check-adr-number-collision.mjs`
  / `check-migration-version-collision.mjs` (the same collision class, already solved this way); the
  `judge-arch` skill (its own documented standard: one file per entry, ADR-0108 upstream);
  `docs/arch-reviews/README.md`.

## Context

Every architectural change records a judge-arch "four questions" review in the arch-review ledger.
That ledger was a **single shared append-only file**, `docs/arch-reviews/log.jsonl`: every change
appended one JSON line near the tail. Two open PRs therefore both edit the same region of the same
file, so the instant one merges the other conflicts on the ledger. That is exactly what blocked
**PR #562** — its review line collided with #564's after #564 merged, on a change that had nothing
to do with #564.

This is the identical collision class the repo already fixed twice — duplicate ADR numbers
(`check-adr-number-collision.mjs`) and duplicate migration versions
(`check-migration-version-collision.mjs`): parallel branches contend for one shared, append-at-the-end
resource and collide on merge. The `judge-arch` skill's **own** documented standard is already
one-file-per-entry (`docs/arch-reviews/entries/<YYYYMMDDTHHMMSSZ>-<slug>.json`, "never append to one
shared log file"); the repo had simply drifted from it.

Two facts corrected the original framing of this task, and are recorded here so a future reader is
not misled:

1. **No in-repo gate read `log.jsonl`.** The wired arch-review gate is the LLM advisory action
   (ADR-0025), which reads the diff, not the ledger. The skill's `check-arch-review-coverage.mjs`
   was never installed here, and it expects a _different_ entry schema (`change`, a per-file-×-question
   `matrix`, `grepCommands`) than this repo's ledger (`ref`, an aggregate `matrix`, `grep_battery`).
2. The `*.md` files under `docs/arch-reviews/` are **hand-authored** views of individual entries;
   there is no generator to repoint.

So the migration preserves **this repo's** existing entry schema byte-faithfully; it does not adopt
the skill's incompatible schema.

## Decision

1. **Store one review per file** under `docs/arch-reviews/entries/`, named
   `<YYYYMMDDTHHMMSSZ>-<slug>.json`, one JSON object per file. Append-only: add a new file, never
   edit or delete an existing one. The UTC stamp makes filename order the entry order.
2. **Migrate** all 15 historical entries from `log.jsonl` into that directory, byte-faithfully (the
   exact JSON value of each line, proven by a deep-equal round-trip), with filenames that encode the
   original **log order** (a monotonic-clamped stamp, because two entries' `date` fields are out of
   order relative to log order).
3. **Retire and forbid `log.jsonl`.** A new blocking guard `check-arch-review-log.mjs`
   (`ci-lane: bespoke`, in the `gate-verify` job) fails CI if `docs/arch-reviews/log.jsonl` reappears
   (or gains any line) or if any entry is malformed. **This is the structural guarantee** that the
   conflict class cannot return — the same shape as the ADR-number guard.
4. **Ship a coverage gate** `check-arch-review-coverage.mjs` keyed to this repo's existing `files`
   schema, reading `entries/`. It is **advisory** by default (ADR-0025 "observe then block"): on a
   real change it reports gaps but exits 0; `--enforce`/`ENFORCE=1` promotes it to blocking. CI runs
   its `--selftest`, which proves every run that the gate still catches an unreviewed file (it is not
   vacuous) without needing a PR diff and without blocking.

## Considered options

- **(chosen) One file per entry + a guard forbidding the shared file.** Removes the conflict by
  construction (two PRs write two different paths), matches the repo's own precedent and the skill's
  documented standard, and is enforced mechanically so it cannot silently regress. Cost: a directory
  of small files instead of one file.
- **Keep the shared `log.jsonl`.** Rejected — it _is_ the defect; it guarantees a conflict between any
  two concurrent architectural PRs.
- **Keep the shared file but add a `.gitattributes merge=union` driver.** Rejected — a union merge
  driver runs only during a local `git merge`. **GitHub ignores merge drivers when it computes a PR's
  mergeability**, so the PR would still show as conflicting and still block (and a blind union of two
  JSON-lines appends can also interleave incorrectly). Only distinct paths actually remove the block.
- **Adopt the skill's strict `check-arch-review-coverage.mjs` and its entry schema.** Rejected for
  this change — it requires rewriting every historical entry into an incompatible per-file-×-question
  matrix, which conflicts with the byte-faithful-migration requirement, and it would turn on
  blocking per-file coverage enforcement mid auth-rebuild wave. Kept as a possible future promotion
  (the advisory gate here is the first step of that same observe-then-block path).

## Consequences

- **Positive:** two architectural PRs can never again conflict on the review ledger. The rule is the
  repo's established one, now applied to the one place that still used a shared append file. The
  coverage gate makes "a change's review actually covered its files" checkable, advisory first.
- **Negative / trade-offs:** more small files in `docs/arch-reviews/entries/`. A follow-up PR from the
  concurrent auth wave that still appended to `log.jsonl` will need a one-time re-home of its single
  entry into `entries/` (the guard will tell it to, with the fix in the message). The coverage gate
  being advisory means it does not yet block a PR whose review omits a file — a deliberate rollout
  choice, promotable with one flag.

## Confirmation

- `src/test/smoke/check-arch-review-log.smoke.test.ts` and
  `src/test/smoke/check-arch-review-coverage.smoke.test.ts` run the real guards against fixtures and
  assert their exit codes, including the discriminating red cases (a reappearing `log.jsonl` → 1; an
  unreviewed file under `--enforce` → 1). Both are pinned by the repo's discrimination meta-gate
  (`verify-guard-test-discrimination.mjs`), which reverts each guard to a no-op and requires these
  tests to fail — the mechanical red-on-revert proof.
- `check-arch-review-log.mjs` runs in the blocking `gate-verify` job; `check-guards-wired.mjs` proves
  both new guards are wired. The migration's byte-faithfulness is proven by a deep-equal round-trip
  over all 15 entries.
