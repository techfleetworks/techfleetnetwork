// Shared Postgres function-identity normalization.
//
// A function's IDENTITY is its name + the types of its IN/INOUT/VARIADIC args (OUT args, arg names,
// DEFAULTs and typmods are NOT part of it), with canonical type names — exactly what Postgres'
// pg_get_function_identity_arguments / format_type(proargtypes) emit. Both the schema-reconciliation
// gate (ADR-0036, check-db-schema-present.mjs) and the grant-reconciliation gate (ADR 20261209,
// check-db-grants-source.mjs) must build the SAME identity string so a declared function matches prod.
// Extracted here so there is exactly ONE implementation (no second way — the four-drifts rule).

// Text between the "(" at index `open` in `s` and its matching ")" (depth-counted). null if unbalanced.
export function balancedSlice(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return s.slice(open + 1, i);
    }
  }
  return null;
}

// Split a top-level comma list, respecting () and [] nesting (numeric(10,2) / arrays stay whole).
export function splitTopLevel(s) {
  const out = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "," && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((t) => t.trim()).filter((t) => t.length);
}

const FUNC_TYPE_ALIASES = new Map([
  ["int", "integer"],
  ["int4", "integer"],
  ["int8", "bigint"],
  ["int2", "smallint"],
  ["bool", "boolean"],
  ["float4", "real"],
  ["float8", "double precision"],
  ["varchar", "character varying"],
  ["char", "character"],
  ["decimal", "numeric"],
  ["timestamptz", "timestamp with time zone"],
  ["timetz", "time with time zone"],
]);
// Words that START a (possibly multi-word) TYPE, so a no-name arg isn't misread as name+type.
const TYPE_FIRST_WORDS = new Set([
  "integer",
  "int",
  "int4",
  "int8",
  "int2",
  "bigint",
  "smallint",
  "boolean",
  "bool",
  "text",
  "uuid",
  "jsonb",
  "json",
  "numeric",
  "decimal",
  "real",
  "double",
  "character",
  "varchar",
  "char",
  "timestamp",
  "timestamptz",
  "date",
  "time",
  "timetz",
  "bytea",
  "interval",
  "money",
  "inet",
  "cidr",
  "macaddr",
  "xml",
  "tsvector",
  "tsquery",
  "bit",
  "citext",
  "hstore",
  "vector",
  "void",
  "record",
  "trigger",
  "anyelement",
  "anyarray",
  "jsonpath",
  "oid",
  "name",
  "regclass",
]);

// Normalize ONE arg's declared form to its identity type. Returns null for OUT args (excluded from
// the identity). Keeps a leading VARIADIC array type, strips mode/name/DEFAULT/typmod, keeps [].
export function normFuncType(seg) {
  let s = seg.trim().replace(/\s+/g, " ");
  // Drop a DEFAULT clause. `\bdefault\b.*$` (not `default\s+.*`) so it still strips when the default
  // VALUE was a string literal masked to spaces by the tokenizer — leaving a bare trailing `default`
  // (e.g. `p_x text DEFAULT '{}'` → `p_x text default`). Same for `= expr` defaults.
  s = s
    .replace(/\s+default\b.*$/i, "")
    .replace(/\s*=\s*.*$/, "")
    .trim();
  const mm = /^(in|out|inout|variadic)\s+/i.exec(s);
  const mode = mm ? mm[1].toLowerCase() : null;
  if (mode) s = s.slice(mm[0].length);
  if (mode === "out") return null; // OUT args are not part of the identity
  // VARIADIC keyword already stripped by the mode regex above; prod (format_type of proargtypes)
  // emits the plain array type (e.g. text[]), no VARIADIC keyword, so we don't re-add it.
  const toks = s.split(" ");
  if (
    toks.length > 1 &&
    /^[a-z_][a-z0-9_]*$/i.test(toks[0]) &&
    !TYPE_FIRST_WORDS.has(toks[0].toLowerCase())
  )
    s = toks.slice(1).join(" "); // first token was the arg NAME
  s = s.toLowerCase().replace(/^(?:public|extensions|pg_catalog)\s*\.\s*/, "");
  const arr = /\[\s*\]/.test(s) ? "[]" : "";
  s = s
    .replace(/\[\s*\]/g, "")
    .replace(/\(\s*\d+\s*(?:,\s*\d+\s*)?\)/g, "")
    .trim(); // strip [] + typmod
  if (FUNC_TYPE_ALIASES.has(s)) s = FUNC_TYPE_ALIASES.get(s);
  return s + arr;
}

// Build the canonical identity string `public.name(type, type, …)` from a function name and its raw
// arg-list text (the text inside the signature parens). Matches prod's format_type(proargtypes).
export function funcIdentity(name, argsText) {
  const parts = splitTopLevel(argsText)
    .map(normFuncType)
    .filter((t) => t != null);
  return `public.${name}(${parts.join(", ")})`;
}
