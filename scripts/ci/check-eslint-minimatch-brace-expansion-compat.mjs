#!/usr/bin/env node
// ci-lane: critical
/**
 * check-eslint-minimatch-brace-expansion-compat (ESLINT-BE-COMPAT-001)
 *
 * minimatch@3.x is CommonJS and resolves its brace-expansion dependency with
 * `const expand = require("brace-expansion")`, expecting the module export to be a
 * FUNCTION. brace-expansion major >= 3 is ESM-first and its CommonJS entry exports an
 * OBJECT, so a minimatch@3 paired with brace-expansion@>=3 throws
 *   TypeError: expand is not a function   at Minimatch.braceExpand
 * ESLint's config-to-file matching calls braceExpand on every invocation, so this
 * single pairing crashes EVERY `eslint` run — including `npm run lint` in the required
 * `ci / gate` (gate-verify) and the fork-free pre-commit / pre-push hooks. A brace-expansion
 * bump to 5.0.12 globally (object export) paired with a minimatch@3 did exactly this; the fix
 * that shipped in #540 is a single flat minimatch@11 across the tree (no minimatch@3 remains),
 * see ADR docs/adr/20261206-dependency-advisory-freeze-structural.md (§Cross-cutting).
 *
 * This guard makes that regression STRUCTURALLY IMPOSSIBLE to reintroduce silently: it
 * reads the committed package-lock.json, finds every minimatch@3.x, resolves which
 * brace-expansion each would load (the node_modules walk npm/node performs), and FAILS
 * the gate if any resolves to brace-expansion major >= 3 (the object-export crash combo).
 *
 * Exit codes: 0 = safe, 1 = a bad pairing exists (violation), 2 = fail-closed (lockfile
 * missing / unparseable / no packages map / no minimatch at all — the lockfile is not what
 * this guard can verify, so it never passes vacuously).
 *
 * The lockfile path is process.cwd()/package-lock.json, so the smoke test steers it purely
 * by running the real guard with cwd = a fixture root (mirrors check-adr-number-collision).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const LOCK = resolve(process.cwd(), "package-lock.json");

function failClosed(msg) {
  console.error(`::error::check-eslint-minimatch-brace-expansion-compat: ${msg}`);
  process.exit(2);
}

let lock;
try {
  lock = JSON.parse(readFileSync(LOCK, "utf8"));
} catch (e) {
  failClosed(`cannot read/parse ${LOCK}: ${e.message}. Failing closed.`);
}

const pkgs = lock.packages;
if (!pkgs || typeof pkgs !== "object") {
  failClosed(`lockfile has no "packages" map (lockfileVersion >= 2 required). Failing closed.`);
}

/** Major version as an integer, tolerant of a leading range char (^, ~). */
const major = (v) =>
  Number(
    String(v)
      .replace(/^[^\d]*/, "")
      .split(".")[0]
  );

/** Walk node_modules upward from a package path to the brace-expansion it would load. */
function resolveBraceExpansion(nodePath) {
  let p = nodePath;
  for (;;) {
    const nested = `${p}/node_modules/brace-expansion`;
    if (pkgs[nested]) return pkgs[nested];
    const idx = p.lastIndexOf("/node_modules/");
    if (idx < 0) break;
    p = p.slice(0, idx);
  }
  return pkgs["node_modules/brace-expansion"] ?? null;
}

// Match only the REAL minimatch package (name exactly "minimatch"), i.e. a path whose last
// node_modules segment is "minimatch". This excludes the type-stub "@types/minimatch" (whose
// path ends ".../node_modules/@types/minimatch"): it has no runtime and no brace-expansion dep,
// so it can never throw "expand is not a function".
const isRealMinimatch = (k) => /(^|\/)node_modules\/minimatch$/.test(k);
const minimatchPaths = Object.keys(pkgs).filter((k) => isRealMinimatch(k) && pkgs[k].version);

// Zero-scan fail-closed: this repo's eslint stack always pulls minimatch, so finding none
// means the lockfile is not the one we think — never pass vacuously.
if (minimatchPaths.length === 0) {
  failClosed(
    `found zero minimatch packages in the lockfile — unexpected for this repo. Failing closed.`
  );
}

const minimatch3 = minimatchPaths.filter((k) => major(pkgs[k].version) === 3);

const bad = [];
for (const mm of minimatch3) {
  const be = resolveBraceExpansion(mm);
  if (!be || !be.version) {
    bad.push(`${mm} (minimatch@${pkgs[mm].version}) resolves to NO brace-expansion`);
    continue;
  }
  if (major(be.version) >= 3) {
    bad.push(
      `${mm} (minimatch@${pkgs[mm].version}) -> brace-expansion@${be.version} ` +
        `(major ${major(be.version)} exports an object, not a function)`
    );
  }
}

if (bad.length > 0) {
  console.error(
    `::error::check-eslint-minimatch-brace-expansion-compat: a minimatch@3 is paired with ` +
      `brace-expansion@>=3, which throws "expand is not a function" and crashes eslint ` +
      `(the required ci/gate lint step AND the git hooks):\n  ${bad.join("\n  ")}\n` +
      `Fix: force a single minimatch@>=10 across the tree (flat "minimatch" override, so no ` +
      `minimatch@3 remains), or scope brace-expansion to a patched 1.x/2.x for that consumer in ` +
      `package.json "overrides" (see ADR 20261206-dependency-advisory-freeze-structural), then npm install.`
  );
  process.exit(1);
}

console.log(
  `OK: every minimatch@3 (${minimatch3.length} of ${minimatchPaths.length} minimatch package(s)) ` +
    `pairs with brace-expansion < 3 (function export) — eslint cannot crash on "expand is not a function".`
);
