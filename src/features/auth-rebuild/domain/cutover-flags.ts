/**
 * cutover-flags — the single, frozen list of the rebuild's per-flow cutover flag KEYS
 * (ADR 20261208-auth-cutover-flags). One key per flow (D-52: build behind a flag, then flip).
 *
 * These are KEYS only — the values live in `public.feature_flags` (ADR-0021) and are read through the
 * existing helpers (`isFeatureEnabled` on the client, `flagEnabled` on the edge). A key with no row
 * resolves to the safe default OFF, so declaring the keys keeps the skeleton INERT: no flow is switched
 * on, and no DB row is added by PR 04. The flow PR that first ramps a flow inserts its row (expand-only).
 *
 * The frozen map is the ONLY legal source of keys: a mistyped key is a compile error, not a flag that
 * resolves silently OFF forever.
 *
 * Layer: domain — pure values, no I/O (the read lives in `service/cutover.ts`).
 */
export const AUTH_CUTOVER_FLAGS = {
  sign_in: "auth_signin",
  sign_up: "auth_signup",
  email_confirmation: "auth_confirm",
  password_reset: "auth_reset",
  sign_out: "auth_signout",
  mfa: "auth_two_step",
  session_refresh: "auth_refresh",
  session: "auth_session",
  data: "auth_data",
} as const;

export type AuthCutoverFlow = keyof typeof AUTH_CUTOVER_FLAGS;
export type AuthCutoverFlagKey = (typeof AUTH_CUTOVER_FLAGS)[AuthCutoverFlow];

/** Every legal flag key, frozen — for the inertness test (each must resolve OFF with no row). */
export const AUTH_CUTOVER_FLAG_KEYS: readonly AuthCutoverFlagKey[] = Object.freeze(
  Object.values(AUTH_CUTOVER_FLAGS)
) as readonly AuthCutoverFlagKey[];
