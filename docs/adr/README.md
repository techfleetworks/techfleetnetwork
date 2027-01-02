# Architecture Decision Records

Lightweight ADRs for significant, long-lived decisions (new bounded contexts, data-source
changes, contracts other code depends on). Format: **Status / Context / Decision /
Alternatives considered / Consequences**. Immutable — a superseded decision is
marked `Superseded by ADR-XXXX`, never deleted or rewritten.

## Naming new ADRs — use a date prefix, never a new sequential number

A new ADR's filename is `<YYYYMMDD>-<slug>.md` (the day you write it), and its header is
`# ADR <YYYYMMDD> — <title>`. **Do not mint a new 4-digit number.** The sequential space
(`0001`…) is **frozen**: a shared counter allocated at author time cannot be made
collision-free, so parallel branches each grabbed "the next number" and collided on merge —
over and over (0009/0013/0014/0016 on `main`, the 0015→0018 renumber noted below, and every
feature branch that sat open while others merged). The date prefix fixes this at the root, the
same way DB migrations already do it (`YYYYMMDDHHMMSS_...`): two branches almost never share a
day _and_ a slug, so filenames stay unique with zero coordination. `check-adr-number-collision.mjs`
enforces both forms — legacy numbers stay unique (frozen), date ADRs may share a day.

```
# ❌ never — a new sequential number races every other open branch to "the next number"
docs/adr/0071-gumroad-reconcile-clawback.md      →  collides the day another branch also picks 0071

# ✅ always — a date prefix is unique without coordinating with any other branch
docs/adr/20261009-gumroad-reconcile-clawback.md  →  header: "# ADR 20261009 — …"; cite as "ADR 20261009"
```

Legacy numbered ADRs keep their numbers and references (renumbering merged, cross-linked ADRs
would break existing links). Reference a legacy ADR as `ADR-NNNN`, a date ADR as `ADR <YYYYMMDD>`.

| ADR                                                                       | Title                                                                                                                                                                         | Status             |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| [0001](0001-spf-single-source-of-truth.md)                                | SPF becomes the single source of truth for the framework data layer                                                                                                           | Accepted           |
| [0002](0002-spf-ingestion-sync-subsystem.md)                              | External SPF ingestion / sync subsystem                                                                                                                                       | Accepted           |
| [0003](0003-framework-graph-rebuild-facade.md)                            | Framework-graph rebuild behind a source facade                                                                                                                                | Accepted           |
| [0004](0004-handoff-pipeline-async.md)                                    | Hand-off generation as an async pipes-and-filters pipeline                                                                                                                    | Accepted           |
| [0005](0005-llm-model-capability-port.md)                                 | LLM provider/model behind a capability port                                                                                                                                   | Accepted           |
| [0006](0006-handoff-material-ingest.md)                                   | Hand-off material ingest — durable, checkpointed, hardened multi-format extraction                                                                                            | Accepted           |
| [0007](0007-handoff-load-on-demand-extraction.md)                         | Load-on-demand extraction to bound hand-off worker memory                                                                                                                     | Accepted           |
| [0013](0013-consent-ledger-source-of-truth.md)                            | Consent ledger as the single source of truth for marketing consent                                                                                                            | Superseded by 0017 |
| [0014](0014-ghost-email-octopus-sync-topology.md)                         | Ghost and Email Octopus sync topology                                                                                                                                         | Superseded by 0017 |
| [0015](0015-mui-owned-design-system-layer.md)                             | TechFleet Design System as an owned layer on MUI Core (not a fork)                                                                                                            | Proposed           |
| [0016](0016-email-tiering-and-notify-announcements-retirement.md)         | Email tiering and retirement of `notify_announcements`                                                                                                                        | Accepted           |
| [0017](0017-email-octopus-marketing-source-of-truth.md)                   | Email Octopus is the marketing source of truth (Ghost blog-only)                                                                                                              | Accepted           |
| [0018](0018-transactional-marketing-scope-separation.md)                  | Transactional/marketing scope separation and independent suppression scopes                                                                                                   | Accepted           |
| [20261108](20261108-auth-sessions-hardened-c.md)                          | Sessions live in a server-side store; the browser holds only an opaque, device-bound reference (hardened C)                                                                   | Proposed           |
| [20261108](20261108-auth-session-revocation-possibly-stolen.md)           | Revocation checked on the server session store every request; an admin can mark an account possibly stolen (D-29)                                                             | Accepted           |
| [20261108](20261108-auth-account-deletion-workflow.md)                    | Account deletion is one owned, auditable workflow; losing an authenticator does not delete the account (D-10)                                                                 | Proposed           |
| [20261110](20261110-widen-expand-contract-migration-guard.md)             | Widen the expand/contract migration guard to the full unsafe-DDL rule set                                                                                                     | Accepted           |
| [20261110](20261110-alerting-cannot-go-dark.md)                           | The main-failure alert cannot go dark (GitHub-issue fallback + coverage guard)                                                                                                | Accepted           |
| [20261110](20261110-deno-test-coverage.md)                                | Every edge-function test must run in CI (deno-test-coverage guard; RP-H scoping)                                                                                              | Accepted           |
| [20261110](20261110-db1-anon-definer-completeness.md)                     | Prove no SECURITY DEFINER function is anon-executable (DB-1 completeness; RP-I)                                                                                               | Accepted           |
| [20261110](20261110-db1-revoke-trigger-functions.md)                      | DB-1 burndown batch 1: revoke anon EXECUTE on 18 trigger functions                                                                                                            | Accepted           |
| [20261110](20261110-db1-revoke-rpc-admin-mutations.md)                    | DB-1 burndown batch 2: revoke anon EXECUTE on 20 rpc-callable admin mutations                                                                                                 | Accepted           |
| [20261110](20261110-db1-revoke-rls-helper-functions.md)                   | DB-1 burndown batch 3: revoke anon EXECUTE on 8 RLS-helper functions                                                                                                          | Accepted           |
| [20261110](20261110-db1-tighten-has-role-policies.md)                     | DB-1 burndown batch 4: tighten 9 implicit-PUBLIC has_role RLS policies to authenticated                                                                                       | Accepted           |
| [20261110](20261110-db1-revoke-has-role.md)                               | DB-1 burndown batch 5: revoke anon EXECUTE on has_role                                                                                                                        | Accepted           |
| [20261111](20261111-db1-revoke-ops-functions.md)                          | DB-1 burndown batch 6: revoke anon EXECUTE on ops/monitoring + missed-trigger functions                                                                                       | Accepted           |
| [20261110](20261110-db-test-start-retry.md)                               | Retry `supabase start` in db-test so a transient 502 can't false-page main                                                                                                    | Accepted           |
| [20261126](20261126-gated-prod-migration-apply.md)                        | Apply migrations to prod as a reviewer-gated, pre-merge pipeline step (supersedes 0045)                                                                                       | Accepted           |
| [20261231](20261231-apply-workflow-repair-revert-mode.md)                 | Add a `repair-revert` mode to the prod migration applier (clears an orphan ledger row)                                                                                        | Accepted           |
| [20270101](20270101-auth-rebuild-data-proxy-endpoint.md)                  | Auth rebuild 05b-ii: inert BFF data-proxy endpoint on a shared session verifier + JWT posture                                                                                 | Accepted           |
| [20270101](20270101-auth-revocation-decision-bdd-executable.md)           | Extract the server revocation verdict as a pure decision; make its @security scenarios executable (Feature 5.2)                                                               | Accepted           |
| [20270101](20270101-auth-session-lifecycle-decision.md)                   | Session-lifecycle classification as a pure decision over the lifetime math; foundation only, feature stays @pending (Feature 3.3)                                             | Accepted           |
| [20270101](20270101-auth-rebuild-feature-3p3-requirement-registration.md) | Register Feature 3.3 (59 owner scenarios) into the enforced requirement ledger (snapshot + map), all deferred to the session-lifecycle flow                                   | Accepted           |
| [20270101](20270101-auth-rebuild-quantum-safe-posture.md)                 | Quantum-safe posture for the auth rebuild: crypto-agility, AES-256-GCM at rest, ES256/DPoP tokens, transit verify (documented, gates deferred)                                | Accepted           |
| [20270102](20270102-auth-rebuild-sec3-fragment-strip.md)                  | SEC-3: the rebuild strips login tokens from the URL fragment and never consumes a session from the address (Feature 3.3 Task 6; pure module, unit-proven, scenarios @pending) | Accepted           |
| [20270102](20270102-auth-rebuild-tab-coordination.md)                     | Cross-tab session coordination reducer (Feature 3.3 Task 4): pure decision, channel holds no authority, strictly-newer reference adoption; scenarios @pending                 | Accepted           |

The first block of ADRs covers the **Hand-Off Production System + SPF data-layer migration** work
(0008 to 0012 exist in this directory as well). **0015** is the design-system ADR (MUI-owned layer).
ADRs **0013, 0014, 0016, 0017, 0018** cover the **email rearchitecture**; its full skills-vetted
requirements live in `docs/design/email-rearchitecture-requirements.md`. **Revision 2 (2026-08-20):**
Email Octopus became the marketing source of truth, so 0013 and 0014 are superseded by 0017. (The
scope-separation ADR was renumbered 0015 → 0018 to resolve a collision with the design-system ADR.)
