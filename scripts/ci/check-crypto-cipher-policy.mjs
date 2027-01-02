#!/usr/bin/env node
// ci-lane: critical
// Fails CI if the auth rebuild's crypto paths use a cipher that is weak or wrong for
// quantum-safe data-at-rest (ADR 20270101-auth-rebuild-quantum-safe-posture, Route A).
//
// Forbidden in supabase/functions + src/features/auth-rebuild:
//   - AES-128 for at-rest data: "aes-128..." / "aes128" — AES-256 carries the margin
//     through the post-quantum transition (NIST PQC FAQ; OWASP PQC cheat sheet).
//   - A non-AEAD block mode for data at rest: aes-*-cbc/ctr/ecb/cfb/ofb — at-rest sealing
//     must be AEAD (AES-256-GCM or AES-256-GCM-SIV), which authenticates as well as encrypts.
//   - An ASYMMETRIC key-wrap for data at rest: publicEncrypt / privateDecrypt (RSA-style).
//     The at-rest envelope wraps the data key with a SYMMETRIC KEK, so there is no asymmetric
//     key for a "harvest now, decrypt later" attacker to break and open the data later.
//
// Correct pattern: AES-256-GCM (or -GCM-SIV) with a symmetric key-encryption key, per the
// readiness spec (docs/auth-rebuild/quantum-safe-cryptography-readiness.md, Route A).
// Escape hatch (written justification): put `// @safe-crypto-policy` in the file.
//
// Scan/fail-closed/zero-scan/evidence are owned by the shared harness (_guard.mjs) so this
// guard cannot produce a false green. Drift-prevention: today the crypto paths carry no
// cipher yet, so the guard passes; it blocks a weak cipher the day one is added.
import { runScanGuard } from "./_guard.mjs";

const AES_128 = /\baes[-_]?128\b/i;
// Match an AES cipher string ending in a non-AEAD mode, allowing a template-literal segment
// (e.g. `aes-${bits}-cbc`) between "aes" and the mode so a computed cipher name cannot evade it.
const NON_AEAD = /\baes[-\w${}]*-(?:cbc|ctr|ecb|cfb|ofb)\b/i;
const ASYM_WRAP = /\b(?:publicEncrypt|privateDecrypt)\s*\(/;

runScanGuard({
  name: "check-crypto-cipher-policy",
  roots: ["supabase/functions", "src/features/auth-rebuild"],
  include: /\.(ts|tsx)$/,
  exclude: /\.(test|spec)\.(ts|tsx)$/,
  rule(src) {
    if (/\/\/\s*@safe-crypto-policy/.test(src)) return [];
    const out = [];
    if (AES_128.test(src)) {
      out.push({
        text: "Uses AES-128 for auth data — use AES-256-GCM; AES-256 carries the margin through the post-quantum transition (Route A).",
      });
    }
    if (NON_AEAD.test(src)) {
      out.push({
        text: "Uses a non-AEAD AES mode (CBC/CTR/ECB/CFB/OFB) — at-rest auth data must be sealed with an AEAD cipher (AES-256-GCM or -GCM-SIV).",
      });
    }
    if (ASYM_WRAP.test(src)) {
      out.push({
        text: "Uses an asymmetric key-wrap (publicEncrypt/privateDecrypt) for auth data — wrap the data key with a SYMMETRIC KEK so there is no harvestable asymmetric key at rest (Route A).",
      });
    }
    return out;
  },
});
