# 20261214 — Auth rebuild: the BFF data-proxy authorization contract (PR 05b-i)

- Status: Accepted
- Date: 2026-12-14
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Release Plan PR 05 "Session store + BFF base", data-plane slice 05b; the B1 + DPoP Spec ("Data Access and Session Binding — Full BFF"); Decision Tracking D-43 (opaque device-bound reference), D-4 (narrow Postgres role, deploy-time).
- Related: 20261118-auth-data-access-bff-dpop (the parent decision this realizes), 20261213-auth-rebuild-session-endpoint (the 05a-ii sibling that split contract from realization the same way), 20261211-auth-rebuild-session-store, 20261208-auth-rebuild-ports-and-adapters (the `Result` type), 20261207-deno-functions-isolated (why the edge mirrors, relevant to 05b-ii), 20261207-auth-requirement-traceability (why the @security scenarios are committed @pending here).

## Context

ADR 20261118 decided the **Full BFF proxy**: the browser holds no data-plane credential; every data read and
write goes through the BFF, which validates the device-bound session + DPoP proof, **authorizes the specific
action and resource itself**, then reaches Supabase with the server-held narrow Postgres role (D-4). PR 05a
built the authentication half — the session + DPoP binding contract (`verifySession`, the claim rules, the
`__Host-` cookie) `[observed: docs/adr/20261213-auth-rebuild-session-endpoint.md, read 2026-12-14]`. The DPoP
proof check, replay cache, nonce handshake, and bound-key match already ship behind the `auth_session` flag.

05b is the **data plane**. Its authentication is done (05a's `verifySessionEdge` produces the `{ userId,
audience }` principal), so the genuinely new work is the thing 05a did not build: **authorization** — the B1
spec's "authorizes the specific action and resource itself", which the Identity Propagation Patterns cheat
sheet states as control 4, **a valid proof is not permission**.

Two forces shape the slice boundary:

1. **The live data-reach is P1-gated.** The proxy reaches Supabase with the **narrow Postgres role (D-4)**,
   spike 13.1, which is `not-assessed` and **blocked on owner-provisioned infrastructure** (the role + its
   Vault secret). ADR 20261213 records it: "P1 … gates 05b, not this slice." Substituting the full
   `service_role` to make a live proxy "work" would hand the BFF a skeleton key and violate prime directive #5
   (never weaken auth). So no live data-reach can ship in this slice regardless of code.
2. **The resource taxonomy is not in the spec.** The B1 spec mandates the authorization *mechanism* (deny by
   default, authorize per action and resource, scope by audience) but does not enumerate the 334 RLS-governed
   resources. Enumerating them here would be guessing, not building.

Both forces point to the same split 05a used (05a-i contract → 05a-ii realization): build and prove the
**authorization kernel** now, inert; defer the edge endpoint, the per-resource policy, and the live data-reach
to the realization slice (05b-ii/05c).

## Decision

Ship **05b-i: the pure BFF data-proxy authorization contract**, in `src/features/auth-rebuild/domain/data-access/`,
imported by no production module yet (inert, like the Google decider before its realization).

1. **The authorization kernel is `decideDataAccess(principal, rawOperation, policy)`** (`authorize-data-access.ts`),
   a pure function returning `Result<DataAccessDecision, DataAccessRefusalReason>`. Its input is an
   **already-authenticated** `{ userId, audience }` principal — the proof has been spent upstream and does not
   travel into the decision. It **denies by default**: a grant must explicitly name the `resource` and
   `action` AND include the principal's `audience`, or the operation is refused `not_authorized`. This is the
   structural encoding of control 4 — a valid session reaches the kernel but is never, by itself, permission.
2. **The policy is a parameter, and the production policy `DATA_ACCESS_POLICY` ships EMPTY (fail-closed).**
   The kernel takes the policy as an argument, so the allow path is proven with injected test policies without
   seeding production. The shipped policy grants nothing until the per-resource grants land in a later,
   CODEOWNERS-reviewed slice — each grant mapping to the live RLS rules. An empty allowlist is the only honest
   default for a slice whose data-reach is still P1-gated: it can never over-grant.
3. **The request contract is parsed before authorization** (`data-operation.ts`). `parseDataOperation` reduces
   an untrusted body to a `{ resource, action }` or refuses it `malformed_operation`; `action` is a closed set
   (`read` | `write`, the spec's own words). Parsing-then-authorizing (never the reverse) means a malformed
   request is refused before the policy is consulted.
4. **The refusal vocabulary is a separate, domain-local list** (`data-access-reason.ts`), the exact sibling of
   `session-reason.ts`: `not_authorized`, `malformed_operation`. These are **security-event** reasons (audit
   + typed refusal), deliberately NOT the CODEOWNERS-governed member-facing reason codes (`domain/reason-codes/`),
   because an authorization denial on a data call is not a message a member acts on.
5. **The @security scenarios are committed `@pending`** (`data-access-bff.feature`), the data-plane sibling of
   `session-binding.feature`, with the kernel's control proven **executable now at the unit layer**
   (`__tests__/authorize-data-access.test.ts`). This is the repo's pattern for a security control whose
   behavioral @auth BDD still awaits an owner-assigned AUTH-BDD-#### id (cf. ticket 2.5's cleanup guards,
   proven at the unit layer; ADR 20261207). They become executable in 05b-ii when the owner assigns ids and
   the edge endpoint is wired; the "direct-to-Supabase is refused" scenario de-pends with the app-wide move of
   every data call behind the BFF.
6. **No flag and no `bff_data_timeout` setting in this slice.** There is no edge endpoint to gate yet, and the
   registry's own note states `bff_data_timeout` "is registered when the BFF proxy lands (PR 05c)" — it governs
   the proxied data *call*, which is the realization. Adding either now would be an unused construct (anti-
   over-engineering, CLAUDE.md) that contradicts the registry's staging.

## Considered options

1. **Build the pure authorization kernel inert now; defer the edge endpoint + per-resource policy + live
   data-reach to 05b-ii (chosen).** Mirrors the proven 05a-i/05a-ii split. Delivers the un-gated core (the
   control-4 kernel, fully unit-proven) without waiting on P1 infra, and without guessing the resource
   taxonomy. Cost: the shipped policy grants nothing, so the slice is a seam + default-deny, not a working
   proxy — acceptable and honest for an inert slice.
2. **Build the edge `auth-data` endpoint too, using the existing `getAdminClient()` seam (rejected).** This
   would require a Deno-clean mirror + parity test + a CI "Edge unit gates" entry for a function that cannot
   reach data (the narrow role does not exist), and it would tempt a later reader to flip it on with the full
   service role — the exact skeleton-key risk (B1 threat T3, prime directive #5). Rejected: no realization
   before P1 is provisioned.
3. **Seed `DATA_ACCESS_POLICY` with real per-resource grants now (rejected).** The 334 resources and their
   audience rules are not in the spec; authoring them here would be guessing a taxonomy and duplicating the
   RLS rules outside their owner. Rejected: the policy grows per resource in reviewed slices, each mapped to
   the live RLS rule it mirrors.
4. **Reuse the member-facing reason-code list for the deny reason (rejected).** That list is a closed,
   CODEOWNERS-governed vocabulary of messages a member reads; an authorization denial is a security event the
   client never sees as copy. Folding it in would corrupt the member-facing list (the same reason
   `session-reason.ts` stays separate). Rejected.

## Pattern-selector record

- **Policy-based authorization / deny-by-default allowlist** (over an ambient or role-implicit check): the
  decision is a pure match of `(audience, resource, action)` against an explicit grant list; no grant → deny.
  Prevents privilege creep and "authenticated therefore authorized" (control 4); cost: every allowed operation
  needs an explicit, reviewed grant (intended — that is the audit surface). Simpler option skipped: authorizing
  on audience alone (a member/admin boolean), which cannot express per-resource least privilege.
- **Policy as an injected parameter** (over a module-global the kernel reads): the kernel takes `policy` as an
  argument, so it is pure and the allow path is testable without mutating production. Prevents hidden coupling;
  cost: callers must pass `DATA_ACCESS_POLICY`. Rejected alternative: reading the registry inside the kernel
  (couples the pure decision to a singleton, and the allow path becomes untestable without seeding production).
- **Parse-then-authorize (anti-corruption at the contract edge)**: an untrusted body becomes a typed
  `DataOperation` or is refused before any policy runs, so the authorization match only ever sees well-formed
  input. Prevents a malformed request reaching the policy; cost: one parse per call (negligible).
- **No pattern for the policy store**: a frozen array literal, empty today. A strategy/factory/loader for a
  one-element-eventually list would be over-engineering; it becomes a real registry when the grants land.

## Security-decision record (OWASP threat modeling step 4)

- **Surface:** member/admin identity reaching a data-plane read or write through the BFF, after the session +
  DPoP proof are verified (05a). Entry: the proxied operation `{ resource, action }`. Trust boundary: the BFF
  authorizes before any data is reached.
- **Sheets selected:** Identity Propagation Patterns (control 4 — a valid proof is not permission; control 9 —
  internal assertions never returned), Authorization (deny-by-default, least privilege), REST Security (input
  validation at the proxy edge).
- **Threats (from the B1 spec's T1–T8), the ones this slice addresses:** an authenticated-but-unauthorized
  operation (privilege escalation via "I have a valid session"); a wrong-action or wrong-audience grant reused
  (least-privilege bypass); a malformed operation slipping past authorization; an internal assertion leaking
  back to the client (T6).
- **Countermeasures (risk response):** deny-by-default authorization kernel — *mitigate* (an un-granted
  operation is refused); audience + action + resource match — *mitigate* (least privilege); parse-before-
  authorize — *mitigate* (malformed refused first); the decision carries only subject + operation, never the
  audience — *mitigate* (T6, no internal-identity echo).
- **@security scenarios:** six committed in `data-access-bff.feature` (@pending, awaiting owner AUTH-BDD ids +
  05b-ii). The kernel's controls are proven **executable now** by `authorize-data-access.test.ts` (9 tests).
- **Real guarantee vs what is tested:** the structural guarantee is deny-by-default over an explicit allowlist
  — there is no "authenticated therefore authorized" path, because authorization is a separate function that
  requires a matching grant. The unit tests check representative deny/allow/least-privilege/audience/malformed
  cases; the structure is what makes every un-granted operation safe. **Honest limit:** this guarantee holds at
  the domain layer only; the end-to-end guarantee (no call reaches Supabase except through this kernel, with
  the narrow role) is `not-assessed` until the edge realization (05b-ii) and P1 provisioning.

## Consequences

**Positive.** The data-proxy authorization kernel exists, is pure and inert, and is proven executable now
(deny-by-default, least privilege, audience scoping, malformed-refused, no internal-identity echo). The
control-4 guarantee ("a valid proof is not permission") is encoded structurally, not asserted. The slice adds
no live surface, no flag, and no unused setting; it does not weaken auth and does not guess the resource
taxonomy.

**Negative / limits.**

- **The shipped policy grants nothing.** `DATA_ACCESS_POLICY` is empty, so if the kernel were live it would
  refuse every operation. This is the correct fail-closed default for an inert slice, but it means 05b-i is a
  seam + default-deny, not a working proxy. The per-resource grants (mapped to the live RLS rules) land in
  later reviewed slices. `[documented — intended inertness]`
- **P1 — the narrow Postgres role (D-4 / spike 13.1) remains `not-assessed` and gates the realization.** The
  live data-reach (05b-ii/05c) cannot ship until the owner provisions the narrow role + its Vault secret. This
  is an **owner/infra action, not code.** `[not-assessed → observed when the role is provisioned]`
- **The app-wide move of every direct Supabase call behind the BFF is not started.** The B1 spec notes this is
  "a large change beyond the auth service"; the "direct-to-Supabase is refused" @security scenario stays
  @pending until that migration lands (05b-ii/05c). `[documented]`
- **The @security scenarios are not yet executable BDD.** They are committed @pending; the control is proven at
  the unit layer meanwhile. Making them executable requires owner-assigned AUTH-BDD ids + the 05b-ii edge
  endpoint. `[documented — matches the repo's unit-layer-now pattern]`

## Confirmation

- **Unit (vitest):** `authorize-data-access.test.ts` proves deny-by-default (empty policy refuses an
  authenticated principal — the headline), the shipped `DATA_ACCESS_POLICY` is empty/fail-closed, allow only on
  an explicit matching grant, least privilege (read ≠ write), resource + audience scoping, malformed-before-
  authorize, and no audience/internal-assertion in the decision (the allow path asserts the exact `Result`, so a leaked field reds). `[proven: npx vitest run src/features/auth-rebuild/domain/data-access/__tests__/authorize-data-access.test.ts → 1 file / 9 tests passed, 2026-12-14]`
- **Arch gate:** `node scripts/ci/arch-gate.mjs --changed` scanned the 6 changed files. `[proven: npm run check:architecture → "PASS — no architecture violations", 2026-12-14]`
- **BDD index + traceability:** the @pending feature is registered (FEATURE_AUDIENCES + INDEX.md) and correctly
  excluded from the executable set; the no-orphan rule still holds (168 executable @auth scenarios all carry an
  owner id or a reviewed @foundation entry — the 6 new @pending scenarios are exempt). `[proven: node scripts/ci/check-bdd-runner.mjs → 34 features reconciled; node scripts/ci/check-auth-requirement-traceability.mjs → OK, 185 owner scenarios reconciled, 2026-12-14]`
- **Single-source guards:** no new auth duration or reason code leaks a second home. `[proven: node scripts/ci/check-auth-rebuild-settings-single-source.mjs and …reason-codes-single-source.mjs → 0 violations each, 2026-12-14]`
- **Inertness:** `DATA_ACCESS_POLICY` is empty and no production module imports the kernel; the slice changes no
  live behaviour. `[observed: src/features/auth-rebuild/domain/data-access/authorize-data-access.ts, read 2026-12-14; grep for importers → none outside __tests__]`
