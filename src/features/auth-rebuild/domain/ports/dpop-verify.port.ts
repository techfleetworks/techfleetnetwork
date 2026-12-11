/**
 * dpop-verify.port — the crypto seam for DPoP (ADR 20261118, RFC 9449). The edge adapter
 * (`data-source/dpop-verify.gateway`) implements it with WebCrypto: it parses the compact JWS, verifies
 * the signature with the proof's embedded public `jwk`, and computes that key's thumbprint (`jkt`). The
 * pure claim rules then run on the decoded result (`domain/dpop/dpop-proof.ts`), so the signature/crypto
 * and the policy are owned by different layers.
 *
 * `hashSecret` is the other crypto primitive the verify command needs: the SHA-256 of the presented
 * reference secret, compared in constant time against the stored verifier.
 *
 * Layer: domain — pure interface, no I/O itself (the implementation does the crypto).
 */
import type { DpopProofClaims } from "../dpop/dpop-proof";

export interface DpopVerifyPort {
  /**
   * Parse + signature-verify the compact DPoP proof and return its decoded claims WITH the `jkt` computed
   * from the embedded key. Returns null when the token is structurally invalid or the signature does not
   * verify (a forged or corrupt proof) — the command maps null to `dpop_invalid_proof`.
   */
  decodeAndVerify(proof: string): Promise<DpopProofClaims | null>;
  /** SHA-256 (lowercase hex) of the reference secret, for the constant-time verifier compare. */
  hashSecret(secret: string): Promise<string>;
}
