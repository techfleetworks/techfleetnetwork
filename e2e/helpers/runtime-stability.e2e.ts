import { expect, test, type Page } from "@playwright/test";
import {
  expectFocusableControlsAreVisible,
  isHiddenFocusableViolation,
} from "./runtime-stability";

/**
 * Unit/behaviour coverage for `expectFocusableControlsAreVisible`.
 *
 * BDD Scenarios covered:
 * A11Y-FOCUSABLE-VISIBILITY-1 — A control removed from the tab order and the a11y
 *   tree by `display:none` (e.g. shadcn's responsive-hidden `SidebarTrigger`
 *   `lg:hidden` duplicate at >=1024px) is NOT reported as a hidden-focusable defect.
 * A11Y-FOCUSABLE-VISIBILITY-2 — A `visibility:hidden` focusable control IS reported.
 * A11Y-FOCUSABLE-VISIBILITY-3 — A zero-size-while-displayed focusable control that
 *   remains in the tab order IS reported.
 * A11Y-FOCUSABLE-VISIBILITY-4 — Among a mix, only the genuine violations are
 *   reported; `display:none` controls are excluded from the same scan.
 *
 * These run in a real browser (default `chromium-desktop`, 1280x720 >= the 1024px
 * `lg` breakpoint) against `page.setContent` fixtures, so they exercise the helper's
 * real `getComputedStyle` / `getBoundingClientRect` wiring without the app build.
 */

test.use({ viewport: { width: 1280, height: 720 } });

async function runHelper(page: Page): Promise<Error | null> {
  try {
    await expectFocusableControlsAreVisible(page);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

// --- Pure classifier truth table (runs in Node, no browser) ----------------
// These are the red-on-revert guard: neutering the fix to "ignore everything"
// flips the visibility:hidden / zero-size rows red, and reverting to the old
// over-reach ("display:none is a violation") flips the display:none row red.
test.describe("isHiddenFocusableViolation classifier", () => {
  test("display:none is not a violation (removed from tab order + a11y tree)", () => {
    expect(
      isHiddenFocusableViolation({ display: "none", visibility: "visible", width: 0, height: 0 })
    ).toBe(false);
  });

  test("visibility:hidden is a violation (still reachable, not visible)", () => {
    expect(
      isHiddenFocusableViolation({ display: "block", visibility: "hidden", width: 120, height: 32 })
    ).toBe(true);
  });

  test("displayed but zero-width is a violation", () => {
    expect(
      isHiddenFocusableViolation({ display: "inline-block", visibility: "visible", width: 0, height: 32 })
    ).toBe(true);
  });

  test("displayed but zero-height is a violation", () => {
    expect(
      isHiddenFocusableViolation({ display: "block", visibility: "visible", width: 120, height: 0 })
    ).toBe(true);
  });

  test("fully visible control is not a violation", () => {
    expect(
      isHiddenFocusableViolation({ display: "block", visibility: "visible", width: 120, height: 32 })
    ).toBe(false);
  });

  test("display:none wins even when visibility:hidden is also set", () => {
    expect(
      isHiddenFocusableViolation({ display: "none", visibility: "hidden", width: 0, height: 0 })
    ).toBe(false);
  });
});

test("display:none focusable control is not a hidden-focusable defect", async ({ page }) => {
  await page.setContent(`
    <main>
      <button id="visible-trigger">Menu</button>
      <button id="display-none-trigger" style="display:none">Toggle Sidebar</button>
    </main>
  `);

  const error = await runHelper(page);
  expect(
    error,
    `display:none controls are out of the tab order and a11y tree, so they must not be reported. Got: ${error?.message}`,
  ).toBeNull();
});

test("visibility:hidden focusable control is reported", async ({ page }) => {
  await page.setContent(`
    <main>
      <button id="viz-hidden-trigger" style="visibility:hidden">Hidden but reachable</button>
    </main>
  `);

  const error = await runHelper(page);
  expect(error, "visibility:hidden focusable controls must still be reported").not.toBeNull();
  expect(error?.message).toContain("viz-hidden-trigger");
});

test("zero-size-while-displayed focusable control is reported", async ({ page }) => {
  await page.setContent(`
    <main>
      <button
        id="clipped-trigger"
        style="display:inline-block;width:0;height:0;padding:0;border:0;overflow:hidden;box-sizing:border-box"
      >Clipped</button>
    </main>
  `);

  const error = await runHelper(page);
  expect(error, "zero-size-but-displayed controls stay in the tab order and must be reported").not.toBeNull();
  expect(error?.message).toContain("clipped-trigger");
});

test("in a mixed page only genuine violations are reported, not display:none", async ({ page }) => {
  await page.setContent(`
    <main>
      <button id="visible-trigger">Menu</button>
      <button id="display-none-trigger" style="display:none">Toggle Sidebar</button>
      <button id="viz-hidden-trigger" style="visibility:hidden">Hidden but reachable</button>
    </main>
  `);

  const error = await runHelper(page);
  expect(error, "the visibility:hidden control must still fail the scan").not.toBeNull();
  expect(error?.message).toContain("viz-hidden-trigger");
  expect(
    error?.message,
    "the display:none control must be excluded from the reported set",
  ).not.toContain("display-none-trigger");
});
