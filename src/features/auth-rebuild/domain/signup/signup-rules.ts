/**
 * signup-rules — the PURE, server-side input rules of the email sign-up flow (Feature 2.1 / 2.4;
 * ADR 20261212-auth-rebuild-signup). Each rule is a deterministic function over the submitted values and
 * the ONE settings registry (never a literal), so the server can never accept a weaker input than the
 * screen shows (D-24) and the exact boundaries are proven at the vitest unit layer and re-run in the BDD
 * steps. No I/O, no request/response.
 *
 * SCOPE (owner build-time spec D-81, 2026-12-12): sign up collects ONLY email, password, and
 * confirm-password; name/DOB move to the profile. The server age check at the collection point is the
 * REQUIRED 18+ attestation box (D-57) — there is no DOB to compute from. The breach/leaked-password check
 * (D-62) and the sanctions screen (D-57/D-58) are external calls behind ports; this file owns only the
 * rules that are pure functions of the input + the registry.
 *
 * Layer: domain — pure values, no I/O. Alias-free relative imports keep it loadable by the step runner.
 */
import { AUTH_SETTINGS } from "../settings/auth-settings.registry";
import type { AuthSettings } from "../settings/auth-settings.schema";

/** The longest a full email address may be (RFC 5321 path length). AUTH-BDD-0066 boundary: 254 ok, 255 not. */
export const EMAIL_MAX_LENGTH = 254;

/** The three Agreements checkboxes the sign-up screen collects (owner spec D-81). */
export interface SignupConsent {
  /** "I certify I am 18 years or older as of today." — REQUIRED (D-57 age gate at the collection point). */
  ageAttested: boolean;
  /** "I confirm that I have read and agree to the Privacy Policy and Terms of Service." — REQUIRED (D-18). */
  privacyTerms: boolean;
  /** "I would like to receive Tech Fleet marketing…" — OPTIONAL (EmailOctopus opt-in; never blocks). */
  marketing: boolean;
}

/**
 * Normalize an email the way the server stores and compares it (AUTH-BDD-0044): trim surrounding
 * whitespace and lowercase, so " Ana@Example.com " and "ANA@example.com" are the one identity. This is
 * the value every later check and the account key use.
 */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export type EmailCheck = "ok" | "format" | "too_long";

/**
 * Classify a NORMALIZED email against the server rules. Refuses a value that is not a single-line
 * `local@domain` (AUTH-BDD-0081: a line break followed by "Bcc:" is a header-injection attempt → format)
 * and one over the length limit (AUTH-BDD-0066: 255 → too_long). Returns "ok" only for a plausible,
 * single-line, in-length address. (Disposable-domain refusal, D-61, is a server-data list applied by the
 * edge adapter, not a pure rule — out of this file.)
 */
export function classifyEmail(normalized: string): EmailCheck {
  if (/[\r\n\t]/.test(normalized) || /\s/.test(normalized)) return "format";
  // one @, non-empty local part, a dotted domain with a 2+ char TLD
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(normalized)) return "format";
  if (normalized.length > EMAIL_MAX_LENGTH) return "too_long";
  return "ok";
}

export type PasswordViolation = "too_short" | "missing_kinds" | "too_long";
export type PasswordCheck = { ok: true } | { ok: false; violation: PasswordViolation };

/** The UTF-8 byte length of a string — the unit the 72-byte cap (D-24) is measured in, not characters. */
export function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Enforce the server-side password policy (D-24, owner 2026-11-07): at least `minLength` characters,
 * all four kinds (upper, lower, digit, symbol), and at most `maxBytes` UTF-8 bytes. Order: length first,
 * then kinds, then the byte cap — the boundaries AUTH-BDD-0065 pins (minLength-1 → too_short,
 * minLength → ok, maxBytes → ok, maxBytes+1 → too_long). The breach check (D-62) is a separate port call.
 */
export function checkPassword(
  password: string,
  policy: AuthSettings["password"] = AUTH_SETTINGS.password
): PasswordCheck {
  if (password.length < policy.minLength) return { ok: false, violation: "too_short" };
  const kinds =
    (!policy.requireUppercase || /[A-Z]/.test(password)) &&
    (!policy.requireLowercase || /[a-z]/.test(password)) &&
    (!policy.requireDigit || /[0-9]/.test(password)) &&
    (!policy.requireSpecial || /[^A-Za-z0-9]/.test(password));
  if (!kinds) return { ok: false, violation: "missing_kinds" };
  if (byteLength(password) > policy.maxBytes) return { ok: false, violation: "too_long" };
  return { ok: true };
}

/** Whether the two REQUIRED agreement boxes are both ticked (D-18 + D-57). The marketing box is optional. */
export function requiredConsentMet(consent: SignupConsent): boolean {
  return consent.ageAttested === true && consent.privacyTerms === true;
}

/** The only fields the sign-up command accepts from the client. Anything else is an injected extra. */
export const ALLOWED_SIGNUP_FIELDS = Object.freeze([
  "email",
  "password",
  "confirmPassword",
  "consent",
  "captchaToken",
] as const);

/**
 * Drop any field the client is not allowed to set (AUTH-BDD-0085 / 0661): a `role`, `is_admin`, or any
 * other injected key is removed, never read, so sign-up data can never set a role (D — a new account is
 * always the member role only). Returns whether any privileged/unknown field was present, so the command
 * can record one `unexpected_field` event without ever echoing the value.
 *
 * `allowed` is the command's own allow-list (deny-by-default). It defaults to the email sign-up fields; the
 * Google joining-questions leg passes its own set (google-decider's ALLOWED_GOOGLE_JOIN_FIELDS), so the ONE
 * strip implementation serves both paths (0131/0662) instead of a second copy — only the allow-list differs.
 */
export function stripPrivilegedFields(
  rawKeys: readonly string[],
  allowed: readonly string[] = ALLOWED_SIGNUP_FIELDS
): {
  injectedFieldPresent: boolean;
} {
  const allow = new Set<string>(allowed);
  return { injectedFieldPresent: rawKeys.some((k) => !allow.has(k)) };
}
