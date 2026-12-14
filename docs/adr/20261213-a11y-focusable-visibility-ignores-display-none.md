# 20261213 — The focusable-visibility a11y scan ignores `display:none`

- Status: Accepted
- Date: 2026-12-13
- Deciders: product owner (mdenner), engineering
- Scope: test infrastructure only (`e2e/helpers/runtime-stability.ts`). No app / UI / CSS / schema change.
- Trigger: the `responsive-stability.e2e.ts` Index-route (`/`) check failed deterministically on
  the `desktop-1366` / `desktop-4k` / `tablet-landscape` projects (every viewport ≥1024px) with a
  single offender: `{ "tag": "button", "text": "Toggle Sidebar" }`. On `main` since #509 (2026-11-19).

## Context

`expectFocusableControlsAreVisible` scans every focusable control on a route and asserts that none
is "hidden." Its original rule flagged a control when its computed style was `visibility:hidden`
**or** `display:none`, **or** its rect was zero-size:

```ts
// ❌ over-reaching — treats display:none as an accessibility defect
return (
  style.visibility === "hidden" ||
  style.display === "none" ||
  rect.width === 0 ||
  rect.height === 0
);
```

That over-reaches. A control hidden purely by `display:none` is removed from **both** the keyboard
tab order **and** the accessibility tree, so it is correctly inert — it is not an a11y defect. The
component library renders deliberate responsive-hidden duplicates exactly this way: on the Index
route the shadcn `SidebarTrigger` ("Toggle Sidebar") is mounted in the logged-out desktop shell at
`src/components/AppLayout.tsx:488` with `className="lg:hidden"`. At ≥1024px that Tailwind utility
resolves to `display:none` (the pinned sidebar has its own trigger there), so the assertion failed
on a correctly-hidden, intentional element.

The genuinely-bad cases the scan must keep catching are the ones that stay **reachable in the tab
order while unusable**: a `visibility:hidden` focusable control, and a control that is displayed
(`display !== "none"`) yet clipped to a 0×0 rect.

Fixing this in the app (dropping `lg:hidden`, or restructuring the shell) is the wrong layer — the
app behaviour is correct; the **test assertion** is wrong. Per the prime directive, a test-side
defect is fixed in the test.

## Decision

Narrow the assertion so `display:none` is **not** a violation, while still flagging
`visibility:hidden` and zero-size-while-displayed. The classification rule is extracted into a pure,
exported, unit-testable predicate; the browser closure now only gathers raw DOM facts and Node does
the classifying (one source of truth for the rule).

```ts
// ✅ display:none is out of the tab order AND the a11y tree → not a defect.
// A zero rect is the SYMPTOM of display:none, so check display first and short-circuit.
export function isHiddenFocusableViolation(facts: FocusableVisibilityFacts): boolean {
  if (facts.display === "none") return false;
  if (facts.visibility === "hidden") return true;
  return facts.width === 0 || facts.height === 0;
}
```

`disabled`, `aria-hidden="true"`, and `type="hidden"` inputs remain filtered out upstream (not
candidates), unchanged.

## Consequences

- The Index route (and any route with a responsive-hidden focusable duplicate) passes the
  cross-browser responsive-stability scan again, without weakening it elsewhere.
- The rule is now a pure function with a truth-table unit test plus browser-fixture tests
  (`e2e/helpers/runtime-stability.e2e.ts`), so a future "re-widen it to flag display:none" regresses
  loudly, and a "neuter it to flag nothing" regresses loudly (proven red-on-revert in both
  directions; see the arch-review entry).
- **Known limitation (recorded, pre-existing, not introduced):** `display` is not inherited, so a
  control whose own display is not `none` but which sits inside a `display:none` ancestor still
  reports via the zero-size branch. This matches the prior behaviour and no scanned route exercises
  it. A fuller render-tree test (`Element.checkVisibility`) is a larger cross-engine change left out
  of this minimal fix.
- No ADR supersedes; no prior decision depended on the old over-reach.
