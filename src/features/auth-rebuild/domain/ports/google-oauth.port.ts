/**
 * google-oauth.port — the contract the service layer depends on to run Google sign-in the DECIDED way
 * (D-46, owner 2026-11-08; D-43; ADR 20261213-auth-rebuild-signup-google). The adapter (the realization
 * slice: an edge function + the session store) implements it; the service never talks to the OAuth SDK or
 * Google directly, only to this interface. Mirrors the two real server steps — start an attempt, resolve a
 * return — not a speculative surface.
 *
 * WHY THIS SHAPE (D-46 / D-43). Google sign-in runs on the SERVER with PKCE: the authorization-code exchange
 * and the `code_verifier` stay server-side, the `state` is bound to the browser that started the flow, and the
 * session issued is an opaque, device-bound reference (D-43) sent in the Authorization header, never a token in
 * the browser. So the browser NEVER calls exchangeCodeForSession — it only opens `authorizationUrl` and later
 * lands on the return page. The implicit flow is OFF. This designs CSRF out (the attacker's device has no
 * matching verifier) and fixes L-3.
 *
 * WHAT IT RETURNS, AND WHY NOT THE DECISION. `resolveReturn` returns the raw server-verified SIGNALS of one
 * return (did the state match the starting browser, was the code already used, was a matching verifier found,
 * did the exchange succeed, what email did Google assert, what account state the email resolves to). The
 * realization orchestrator COLLAPSES those signals into the google-decider's resolved outcomes (ReturnGuard,
 * ExchangeOutcome, identity, GoogleResolution) and calls the pure decider — exactly as the sign-up orchestrator
 * collapses this port's object-shaped result into the decider's flat enums (the sanctions-screen precedent).
 * A failed/old/foreign return is a NORMAL resolved result (an Ok with the signal set), never a thrown error;
 * `Err` is reserved for a genuine infrastructure failure (the identity engine or store unreachable), carrying
 * ONE closed-list `ReasonCode` (Feature 1.9) — no raw provider message crosses the boundary.
 *
 * Layer: domain — pure interface, no I/O, no framework, no request/response. Alias-free relative imports keep
 * it loadable by the cucumber step-def runner. INERT: no production module imports it (contract-first).
 */
import type { Result } from "../result";
import type { IdentityError } from "./identity-engine.port";

/** Begin a Google sign-in attempt. The PKCE verifier + browser-bound state are created and stored SERVER-SIDE. */
export interface GoogleAuthStartInput {
  /** Where to return after Google — must match the redirect allow-list (D-69); the server validates it. */
  redirectTo: string;
  correlationId: string;
}

/**
 * The start result. The browser receives ONLY the Google URL to open and an opaque attempt handle — never the
 * `code_verifier` or the raw `state` (those live server-side, bound to this browser; D-46/D-43).
 */
export interface GoogleAuthStartResult {
  authorizationUrl: string;
  /** An opaque server handle for this attempt (not the verifier, not the state). */
  attemptId: string;
  correlationId: string;
}

/** The parameters Google (or an attacker) puts on the return. `code`/`providerError` are mutually exclusive. */
export interface GoogleReturnResolveInput {
  /** The opaque attempt handle the start step issued, as the return page presents it (may be absent/forged). */
  attemptId?: string;
  /** The `state` value on the return — compared SERVER-SIDE to the one bound to the starting browser. */
  state?: string;
  /** Google's authorization code, when the return carried one. */
  code?: string;
  /** Google's error parameter, when the return carried one instead of a code (e.g. access_denied). */
  providerError?: string;
  correlationId: string;
}

/**
 * The raw server-verified signals of one return (NOT the decision). The orchestrator maps these to the
 * google-decider's resolved outcomes. Every boolean is resolved on the server from the stored attempt + the
 * PKCE verifier + the single-use record; none is trusted from the browser.
 */
export interface GoogleReturnResolveResult {
  /** The return's `state` matched the value bound to the browser that started the attempt (CSRF check). */
  stateMatchedBrowser: boolean;
  /** This code / return link was already consumed once (single-use enforcement). */
  codeAlreadyUsed: boolean;
  /** A matching PKCE `code_verifier` existed server-side for the device trading the code (D-46). */
  verifierFound: boolean;
  /** When the attempt was started (server-stamped) — the decider computes freshness against `now`. */
  attemptStartedAt: number;
  /** The code→token exchange with the identity engine (read only when the guard checks pass). */
  exchange: "ok" | "error";
  /** The email Google asserted, or null when Google shared none (0138). The raw value never reaches a log. */
  email: string | null;
  /** Google's `email_verified` claim (0125) — an unverified email can make no account. */
  emailVerified: boolean;
  /** The D-12 resolution of the asserted email to an account state (never auto-links to an unconfirmed one). */
  account: "none" | "unfinished_google" | "confirmed";
  correlationId: string;
}

/**
 * The Google OAuth engine. `startSignIn` makes the server-side attempt; `resolveReturn` verifies a return. Both
 * return the rebuild's `Result`; `Err` is a genuine infrastructure failure only (one closed-list `ReasonCode`),
 * never a CSRF/old/foreign return — those are Ok results whose SIGNALS the decider refuses.
 */
export interface GoogleOAuthPort {
  startSignIn(input: GoogleAuthStartInput): Promise<Result<GoogleAuthStartResult, IdentityError>>;
  resolveReturn(
    input: GoogleReturnResolveInput
  ): Promise<Result<GoogleReturnResolveResult, IdentityError>>;
}
