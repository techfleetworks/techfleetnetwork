# 20261208 — Auth requirements-fidelity gate: no invented scenarios, no fabricated ledger (Feature 1.6)

- Status: Proposed
- Date: 2026-12-08
- Deciders: product owner (mdenner), engineering
- Ticket: Feature 1.6 Quality gates — Tasks 3, 28, 31 (traceability gates), extended; session directive "make it structurally impossible to build auth without following the Notion requirements"
- Related: 20261207-auth-requirement-traceability (the gate this extends), 20261206-auth-rebuild-test-cutover (the executable BDD surface + `check-bdd-runner`), 20261108-auth-activity-log, 20261207-auth-reason-code-closed-list, ADR 20261106 (the auth rebuild program)

## Context

The audit this session found that auth-rebuild work was built from the release-plan summary and my own
reasoning rather than the Notion Kanban tickets that own the requirements. Concretely, the owner's
catalogued `AUTH-BDD-####` scenarios were not implemented, and executable scenarios with no owner id stood
in their place. Feature 1.1's settings feature carries **0** owner ids
(`grep -c AUTH-BDD auth-settings-registry.feature` → 0): its 3 scenarios are genuine foundation/infra
checks (the settings-registry contract, the fail-at-load invariant, the single-source CI gate), but PR 01
shipped only those and implemented **none** of 1.1's 12 live owner scenarios — the drift was the _missing
owner scenarios_, not that those 3 infra checks are illegitimate. The service-skeleton work went further
and invented 6 scenarios with no owner basis at all.

The existing traceability gate (ADR 20261207) did not catch this, by construction:

1. **Its manifest covers only tickets 1.9 and 1.14.** Features 1.1, 1.2, 1.3, 1.4, 1.6, 1.13 are outside
   the ledger entirely, so their owner scenarios are unguarded.
2. **The gate iterates the manifest, never the repo.** It validates that each _mapped_ `executable` entry
   resolves to a real scenario, but it never asks the inverse: _is every executable `@auth` scenario in the
   repo a real owner requirement?_ An executable scenario with an invented name and no `AUTH-BDD-####` id is
   invisible to it.
3. **The manifest is hand-authored.** Nothing ties it back to the Notion tickets, so the ledger itself
   could be fabricated — the deepest form of the drift.

The result: a build could ship green while covering none of the owner's required scenarios. That is the
exact failure the owner called out ("you rewrote requirements… what is the point?").

## Considered options

1. **Extend the gate: expand the ledger to every ticket, add a repo-side no-orphan rule, and reconcile the
   ledger against a committed Notion snapshot (chosen).** Closes all three gaps at the mechanical layer and
   reuses the existing manifest + `collectScenarioIds()` parser (no reinvention; drift #1 of the global
   rules respected).
2. **Rely on `judge-arch` / human review to notice invented scenarios.** Rejected: fresh-context review is
   still required for _semantic_ fidelity, but perception is exactly what failed here; a greppable class of
   mistake must be mechanized (`arch-encode`, `verifiable-quality-gates`).
3. **Forbid any executable `@auth` scenario that is not an owner scenario (no foundation escape).** Rejected:
   genuine foundation/infra checks (the reason-code single-source gate, the activity-log event-contract,
   the settings-at-load validation) are legitimate and valuable, and an unmanaged ban would push authors to
   either not write them or to fake an owner id — worse than the disease. A **managed, explicit, reviewed,
   shrink-only** `@foundation` allowlist keeps them honest and visible.

## Decision

Adopt option 1, extending ADR 20261207's manifest and gate.

- **Bring every auth-rebuild ticket under rules A/B/C/E as it is implemented** (not all at once). This
  change lands the _mechanism_ plus the two tickets already in the ledger (1.9, 1.14). Each remaining
  ticket's owner `AUTH-BDD-####` set, per-scenario `status` (`executable` | `deferred`) and deferral
  authority, `expectedScenarioCount`, and ticket `status` are added to the manifest **and** the snapshot in
  that ticket's own PR (the ticket-by-ticket redo: 1.1 next, then 1.2 / 1.3, …), so rules A/B/C/E cover a
  ticket from the moment it is built. Rule D (below) is repo-wide immediately, so no ticket can ship an
  invented executable scenario even before its A/B/C/E rows exist. (This matches the owner's "merge ticket
  by ticket, exactly as it maps in Notion" directive; the staged scope is deliberate, not an omission.)
- **Add `features/auth-rebuild/requirements-snapshot.json`** — a committed export of the owner scenario sets
  from the Notion tickets (per ticket: each owned id, its title, and its Notion-side disposition
  live / deferred / superseded). This is the single source the manifest is reconciled against. It is under
  CODEOWNERS; re-exporting it is a reviewed change. (Settings-as-code applied to requirements — the same
  pattern Feature 1.1 uses for settings, and the same no-live-read trade-off as D-69.)
- **Rule D — no orphan executable scenario.** Every executable (non-`@pending`) scenario in an **auth
  feature** must either (a) declare an `AUTH-BDD-####` id, in its title, that exists in the manifest, or
  (b) carry a `@foundation:<slug>` tag AND be listed in `manifest.foundationScenarios` with a reason. Any
  that is neither fails the build. "Auth feature" is defined exactly as the sibling `check-bdd-runner`
  defines it — tagged `@auth` **OR** living under `src/features/auth-rebuild/` — because cucumber executes
  on `not @pending`, not on `@auth`, so an untagged scenario in the auth module still runs and must still
  be seen. That `isAuthFeature` definition is single-sourced in `emit-bdd-index.mjs` and imported by both
  guards (no third copy). This makes invented-and-passed scenarios impossible, including ones that try to
  dodge by omitting the `@auth` tag.
- **Rule E — snapshot reconciliation.** The manifest's per-ticket owner-id sets and each scenario's status
  must equal `requirements-snapshot.json`. Any divergence (an id in one and not the other, or a mismatched
  status) fails the build, so the ledger cannot drift from — or be fabricated against — the Notion source.
- **`foundationScenarios` is shrink-only.** The allowlist starts with exactly the genuine foundation
  scenarios already on `main` (settings-registry ×3, reason-codes ×4, activity-log ×4); it is under
  CODEOWNERS; growing it needs owner review; the intent is that it only shrinks as foundation scenarios are
  retired or absorbed into owner scenarios.

## Consequences

- **Invented scenarios are impossible by construction.** An executable auth scenario with no owner id and
  no reviewed `@foundation` entry reds CI. The 6 invented service-skeleton scenarios (no owner id, no
  foundation basis) could not pass Rule D. The 3 settings-registry checks are genuine foundation and are
  allowlisted; Feature 1.1's 12 owner scenarios, absent today, are authored under their ids in the 1.1
  redo. **Honest limit:** Rule D proves an executable auth scenario is _either_ owner-id-traced _or_ a
  reviewed foundation entry — it cannot itself tell a genuine infra check from an owner requirement
  mislabeled `@foundation`. That classification is held by CODEOWNERS review of each allowlist entry's
  reason plus the shrink-only rule, not by the machine.
- **The ledger is bound to the Notion snapshot.** Rule E makes the manifest and the snapshot unable to
  diverge. **Honest limit on the seed:** for 1.9 and 1.14 the snapshot mirrors the #549 requirement-map it
  is checked against (that map was itself reconciled to the Notion tickets and owner-reviewed at merge,
  ADR 20261207), so for those two tickets Rule E is a forward tamper-evident lock, not independent
  fabrication-resistance. Independence is realized for every ticket added hereafter, whose snapshot entry
  is transcribed from its Notion ticket body alongside — and independently of — its manifest entry, so a
  slip between the two reds.
- **Growing, not yet full, coverage.** Rule D holds **repo-wide now** — no executable auth scenario
  anywhere can lack an owner id or a reviewed foundation entry. Rules A/B/C/E hold for each ticket once it
  is in the manifest + snapshot; today that is 1.9 and 1.14, and each further ticket (1.1, 1.2, 1.3, …)
  joins with its own PR. Until a ticket is added, its owner scenarios are outside A/B/C/E — the named
  residual the ticket-by-ticket redo closes — but Rule D still blocks invented executable scenarios for it.
- **Cost / obligation.** Each ticket's redo must map its owner scenarios in the manifest and keep the
  snapshot in sync; every genuinely-foundation scenario must be explicitly allowlisted. A small, enforced
  tax that replaces an unenforced hope.
- **Honest limit (stated, not hidden).** The snapshot is exported from Notion by hand — no live Notion read
  or credential in CI (the D-69 trade-off). So the gate proves _repo ⇄ snapshot_ and _executable ⇄ owner-id_
  fidelity; it cannot prove the snapshot is Notion's latest state, nor that an executable test faithfully
  checks its scenario's intent. The first residual is held by re-export being a reviewed (CODEOWNERS)
  change; the second by the mandatory fresh-context `judge-arch` pass every auth PR already owes (Feature
  1.6 Task 37). "Impossible by skipping or inventing, not by omniscience."
- **Confirmation.** The extended `scripts/ci/check-auth-requirement-traceability.mjs` runs in the blocking
  `bdd` job, pinned by its smoke test (20 cases), whose discrimination cases prove: an executable auth
  scenario with no owner id and no `@foundation` entry reds (D, RD-1); a scenario tagged `@foundation` but
  not allowlisted reds (D, RD-2); a stale allowlist entry reds (D, RD-3); a tagged + allowlisted scenario
  passes (RD-4); an **untagged** executable scenario under `src/features/auth-rebuild/` still reds (D,
  RD-5 — the tag-dodge bypass); a manifest id not owned in the snapshot reds (E, RE-1); a snapshot-owned id
  missing from the manifest reds (E, RE-2); a manifest ticket with no snapshot entry reds (E, RE-3); a
  missing snapshot fails closed, exit 2 (RE-4). Neutralizing any rule reds the test (verifiable-quality-gates).
