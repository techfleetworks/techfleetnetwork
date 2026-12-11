/**
 * Result<TOk, TErr> — the auth-rebuild's own Result type (ADR 20261208-auth-rebuild-ports-and-adapters).
 *
 * Every rebuild port and service returns this; NO throw crosses a boundary. This is re-homed from the
 * old `src/features/auth/domain/auth-result.ts` so the rebuild owns its own copy: the old tree is deleted
 * at the final cutover (PR 23), and nothing in `auth-rebuild/**` may depend on code scheduled for
 * deletion. The two copies are independent by design.
 *
 * Exhaustiveness is a TypeScript guarantee, not an ESLint rule. The `auth-result-exhaustive` rule named in
 * the old file's comment does not exist in eslint.config.js; use `assertNever` in the default branch of a
 * `switch` over a discriminated union so a missing case fails `tsc` (not lint).
 *
 * Layer: domain — pure values, no I/O, no framework, no request/response.
 */

export type Result<TOk, TErr> = { ok: true; value: TOk } | { ok: false; error: TErr };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Narrowing helpers (so callers branch without re-reading the shape). */
export const isOk = <TOk, TErr>(r: Result<TOk, TErr>): r is { ok: true; value: TOk } => r.ok;
export const isErr = <TOk, TErr>(r: Result<TOk, TErr>): r is { ok: false; error: TErr } => !r.ok;

/**
 * Compile-time exhaustiveness guard. Call it in the `default` branch of a `switch` over a discriminated
 * union: if a new variant is added and a case is missed, `x` is no longer `never` and `tsc` fails. At
 * runtime it throws — a branch that was proven unreachable by the type checker should never execute, so
 * reaching it is a real bug worth surfacing, not swallowing.
 */
export function assertNever(x: never, message = "unreachable variant"): never {
  throw new Error(`${message}: ${JSON.stringify(x)}`);
}
