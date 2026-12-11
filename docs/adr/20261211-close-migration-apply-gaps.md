# 20261211 — Close the remaining gaps in CI migration apply (ADR-0045 hardening)

- Status: Proposed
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
   db push` refuses to insert a migration *earlier* than the ledger's head without an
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
   migrations (and reconcile the full set) as applied, via the applier's existing
   `workflow_dispatch → bootstrap-ledger` mode (it runs `supabase migration repair --status
   applied` for every repo migration; idempotent, safe now because the `db-schema-gate` is
   green on `main`, i.e. prod == `main`'s declared schema). Verify with a `dry-run` showing
   zero pending. This is a prod ledger write — owner sign-off required.
2. **Add the back-dating guard** (`scripts/ci/check-migration-order.mjs`, wired blocking):
   fail a PR whose newest migration timestamp is `<=` the max migration timestamp on
   `origin/main`. Ship it with a discriminating test per `verifiable-quality-gates`. This
   makes the exact failure we hit unrepresentable.
3. **Document + redirect the apply step:** a short runbook for the pre-merge
   `workflow_dispatch` apply, and change the `db-schema-gate` remediation text to point at it
   (not the SQL Editor). Removes the ledger-desync fallback from the normal path.

## Risks and mitigations

- *A bad migration auto-applies to prod.* Mitigated (unchanged from ADR-0045): migration-smoke
  proves clean apply-from-scratch before merge; expand/contract keeps it backward-compatible;
  `db push` applies only unseen migrations in order; the schema-gate re-detects drift on the
  next PR.
- *bootstrap-ledger marks an unapplied migration as applied (freezes drift).* Mitigated: run it
  ONLY while the `db-schema-gate` is green on `main` (prod == declared schema), which is true
  now. Verify post-repair with `dry-run` = zero pending.
- *Forward-only; a bad apply can't be rolled back.* Unchanged repo-wide invariant — remediate
  with a forward migration. Expand/contract makes this tractable.

## Open questions for the owner

1. OK to run the **ledger repair now** (bootstrap-ledger via workflow_dispatch)? It's a prod
   ledger write; without it the next migration merge fails the same way.
2. Do we want Option B (fully automatic pre-merge apply via a protected Environment) as a
   follow-up, or is the documented one-click dispatch enough?

## Consequences

- New (if accepted): `scripts/ci/check-migration-order.mjs` + its discriminating test, wired
  into the blocking CI set; a migration-apply runbook; an edit to the `db-schema-gate`
  remediation message.
- The four cohort migrations recorded in the prod ledger (repair), re-arming the auto-applier.
- Follow-up tracked: Option B (automatic pre-merge apply).
