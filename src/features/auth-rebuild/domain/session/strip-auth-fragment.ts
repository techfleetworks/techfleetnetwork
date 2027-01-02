/**
 * strip-auth-fragment — SEC-3 control for the auth rebuild (Feature 3.3, Task 6; decisions D-43, D-44).
 *
 * The rebuild NEVER takes a session from the page address. GoTrue's implicit OAuth grant bounces the
 * member back with `#access_token=…&refresh_token=…` in the URL fragment; the legacy layer
 * (`AuthContext.tsx`, OAUTH-HASH-CONSUME) deliberately CONSUMED that hash via `setSession`. The rebuild
 * reverses that: a login token in the address must be IGNORED (never starts or replaces a session) and
 * REMOVED before anything else — a log line, an analytics beacon, a third-party script — can read it
 * (audit finding SEC-3; AUTH-BDD-0469, 0470, 0508, 0743, 0830). The rebuild's own sign-in is
 * server-owned (hardened C, D-43), so it has no need to read the fragment at all.
 *
 * This module is the pure DECISION half: given the raw fragment string, it names the token params
 * present and returns the fragment with them removed, preserving any unrelated anchor or params. It does
 * NOT touch the address itself — the bootstrap adapter applies `cleanedHash` via `history.replaceState`
 * and, crucially, never calls any session API with the removed values. Keeping the detection pure means
 * a mutation to the key set turns a unit test red (the SEC-3 guarantee is tested, not hoped for), and it
 * carries no secret value out of this function: `removedKeys` are names only, never the token values.
 *
 * Layer: domain — pure, no I/O, no framework, no request/response, no `window`. The one live-code check
 * that `detectSessionInUrl` stays `false` is the separate CI gate `check-auth-url-token-discipline.mjs`
 * (#597); this module is the rebuild-layer behaviour that gate protects the posture for.
 */

/**
 * Secret-bearing token params: if ANY of these is present in the fragment, a login token is in the
 * address (`hadAuthTokens` is true). These are the values that are dangerous to leak and that a
 * URL-fragment session read (the legacy Supabase `detectSessionInUrl`, when enabled) would have
 * consumed to mint a session.
 */
export const AUTH_TOKEN_SECRET_KEYS: readonly string[] = Object.freeze([
  "access_token",
  "refresh_token",
  "provider_token",
  "provider_refresh_token",
  "id_token",
]);

/**
 * Grant-metadata params that accompany the secret tokens in the same GoTrue callback. They carry no
 * secret, but they are meaningless without the tokens, so they are stripped alongside them. Their
 * presence alone does NOT set `hadAuthTokens` (they are not login tokens).
 */
export const AUTH_TOKEN_METADATA_KEYS: readonly string[] = Object.freeze([
  "token_type",
  "expires_in",
  "expires_at",
]);

const STRIP_KEYS: ReadonlySet<string> = new Set([
  ...AUTH_TOKEN_SECRET_KEYS,
  ...AUTH_TOKEN_METADATA_KEYS,
]);
const SECRET_KEYS: ReadonlySet<string> = new Set(AUTH_TOKEN_SECRET_KEYS);

export interface AuthFragmentPlan {
  /** True when a secret-bearing login token was present in the fragment (the SEC-3 leak condition). */
  readonly hadAuthTokens: boolean;
  /** The param KEYS removed, in the order they appeared. Names only — never the token values. */
  readonly removedKeys: readonly string[];
  /**
   * The fragment to keep, WITHOUT a leading `#`. Empty string when nothing remains (the caller then
   * writes an address with no fragment). A plain anchor such as `section-2` is preserved verbatim.
   */
  readonly cleanedHash: string;
}

const EMPTY_PLAN: AuthFragmentPlan = Object.freeze({
  hadAuthTokens: false,
  removedKeys: Object.freeze([]),
  cleanedHash: "",
});

/**
 * Plan the SEC-3 strip for a URL fragment.
 *
 * `rawHash` may be the raw `location.hash` (with or without the leading `#`) or an empty string. A
 * fragment that is a plain anchor (no `key=value` pairs) is returned unchanged with no tokens found. A
 * query-style fragment has its auth-token params removed and every other param preserved in order.
 */
export function planAuthFragmentStrip(rawHash: string): AuthFragmentPlan {
  if (typeof rawHash !== "string") return EMPTY_PLAN;
  const body = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (body === "") return EMPTY_PLAN;

  // A plain anchor (no `=` anywhere) holds no params — nothing to strip, preserve it verbatim.
  if (!body.includes("=")) {
    return Object.freeze({
      hadAuthTokens: false,
      removedKeys: Object.freeze([]),
      cleanedHash: body,
    });
  }

  const removedKeys: string[] = [];
  const kept: string[] = [];
  let hadSecret = false;

  for (const pair of body.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const key = eq === -1 ? pair : pair.slice(0, eq);
    if (STRIP_KEYS.has(key)) {
      removedKeys.push(key);
      if (SECRET_KEYS.has(key)) hadSecret = true;
    } else {
      kept.push(pair);
    }
  }

  return Object.freeze({
    hadAuthTokens: hadSecret,
    removedKeys: Object.freeze(removedKeys),
    cleanedHash: kept.join("&"),
  });
}
