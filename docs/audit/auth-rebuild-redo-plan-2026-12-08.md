# Auth rebuild — redo plan and anti-drift guarantee (2026-12-08)

Status: **DRAFT for owner sign-off.** No redo code is written until this is approved.

## Why this exists

Across the auth-rebuild release I built from the release-plan one-liner, the repo, and my own
reasoning instead of the Notion Kanban tickets that _own_ the requirements. The owner's catalogued
`AUTH-BDD-####` scenarios were, where a ticket required them to pass now, replaced with scenarios I
invented or left `@pending`. This plan does two things:

1. Makes requirement-drift **structurally impossible** (a fail-closed CI gate, not a promise).
2. Redoes the affected PRs **against the tickets**, salvaging what already matches the requirements.

Every step runs under the repo's enterprise skills: `bdd-comprehensive-testing` (owner-scenario
traceability), `verifiable-quality-gates` (each gate ships a discriminating test), `architectural-decision-records`,
`pattern-selector`, `skeptical-audit` (evidence ledger per claim), `arch-encode` (encode each caught
mistake as a rule), and `judge-arch` (fresh-context review before any "done").

---

## Part A — The structural guarantee (redo item R0, lands first)

**The invariant:** _an auth-rebuild build can never (a) ship an executable auth scenario that is not a
real owner `AUTH-BDD-####` requirement, nor (b) claim a ticket status its executable coverage does not
support, nor (c) let the in-repo requirement ledger drift from the Notion tickets._

This **extends** the existing `check-auth-requirement-traceability.mjs` (#549, ADR 20261207) — it does
not replace it. That gate already enforces: rebuilt flows can't leave owed scenarios deferred (A);
every mapped scenario is valid and anchored, counts match (B); "done" tickets owe nothing but
decision-deferred work (C). What it misses, and why drift slipped through:

| Hole                                                                    | Consequence                                                                                                                                                                                                                                       | Fix                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Manifest covers only tickets **1.9, 1.14**                              | 1.1 / 1.2 / 1.3 / 1.4 / 1.6 / 1.13 scenarios are outside rules A/B/C/E                                                                                                                                                                            | **Expand the manifest to every auth-rebuild ticket**, each with its full owner id set + `expectedScenarioCount`, sourced from Notion — **staged ticket-by-ticket** (each ticket's rows land in its own PR, R1→R4). R0 itself lands the mechanism + the two existing tickets; Rule D (below) is repo-wide from R0, so no ticket can ship an invented scenario before its A/B/C/E rows exist |
| Gate iterates the _manifest_, never the _repo_                          | An executable scenario with **no owner id** is invisible — both an invented one (PR 04's 6) and a legitimate foundation check (PR 01's settings ×3, PR 02's contract scenarios), so the gate could tell neither apart nor catch the invented ones | **New Rule D — no-orphan:** every executable (non-`@pending`) scenario in an **auth feature** (tagged `@auth` _or_ under `src/features/auth-rebuild/`, matching `check-bdd-runner`) must declare an `AUTH-BDD-####` id in its title present in the manifest, OR be a reviewed `@foundation` entry. No id and not foundation ⇒ fail — including a scenario that omits the `@auth` tag       |
| Genuine foundation checks (PR 02's contract scenarios) have no owner id | No-orphan rule would wrongly red them                                                                                                                                                                                                             | Explicit, CODEOWNERS-guarded `@foundation:<reason>` allowlist in the manifest — an honest, shrink-only escape, not a loophole                                                                                                                                                                                                                                                              |
| Manifest is hand-authored                                               | I could fabricate the ledger itself                                                                                                                                                                                                               | **New Rule E — Notion reconciliation:** manifest per-ticket id sets + statuses must match a committed `requirements-snapshot.json` exported from the Notion tickets; drift fails; re-export is a reviewed (CODEOWNERS) change                                                                                                                                                              |

**Discrimination tests (verifiable-quality-gates):** add an executable scenario with a bogus id ⇒ Rule D
reds; drop an owner id from the manifest while the snapshot has it ⇒ Rule E reds; mark a ticket "done"
owing a flow-deferred scenario ⇒ Rule C reds (already proven). The gate's own smoke test fails if any
rule is neutralized.

**Honest limit (stated, not hidden):** the snapshot is exported from Notion by hand (no live Notion read
or credential in CI — the same D-69 trade-off the settings registry accepted). So the gate proves
_repo ⇄ snapshot_ fidelity and _executable ⇄ owner-id_ fidelity; it cannot prove the snapshot is the
latest Notion state, nor that an executable test faithfully checks its scenario's _intent_. Those two
residuals are covered by: re-export being a reviewed change, and a mandatory fresh-context `judge-arch`
pass per PR (already required by 1.6 Task 37). This is the same "impossible by skipping, not by
omniscience" boundary the skills draw.

R0 lands as its own small PR **before** any rebuild, so every redo PR after it is held to the owner
scenarios by machine.

---

## Part B — ADR reconciliation (R0.1, with R0)

The owner maintains an authoritative auth ADR set on Notion (identity-engine, four-layers, domain,
service-layer, server-auth-service, data-source-gateways, flow-state-machine, auth-KPIs, activity-log).
The repo now has `20261108`, `20261206×2`, `20261207×3`, `20261208×3`. My three `20261208-*` ADRs are
self-marked **Accepted** but the owner has **not** accepted them, and `20261208-auth-flow-state-machine`
very likely duplicates the owner's existing flow-state-machine ADR.

Action: map each repo auth ADR to its owner ADR; any repo ADR that restates an owner decision must
**cite** it (not re-decide it); duplicates are downgraded to `Proposed` or merged; a lightweight check
requires every repo auth ADR to reference an owner ADR/decision id. (Skill: `architectural-decision-records`.)

---

## Part C — Ticket-by-ticket redo

Evidence states: `observed` (git/grep this session), `documented` (ticket/ADR text), `inferred`,
`not-assessed`.

### R1 — Ticket 1.1 (PR 01 / #542 remediation) — _fix, don't discard_

- **Owner requirements:** 5 live tasks (list + store settings, code-vs-repo CI check, allowed ranges +
  no secrets, db grants/functions check SPK-3); **12 live scenarios that must pass now** (0931, 0933,
  0934, 0935, 0936, 0937, 0944, 0591, 0621, 0504, 0505, 0442-part); governed by **D-69/D-47, D-3, D-4**.
- **What shipped:** settings registry + single-source check + ADR + **3 foundation scenarios** (genuine
  infra checks — registry contract, fail-at-load, single-source gate — now `@foundation`-allowlisted), but
  **none of the 12 live owner scenarios** (`observed`: `grep -c AUTH-BDD auth-settings-registry.feature` →
  0). The drift is the missing owner scenarios, not the 3 foundation checks. Commit cites **D-71/D-72**,
  not the ticket's governing decisions (`observed`: commit `6b8d40d4e`). Task 6 (SPK-3) not evident.
- **Redo:** keep the registry; re-anchor the ADR/commit to D-69/D-47/D-3/D-4; implement the 12 live
  owner scenarios as executable tests under their ids (or `@foundation`/`@pending` where they depend on
  later flows, recorded in the manifest); add Task 6 (db grants/functions check). Then 1.1 can honestly
  advance. (Skills: `bdd-comprehensive-testing`, `architectural-decision-records`, `verifiable-quality-gates`.)

### R2 — Ticket 1.9 (PR 02 / #544) — _reconcile status_

- **Owner requirements:** reason-code list + CI gate (T2), screen text only from the shared list (T4 /
  TAC-3 screen contract test), owner review (T5). Marked **Done**.
- **What shipped:** reason-code registry + gate + CODEOWNERS (`observed`: PR 02 diffstat). T4/TAC-3
  screen side is **unmet** (`inferred`: no auth screens exist yet).
- **Redo:** the list half is genuinely done and TR-aligned. **Owner decision:** either (a) keep "Done
  (list half)" and record T4/TAC-3 as an obligation deferred to the screen tickets (1.10/1.13) in the
  manifest, or (b) reopen 1.9 until screens bind to the list. I recommend (a) with the deferral recorded.

### R3 — Ticket 1.14 (PR 02 / #544) — _already honest, verify only_

- **What shipped:** foundation — `auth_activity_log` store (RLS, email hashing, 90-day prune) via
  `record_event` (`observed`: `record-auth-activity` routes through `record_event` ×8); contract BDD;
  3 ADRs. 31/33 owner scenarios deferred, tracked by the #549 manifest (`observed`). Status honestly
  **in-progress**.
- **Redo:** verify the activity-log ADR is **Accepted on Notion** (`not-assessed` from here — repo file
  says Accepted 2026-12-07). Note the **known open defect** already recorded in the manifest:
  `record_event`'s `audit_log` branch NOPs on `undefined_function`, so TR-9/TAC-9 security-audit is not
  yet discharged — carry it as a tracked obligation. Otherwise keep; per-flow scenarios land with flows.

### R4 — Tickets 1.2 / 1.3 / 1.4 / 1.13 (PR 04 / #550) — _rebuild against the tickets_

- **Owner requirements:** ~93 tasks, ~178 owner scenarios total. #550 implements ~0 of them and invented
  6 scenarios (`observed`, prior turn).
- **Blockers that are the owner's, not mine:**
  - **1.4 and 1.13 have no Technical Requirements written yet** (`documented`: both read "Not written yet").
  - **1.4 Task 15 is blocked on owner decision D-47.**
  - My `20261208` ADRs must be reconciled first (R0.1).
- **Redo (recommended scope):** rebuild PR 04 against **1.2 + 1.3 only** (both TR-ready), against their
  owner `AUTH-BDD` scenarios, with the executable/`@pending` split recorded in the manifest and enforced
  by the R0 gate. **Defer 1.4 and 1.13** until their TRs are written and D-47 is decided. Close or
  convert #550 accordingly.

### Out of this redo's scope

PR 01b (#543, BDD executable cutover) and #549 (traceability gate) are foundation infra that match their
1.6 tasks and are not overclaimed; R0 builds directly on them. The later flow PRs (06–22) are unaffected.

---

## Part D — Sequence (proposed)

1. **R0 + R0.1** — expand the manifest to all tickets + add Rules D/E + discrimination tests; reconcile
   repo ADRs ↔ owner ADRs. _(Protects everything after it.)_
2. **R1** — ticket 1.1 remediation.
3. **R2 / R3** — 1.9 status reconciliation; 1.14 verification + open-defect tracking.
4. **R4** — PR 04 rebuild for 1.2 + 1.3.
5. **(owner-gated)** — 1.4 / 1.13 once TRs exist and D-47 is decided.

Each PR: owner scenarios mapped in the manifest → R0 gate green → `npm run check:architecture` 0 →
fresh-context `judge-arch` PASS → `skeptical-audit` evidence ledger on the PR body. Nothing merges on my
say-so; production auth still awaits your sign-off.

## Decisions I need from you

1. **Sequence/scope:** approve the R0-first order and the R4 = 1.2+1.3 scope (defer 1.4/1.13)?
2. **1.9:** keep "Done (list half)" with T4/TAC-3 deferred, or reopen?
3. **#550:** close it and open fresh redo PRs, or convert it into the R0 PR?
