#!/usr/bin/env node
// ci-lane: bespoke
/**
 * DB-GRANTS-SOURCE-001 (ADR 20261209) — the grant/privilege reconciliation gate (SPK-3, Task 6, TR-6).
 *
 * ADR-0036 (check-db-schema-present) reconciles object PRESENCE against prod (tables, functions,
 * policies, rls-enabled, …) but DEFERS privilege state. This gate closes that: it reconciles the
 * EXPLICIT `GRANT`/`REVOKE` statements in the migrations against prod's actual ACL, two-directional,
 * for the API roles anon / authenticated / service_role / PUBLIC, over function / table-view /
 * sequence / schema objects. It is the live half of AUTH-BDD-0442 ("the live database matches the
 * reviewed access rules after each release"); alerting on drift is OUT of scope (D-15).
 *
 * TWO DIRECTIONS (both are real bugs SPK-3 names):
 *   - must-be-PRESENT: every (role, priv, obj) the repo GRANTs (net of later REVOKEs) must EXIST in
 *     prod. Missing = the under-grant / 42501 / PGRST202 outage class (a GRANT migration never applied).
 *   - must-be-ABSENT: every (role ∈ {anon, PUBLIC}, priv, obj) the repo REVOKEs (net of later GRANTs)
 *     must NOT exist in prod. Present = the over-grant / leak class (an unapplied lockdown, or a
 *     no-op REVOKE like the ADR-0056 `projects` column leak).
 * "has" semantics: prod truth is read via aclexplode of proacl/relacl/nspacl (coalesced with
 * acldefault so a NULL acl = the Postgres default, e.g. PUBLIC-EXECUTE on functions). A PUBLIC grant
 * is EXPANDED to {anon, authenticated, service_role, public} when building the prod set, so a Set
 * membership test is exactly equivalent to has_*_privilege(role, …) — anon holding a privilege via
 * PUBLIC is the same leak as holding it directly.
 *
 * SOUND, NOT COMPLETE (the honest boundary — see ADR 20261209 Consequences):
 *   - Reconciled priv universe: function=EXECUTE; table/view=SELECT,INSERT,UPDATE,DELETE;
 *     sequence=USAGE,SELECT; schema=USAGE. (TRUNCATE/REFERENCES/TRIGGER/CREATE are not the SPK-3/auth
 *     concern and are not reconciled.)
 *   - NOT statically derivable → FAIL CLOSED into the reviewed sidecar (scripts/ci/db-grant-dynamic.json),
 *     never silently skipped: dynamic `EXECUTE format('…GRANT/REVOKE…%I…')` fan-outs; `GRANT … ON ALL
 *     FUNCTIONS|TABLES|SEQUENCES IN SCHEMA`; `ALTER DEFAULT PRIVILEGES`. Column-scoped `REVOKE (col)`
 *     is enforced by ADR-0056 (pgTAP) and tripwired here unless registered.
 *   - Default-privilege and ownership-implied ACLs with no explicit statement are out of scope by
 *     design (the explicit-statement surface is what the migrations own).
 *   - Role-membership inheritance is not modelled (anon/authenticated/service_role do not inherit
 *     from each other on Supabase).
 *
 * Run (HTTPS only): SUPABASE_ACCESS_TOKEN=… SUPABASE_PROJECT_REF=pzvqxdgoztbfikfuifix node scripts/ci/check-db-grants-source.mjs
 * Extraction self-check (no prod): DB_GRANTS_EXTRACT_ONLY=1 node scripts/ci/check-db-grants-source.mjs
 * Test seams (refused in CI unless DB_GRANTS_ALLOW_SEAMS=1): DB_GRANTS_ROOT, DB_GRANTS_PROD_FIXTURE,
 *   DB_GRANTS_EXTRACT_ONLY. Sanctioned setters of DB_GRANTS_ALLOW_SEAMS are (1) this guard's own smoke
 *   test (check-db-grants-source.smoke.test.ts) and (2) the executable BDD step for AUTH-BDD-0442
 *   (features/step_definitions/auth-settings-as-code.steps.ts), which runs EXTRACT_ONLY to prove the
 *   repo-derivation half under CI=true — it does NO prod call, so it bypasses no prod verification; the
 *   live comparison runs in the daily config-preflight.yml sweep, which sets neither seam.
 *
 * ci-guard-integrity: bespoke-dir-reader — reconciliation gate: readdirSync over migrations to derive
 * declared grants, then queries prod ACLs via the Management API (not a recursive content scan).
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codeView, unterminatedDollarTag } from "./_sql-scan.mjs";
import { readJson } from "./_json.mjs";
import { funcIdentity, balancedSlice } from "./_sql-func-identity.mjs";

const CODE = "DB-GRANTS-SOURCE-001";
const ROOT = process.env.DB_GRANTS_ROOT
  ? resolve(process.env.DB_GRANTS_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS_DIR = join(ROOT, "supabase/migrations");
const SIDECAR_PATH = join(ROOT, "scripts/ci/db-grant-dynamic.json");
const EXTRACT_ONLY = /^(1|true|yes)$/i.test(process.env.DB_GRANTS_EXTRACT_ONLY ?? "");

// The API roles reconciled. PUBLIC is a pseudo-role: a PUBLIC grant means every role has it, so in
// the prod set a PUBLIC entry is expanded to all of these (membership-equivalent to has_*_privilege).
const NAMED_ROLES = new Set(["anon", "authenticated", "service_role"]);
const ALL_ROLES = ["anon", "authenticated", "service_role", "public"];
// Lockdown roles: a REVOKE from these is the security invariant we assert ABSENT in prod.
const ABSENT_ROLES = new Set(["anon", "public"]);
// Reconciled privilege universe per object kind (upper-case to match aclexplode privilege_type).
const PRIV_UNIVERSE = {
  function: ["EXECUTE"],
  table: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  sequence: ["USAGE", "SELECT"],
  schema: ["USAGE"],
};

const EXIT = Symbol("exit");
const fail = (msg, code = 2) => {
  console.error(`✖ ${CODE}: ${msg}`);
  process.exitCode = code;
  throw EXIT;
};

// ---------------------------------------------------------------------------
// Load migrations: raw text (for tripwire detection) + code view (strings, comments, and
// dollar-quoted PL/BDD bodies masked, so prose/body text can never mint a phantom grant).
// Fail closed on an unterminated dollar-quote (masking to EOF could hide real DDL).
// ---------------------------------------------------------------------------
function loadMigrations() {
  let files;
  try {
    files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort(); // filename prefix = timestamp = apply order
  } catch (e) {
    fail(`cannot read ${MIGRATIONS_DIR}: ${e.message}. Failing closed.`);
  }
  if (!files.length) fail("no migration files found — path moved? Failing closed.");
  return files.map((name) => {
    const raw = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    const un = unterminatedDollarTag(raw);
    if (un)
      fail(`${name}: unterminated dollar-quote (${un}) — cannot safely scan. Failing closed.`);
    return { name, raw, code: codeView(raw) };
  });
}

// ---------------------------------------------------------------------------
// Tripwires: statement forms whose grants are NOT soundly derivable statically. Each flagged file
// MUST be registered in the sidecar (concrete entries OR a reviewed waiver) or the gate fails closed.
// Detected on RAW text (the dynamic ones live inside dollar-quoted bodies the code view masks).
// ---------------------------------------------------------------------------
// `view` picks which text each tripwire scans. dynamic-format lives inside dollar-quoted PL/pgSQL
// bodies, which the code view MASKS, so it must scan RAW. The others are real top-level DDL, so they
// scan the CODE view — otherwise a GRANT/REVOKE mentioned in a comment or a RAISE-string (prose) would
// be a false tripwire (e.g. `RAISE EXCEPTION '… role (the , PUBLIC side-effect) on has_role …'`).
const TRIPWIRE_RES = [
  { tag: "dynamic-format", view: "raw", re: /\bformat\s*\(\s*'[^']*\b(?:grant|revoke)\b/i },
  {
    tag: "all-in-schema",
    view: "code",
    re: /\b(?:grant|revoke)\b[\s\S]{0,80}?\bon\s+all\s+(?:functions|tables|sequences)\s+in\s+schema\b/i,
  },
  { tag: "default-privileges", view: "code", re: /\balter\s+default\s+privileges\b/i },
  // column-scoped: a `(col, …)` list between a privilege and ON (e.g. `REVOKE SELECT (meeting_url) ON`).
  // Scans code (real DDL), so a `(…)` inside masked prose can't trip it. The leading priv tokens are
  // letters/spaces only (no `.`), so `REVOKE EXECUTE ON FUNCTION public.f(a,b)` (args AFTER `on`) is
  // NOT matched — only a `(col,…)` BEFORE `on` is.
  {
    tag: "column-scoped",
    view: "code",
    re: /\b(?:grant|revoke)\s+[a-z][a-z ,]*\([^)]*\)\s+on\b/i,
  },
];
function tripwiresOf(mig) {
  const hits = [];
  for (const t of TRIPWIRE_RES)
    if (t.re.test(t.view === "raw" ? mig.raw : mig.code)) hits.push(t.tag);
  return hits;
}

// ---------------------------------------------------------------------------
// Parse one GRANT/REVOKE statement into { op, privs:[UPPER], target:{kind,objid} | null, roles:[lower] }.
// Returns null if it is not a (reconcilable) grant statement. Column-scoped / ALL-IN-SCHEMA / dynamic
// forms are handled by the tripwire path, not here.
// ---------------------------------------------------------------------------
function parseGrant(stmt) {
  const s = stmt.trim();
  let m =
    /^grant\s+([\s\S]+?)\s+on\s+([\s\S]+?)\s+to\s+([\s\S]+?)(?:\s+with\s+grant\s+option)?$/i.exec(
      s
    );
  let op = "grant";
  if (!m) {
    m =
      /^revoke\s+(?:grant\s+option\s+for\s+)?([\s\S]+?)\s+on\s+([\s\S]+?)\s+from\s+([\s\S]+?)(?:\s+(?:cascade|restrict))?$/i.exec(
        s
      );
    op = "revoke";
  }
  if (!m) return null;
  const [, privText, objText, roleText] = m;
  if (privText.includes("(")) return null; // column-scoped — tripwired, not parsed here

  const target = parseObject(objText.trim());
  if (!target) return null; // non-public function, ALL-IN-SCHEMA, or unparseable → tripwire owns it

  const privs = expandPrivs(privText, target.kind);
  if (!privs.length) return null;

  const roles = roleText
    .split(",")
    .map((r) => r.trim().toLowerCase())
    .map((r) => (r === "public" ? "public" : r))
    .filter((r) => r === "public" || NAMED_ROLES.has(r));
  if (!roles.length) return null;

  return { op, privs, target, roles };
}

// Object clause → { kind, objid } or null (null = let the tripwire path own it).
function parseObject(obj) {
  let m;
  if ((m = /^function\s+([\s\S]+)$/i.exec(obj))) {
    const sig = m[1].trim();
    const mm = /^(?:"?([a-z_][\w$]*)"?\s*\.\s*)?"?([a-z_][\w$]*)"?\s*\(/i.exec(sig);
    if (!mm) return null;
    const schema = (mm[1] || "public").toLowerCase();
    if (schema !== "public") return null; // only public functions are reconciled (rare; tripwire else)
    const open = sig.indexOf("(");
    const args = balancedSlice(sig, open);
    if (args == null) return null;
    return { kind: "function", objid: funcIdentity(mm[2].toLowerCase(), args) };
  }
  if ((m = /^sequence\s+([\s\S]+)$/i.exec(obj))) {
    const rel = relId(m[1]);
    return rel ? { kind: "sequence", objid: rel } : null;
  }
  if ((m = /^schema\s+([\s\S]+)$/i.exec(obj))) {
    const n = m[1].trim().replace(/^"|"$/g, "").toLowerCase();
    return /^[a-z_][\w$]*$/.test(n) ? { kind: "schema", objid: n } : null;
  }
  if (/^all\s+/i.test(obj)) return null; // ALL … IN SCHEMA — tripwired
  // default: a (optionally TABLE-keyword) relation
  const rel = relId(obj.replace(/^table\s+/i, ""));
  return rel ? { kind: "table", objid: rel } : null;
}

// `[public.]relname` (first comma target only — multi-object grants are split before this) → `public.relname`.
function relId(text) {
  const first = text.split(",")[0].trim();
  const m = /^(?:"?([a-z_][\w$]*)"?\s*\.\s*)?"?([a-z_][\w$]*)"?$/i.exec(first);
  if (!m) return null;
  const schema = (m[1] || "public").toLowerCase();
  return `${schema}.${m[2].toLowerCase()}`;
}

// Privilege list text → the reconciled UPPER-case privileges for this object kind (ALL → the universe).
function expandPrivs(text, kind) {
  const universe = PRIV_UNIVERSE[kind];
  const toks = text
    .split(",")
    .map((t) => t.trim().toLowerCase().replace(/\s+/g, " "))
    .map((t) => t.replace(/\s+privileges$/, ""));
  const out = new Set();
  for (const t of toks) {
    if (t === "all") universe.forEach((p) => out.add(p));
    else {
      const up = t.toUpperCase();
      if (universe.includes(up)) out.add(up);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Sidecar: for every tripwired file, either a list of concrete reviewed entries to inject into the
// net-state, or a reviewed waiver (with a reason). Fail closed on any tripwired file that is neither.
// Shape: { "entries": { "<file>": [ {op,role,priv,kind,objid}, … ] }, "waived": { "<file>": "reason" } }
// ---------------------------------------------------------------------------
function loadSidecar() {
  if (!existsSync(SIDECAR_PATH)) return { entries: {}, waived: {} };
  let s;
  try {
    s = readJson(SIDECAR_PATH);
  } catch (e) {
    fail(`grant sidecar ${SIDECAR_PATH} is not valid JSON (${e.message}). Failing closed.`);
  }
  return { entries: s.entries ?? {}, waived: s.waived ?? {} };
}

// ---------------------------------------------------------------------------
// Derive net-state. key = `role::PRIV::kind::objid`; last op across the corpus wins (file order =
// filename timestamp; statement order = split order within the file). Sidecar `entries` are injected
// per file at that file's position so later migrations can still revoke/re-grant them.
// ---------------------------------------------------------------------------
function derive(migs, sidecar) {
  const state = new Map(); // key -> 'granted' | 'revoked'
  const apply = (op, role, priv, kind, objid) => {
    const key = `${role}::${priv}::${kind}::${objid}`;
    state.set(key, op === "grant" ? "granted" : "revoked");
  };
  for (const mig of migs) {
    for (const stmt of mig.code.split(";")) {
      if (!/^\s*(?:grant|revoke)\b/i.test(stmt)) continue;
      const g = parseGrant(stmt);
      if (!g) continue;
      for (const role of g.roles)
        for (const priv of g.privs) apply(g.op, role, priv, g.target.kind, objid(g, priv));
    }
    for (const e of sidecar.entries[mig.name] ?? []) {
      const role = String(e.role).toLowerCase();
      const priv = String(e.priv).toUpperCase();
      if (!(role === "public" || NAMED_ROLES.has(role))) continue;
      apply(e.op, role, priv, e.kind, e.objid);
    }
  }
  return state;
}
const objid = (g) => g.target.objid; // target objid is priv-independent; wrapper kept for readability

// ---------------------------------------------------------------------------
// Prod ACLs via the Management API (HTTPS). One request per kind. aclexplode(coalesce(acl,
// acldefault(...))) yields the effective explicit ACL (NULL acl = the Postgres default). grantee 0 =
// PUBLIC → emitted as role 'public' and expanded to all roles when the set is built. Fail closed on
// no token / unreachable / bad shape. NEVER process.exit() after fetch (libuv assert on Windows).
// ---------------------------------------------------------------------------
const PROD_SELECTS = {
  function:
    "select 'function' as kind, case when a.grantee=0 then 'public' else r.rolname end as role, " +
    "a.privilege_type as priv, 'public.'||p.proname||'('||coalesce((select string_agg(format_type(u.t,null),', ' order by u.ord) " +
    "from unnest(p.proargtypes) with ordinality as u(t,ord)),'')||')' as objid " +
    "from pg_proc p join pg_namespace n on n.oid=p.pronamespace " +
    "cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a " +
    "left join pg_roles r on r.oid=a.grantee " +
    "where n.nspname='public' and p.prokind='f' and a.privilege_type='EXECUTE' " +
    "and (a.grantee=0 or r.rolname in ('anon','authenticated','service_role'))",
  table:
    "select 'table' as kind, case when a.grantee=0 then 'public' else r.rolname end as role, " +
    "a.privilege_type as priv, 'public.'||c.relname as objid from pg_class c " +
    "join pg_namespace n on n.oid=c.relnamespace " +
    "cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a " +
    "left join pg_roles r on r.oid=a.grantee " +
    "where n.nspname='public' and c.relkind in ('r','p','v','m') " +
    "and a.privilege_type in ('SELECT','INSERT','UPDATE','DELETE') " +
    "and (a.grantee=0 or r.rolname in ('anon','authenticated','service_role'))",
  sequence:
    "select 'sequence' as kind, case when a.grantee=0 then 'public' else r.rolname end as role, " +
    "a.privilege_type as priv, 'public.'||c.relname as objid from pg_class c " +
    "join pg_namespace n on n.oid=c.relnamespace " +
    "cross join lateral aclexplode(coalesce(c.relacl, acldefault('s', c.relowner))) a " +
    "left join pg_roles r on r.oid=a.grantee " +
    "where n.nspname='public' and c.relkind='S' and a.privilege_type in ('USAGE','SELECT') " +
    "and (a.grantee=0 or r.rolname in ('anon','authenticated','service_role'))",
  schema:
    "select 'schema' as kind, case when a.grantee=0 then 'public' else r.rolname end as role, " +
    "a.privilege_type as priv, n.nspname as objid from pg_namespace n " +
    "cross join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a " +
    "left join pg_roles r on r.oid=a.grantee " +
    "where a.privilege_type='USAGE' and n.nspname not in ('pg_catalog','information_schema','pg_toast') " +
    "and n.nspname not like 'pg\\_temp\\_%' and n.nspname not like 'pg\\_toast\\_temp\\_%' " +
    "and (a.grantee=0 or r.rolname in ('anon','authenticated','service_role'))",
};

async function fetchProdSet() {
  const rows = await readProdRows();
  const set = new Set(); // `role::PRIV::kind::objid`, PUBLIC expanded to all roles
  for (const r of rows) {
    const priv = String(r.priv).toUpperCase();
    const kind = String(r.kind);
    const obj = String(r.objid);
    const roles = r.role === "public" ? ALL_ROLES : [String(r.role)];
    for (const role of roles) set.add(`${role}::${priv}::${kind}::${obj}`);
  }
  return set;
}

async function readProdRows() {
  const fixture = process.env.DB_GRANTS_PROD_FIXTURE?.trim();
  if (fixture) {
    const rows = readJson(fixture);
    if (!Array.isArray(rows))
      fail("DB_GRANTS_PROD_FIXTURE is not a JSON array of rows. Failing closed.");
    return rows;
  }
  const token = process.env.SUPABASE_ACCESS_TOKEN?.trim();
  const ref = process.env.SUPABASE_PROJECT_REF?.trim();
  if (!token)
    fail(
      "SUPABASE_ACCESS_TOKEN not set — cannot verify prod ACLs. Failing closed (a guard that cannot check " +
        "must fail, not skip). Management-API token at https://supabase.com/dashboard/account/tokens (sbp_…)."
    );
  if (!ref) fail("SUPABASE_PROJECT_REF not set — cannot target a project. Failing closed.");
  const PAGE = 500;
  const all = [];
  for (const kind of Object.keys(PROD_SELECTS)) {
    const base = `select role, priv, kind, objid from (${PROD_SELECTS[kind]}) q order by role, priv, objid`;
    for (let offset = 0; ; offset += PAGE) {
      const page = await mgmtQuery(ref, token, `${base} limit ${PAGE} offset ${offset};`);
      for (const r of page) all.push(r);
      if (page.length < PAGE) break;
      if (offset > 200000)
        fail(`prod paging for '${kind}' exceeded 200k rows — runaway; failing closed.`);
    }
  }
  return all;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoffMs = (attempt) =>
  Math.min(4000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);

// One Management-API POST → array of rows, or fail closed. Retries transient network / 429 / 5xx with
// backoff (this gate is blocking on every migration PR; a transient blip must not paint a false red).
// A non-2xx that isn't 429/5xx (401 bad token, 400 bad SQL) fails closed immediately. (Mirrors the
// pattern in check-db-schema-present.mjs, ADR-0035/0036 — kept self-contained on purpose: a change to
// the schema gate's live path is not locally verifiable, so the two are not shared.)
async function mgmtQuery(ref, token, query) {
  const url = `https://api.supabase.com/v1/projects/${ref}/database/query`;
  const MAX = 4;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
    } catch (e) {
      const cause = e?.cause?.code || e?.cause?.message || e?.message || "unknown";
      if (attempt < MAX) {
        await sleep(backoffMs(attempt));
        continue;
      }
      fail(`Management API request failed after ${MAX} attempts (${cause}). Failing closed.`);
    }
    if (res.status === 429 || res.status >= 500) {
      const body = (await res.text().catch(() => "")).slice(0, 200);
      if (attempt < MAX) {
        await sleep(backoffMs(attempt));
        continue;
      }
      fail(
        `Management API returned HTTP ${res.status}${body ? ` — ${body}` : ""} after ${MAX} attempts. Failing closed.`
      );
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 200);
      fail(
        `Management API returned HTTP ${res.status}${body ? ` — ${body}` : ""}. Failing closed.`
      );
    }
    const json = await res.json().catch(() => null);
    if (!Array.isArray(json))
      fail("Management API response was not the expected array of rows. Failing closed.");
    return json;
  }
}

// ---------------------------------------------------------------------------
async function main() {
  const inCI = /^(1|true|yes)$/i.test(process.env.CI ?? "");
  const allowSeams = /^(1|true|yes)$/i.test(process.env.DB_GRANTS_ALLOW_SEAMS ?? "");
  if (inCI && !allowSeams) {
    const leaked = ["DB_GRANTS_PROD_FIXTURE", "DB_GRANTS_EXTRACT_ONLY", "DB_GRANTS_ROOT"].filter(
      (k) => (process.env[k] ?? "").trim() !== ""
    );
    if (leaked.length)
      fail(
        `refusing to honor test seam(s) [${leaked.join(", ")}] in CI — they bypass prod verification. ` +
          `Unset them (or set DB_GRANTS_ALLOW_SEAMS=1 only in the guard's own smoke test). Failing closed.`
      );
  }

  const migs = loadMigrations();
  const sidecar = loadSidecar();

  // Every tripwired file MUST be registered (entries or waiver), else fail closed — a dynamic/
  // ALL-IN-SCHEMA/default-priv/column grant we cannot derive must become an explicit reviewed
  // obligation, never a silent miss.
  const registered = new Set([...Object.keys(sidecar.entries), ...Object.keys(sidecar.waived)]);
  const tripwired = migs
    .map((m) => ({ name: m.name, tags: tripwiresOf(m) }))
    .filter((x) => x.tags.length);
  const unregistered = tripwired.filter((x) => !registered.has(x.name));
  if (unregistered.length)
    fail(
      `grant statement(s) that are NOT statically derivable have no reviewed sidecar entry in ${SIDECAR_PATH} — ` +
        `cannot verify, refusing to skip:\n` +
        unregistered.map((x) => `  - ${x.name}  [${x.tags.join(", ")}]`).join("\n") +
        `\nList the concrete grants under "entries"["${unregistered[0].name}"] or add a reviewed "waived" ` +
        `reason. See ADR 20261209.`
    );
  // A registered `entries` file must inject ≥1 entry (an empty list verifies nothing silently). A file
  // meant to inject nothing belongs under "waived" with a reason, not "entries".
  for (const [f, arr] of Object.entries(sidecar.entries))
    if (!Array.isArray(arr) || arr.length === 0)
      fail(
        `sidecar entries["${f}"] is empty — move it to "waived" with a reason, or list its grants. Failing closed.`
      );

  const state = derive(migs, sidecar);

  const present = []; // keys expected PRESENT in prod (repo GRANTed, net)
  const absent = []; // keys expected ABSENT in prod (repo REVOKEd from anon/PUBLIC, net)
  for (const [key, st] of state) {
    const role = key.slice(0, key.indexOf("::"));
    if (st === "granted") present.push(key);
    else if (ABSENT_ROLES.has(role)) absent.push(key);
  }

  // Zero-derived tripwire: derivation regressed or everything is tripwired/waived. A green "0 declared"
  // would be the exact vacuous false-pass this gate exists to replace. Fail closed.
  if (present.length + absent.length === 0)
    fail(
      `0 grant expectations derived across all migrations — derivation regressed. Failing closed.`
    );

  if (EXTRACT_ONLY) {
    console.log(`✓ ${CODE} extract-only: ${migs.length} migrations scanned.`);
    console.log(`  present-expected (repo GRANTs)      = ${present.length}`);
    console.log(`  absent-expected  (anon/PUBLIC locks)= ${absent.length}`);
    console.log(`  tripwired files: ${tripwired.length} (all registered: entries+waived)`);
    return;
  }

  const prod = await fetchProdSet();

  // under-grant: a repo GRANT that prod lacks (missing migration / 42501 outage class). (Object may
  // also be absent entirely — ADR-0036's schema gate names that; here it surfaces as a missing grant.)
  const under = present.filter((k) => !prod.has(k)).sort();
  // over-grant: an anon/PUBLIC privilege the repo REVOKEd but prod still holds (leak / no-op REVOKE).
  const over = absent.filter((k) => prod.has(k)).sort();

  if (under.length === 0 && over.length === 0) {
    console.log(
      `✓ ${CODE}: OK — ${present.length} declared grant(s) present in prod and ${absent.length} ` +
        `anon/PUBLIC lockdown(s) absent in prod (${process.env.SUPABASE_PROJECT_REF ?? "fixture"}). ` +
        `Reconciled: function EXECUTE; table SELECT/INSERT/UPDATE/DELETE; sequence USAGE/SELECT; schema USAGE.`
    );
    console.log(
      `Coverage note: default-privilege/ownership-implied ACLs, role membership, and column-scoped ` +
        `grants (ADR-0056) are NOT reconciled here; dynamic/ALL-IN-SCHEMA/default-priv statements are ` +
        `reviewed in ${SIDECAR_PATH}. Alerting on drift is out of scope (D-15).`
    );
    return;
  }

  if (under.length) {
    console.error(
      `✖ ${CODE}: ${under.length} declared grant(s) MISSING from prod (under-grant — a GRANT migration ` +
        `was committed but never applied, the 42501/PGRST202 outage class):`
    );
    for (const k of under) console.error(`  - ${fmtKey(k)}`);
  }
  if (over.length) {
    console.error(
      `✖ ${CODE}: ${over.length} anon/PUBLIC privilege(s) the repo REVOKED are PRESENT in prod ` +
        `(over-grant — an unapplied lockdown or a no-op REVOKE; the authorization-leak class):`
    );
    for (const k of over) console.error(`  - ${fmtKey(k)}`);
  }
  console.error(
    `\nApply the missing/ lockdown migration(s) to prod via the migration workflow (GitHub → Actions → ` +
      `"Apply migrations to prod" → Run workflow → mode: push), NOT the SQL Editor — the SQL Editor bypasses the ` +
      `supabase_migrations ledger and desyncs it (ADR 20261211). Or record a reviewed exception in ` +
      `${SIDECAR_PATH}. See ADR 20261209 / SPK-3 and ADR 20261126.`
  );
  process.exitCode = 1;
}

const fmtKey = (k) => {
  const [role, priv, kind, obj] = k.split("::");
  return `${role.padEnd(13)} ${priv.padEnd(7)} ${kind.padEnd(8)} ${obj}`;
};

main().catch((e) => {
  if (e !== EXIT) {
    console.error(`✖ ${CODE}: unexpected error — ${e?.stack || e}`);
    process.exitCode = 2;
  }
});
