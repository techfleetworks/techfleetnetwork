/**
 * cutover — the one place a rebuild flow asks "am I switched on for this user?" (ADR
 * 20261208-auth-cutover-flags). It maps a flow to its cutover-flag key and reads it through the existing
 * ADR-0021 helper. No new flag system; absent/killed/not-loaded all resolve OFF (safe default), so every
 * flow is OFF until its row is added and ramped in a later PR.
 *
 * Layer: service — may read the flag service; no UI, no DOM.
 */
import { isFeatureEnabled } from "@/services/feature-flags.service";
import { AUTH_CUTOVER_FLAGS, type AuthCutoverFlow } from "../domain/cutover-flags";

/** True iff the rebuilt flow is switched on for this user. Safe default: OFF. */
export function isFlowOnRebuild(flow: AuthCutoverFlow, userId?: string | null): boolean {
  return isFeatureEnabled(AUTH_CUTOVER_FLAGS[flow], userId);
}
