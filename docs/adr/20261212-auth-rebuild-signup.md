# 20261212 — Auth rebuild: the one email sign-up command (Features 2.1 + 2.4, PR 10)

- Status: Accepted
- Date: 2026-12-12
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — "2.1 Sign up with email and password" (Build Order 19) and "2.4 Sign up safety checks on the server" (Build Order 21); Use Cases, BDD, and Flow Charts (the owned scenarios); Decision Tracking D-18, D-24, D-30, D-45, D-51, D-56, D-57, D-58, D-73, D-81.
- Related: 20261212-auth-rebuild-confirm (the confirm flow this sign-up hands off to — the D-56 set-password-at-confirm guarantee is produced here, enforced there), 20261208-auth-rebuild-feature-1.1-settings-as-code + 20261206-auth-rebuild-settings-registry (the password/email/consent settings this consumes and extends), 20261208-auth-rebuild-reason-codes (the closed 19-code list this maps to without growing), 20261108-auth-activity-log + 20261207-auth-activity-log-foundation (the `event`/`record_event` surface D-65 writes to; the 9 owed Feature-1.14 sign-up emission scenarios de-pend here), 20261208-auth-cutover-flags (the `auth_signup` switch), 20261206-auth-rebuild-test-cutover (the executable-BDD contract this adds to), 20261208-auth-rebuild-ports-and-adapters (the sanctions / marketing ports this depends on as interfaces).

## Context

Sign-up is the front door and it loses people: 37% of attempts in the 30 days before the audit ended in
failure (a figure that folds in harmless "account exists" outcomes), and the screen hides the real reason,
shows two states at once, and drops errors (HB-1, BUG-8, Vision-Board P5/P6). Separately, the sanctions, age
and consent checks run only on the screen today, so a script — or a Google sign-up — skips them, and the
privacy-notice/consent at sign-up was never decided (NEW-SEC-5, G-16, P2/P8).

The decided shape across the two tickets: **one all-or-nothing sign-up command** (D-45) that records consent
atomically with the account; every account state gets an email and the screen shows **one neutral message**
so no one can learn whether an email is a member (D-30, account-enumeration defence); sanctions and
leaked-password checks **fail closed** (D-31/D-58); the minimum age is **18** with no guardian path, refused
on every path (D-57); consent is recorded with the notice version on every path (D-18); **every new account
is a member and no sign-up data can set a role** (D-45 role-strip); and a repeat sign-up on an _unconfirmed_
email must not let a stranger take the email over — the password that survives is set **at confirm** (D-56).

**Owner build-time refinement D-81 (2026-12-12, authorized).** The owner refined the form at build time: sign-up
collects **only email, password, and confirm-password** (name/DOB move to the member profile), with three
**Agreements** checkboxes — (1) _"I certify I am 18 years or older as of today."_ REQUIRED (the D-57 age gate,
now a server-side required attestation at the collection point, since DOB is no longer collected here), (2) _"I
confirm that I have read and agree to the Privacy Policy and Terms of Service."_ REQUIRED (the D-18 consent gate),
(3) _"I would like to receive Tech Fleet marketing, promotions, and newsletters through email."_ OPTIONAL (an
EmailOctopus opt-in). D-81 **specifies** the D-18 consent UX that D-18 left "figured out at build time"; it changes
no decided item (D-45 one command and D-30 one neutral response still stand). It is recorded in Notion Decision
Tracking and on both ticket pages before this build.

What exists already: the cutover flag key `auth_signup` (default OFF), the settings registry with the password
policy and email max-length, the closed reason-code list (Feature 1.9), the activity-event schema with the
`sign_up` flow (Feature 1.14), and the committed **@pending** sign-up spec placeholder. What did **not** exist:
the sign-up decision logic, the consent/age/sanctions/role-strip gate order, the member-facing message
vocabulary for sign-up, the marketing + sanctions **ports**, and executable coverage.

The owner's explicit priority for this PR: the Notion BDD must become **executable** CI checks, not prose.

## Decision

Build the email sign-up command **contract-first and inert**, behind `auth_signup` (default OFF; no production
route imports it — the PR 04/05a/08 pattern). This PR (10) ships the tested contract for the **email** path;
the Google path is PR 11, and the server I/O realization is a follow-on slice (below). The Google-path scenarios
of 2.1/2.4 are **deferred to the `google-oauth` flow** (PR 11), not dropped.

1. **One pure decider owns every sign-up decision** (`domain/signup/signup-decider.ts`, value-returning, no
   I/O, injected `now`). `decideSignup(input, ctx, policy?)` decides **security-first, first-fail-returns**, in
   a fixed gate order that the flow charts mirror: 0. **Strip privileged fields first** (role/is_admin/nested) — recorded as `unexpected_field`, never a refusal
   by itself, and the granted role is **always** `member` (D-45; 0085/0660/0661/0666).
   1. **Bypass guard** — a request that carries neither a captcha token nor the safety answers cannot skip the
      checks (M-FIELD-NEEDED; 0079).
   2. **Input rules** — email format/length (header-injection rejected, RFC-5321 254-byte cap) → M-EMAIL-FORMAT;
      the one password policy, checked in the service not only the screen (0074) → M-PASSWORD-RULE; confirm
      mismatch → M-PASSWORD-RULE.
   3. **Required consent** — both the 18+ attestation and the privacy/terms box must be ticked (D-57/D-18) →
      M-CONSENT-NEEDED, no account (0075).
   4. **Captcha** — an unsolved person-check → M-CAPTCHA; a person-check that fails to load fails closed (0057).
   5. **Sanctions + age, FAIL CLOSED** — any non-`clear` sanctions outcome or a failed age attestation →
      M-SAFETY-BLOCK (D-58/D-57; 0077).
   6. **Leaked-password, FAIL CLOSED** → M-PASSWORD-RULE.
   7. **Account-state switch** — for every _occupied_ state (confirmed-password / confirmed-google /
      confirmed-both / deleting) the member-facing answer is the **same neutral M-CHECK-EMAIL** (D-30), with a
      per-state _email_ (the "you already have an account" email, never a code), and `signup_existing_confirmed`
      recorded; an **unconfirmed** email re-sends the confirm code, records `repeat_unconfirmed_signup` +
      `signup_email_sent`, and carries the **D-56 guarantee** `setPasswordAtConfirm` + `invalidatesEarlierPasswords`
      so the password is bound at confirm, not at this repeat (protecting a pre-takeover victim; 0144/0147/0158/
      0159/0164/0625/0628). A brand-new email creates the account + records consent (+ marketing opt-in only when
      ticked), then on an email-send failure **compensates by deleting** the just-created account (D-73
      synchronous-send-with-rollback) and reports M-SEND-DOWN / M-EMAIL-BUSY / M-TIMEOUT; otherwise it is created
      with role `member` and the confirm code is sent (0034/0357).
2. **Pure input rules in one place** (`domain/signup/signup-rules.ts`): `classifyEmail` (ok / format / too_long,
   with header-injection as a format error), `checkPassword` (length + four kinds + UTF-8 **byte** cap),
   `requiredConsentMet` (age ∧ privacy/terms, marketing ignored), `stripPrivilegedFields` (any key outside the
   allow-list flags `injectedFieldPresent` **without reading its value**). Password/email limits come from the
   **one** settings registry (`AUTH_SETTINGS.password`, `EMAIL_MAX_LENGTH`), never re-hardcoded.
3. **Consent notice version is config-as-code** — `consent.noticeVersion` added to the auth-settings schema +
   registry (`2026-12-12`), so the recorded consent carries the exact notice version from one source (D-18).
4. **Ports, not adapters** (`domain/ports/sanctions-screen.port.ts`, `domain/ports/marketing-subscribe.port.ts`).
   The decider depends on **interfaces**: the sanctions port **fails closed** (only `clear` permits; D-58), the
   marketing port is **recover/report, never fail-closed or rollback** (a failed EmailOctopus subscribe never
   blocks or undoes sign-up; D-81). The EmailOctopus API key and list id are config/secret **names** (D-4); the
   HTTP adapters are the realization slice.
5. **Three vocabularies, one home each** (`domain/signup/signup-messages.ts`): member-facing `M-…` codes, the
   canonical D-65 `event` identifiers for the `sign_up` flow (matching the `AUTH_ACTIVITY_IDENT` grammar, no
   secrets), and the **existing** closed reason-codes (sign-up failures map to `weak_password` /
   `captcha_required` / `rate_limited` / `service_unavailable` / `unexpected` — the closed 19-code list is **not**
   grown). Where Notion names one concept two ways, `SIGNUP_EVENT_SYNONYMS` records the collapse — one name per
   concept.
6. **Executable BDD is the acceptance** (`flows/sign-up.feature`, replacing the @pending placeholder). The owned
   **email-path** scenarios of 2.1 and 2.4, plus the 9 Feature-1.14 sign-up emission scenarios (de-pended by this
   rebuild under traceability Rule A), run in the blocking `bdd` job against the production decider; each emitted
   event is built into a real `AuthActivityEvent` and validated through `authActivityRequestSchema`. Concurrency
   scenarios (0532/0666) drive the decider **serialized** — the outcome a unique-key transaction produces — and
   name the DB guarantee that enforces it in production.
7. **Realization follow-on (not this PR):** the `supabase/functions/auth-signup` endpoint (verify_jwt=false,
   `withAuditWrapper`, zod-validate → one command → `record_event`), the account+consent **migration** and the
   unique-email key that makes creation/role-strip/TOCTTOU **serialized** at the DB, the EmailOctopus + sanctions
   **adapters**, the D-56 set-password-at-confirm enforcement on the confirm side, the sign-up email templates
   (0145 nav), and the React screens (the three-checkbox form, D-81) wired to the endpoint. Deferred scenarios
   name these authorities in the ledger.
8. **D-51 send-limit is DECIDED, modelled as an outcome, values homed in realization.** D-51 (verified DECIDED,
   2026-12-13) caps the per-address emails: **3 per rolling hour per address, a daily ceiling (6/day, tunable),
   plus a per-sender cap**, server-enforced and recorded with a reason code. The pure decider models the
   _result_ of hitting the cap as an injected `EmailSendOutcome` (`budget` → M-EMAIL-BUSY, mapped to the existing
   `rate_limited` reason), so Task 3's decided "an email goes out, one neutral message" (D-30) is proven now
   without the decider owning a clock or a counter. The limit **values** and their server enforcement (the
   rate-limit store) are config-as-code in the realization slice — the same home decision the confirm ADR made
   for D-51/D-72 — not hardcoded here. Nothing in Task 3 is `@pending:D-51`: the decision is made.

## Scope split across the two PRs (ticket-by-ticket, matching Notion)

Per the owner rule "merge ticket by ticket exactly how it matches in Notion," the sign-up work ships as **two
PRs**, and the ledger mirrors Notion's ownership exactly (2.1 owns 28 scenarios, 2.4 owns 17):

- **PR 10 (this PR) — email path.** Executable now: 22 of 2.1's 28 (the email sign-up command) and 7 of 2.4's 17
  (the email-path server checks + role-strip), plus the 9 de-pended Feature-1.14 emission scenarios — **38
  executable** in `sign-up.feature`.
- **PR 11 — Google path.** 2.4's Google-path scenarios (0104/0120/0124/0131/0173/0180/0184/0662) and the
  cross-path outline 1186 are **deferred to the `google-oauth` flow** and land there.
- **Deferred to other owners (named in the ledger, not dropped):** 0015 → Feature 2.5 (finish-joining); 0145 /
  0626 / 0627 → the sign-up **realization** slice (email templates + the D-56 confirm-side enforcement); 0624 →
  the `sign-in` flow; 0638 → the `password-reset` flow; 1187 → the private-pages authorization slice. None is
  deferred to the `sign-up` flow itself (which is now executable), so traceability Rule A cannot be violated.

## Considered options

1. **Derive scope from the old `src/features/auth/**` sign-up (rejected).** The owner's source of truth is Notion
   only. The two ticket pages (2.1, 2.4) and the Use Cases page define the owned scenarios and the gate order; the
   build follows them, not the frozen old implementation.
2. **One big sign-up PR covering email + Google (rejected).** The owner rule is ticket-by-ticket to match Notion.
   Email and Google are distinct flows with distinct flow charts; splitting keeps each PR's executable surface
   honest and the Google scenarios explicitly deferred to their flow rather than silently absent.
3. **A second message/event/reason list for sign-up (rejected).** The repo forbids a second reason-code list
   (Feature 1.9 single-source). Sign-up's `M-…` codes are a UI layer, its events are the existing activity `event`
   field, and failures reuse existing closed reason-codes. Nothing is added to the closed list.
4. **Make the marketing subscribe fail closed like sanctions (rejected — D-81).** Marketing opt-in is not a safety
   step; a failed EmailOctopus subscribe must never block or roll back an otherwise-valid sign-up. The marketing
   port is recover/report; only sanctions and age fail closed.
5. **Contract-first + inert, realization follows (chosen).** Mirrors 05a/08. The owner's priority (executable BDD)
   and the decided domain are proven now; the endpoint, migration, adapters and screens — which cannot change a
   live user's behaviour while `auth_signup` is OFF — follow against a fixed contract.

## Consequences

**Positive.** The email-path sign-up decision is pure and unit-proven at every gate and account-state edge; the
owned email scenarios of 2.1/2.4 are **executable** in CI (the owner's priority), with the 9 Feature-1.14
emission scenarios de-pended and each event validated through the production activity schema; the closed
reason-code list is unchanged; sanctions/age fail closed and role is always `member` by construction (no sign-up
data can set a role); account-enumeration is defended by one neutral response across all states (D-30); the D-56
pre-takeover protection is carried as an explicit guarantee into confirm; and nothing is live (`auth_signup` OFF).

**Negative / limits.**

- **Serialized-not-concurrent proof.** The domain proves the _serialized_ outcome of the concurrency scenarios
  (0532 two-device, 0666 many-at-once). True same-instant concurrency is enforced by the DB in the realization
  slice (unique email key, row lock); until the endpoint + migration land there is no live caller, so no race
  exists to lose. `[documented → observed when the endpoint + unique-key migration land]`
- **The marketing / sanctions adapters are not built here.** The decider depends on the ports; the EmailOctopus
  and sanctions HTTP adapters, their secret wiring (D-4), and their failure/latency behaviour are the realization
  slice. The fail-closed (sanctions) and recover/report (marketing) _contracts_ are proven in the decider; the
  wire behaviour is not yet observed. `[documented → observed when the adapters land]`
- **D-56 set-password-at-confirm is emitted, not yet enforced.** This command _carries_ `setPasswordAtConfirm` /
  `invalidatesEarlierPasswords` on a repeat unconfirmed sign-up; the confirm side consuming them (0626/0627) is
  deferred to the realization slice and the confirm flow. Until then the guarantee is a contract signal, not an
  enforced password swap. `[documented]`
- **Consent notice-version home.** `consent.noticeVersion` lives in the auth-settings registry; if Feature 1.11 /
  a dedicated consent-policy owner later homes notice versions, it moves there. Recorded as a deviation-with-reason.
  `[documented]`
- **Google path absent by design.** 2.4's Google-path checks and 2.1's Google-repeat scenarios are deferred to the
  `google-oauth` flow (PR 11); this PR does not prove them. `[documented]`

## Confirmation

Executable now, in the blocking `bdd` job: the owned email-path scenarios drive the production decider
(`flows/sign-up.feature` → `features/step_definitions/auth-signup.steps.ts`), green under the strict runner
(150 scenarios / 742 steps across the suite; 38 executable in sign-up.feature). Unit (vitest, 16 cases):
`domain/signup/__tests__/signup-rules.test.ts` pins email classification + the RFC-5321 254-byte boundary, the
four password kinds + the UTF-8 byte cap at its edge, the two-required-consents rule, and the privileged-field
strip. Traceability: tickets 2.1 (28) and 2.4 (17) are reconciled in `requirement-map.json` +
`requirements-snapshot.json`; `check-auth-requirement-traceability` and `check-bdd-runner` are green (no rebuilt
flow leaves a deferred scenario; the ledger matches the Notion snapshot). Inertness: `auth_signup` resolves OFF
and no production module imports the decider. The architecture gate (`npm run check:architecture`) and `judge-arch`
review cover the change.
