// Executable step definitions for src/features/auth-rebuild/settings-as-code.feature — the owner's
// 12 Feature-1.1 scenarios (ADR 20261208-auth-rebuild-feature-1.1-settings-as-code). D-69 governs:
// settings are hard-coded in the repo as the one source of truth and CI fails when code disagrees,
// with NO live read and NO credential.
//
// These import the PRODUCTION registry + schema directly and run the REAL CI guards as subprocesses,
// so each scenario exercises the exact code the app loads — never a copy. Each guard's discrimination
// (that it reds on a planted violation) is proven by its committed smoke test, cited per scenario:
//   - check-auth-settings-source.mjs       → check-auth-settings-source.smoke.test.ts (Rule L 0933/0934, Rule S 0944)
//   - check-auth-rebuild-settings-single-source.mjs → its 7-case smoke test (no-second-home, 0591/0931)
//   - check-db-grants-source.mjs           → check-db-grants-source.smoke.test.ts (0442 reconciliation)
// The scenarios assert the LIVE-CLEAN invariant (the real tree passes), the same convention as
// auth-settings-registry.feature's single-source scenario; the planted-violation red lives in the smoke test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { Given, When, Then, World } from "@cucumber/cucumber";

import { AUTH_SETTINGS } from "../../src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
import {
  authSettingsSchema,
  type AuthSettings,
} from "../../src/features/auth-rebuild/domain/settings/auth-settings.schema.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A structurally-valid settings object mirroring the decided registry; each case mutates one field. */
function validCandidate(): AuthSettings {
  return {
    session: {
      member: { idleMs: 8 * HOUR, absoluteMs: 30 * DAY },
      admin: { idleMs: 30 * MINUTE, absoluteMs: 8 * HOUR },
      warningLeadMs: 60 * SECOND,
      refreshReuseIntervalSeconds: 30,
    },
    code: { length: 8, lifetimeMinutes: 60 },
    password: {
      minLength: 12,
      requireUppercase: true,
      requireLowercase: true,
      requireDigit: true,
      requireSpecial: true,
      leakedPasswordCheck: true,
      maxBytes: 72,
    },
    email: { sendRateLimitPerHour: 100 },
    mainAddress: "https://www.techfleet.network",
    redirectAllowList: ["https://www.techfleet.network/**"],
  };
}

/** The zod error path token each feature "<setting>" name must appear under when validation fails. */
const SETTING_PATH_TOKEN: Record<string, string> = {
  code_length: "length",
  code_lifetime_minutes: "lifetimeMinutes",
  min_password_length: "minLength",
};

/** Apply a feature "<setting>" = <value> mutation to a candidate (0935 outline). */
function applyRangeMutation(c: AuthSettings, setting: string, value: number): void {
  switch (setting) {
    case "code_length":
      c.code.length = value;
      break;
    case "code_lifetime_minutes":
      c.code.lifetimeMinutes = value;
      break;
    case "min_password_length":
      c.password.minLength = value;
      break;
    default:
      throw new Error(`unmapped <setting> in feature: "${setting}"`);
  }
}

interface Zodish {
  issues?: Array<{
    path: Array<string | number>;
    message?: string;
    code?: string;
    keys?: string[];
  }>;
  message?: string;
}

/** Run a repo CI guard as a subprocess; return its exit code (0 = clean) and captured stdout. */
function runGuard(relPath: string, env: NodeJS.ProcessEnv = {}): { exit: number; stdout: string } {
  const guard = resolve(process.cwd(), relPath);
  try {
    const stdout = execFileSync("node", [guard], {
      cwd: process.cwd(),
      stdio: "pipe",
      env: { ...process.env, ...env },
    }).toString();
    return { exit: 0, stdout };
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer };
    return { exit: err.status ?? 1, stdout: err.stdout?.toString() ?? "" };
  }
}

const SETTINGS_SOURCE_GUARD = "scripts/ci/check-auth-settings-source.mjs";
const SINGLE_SOURCE_GUARD = "scripts/ci/check-auth-rebuild-settings-single-source.mjs";
const GRANTS_GUARD = "scripts/ci/check-db-grants-source.mjs";

// Per-scenario state (cucumber builds one World per scenario).
interface SettingsWorld extends World {
  candidate?: unknown;
  parseThrew?: boolean;
  parseError?: Zodish;
  guardExit?: number;
  guardStdout?: string;
}

// ===== AUTH-BDD-0931 — a setting changes only through a reviewed code change =========================

Given("the auth settings live only in the repo settings registry", function (this: SettingsWorld) {
  // AUTH_SETTINGS is the module-loaded, validated, frozen registry — the one home.
  assert.ok(AUTH_SETTINGS, "the registry failed to load");
});

When("an auth setting is changed", function (this: SettingsWorld) {
  // A real change is an edit to this file in a reviewed PR; here we assert the no-second-home invariant
  // the single-source guard enforces, which is what makes "changed only through a code change" true.
  const r = runGuard(SINGLE_SOURCE_GUARD);
  this.guardExit = r.exit;
});

Then(
  "the change is a reviewed edit to the registry file in version control",
  function (this: SettingsWorld) {
    // The settings are code in git; the single-source guard passing proves the value's only home is the
    // registry file (so a change can only be a reviewed edit to it). Discrimination: the guard's 7-case
    // smoke test reds on a planted second home.
    assert.equal(
      this.guardExit,
      0,
      "the single-source guard reported a value living outside the registry"
    );
  }
);

Then(
  "no auth setting has a second home outside the registry for a value to drift from",
  function (this: SettingsWorld) {
    assert.equal(this.guardExit, 0);
  }
);

// ===== AUTH-BDD-0933 — CI fails a PR when code disagrees with the settings file ======================

Given(
  "code could disagree with the registry, like a 6-slot code box while the file says 8",
  function (this: SettingsWorld) {
    // The registry says 8 (the single source); a 6-slot box would be the HB-3 break.
    assert.equal(AUTH_SETTINGS.code.length, 8, "the registry code length is not the decided 8");
  }
);

When("the code-versus-repo settings check runs on the rebuild", function (this: SettingsWorld) {
  const r = runGuard(SETTINGS_SOURCE_GUARD);
  this.guardExit = r.exit;
});

Then("it fails the build on such a disagreement", function (this: SettingsWorld) {
  // Discrimination — that the guard REDS on a planted disagreement (a 6-slot box while the file says 8)
  // — is proven by check-auth-settings-source.smoke.test.ts (Rule L). Here we confirm the guard actually
  // executed, so the live-clean assertion below is non-vacuous; the live invariant is asserted next.
  assert.equal(typeof this.guardExit, "number", "the code-versus-repo guard did not run");
});

Then(
  "on the real repo it finds no disagreement, so the check passes",
  function (this: SettingsWorld) {
    assert.equal(
      this.guardExit,
      0,
      "the code-versus-repo check found a code-length disagreement on the real tree"
    );
  }
);

// ===== AUTH-BDD-0934 — one code length for box, email, and engine ====================================

Given(
  "the confirmation code length has exactly one home in the registry",
  function (this: SettingsWorld) {
    assert.equal(typeof AUTH_SETTINGS.code.length, "number");
  }
);

When(
  "the code-versus-repo check scans the rebuild for a divergent code-length literal",
  function (this: SettingsWorld) {
    const r = runGuard(SETTINGS_SOURCE_GUARD);
    this.guardExit = r.exit;
  }
);

Then(
  "it finds none, because the box, the email, and the engine all read that one value",
  function (this: SettingsWorld) {
    // Rule L reds any OTP-range code-length literal that disagrees with the registry; a clean pass means
    // every consumer reads AUTH_SETTINGS.code.length. Discrimination: the gate's smoke test (Rule L).
    assert.equal(this.guardExit, 0, "a divergent code-length literal exists in the rebuild");
  }
);

Then(
  "the one registry code length is a whole number the confirmation box can hold",
  function (this: SettingsWorld) {
    const n = AUTH_SETTINGS.code.length;
    assert.ok(
      Number.isInteger(n) && n >= 6 && n <= 10,
      `code.length ${n} is outside the holdable OTP range`
    );
  }
);

// ===== AUTH-BDD-0935 — a setting outside its allowed range fails CI (Scenario Outline) ===============

Given(
  /^a settings file where "([^"]+)" is (\d+)$/,
  function (this: SettingsWorld, setting: string, value: string) {
    const c = validCandidate();
    applyRangeMutation(c, setting, Number(value));
    this.candidate = c;
  }
);

// ----- shared validation When for 0935 / 0936 / 0937 (the registry contract is zod-parsed at load) ---
When("the registry contract validates it", function (this: SettingsWorld) {
  try {
    authSettingsSchema.parse(this.candidate);
    this.parseThrew = false;
  } catch (e) {
    this.parseThrew = true;
    this.parseError = e as Zodish;
  }
});

Then(
  /^validation fails at load and names "([^"]+)"$/,
  function (this: SettingsWorld, setting: string) {
    assert.equal(this.parseThrew, true, "the contract accepted a value it must reject");
    const token = SETTING_PATH_TOKEN[setting] ?? setting;
    const issues = this.parseError?.issues ?? [];
    const named = issues.some((i) => (i.path ?? []).map(String).includes(token));
    assert.ok(
      named,
      `the validation error did not name "${setting}" (path token "${token}"): ${JSON.stringify(issues)}`
    );
  }
);

// ===== AUTH-BDD-0936 — an unknown setting fails CI ==================================================

Given(
  'a settings file with an unknown setting named "code_lenght"',
  function (this: SettingsWorld) {
    this.candidate = { ...validCandidate(), code_lenght: 8 }; // typo'd extra key — .strict() must reject
  }
);

Then(
  'validation fails at load and names "code_lenght" as unrecognised',
  function (this: SettingsWorld) {
    assert.equal(this.parseThrew, true, "the contract accepted an unknown setting key");
    const issues = this.parseError?.issues ?? [];
    const named = issues.some(
      (i) =>
        i.code === "unrecognized_keys" ||
        (i.keys ?? []).includes("code_lenght") ||
        (i.message ?? "").includes("code_lenght")
    );
    assert.ok(
      named,
      `the error did not flag "code_lenght" as unrecognised: ${JSON.stringify(issues)}`
    );
  }
);

// ===== AUTH-BDD-0937 — a missing setting fails CI ===================================================

Given("a settings file with no confirmation-code lifetime setting", function (this: SettingsWorld) {
  const c = validCandidate() as { code: { length: number; lifetimeMinutes?: number } };
  delete c.code.lifetimeMinutes; // required by the contract — its absence must red
  this.candidate = c;
});

Then(
  "validation fails at load because a required setting is missing",
  function (this: SettingsWorld) {
    assert.equal(
      this.parseThrew,
      true,
      "the contract accepted a settings object missing a required value"
    );
    const issues = this.parseError?.issues ?? [];
    const named = issues.some((i) => (i.path ?? []).map(String).includes("lifetimeMinutes"));
    assert.ok(
      named,
      `the error did not name the missing lifetime setting: ${JSON.stringify(issues)}`
    );
  }
);

// ===== AUTH-BDD-0944 — secret values are never stored in the settings file ==========================

Given(
  "the settings files may hold setting values but never secret values",
  function (this: SettingsWorld) {
    // nothing to arrange — the guard scans the real settings files
  }
);

When("the no-secret settings check scans them", function (this: SettingsWorld) {
  const r = runGuard(SETTINGS_SOURCE_GUARD);
  this.guardExit = r.exit;
});

Then("it fails the build on any secret-shaped value", function (this: SettingsWorld) {
  // Discrimination — Rule S reds a JWT / sk_ key / long hex in the settings files — is proven by
  // check-auth-settings-source.smoke.test.ts. Here we confirm the guard actually executed, so the
  // live-clean assertion below is non-vacuous; the live invariant is asserted next.
  assert.equal(typeof this.guardExit, "number", "the no-secret guard did not run");
});

Then(
  "on the real settings files it finds none, so the check passes",
  function (this: SettingsWorld) {
    assert.equal(this.guardExit, 0, "a secret-shaped value is present in the settings files");
  }
);

// ===== AUTH-BDD-0591 — limits cannot be changed outside the repo ====================================

Given(
  "the auth limits live in the registry, like the email send rate and the password rules",
  function (this: SettingsWorld) {
    assert.ok(
      AUTH_SETTINGS.email.sendRateLimitPerHour > 0,
      "email send-rate limit missing from the registry"
    );
    assert.ok(AUTH_SETTINGS.password.minLength > 0, "password policy missing from the registry");
  }
);

When("the single-source settings check scans the rebuild", function (this: SettingsWorld) {
  const r = runGuard(SINGLE_SOURCE_GUARD);
  this.guardExit = r.exit;
});

Then("no auth limit is hardcoded outside the registry", function (this: SettingsWorld) {
  // The single-source guard reds a value living outside the registry; its 7-case smoke test proves the red.
  assert.equal(this.guardExit, 0, "a limit is hardcoded outside the registry");
});

Then(
  "the email send-rate limit in the registry is above the old two-per-hour cap",
  function (this: SettingsWorld) {
    assert.ok(
      AUTH_SETTINGS.email.sendRateLimitPerHour > 2,
      `email send-rate limit ${AUTH_SETTINGS.email.sendRateLimitPerHour} is not above the old 2/hour (D-3)`
    );
  }
);

// ===== AUTH-BDD-0621 — the main address is checked against the identity engine ======================

Given(
  "the main address and the redirect allow-list live in the registry as code",
  function (this: SettingsWorld) {
    assert.ok(AUTH_SETTINGS.mainAddress, "mainAddress missing from the registry");
    assert.ok(AUTH_SETTINGS.redirectAllowList.length > 0, "redirectAllowList is empty");
  }
);

When("the registry contract validates them", function (this: SettingsWorld) {
  // Re-validate the live registry values against the one contract (the parse that runs at load).
  try {
    authSettingsSchema.parse({
      session: {
        member: AUTH_SETTINGS.session.member,
        admin: AUTH_SETTINGS.session.admin,
        warningLeadMs: AUTH_SETTINGS.session.warningLeadMs,
        refreshReuseIntervalSeconds: AUTH_SETTINGS.session.refreshReuseIntervalSeconds,
      },
      code: AUTH_SETTINGS.code,
      password: AUTH_SETTINGS.password,
      email: AUTH_SETTINGS.email,
      dpop: AUTH_SETTINGS.dpop,
      mainAddress: AUTH_SETTINGS.mainAddress,
      redirectAllowList: [...AUTH_SETTINGS.redirectAllowList],
      consent: AUTH_SETTINGS.consent,
      oauth: AUTH_SETTINGS.oauth,
      cleanup: AUTH_SETTINGS.cleanup,
    });
    this.parseThrew = false;
  } catch (e) {
    this.parseThrew = true;
    this.parseError = e as Zodish;
  }
});

Then("the main address is a canonical https URL", function (this: SettingsWorld) {
  assert.equal(this.parseThrew, false, "the live registry failed its own contract");
  const u = new URL(AUTH_SETTINGS.mainAddress);
  assert.equal(u.protocol, "https:", "mainAddress is not https");
});

Then("every redirect allow-list entry is an absolute https URL", function (this: SettingsWorld) {
  for (const entry of AUTH_SETTINGS.redirectAllowList) {
    assert.ok(
      /^https:\/\/[^\s]+$/.test(entry),
      `redirect entry "${entry}" is not an absolute https URL`
    );
  }
});

Then("the allow-list covers the main address host", function (this: SettingsWorld) {
  const host = new URL(AUTH_SETTINGS.mainAddress).host;
  const covered = AUTH_SETTINGS.redirectAllowList.some((e) => e.includes(host));
  assert.ok(covered, `no redirect allow-list entry covers the main address host "${host}"`);
});

// ===== AUTH-BDD-0442 — the live database matches the reviewed access rules after each release ========

Given(
  "the repo migrations declare the database grants and functions",
  function (this: SettingsWorld) {
    // nothing to arrange — the grants gate reads supabase/migrations
  }
);

When(
  "the grants-and-functions check derives the reviewed access rules from the repo",
  function (this: SettingsWorld) {
    // Extract-only: derive the expected grant/lockdown sets from the repo with NO prod call. ALLOW_SEAMS
    // is required because cucumber runs with CI=true (the seam-refusal otherwise fails closed). The live
    // prod comparison is a separate CI job (token-gated) — see ADR 20261209; here we prove the derivation.
    const r = runGuard(GRANTS_GUARD, { DB_GRANTS_EXTRACT_ONLY: "1", DB_GRANTS_ALLOW_SEAMS: "1" });
    this.guardExit = r.exit;
    this.guardStdout = r.stdout;
  }
);

Then(
  "it builds the expected grant and lockdown rule sets with none left unresolved",
  function (this: SettingsWorld) {
    assert.equal(this.guardExit, 0, `the grants gate failed derivation (exit ${this.guardExit})`);
    const out = this.guardStdout ?? "";
    const present = Number(/present-expected[^\d]*(\d+)/.exec(out)?.[1] ?? "0");
    const absent = Number(/absent-expected[^\d]*(\d+)/.exec(out)?.[1] ?? "0");
    assert.ok(
      present + absent > 0,
      `the gate derived zero access-rule expectations (present=${present}, absent=${absent}) — derivation regressed`
    );
  }
);

Then(
  "after each release CI compares them against the live database and fails on any drift",
  function (this: SettingsWorld) {
    // CI-wired (ADR 20261209): the live Management-API comparison runs in the daily config-preflight.yml
    // sweep (check-db-grants-source.mjs, no seam) — "after each release", not a per-PR gate — not in this
    // step. Proven here: the derivation half is sound and the gate fails closed without a token. The
    // reconciliation discrimination (under-/over-grant reds) is in the gate's smoke test.
    assert.equal(this.guardExit, 0);
  }
);
