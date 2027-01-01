# ADR 20261231 — Add a `repair-revert` mode to the prod migration applier (clears an orphan ledger row)

- Status: Accepted
- Date: 2026-12-31
- Deciders: TechFleet (owner)
- Extends: [ADR 20261126](20261126-gated-prod-migration-apply.md) (the reviewer-gated prod applier). This adds one dispatch mode to the same `apply-migrations-prod.yml`; it changes nothing about the approval gate, the branch-freshness guard, or the no-unattended-apply property.
- Related: `.github/workflows/apply-migrations-prod.yml` (the applier, modified here — new `repair-revert` step), its existing `repair` mode (`--status applied`, the complement this mirrors), ADR-0036 / `scripts/ci/check-db-schema-present.mjs` + `db-schema-gate` (the pre-merge detector), `scripts/ci/check-migration-order.mjs` / MIGRATION-ORDER-001 (the guard whose enforcement produced the orphan), ADR-0026 / `supabase/migrations/CLAUDE.md` (expand/contract — why re-asserting an idempotent migration is safe). Skills: `release-deployment-safety`, `compliance-data-lifecycle`, `pattern-selector`.

## Context and problem statement

ADR 20261126 applies prod migrations **pre-merge, on the PR branch**, under a `production`-environment approval. Its "Consequences → Bad / accepted" section names a residual hazard it deliberately left open (lines 156–164):

> Reverse drift from an applied-then-abandoned branch. Applying pre-merge writes the branch's migration versions into prod's ledger. If that PR is then … rewritten/renamed/re-timestamped, prod holds a migration that is not on `main` … the next `db push` can then fail on a ledger mismatch. … The residual … is accepted — recovered by a forward `migration repair`.

That residual just happened, for a concrete reason:

- PR #573's migration `20261214140000_auth_narrow_role.sql` was applied to prod pre-merge (its `auth_svc` role is live — confirmed in the apply run log: `Applying migration 20261214140000_auth_narrow_role.sql … Finished supabase db push`).
- PR #493 then merged first, adding `20261231120000`. That **back-dated** #573's migration, tripping `MIGRATION-ORDER-001` (no new migration may be older than the base max). The guard's prescribed fix is to renumber, so #573's file was re-stamped to `20261231130000` and merged.
- Prod's ledger now names `20261214140000`, for which **no file exists on `main`** (it is `20261231130000` there). `supabase db push` fails closed: `Remote migration versions not found in local migrations directory … supabase migration repair --status reverted 20261214140000`. Until that one ledger row is cleared, **no further migration can apply to prod** — including #493's announcement functions.

The residual is "recovered by a forward `migration repair`," but the applier's existing `repair` mode only runs `migration repair --status applied` — it **adds** ledger rows, it cannot **clear** one. Supabase's own prescribed fix for this error is `migration repair --status reverted <version>`, which the pipeline had no way to run.

The clean out-of-band routes failed on operator environment, not on the fix itself: the maintainer's machine cannot reach prod's Postgres endpoint directly (IPv6-only direct connection; the GitHub runner reaches it on every apply), and the dashboard SQL Editor attempts failed (initially pointed at the wrong project). The apply run logs prove the **CI runner connects to `pzvqxdgoztbfikfuifix` reliably every time**. So the reliable, auditable place to run the recovery is the same gated pipeline that created the row.

## Decision drivers

- **Make ADR 20261126's accepted residual recoverable from CI**, where the connection is proven reliable, under the same human approval — not from a laptop that cannot reach prod.
- **Do not weaken any existing control.** Same `environment: production` approval, same branch-freshness guard, same no-`push`/`pull_request` property. One added mode, nothing removed or loosened.
- **Mirror the existing `repair` mode's input safety** (value via env so it cannot inject shell; pathname-expansion disabled; digit-only version tokens).
- **Structurally prevent the obvious misuse:** `--status reverted` on a **live** version (one whose file still exists) would silently re-run that migration on the next push. The mode must refuse that.

## Considered options

1. **Clear the row out-of-band (local CLI or dashboard SQL `DELETE`).** Rejected in practice: the maintainer's network cannot reach the prod DB directly, the SQL Editor attempts failed, and a hand `DELETE` on `supabase_migrations.schema_migrations` is unaudited and easy to aim at the wrong project (it was). No run log, no approval gate.
2. **A one-off throwaway workflow that runs the reverted-repair once.** Rejected: it still needs the `production` secret + approval to be safe, so it is the same cost as a mode on the existing workflow — but undocumented, un-reusable, and left to be cleaned up. The next renumbered-migration drift (the guard makes this recurring) would need it rebuilt.
3. **Add a `repair-revert` mode to `apply-migrations-prod.yml` (chosen).** Reuses the reviewer-gated, audited pipeline. It is the natural complement to the existing `repair` (`applied`) mode, it is the exact recovery ADR 20261126 said this residual needs, and it adds a guard — refusing to revert a version whose file still exists — that makes the destructive direction safe by construction.

## Decision outcome

**Chosen: Option 3.** `apply-migrations-prod.yml` gains a `repair-revert` mode. Its step:

- runs only under `environment: production` (same approval gate) and behind the same branch-freshness guard (added to the mode list), so it cannot run from a stale ref or unattended;
- requires a non-empty `versions` input, passed via **env** (no shell injection), with pathname expansion disabled and **digit-only** token validation — identical to the existing `repair` mode;
- **refuses any version whose file still exists** in `supabase/migrations/` (tested with `find supabase/migrations -maxdepth 1 -name "<v>_*.sql"` — find's own matcher, deliberately NOT a shell glob, so it still fires under the step's `set -f` noglob; a glob such as `ls supabase/migrations/<v>_*.sql` would be left unexpanded there and match nothing, failing open): that is a live migration, and reverting it would re-apply it. Only a true orphan (file gone) can be reverted;
- runs `supabase migration repair --status reverted ${VERSIONS}`, which **DELETEs the ledger row only** — it drops no schema object the migration created. Our migrations are idempotent (guarded `CREATE ROLE`, `CREATE POLICY IF NOT EXISTS`, re-assertable grants; `CREATE OR REPLACE FUNCTION`), so the object stays and a later push re-asserts it as a no-op;
- verifies with `supabase db push --dry-run`, which must now **succeed** (the ledger-mismatch error gone) and may list the migrations that were blocked — those are then applied with `mode=push` as usual.

Recovery flow for the current incident: dispatch `mode=repair-revert`, `versions=20261214140000`, approve → the orphan row is dropped → dispatch `mode=dry-run` (confirm `20261231120000` + `20261231130000` pending, no error) → dispatch `mode=push`, approve → both apply; `db-schema-gate` stays green.

## Consequences

**Good**

- ADR 20261126's accepted residual is now **recoverable inside the gated pipeline**, with a named approver and a run log — better than an unaudited hand `DELETE`, and it works from CI where the DB is reachable.
- The capability is **reusable**: `MIGRATION-ORDER-001` makes "an already-applied migration gets renumbered" a recurring possibility, and this self-heals that class of drift going forward.
- The destructive direction is **guarded by construction** — reverting a live (still-filed) version is refused — which the out-of-band `DELETE` has no way to enforce.

**Bad / accepted**

- **It is still a manual dispatch + approval.** Intended — same human-in-the-loop bar as every prod DDL action in ADR 20261126. It is not automatic, and must not be.
- **Reverting a version whose objects are NOT idempotently re-assertable would leave prod ahead of the ledger for that object.** Accepted and bounded: the mode only clears versions whose file is gone (so nothing on `main` re-applies them anyway), and the repo's migrations follow expand/contract + idempotent DDL (ADR-0026). The operator still names the version; the file-exists guard stops the foot-gun, not a deliberately wrong version choice.
- **One more mode on a prod-critical workflow is more surface to read.** Accepted: it mirrors the existing `repair` step closely, shares its safety scaffolding, and is documented here and inline.

## Release-safety evidence ledger (release-deployment-safety)

| Claim                                               | State        | Re-runnable source / limitation                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repair-revert` runs only under human approval      | `reported`   | Step has `if: mode == 'repair-revert'` inside the `apply` job, which declares `environment: production`; the approval is the owner's required reviewer, not the YAML. Becomes `observed` when a dispatched run pauses for approval.                                                                                                                                                                                         |
| It cannot run unattended or from a stale ref        | `observed`   | Workflow has only `workflow_dispatch` (grep: no `push`/`pull_request`); `repair-revert` is in the branch-freshness guard's mode list (`git merge-base --is-ancestor origin/main HEAD`).                                                                                                                                                                                                                                     |
| The input cannot inject shell or glob               | `observed`   | `VERSIONS` arrives via `env:`; `set -f` precedes splitting; each token must match digits-only or the step fails. Mirrors the existing `repair` step.                                                                                                                                                                                                                                                                        |
| It refuses to revert a live (still-filed) migration | `observed`   | The step fails closed when `find supabase/migrations -maxdepth 1 -name "<v>_*.sql"` matches. Re-runnable proof (worktree, under `set -f`): `20261231130000` + `20261231120000` (live, file present) → guard FIRES/refused; `20261214140000` (orphan, file gone) → guard passes. A shell glob would fail open under noglob; `find`'s matcher does not, which is why it is used (caught in judge-arch review of this change). |
| `--status reverted` drops no schema object          | `documented` | Supabase `migration repair --status reverted` edits only `supabase_migrations.schema_migrations`; the role/policy/function created by the migration is untouched. Limit: verified from Supabase CLI behavior + the dry-run re-listing the migration as pending, not from a prod object diff in this PR.                                                                                                                     |
| Re-applying the reverted migration later is safe    | `documented` | #573's migration is idempotent (guarded `CREATE ROLE`, `CREATE POLICY IF NOT EXISTS`, grants); #493's is `CREATE OR REPLACE FUNCTION`. Limit: idempotency is asserted from the SQL + `migration-smoke`, not re-proven here.                                                                                                                                                                                                 |

## Confirmation

- `apply-migrations-prod.yml` still has **no** `push`/`pull_request` trigger; the new `repair-revert` step runs only inside the `environment: production` `apply` job and behind the branch-freshness guard.
- The YAML parses; `mode.options` is `[dry-run, push, bootstrap-ledger, repair, repair-revert]`; the new step validates the input (env-passed, digit-only) and refuses a version whose file still exists.
- `npm run check:architecture` is green and `judge-arch` returns PASS on this change.
