/**
 * narrow-db — the data-plane connection SEAM for the BFF data proxy (ADR 20261214 / D-4 narrow Postgres role).
 *
 * The proxy reaches member data as the LEAST-PRIVILEGE `auth_svc` Postgres role, NEVER the `service_role`
 * "skeleton key" (B1 threat T3, prime directive #5). That role connects via a pooler URL held ONLY in the
 * `AUTH_SVC_DB_URL` secret — set out-of-band at cutover (the role is NOLOGIN with no password today, see
 * migration 20261231130000), so the secret is ABSENT now. This module is the one place that resolves that
 * credential, and it FAILS CLOSED: with no secret it yields null / false, so the endpoint refuses the
 * data-reach rather than silently falling back to a broader credential.
 *
 * The live connection (the Postgres driver + query execution) lands with cutover, when the role is
 * provisioned (P1) — an explicit, CODEOWNERS-reviewed follow-up recorded in the ADR. This slice ships only
 * the fail-closed seam so the SHAPE is fixed: a later edit cannot reach data except through the narrow role.
 * The data-reach is unreachable today regardless, because the authorization policy is empty (every operation
 * is denied before it).
 */

/** The narrow-role pooler URL, or null when the secret is absent (fail closed — never service_role). */
export function resolveNarrowDataUrl(): string | null {
  const url = typeof Deno !== "undefined" ? Deno.env.get("AUTH_SVC_DB_URL") : undefined;
  return url && url.length > 0 ? url : null;
}

/** True when the narrow data-plane credential is provisioned. False today (AUTH_SVC_DB_URL unset). */
export function dataReachProvisioned(): boolean {
  return resolveNarrowDataUrl() !== null;
}
