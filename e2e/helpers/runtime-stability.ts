import { expect, type ConsoleMessage, type Page, type Request } from "@playwright/test";

const IGNORED_CONSOLE_PATTERNS = [
  /favicon/i,
  /ResizeObserver loop completed/i,
  /Download the React DevTools/i,
  // Third-party CookieYes preview-domain notice — out of our control in CI
  /cookieyes/i,
  /website URL has changed/i,
];

const FATAL_CONSOLE_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /Loading chunk .* failed/i,
  /ChunkLoadError/i,
  /Script error/i,
  /Uncaught/i,
  /Unhandled Promise Rejection/i,
  /useAuth must be used within AuthProvider/i,
];

const FAILED_REQUEST_PATTERNS = [
  /\/assets\//i,
  /node_modules/i,
  /\.js(\?|$)/i,
  /\.css(\?|$)/i,
  /\.json(\?|$)/i,
];

export interface RuntimeIssueCollector {
  errors: string[];
  dispose: () => void;
}

export function isIgnorableRuntimeNoise(message: string) {
  return IGNORED_CONSOLE_PATTERNS.some((pattern) => pattern.test(message));
}

export function collectRuntimeIssues(page: Page): RuntimeIssueCollector {
  const errors: string[] = [];

  const onPageError = (error: Error) => {
    const message = error.message || String(error);
    if (!isIgnorableRuntimeNoise(message)) errors.push(`pageerror: ${message}`);
  };

  const onConsole = (message: ConsoleMessage) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (isIgnorableRuntimeNoise(text)) return;
    if (FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(text))) {
      errors.push(`console error: ${text}`);
    }
  };

  const onRequestFailed = (request: Request) => {
    const url = request.url();
    // Only SAME-ORIGIN asset failures signal real app instability. Third-party (cross-origin)
    // requests — consent/analytics CDNs like CookieYes — are outside our control and flake in
    // CI (e.g. cdn-cookieyes.com returning net::ERR_ABORTED), so they must not fail the scan.
    try {
      if (new URL(url).origin !== new URL(page.url()).origin) return;
    } catch {
      return; // unparseable URL or about:blank — not one of our app assets
    }
    if (!FAILED_REQUEST_PATTERNS.some((pattern) => pattern.test(url))) return;
    errors.push(`request failed: ${url} (${request.failure()?.errorText ?? "unknown"})`);
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("requestfailed", onRequestFailed);

  return {
    errors,
    dispose: () => {
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("requestfailed", onRequestFailed);
    },
  };
}

export async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const tolerance = 2;
    const offenders = Array.from(document.body.querySelectorAll<HTMLElement>("*"))
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName.toLowerCase(),
          id: element.id,
          className: typeof element.className === "string" ? element.className.slice(0, 160) : "",
          text: element.innerText?.replace(/\s+/g, " ").slice(0, 80) ?? "",
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
        };
      })
      .filter(
        (item) => item.width > 0 && (item.right > width + tolerance || item.left < -tolerance)
      )
      .slice(0, 8);

    return {
      viewportWidth: width,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      offenders,
    };
  });

  expect(
    overflow.scrollWidth,
    `Horizontal page overflow at ${page.url()}: ${JSON.stringify(overflow, null, 2)}`
  ).toBeLessThanOrEqual(overflow.viewportWidth + 2);
}

/** The computed-style + layout facts needed to classify a focusable control. */
export interface FocusableVisibilityFacts {
  display: string;
  visibility: string;
  width: number;
  height: number;
}

/**
 * Decide whether a focusable control is an accessibility defect: it stays in the
 * tab order / accessibility tree but cannot be seen or reached.
 *
 * `display:none` is NOT a defect. The element is removed from BOTH the tab order
 * and the accessibility tree, so it is correctly inert — the component library
 * renders responsive-hidden duplicates this way (e.g. shadcn's `SidebarTrigger`
 * with `lg:hidden`, which resolves to `display:none` at >=1024px). Flagging it
 * produced a false "hidden focusable control" failure on the Index route. A zero
 * rect is the SYMPTOM of `display:none`, so `display:none` must be checked first
 * and short-circuit before the zero-size check.
 *
 * Still flagged, because they stay reachable in the tab order while unusable:
 *  - `visibility:hidden` focusable controls, and
 *  - controls that are displayed (display !== "none") yet have a 0x0 rect
 *    (clipped to nothing).
 *
 * `disabled`, `aria-hidden="true"`, and `type="hidden"` inputs are filtered out
 * upstream (they are not candidates), so they never reach this predicate.
 *
 * Known limitation (pre-existing, not introduced here): `display` is not
 * inherited, so a control whose OWN display is not "none" but which sits inside
 * a `display:none` ANCESTOR computes a non-none display with a 0x0 rect and is
 * still reported via the zero-size branch. That matches the prior behaviour (the
 * old assertion flagged the same element via its zero rect), and no scanned
 * route exercises it. The in-scope, reproduced bug is an element's OWN
 * `display:none` (shadcn `SidebarTrigger lg:hidden`), which this fixes. A fuller
 * "is it in the render tree" test (e.g. `Element.checkVisibility`) is a larger,
 * cross-engine change deliberately out of scope for this minimal fix.
 */
export function isHiddenFocusableViolation(facts: FocusableVisibilityFacts): boolean {
  if (facts.display === "none") return false;
  if (facts.visibility === "hidden") return true;
  return facts.width === 0 || facts.height === 0;
}

export async function expectFocusableControlsAreVisible(page: Page) {
  const candidates = await page.evaluate(() => {
    const selector = [
      "a[href]",
      "button",
      // type=hidden inputs are never rendered or keyboard-focusable. Cloudflare
      // Turnstile injects one (id="cf-chl-widget-*_response") on every auth
      // page; counting it produced a false "hidden focusable control" failure.
      "input:not([type='hidden'])",
      "select",
      "textarea",
      "[tabindex]:not([tabindex='-1'])",
      "[role='button']",
      "[role='link']",
    ].join(",");

    return Array.from(document.querySelectorAll<HTMLElement>(selector))
      .filter(
        (element) =>
          !(element.hasAttribute("disabled") || element.getAttribute("aria-hidden") === "true")
      )
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return {
          // Raw facts for classification (owned by isHiddenFocusableViolation).
          display: style.display,
          visibility: style.visibility,
          width: rect.width,
          height: rect.height,
          // Reporting detail.
          tag: element.tagName.toLowerCase(),
          id: element.id,
          text: element.innerText?.replace(/\s+/g, " ").slice(0, 80) ?? "",
          ariaLabel: element.getAttribute("aria-label"),
        };
      });
  });

  const hiddenFocusable = candidates
    .filter((candidate) => isHiddenFocusableViolation(candidate))
    .slice(0, 8)
    .map(({ tag, id, text, ariaLabel }) => ({ tag, id, text, ariaLabel }));

  expect(
    hiddenFocusable,
    `Focusable controls must remain visible and reachable at ${page.url()}: ${JSON.stringify(hiddenFocusable, null, 2)}`
  ).toHaveLength(0);
}

export async function expectKeyboardFocusVisible(page: Page) {
  await page.keyboard.press("Tab");
  const active = await page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    if (!element || element === document.body) return null;
    const rect = element.getBoundingClientRect();
    return {
      tag: element.tagName.toLowerCase(),
      id: element.id,
      text: element.innerText?.replace(/\s+/g, " ").slice(0, 80) ?? "",
      width: rect.width,
      height: rect.height,
      top: rect.top,
      left: rect.left,
    };
  });

  if (!active) return;
  expect(
    active.width,
    `Focused element has no width at ${page.url()}: ${JSON.stringify(active)}`
  ).toBeGreaterThan(0);
  expect(
    active.height,
    `Focused element has no height at ${page.url()}: ${JSON.stringify(active)}`
  ).toBeGreaterThan(0);
}

export async function expectNoRuntimeIssues(collector: RuntimeIssueCollector, context: string) {
  expect(
    collector.errors,
    `Runtime stability issues in ${context}:\n${collector.errors.join("\n")}`
  ).toHaveLength(0);
}
