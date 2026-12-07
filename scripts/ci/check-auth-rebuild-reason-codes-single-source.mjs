#!/usr/bin/env node
// ci-lane: critical
// Fails CI if an auth-rebuild file grows its OWN copy of the reason-code list instead of importing
// it from the one owner (Feature 1.9 / TR-1 / D-41: one closed list, no code defined anywhere else).
//
// The one home for reason codes is the contract + values pair:
//   src/features/auth-rebuild/domain/reason-codes/reason-codes.schema.ts    (the closed list + zod shape)
//   src/features/auth-rebuild/domain/reason-codes/reason-codes.registry.ts  (the messages + cause tags)
// Everyone else in src/features/auth-rebuild/** IMPORTS `REASON_CODES` / `REASON_CODE_MESSAGES`;
// nobody redeclares the list or hand-rolls a second reason-code union. This guard keeps it that way:
//
//   Rule A — the closed-list identifier `REASON_CODES` may be DECLARED only in the schema owner.
//   Rule B — the derived maps `REASON_CODES_REGISTRY` / `REASON_CODE_MESSAGES` / `REASON_CODE_CAUSES`
//            may be DECLARED only in the registry owner.
//   Rule C — a NEW `z.enum([...])` that lists a reason code (sentinel: "invalid_credentials") may
//            appear only in the schema owner; a second union elsewhere is a drifting copy.
//
// Scan / fail-closed / zero-scan / evidence are owned by the shared harness (_guard.mjs), so this
// guard cannot produce a false green.
import { runScanGuard, lineOf } from "./_guard.mjs";

const MODULE_ROOT = "src/features/auth-rebuild";
const REASON_DIR = "src/features/auth-rebuild/domain/reason-codes";
const SCHEMA_FILE = `${REASON_DIR}/reason-codes.schema.ts`;
const REGISTRY_FILE = `${REASON_DIR}/reason-codes.registry.ts`;

// Rule A: redeclaring the closed-list export.
const closedListDeclRe = /\b(?:const|let|var)\s+REASON_CODES\b/g;
// Rule B: redeclaring a derived registry/message/cause map.
const derivedDeclRe =
  /\b(?:const|let|var)\s+(REASON_CODES_REGISTRY|REASON_CODE_MESSAGES|REASON_CODE_CAUSES)\b/g;
// Rule C: a z.enum([...]) block that lists a reason code (sentinel literal) — a second union.
const enumBlockRe = /z\.enum\(\[([\s\S]*?)\]/g;
const REASON_SENTINEL = '"invalid_credentials"';

runScanGuard({
  name: "check-auth-rebuild-reason-codes-single-source",
  roots: [MODULE_ROOT],
  rule(src, relPath) {
    const out = [];

    // Rule A — REASON_CODES may be declared only in the schema owner.
    for (const m of src.matchAll(closedListDeclRe)) {
      if (relPath !== SCHEMA_FILE) {
        out.push({
          line: lineOf(src, m.index),
          text: `REASON_CODES is declared here — import it from reason-codes.schema, don't redeclare the closed list`,
        });
      }
    }

    // Rule B — the derived maps may be declared only in the registry owner.
    for (const m of src.matchAll(derivedDeclRe)) {
      if (relPath !== REGISTRY_FILE) {
        out.push({
          line: lineOf(src, m.index),
          text: `${m[1]} is declared here — import it from reason-codes.registry, don't redeclare it`,
        });
      }
    }

    // Rule C — a z.enum listing a reason code may appear only in the schema owner.
    if (relPath !== SCHEMA_FILE) {
      for (const m of src.matchAll(enumBlockRe)) {
        if (m[1].includes(REASON_SENTINEL)) {
          out.push({
            line: lineOf(src, m.index),
            text: `a second z.enum of reason codes — import ReasonCode/reasonCodeSchema from reason-codes.schema instead of listing codes again`,
          });
        }
      }
    }

    return out;
  },
});
