/**
 * Auth settings — the SINGLE zod contract (D-71).
 *
 * One schema file is the single source of the auth-settings shape. Every type is
 * inferred from it with `z.infer` (no codegen step). Nothing in the auth rebuild
 * declares a second shape for these values; the registry that holds the values
 * (`auth-settings.registry.ts`) is validated against this schema at module load,
 * so a wrong-shaped or out-of-range value fails fast at startup instead of at runtime
 * in a live flow.
 *
 * Durations are whole milliseconds, matching the repo's `*_MS` convention. This slice
 * covers only the session-timeout family (D-72, confirmed final 2026-12-05). Rate-limit,
 * lockout, captcha, and password-policy settings join this schema in later slices.
 */
import { z } from "zod";

/** A positive, whole number of milliseconds. */
const durationMs = z.number().int().positive();

/** Idle + absolute bounds for one audience (member or admin). */
const sessionBoundsSchema = z
  .object({
    /** Sign the audience out after this long with NO activity. */
    idleMs: durationMs,
    /** Hard backstop measured from session start — bounds an abandoned/hijacked session. */
    absoluteMs: durationMs,
  })
  .strict()
  .refine((b) => b.absoluteMs > b.idleMs, {
    message: "absoluteMs must be greater than idleMs (the backstop cannot fire before idle)",
    path: ["absoluteMs"],
  });

/**
 * WCAG 2.2 — a timed sign-out must warn with enough time to act. The warning lead
 * must never drop below this floor. (SC 2.2.1 "Timing Adjustable".)
 */
export const SESSION_WARNING_LEAD_FLOOR_MS = 20_000;

export const authSettingsSchema = z
  .object({
    session: z
      .object({
        member: sessionBoundsSchema,
        admin: sessionBoundsSchema,
        /** How long before the idle sign-out the user is warned (a chance to stay in). */
        warningLeadMs: durationMs,
      })
      .strict()
      .refine((s) => s.warningLeadMs >= SESSION_WARNING_LEAD_FLOOR_MS, {
        message: `warningLeadMs must be at least the WCAG floor (${SESSION_WARNING_LEAD_FLOOR_MS} ms)`,
        path: ["warningLeadMs"],
      })
      .refine((s) => s.warningLeadMs < Math.min(s.member.idleMs, s.admin.idleMs), {
        message: "warningLeadMs must be shorter than the shortest idle timeout",
        path: ["warningLeadMs"],
      }),
  })
  .strict();

/** The auth-settings shape, inferred from the one contract (D-71). */
export type AuthSettings = z.infer<typeof authSettingsSchema>;
