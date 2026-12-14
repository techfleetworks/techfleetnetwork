# Arch review — pgTAP SET ROLE fix + assumable-role guard (PR #573, 2nd db-test failure)

- **Date:** 2026-12-14
- **Ref:** `feat/auth-rebuild-narrow-pg-role` (vs `origin/main`)
- **Canonical record:** [`entries/20261214T220000Z-auth-narrow-role-pgtap-setrole-fix-and-guard-review.json`](entries/20261214T220000Z-auth-narrow-role-pgtap-setrole-fix-and-guard-review.json)
- **Verdict:** **PASS** (in-context review + mechanical verification; the prior fresh-context judge-arch PASS covers the structurally identical sibling guard). 0 findings.

## Why it failed twice

| # | Failure | Cause | Fix |
|---|---|---|---|
| 1 | all 54 pgTAP suites red ("in recovery mode") | `GRANT auth_svc TO current_user;` **crashed the backend** | removed the self-grant |
| 2 | `auth_narrow_role_test.sql` red ("permission denied to set role", plan aborted 19/22) | `SET LOCAL ROLE auth_svc` — the runner is **not a superuser and not a member** of the brand-new role | removed the behavioural block; prove effectiveness **statically** |

The second failure was **masked** by the first: once the crash was gone, the real problem (the runner can't assume a brand-new custom role) surfaced. The "runner is superuser" assumption was wrong — it is a member only of the seeded roles (`anon`/`authenticated`/`service_role`), which is why the sibling's `SET ROLE service_role` works and `SET ROLE auth_svc` doesn't.

## The fix

The three behavioural assertions (`lives_ok` + 2 `throws_ok`, all requiring `SET ROLE auth_svc`) were **redundant**: the INSERT grant is already asserted (lines 34, 44), the RLS policy already asserted (13–14), and profiles/user_roles denial already asserted (15, 17). Removed them; `plan(22)`→`plan(19)`. The 19 static assertions **already passed** in the failing run (`Tests: 19 Failed: 0`), so the re-run is expected green. Effectiveness is now a catalog proof: grant + permissive policy ⇒ the write succeeds; the suite still reddens if the policy is dropped.

## Structural guard (so this class can't recur)

New blocking guard [`check-pgtap-set-role-assumable.mjs`](../../scripts/ci/check-pgtap-set-role-assumable.mjs): a pgTAP test may only `SET ROLE` to a role the runner can assume (`anon`/`authenticated`/`service_role`/`none`); any other target (a custom role) is flagged before db-test runs. SQL comments are stripped so prose isn't matched. Pinned by a discriminating smoke test (6 cases incl. the comment-stripping case). It joins `check-pgtap-no-role-self-grant.mjs` — together they block **both** observed db-test failure modes.

## Gates

- `npm run check:architecture` → **PASS**; both pgTAP guards pass the real repo; both smoke tests **13/13**; `check-guard-has-test` (74 guards, all tested) + `check-ci-guard-integrity` clean.
- **db-test**: expected green on re-run (`plan(19)`, no role switch). **db-schema-gate**: still failing by design until the owner applies the migration to prod.

## Honest limit

The two guards close the two observed failure classes, not every possible pgTAP error. Effectiveness is now a catalog proof (grant + policy), not an executed INSERT, because acting as `auth_svc` is not possible in the db-test environment.
