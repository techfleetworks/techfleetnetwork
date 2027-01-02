/**
 * Reason codes — the SINGLE zod contract for the one closed auth-failure list (Feature 1.9).
 *
 * The problem this removes (Vision Board P3/P9): the same failure is labelled differently in
 * different places, and some failures are guessed or swallowed, so a count cannot be trusted and
 * a real problem hides as "unknown". The fix (D-6, D-70) is ONE closed list where every failure
 * reason is defined once, with one member-facing message and one cause tag, so screen text and
 * counts both come from one shared source.
 *
 * This file is the single source of the reason-code SHAPE. The registry that holds the values
 * (`reason-codes.registry.ts`) is validated against this schema at module load, so an off-list
 * code, a missing message, or a missing/invalid cause tag fails fast at startup — never in a live
 * flow. Types are inferred with `z.infer` (no codegen).
 *
 * Scope (D-70): this is the reason-code list only. The KPI registry (meters, goals, gate levels)
 * is deferred to the later observability refactor; the Vision Board KPI tables remain the KPI
 * source until then. The cause tags here are what will later let those KPIs split our-system
 * failures from person and outside-service failures.
 *
 * TR-7 / D-41: this one list replaces the old scattered lists — the 19-code identity-engine list
 * (`src/features/auth/domain/auth-codes.ts`) and the 18-code auth-broker list
 * (`supabase/functions/auth-broker/schemas.ts`). The broker 18 is a subset of the domain 19
 * (the domain list adds `account_exists`), so the unified closed list is the 19-code superset.
 * An old unrecognized code maps to `unexpected` (cause `system`) via `reason-codes.mapping.ts`.
 *
 * This file deliberately does NOT redeclare `AUTH_ERROR_CODES` / `AuthErrorCode` (owned by old
 * `src/features/auth/domain/auth-codes.ts`): it declares the NEW rebuild-owned identifiers
 * `REASON_CODES` / `ReasonCode`, so the old single-owner guard stays satisfied and the new
 * single-source guard (check-auth-rebuild-reason-codes-single-source.mjs) owns this one.
 */
import { z } from "zod";

/**
 * The one closed list of auth reason codes (TR-1). Declared ONCE here as the authoritative set;
 * every consumer imports `REASON_CODES` / `ReasonCode` and nothing in the rebuild declares a
 * second reason-code string union (enforced by the single-source guard).
 *
 * Membership is the 19-code domain superset (TR-7). Order is kept stable for readable diffs.
 */
export const REASON_CODES = [
  "invalid_credentials",
  "account_locked",
  "captcha_required",
  "captcha_failed",
  "rate_limited",
  "google_only_account",
  "email_not_confirmed",
  "email_provider_unverified",
  "weak_password",
  "same_password",
  "recovery_session_expired",
  "recovery_link_consumed",
  "client_session_write_failed",
  "mfa_required",
  "mfa_invalid_code",
  "network_error",
  "service_unavailable",
  "account_exists",
  // Session-lifecycle member-facing sign-out reasons (Feature 3.3; D-23/D-72). DRAFT pending owner
  // review via CODEOWNERS on this file — added beyond the original 19-code login superset because the
  // rebuild's session-end screens (Feature 1.10) render an idle vs absolute message keyed by reason.
  "session_idle_timeout",
  "session_absolute_limit",
  "unexpected",
] as const;

/** One reason code from the closed list (TR-1). An off-list string fails `.parse`. */
export const reasonCodeSchema = z.enum(REASON_CODES);
export type ReasonCode = z.infer<typeof reasonCodeSchema>;

/**
 * The cause tag taxonomy (D-6): who caused the failure.
 *   - `system`   — our system caused it (and, per TR-2, every UNKNOWN failure counts here, so a
 *                  new or hidden failure can only make the numbers look worse, never better).
 *   - `person`   — the person caused it (wrong password, ignored confirmation email, reused link).
 *   - `external` — an outside service caused it (their email provider, the network, an upstream
 *                  dependency outage).
 */
export const CAUSE_TAGS = ["system", "person", "external"] as const;
export const causeTagSchema = z.enum(CAUSE_TAGS);
export type CauseTag = z.infer<typeof causeTagSchema>;

/**
 * One entry in the reason-code list: exactly one member-facing message (TR-3) and exactly one
 * cause tag (TR-2) per code. `.strict()` rejects any extra field, so an entry cannot smuggle in a
 * second message or an undeclared attribute.
 */
export const reasonCodeEntrySchema = z
  .object({
    /** The code itself — must be a member of the closed list. */
    code: reasonCodeSchema,
    /**
     * The ONE member-facing message for this code (TR-3). Auth screens render failure text only
     * from this shared list keyed by code, never their own copy. Plain language, no secrets, no
     * raw PII. Bounded so a message cannot grow into screen-local prose.
     */
    message: z.string().trim().min(1).max(200),
    /** The ONE cause tag for this code (TR-2). Owner-reviewed via CODEOWNERS (TR-6). */
    cause: causeTagSchema,
  })
  .strict();
export type ReasonCodeEntry = z.infer<typeof reasonCodeEntrySchema>;

/**
 * The whole list contract: an array of entries that covers EVERY code in the closed list exactly
 * once (TR-1/TR-2/TR-3 completeness). The refinements make the gate discriminating:
 *   - no duplicate code (a code defined twice could carry two messages/tags),
 *   - no missing code (every closed-list code has a message + cause),
 * so the registry cannot be partially filled and still load.
 *
 * `unexpected` is additionally pinned to cause `system` by its own refinement: TR-2 requires the
 * unknown/catch-all code to count as our system, and that invariant is too important to leave to a
 * hand-edited value.
 */
export const reasonCodeRegistrySchema = z
  .array(reasonCodeEntrySchema)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.code)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate reason code "${e.code}" — each code is defined exactly once`,
        });
      }
      seen.add(e.code);
    }
    const missing = REASON_CODES.filter((c) => !seen.has(c));
    if (missing.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `reason codes missing a message/cause entry: ${missing.join(", ")}`,
      });
    }
    const unexpected = entries.find((e) => e.code === "unexpected");
    if (unexpected && unexpected.cause !== "system") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `the catch-all "unexpected" code must have cause "system" (TR-2: unknown counts as our system), got "${unexpected.cause}"`,
      });
    }
  });
export type ReasonCodeRegistry = z.infer<typeof reasonCodeRegistrySchema>;
