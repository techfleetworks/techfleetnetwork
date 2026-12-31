# 20261211 — Close the remaining gaps in CI migration apply (ADR-0045 hardening)

> **Update (2026-12-31) — superseded in part by [ADR 20261126](20261126-gated-prod-migration-apply.md).** The on-merge applier this ADR hardened, `deploy-migrations.yml` (ADR-0045), has since been **deleted**. Migrations now reach prod only through `apply-migrations-prod.yml` — a `workflow_dispatch`-only, reviewer-gated (`environment: production`) step run **before** merge — and the `repair` mode this ADR added was **ported into that workflow**. The CI **guards** this ADR introduced (back-dating order, grants-source remediation) remain live; their messages now point at `apply-migrations-prod.yml`. Read any passage below that describes `deploy-migrations.yml`, ADR-0045, or an on-merge/auto-apply flow as live as **historical context only**.

- Status: Accepted
- Date: 2026-12-11
- Deciders: product owner (mdenner), engineering
- Builds on: ADR-0045 (deploy-migrations.yml — the applier), ADR-0036 (db-schema-gate — the detector), ADR-0026 (expand/contract)
- Trigger: PR #534 (cohorts born published) stalled 14 days and failed CI twice because its DB objects were never in prod; the owner asked to make hand-apply "structurally impossible to fail."

## Context

The owner's ask: make it impossible for a migration to sit committed-but-unapplied,
which is what stalled PR #534 for 14 days and reddened CI twice on 2026-12-11.

The good news surfaced while scoping this: **the applier already exists.**
`.github/workflows/deploy-migrations.yml` (ADR-0045) runs `supabase db push` to the
prod project on every push to `main` that touches `supabase/migrations/**`, with the
secrets set, serialized, and preflighted. It is not dormant — it applied cleanly as
recently as 2026-12-07. So ~90% of "apply migrations in CI" is already built and live.

What actually failed, with evidence (run `48811807617`, the push on merge commit
`fdf5e06`):

```
Found local migration files to be inserted before the last migration on remote database.
Rerun the command with --include-all flag to apply these migrations:
  20261126090000_cohort_registration_open_invariant_at_table.sql
  20261126091000_cohorts_born_published.sql
  20261126092000_submit_class_for_review_decouple_cohorts.sql
  20261126094000_cohort_registration_audit_trigger.sql
```

Two root causes, both operational, neither a flaw in the applier's design:

1. **Back-dated migrations.** The four cohort migrations are stamped `20261126*`, but
   migrations stamped `20261207*` (auth-rebuild) were already applied to prod. `supabase
db push` refuses to insert a migration _earlier_ than the ledger's head without an
   explicit `--include-all`, because silently back-filling skipped-over migrations is how
   you apply something you never meant to. The guard is correct; the back-dated branch is
   the problem.

2. **Hand-apply bypassed the ledger.** Because the pre-merge `db-schema-gate` requires the
   objects to already exist in prod (detector runs on the PR; applier runs post-merge — see
   "The chicken-and-egg" below), the objects were applied by pasting SQL into the Supabase
   SQL Editor. That makes the objects exist but does **not** write a row to
   `supabase_migrations.schema_migrations`. So prod and the ledger now disagree: the four
   migrations are applied-in-fact but pending-in-ledger. Every future `db push` will keep
   failing on the same four until the ledger is repaired.

### The chicken-and-egg (the real design tension to resolve)

- `db-schema-gate` (ADR-0036, detector) runs on the **PR** and fails unless the declared
  objects already exist **in prod** — so it blocks merge until prod is ahead of `main`.
- `deploy-migrations.yml` (ADR-0045, applier) runs on push to **`main`**, i.e. **after**
  merge.

Taken together, a brand-new migration can't merge (gate red: objects not in prod) and the
only thing that applies them runs after merge. The observed resolution (Dec 7
`workflow_dispatch` runs on feature branches) is that someone **manually dispatches the
applier against the branch before merge**, which applies + records in the ledger, greens
the gate, and makes the on-merge push a no-op. That works, but it is an undocumented manual
step — and when it can't be used (back-dated migrations need `--include-all`), the fallback
is SQL-Editor hand-apply, which is exactly what desynced the ledger this time.

## Decision drivers

- Eliminate the "remember to apply the SQL" step and the SQL-Editor fallback that desyncs
  the ledger. (The owner's actual goal.)
- Do **not** reintroduce the ADR-0036 outage risk (a migration live in prod while code
  isn't, or vice versa). Expand/contract (ADR-0026) + migration-smoke already make a merged
  migration safe to auto-apply; keep that bar.
- No weakening of the detector. The `db-schema-gate` catching this (twice) is the system
  working, not failing.

## Options

- **A — Repair + guard + document (recommended).** (1) Repair the ledger now so prod and the
  ledger agree again. (2) Add a blocking CI guard that rejects a PR introducing a migration
  whose timestamp is earlier than the latest migration already on `main` (kills the
  back-dating failure class structurally). (3) Make the pre-merge apply a documented,
  one-click `workflow_dispatch` step and point the `db-schema-gate`'s remediation message at
  it instead of the SQL Editor (so hand-apply via the editor — the ledger-desync path — is
  never the instruction).
- **B — Apply-before-merge fully automatic.** Have the PR pipeline apply the branch's
  migrations to prod automatically (on approval / a label), then the gate greens and merge
  is clean. Removes the manual dispatch, but auto-applying from an unmerged branch to prod is
  a bigger blast radius and needs a protected GitHub Environment with required reviewers.
  Fold in after A proves out.
- **C — Status quo.** Keep hand-applying. Rejected: it is precisely the gap the owner asked
  to close, and it desyncs the ledger.

## Recommendation

Option A, in this order:

1. **Repair the ledger (urgent, unblocks the next migration too).** Mark the four cohort
   migrations as applied so prod and the ledger agree again. The applier's existing
   `bootstrap-ledger` mode is the WRONG tool here: it repairs EVERY repo migration and so
   fails on a populated ledger with `duplicate key value violates unique constraint
"schema_migrations_pkey"` (it assumes the empty-ledger Lovable cutover). A **targeted**
   repair of only the four unrecorded versions is needed instead. This is a prod ledger write —
   owner sign-off required.
2. **Add the back-dating guard** (`scripts/ci/check-migration-order.mjs`, wired blocking):
   fail a PR whose newest migration version is `<=` the max migration version already on the
   base branch (`origin/main`). Ship it with a discriminating test per
   `verifiable-quality-gates`. This makes the exact failure we hit unrepresentable.
3. **Redirect the apply step:** change the `db-schema-gate` remediation text to point at the
   `workflow_dispatch` apply (not the SQL Editor). Removes the ledger-desync fallback from the
   normal path.

## Risks and mitigations

- _A bad migration auto-applies to prod._ Mitigated (unchanged from ADR-0045): migration-smoke
  proves clean apply-from-scratch before merge; expand/contract keeps it backward-compatible;
  `db push` applies only unseen migrations in order; the schema-gate re-detects drift on the
  next PR.
- _A ledger repair marks an unapplied migration as applied (freezes drift)._ Mitigated: repair
  ONLY while the `db-schema-gate` is green on `main` (prod == declared schema), and name only the
  specific versions known applied. Verify post-repair with `dry-run` = "Remote database is up to
  date".
- _Forward-only; a bad apply can't be rolled back._ Unchanged repo-wide invariant — remediate
  with a forward migration. Expand/contract makes this tractable.

## Implementation (2026-12-11)

- **Ledger repaired.** `bootstrap-ledger` was tried first and failed exactly as the risk note
  now records (duplicate-key on the populated ledger). A targeted `repair` mode was added to
  `deploy-migrations.yml` (`workflow_dispatch -f mode=repair -f versions="…"` →
  `supabase migration repair --status applied`, versions passed via env, not inline, so the
  input cannot inject shell) and run for the four cohort versions. Verified: "Remote database is
  up to date." The auto-applier is re-armed.
- **Back-dating guard shipped.** `scripts/ci/check-migration-order.mjs` (ci-lane: bespoke), wired
  into the required `gate-verify` job (fetch-depth: 0), pinned by
  `src/test/smoke/check-migration-order.smoke.test.ts` (back-dated case → exit 1, so it reddens
  under the discrimination gate).
- **Remediation redirected.** `check-db-schema-present.mjs` and `check-db-grants-source.mjs` now
  point the operator at the "Deploy migrations" workflow (`mode: push`), not the SQL Editor.

## Open questions for the owner

1. Do we want Option B (fully automatic pre-merge apply via a protected Environment) as a
   follow-up, or is the documented one-click dispatch enough?

## Consequences

- New: `scripts/ci/check-migration-order.mjs` + its discriminating test, wired into the blocking
  CI set; a targeted `repair` mode on the applier; edits to two gates' remediation messages.
- The four cohort migrations recorded in the prod ledger (repair), re-arming the auto-applier.
- Follow-up tracked: Option B (automatic pre-merge apply).
