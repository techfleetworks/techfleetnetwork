#!/usr/bin/env node
// ci-lane: critical
// Fails CI if an edge function accepts the JWT "none" algorithm (ADR
// 20270101-auth-rebuild-quantum-safe-posture, Route C; extends the rebuild's edge JWT posture).
//
// The alg:none attack: an attacker strips the signature and sets the header algorithm to "none";
// a verifier that accepts it treats an UNSIGNED token as valid and forges any identity. Pinning
// the expected algorithm and rejecting "none" also blocks the RS256->HS256 confusion attack.
//
// Forbidden in supabase/functions: "none" appearing in a JWT algorithm position —
//   alg: "none"  |  algorithms: ["none", ...]  |  a lone ["none"] passed as the algorithm list.
//
// Correct pattern: pin the expected asymmetric algorithm (ES256) in the verify call and never
// include "none"; validate issuer/audience/expiry. See the readiness spec, Route C.
// Escape hatch (written justification): put `// @safe-jwt-alg` in the file.
//
// Scan/fail-closed/zero-scan/evidence are owned by the shared harness (_guard.mjs) so this guard
// cannot produce a false green. This complements check-no-unsigned-jwt-auth (which forbids
// trusting an UNVERIFIED role claim); here the target is accepting the "none" algorithm outright.
import { runScanGuard } from "./_guard.mjs";

// "none" in an algorithm position: within ~40 chars after an alg/algorithms key, or inside an
// array that is the value of such a key. Case-insensitive; tolerates whitespace.
// The alg key may be an unquoted object key (`alg:`) or a quoted JSON key (`"alg":`), so allow
// an optional closing quote between the key and the colon; then "none" alone or inside the list.
const ALG_NONE = /\balg(?:orithm)?s?\b["']?\s*:\s*\[?\s*(?:["'][^"']*["']\s*,\s*)*["']none["']/i;

runScanGuard({
  name: "check-jwt-alg-hardening",
  roots: ["supabase/functions"],
  include: /\.ts$/,
  exclude: /\.test\.ts$/,
  rule(src) {
    if (/\/\/\s*@safe-jwt-alg/.test(src)) return [];
    if (ALG_NONE.test(src)) {
      return [
        {
          text: 'Accepts the JWT "none" algorithm — an unsigned token would verify as valid. Pin the expected algorithm (ES256) and never include "none" (Route C; blocks alg:none and RS256->HS256 confusion).',
        },
      ];
    }
    return [];
  },
});
