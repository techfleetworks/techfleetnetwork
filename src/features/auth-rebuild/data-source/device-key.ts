/**
 * device-key — the CLIENT half of DPoP (ADR 20261118-auth-data-access-bff-dpop, D-43 "hardened C").
 *
 * The browser holds a NON-EXTRACTABLE ECDSA P-256 device key in IndexedDB and signs one short-lived DPoP
 * proof (RFC 9449) per BFF request. The private key is generated `extractable: false`, so even XSS running
 * in the page cannot read it out and replay the session elsewhere (threat T1 — session theft). Build-time
 * prototype P2 proved this holds across Chromium / Firefox / WebKit + mobile (prototypes/dpop-key-storage),
 * recorded `observed` in the ADR evidence ledger; this is the production implementation of that proof.
 *
 * SPLIT FOR TESTABILITY + ONE SOURCE OF THE PROOF SHAPE:
 *   - `computeJkt` and `buildDpopProof` are pure WebCrypto (no DOM, no IndexedDB), so the vitest node suite
 *     exercises THIS file, and the edge adapter's `decodeAndVerify` (supabase/functions/auth-session/
 *     dpop-crypto.ts) is proven to accept exactly what this mints — client `jkt` === edge-computed `jkt`.
 *   - `loadOrCreateDeviceKey` is the only browser-only seam (IndexedDB + structured-clone of a CryptoKey);
 *     it is thin so the P2 prototype remains the cross-engine evidence for the storage behaviour.
 *
 * Layer: data-source — the adapter the session gateway (session-store.gateway.ts) uses to sign its BFF
 * reads. No React, no request/response; returns plain values or throws a typed error the gateway maps to
 * the fail-safe `cannot_verify`.
 */

/** The one pinned proof algorithm + type (the device key is ECDSA P-256; RFC 9449). */
const DPOP_ALG = "ES256";
const DPOP_TYP = "dpop+jwt";
const EC_PARAMS: EcKeyGenParams = { name: "ECDSA", namedCurve: "P-256" };
const SIGN_PARAMS: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };

/** IndexedDB coordinates for the single stored key pair. */
const DB_NAME = "tfn-auth";
const DB_VERSION = 1;
const STORE_NAME = "device-key";
const KEY_ID = "dpop";

/** The device key pair + its public JWK (exported once, reused for every proof header). */
export interface DeviceKey {
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
}

/** Parameters for one proof: the request it is bound to, plus the server nonce when the server requires one. */
export interface DpopProofParams {
  /** HTTP method of the request the proof authorizes (htm). */
  method: string;
  /** Full target URI of that request (htu). */
  url: string;
  /** Current time in ms (injected, never read from a clock inside, so the proof is deterministic to test). */
  nowMs: number;
  /** The server nonce to echo (from the DPoP-Nonce header), or null on the first, nonce-less attempt. */
  nonce?: string | null;
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A unique per-proof jti: 128 bits of CSPRNG, base64url. (getRandomValues, unlike randomUUID, is on the */
/*  whole support matrix incl. older Safari — the jti needs uniqueness + bound, not UUID shape.) */
function randomJti(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

function encodeSegment(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

/**
 * RFC 7638 JWK thumbprint of an EC public key: base64url(SHA-256) over the canonical `{crv,kty,x,y}`.
 * MUST match the edge adapter's `ecJwkThumbprint` byte-for-byte — that equality is the bound-key check.
 */
export async function computeJkt(publicJwk: JsonWebKey): Promise<string> {
  const { crv, kty, x, y } = publicJwk;
  if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string") {
    throw new Error("device-key: not an EC P-256 public JWK");
  }
  const canonical = JSON.stringify({ crv, kty, x, y });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return base64url(digest);
}

/**
 * Build + sign one compact DPoP proof for `params`, using `key`. Returns the `header.payload.signature`
 * JWS string the edge `decodeAndVerify` consumes. WebCrypto's ECDSA already produces the raw r||s (64-byte)
 * signature the edge expects — no DER re-encoding needed. Pure: no DOM, no IndexedDB.
 */
export async function buildDpopProof(key: DeviceKey, params: DpopProofParams): Promise<string> {
  const header = { typ: DPOP_TYP, alg: DPOP_ALG, jwk: key.publicJwk };
  const payload: Record<string, unknown> = {
    htm: params.method,
    htu: params.url,
    iat: Math.floor(params.nowMs / 1000),
    jti: randomJti(),
  };
  if (params.nonce != null && params.nonce !== "") payload.nonce = params.nonce;

  const signingInput = `${encodeSegment(header)}.${encodeSegment(payload)}`;
  const signature = await crypto.subtle.sign(
    SIGN_PARAMS,
    key.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64url(signature)}`;
}

/** The public half of a freshly generated pair, exported as a JWK and stripped to the public fields. */
async function exportPublicJwk(publicKey: CryptoKey): Promise<JsonWebKey> {
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  // Keep ONLY the public EC fields; never let a `d` (private) component into the proof header.
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME))
        req.result.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("device-key: IndexedDB open failed"));
  });
}

function idbGet<T>(db: IDBDatabase, id: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error("device-key: IndexedDB read failed"));
  });
}

function idbPut(db: IDBDatabase, id: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(value, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("device-key: IndexedDB write failed"));
  });
}

/**
 * Load the device key from IndexedDB, or generate + persist one on first use. The private key is
 * `extractable: false`; it is stored as a live `CryptoKey` via IndexedDB's structured clone (which keeps a
 * non-extractable key non-extractable — P2 proved this round-trips on every target engine). The raw key
 * material therefore never enters JS memory as bytes, in storage or in transit.
 *
 * Browser-only (IndexedDB); the gateway calls it inside a try/catch and maps any throw to the fail-safe.
 */
export async function loadOrCreateDeviceKey(): Promise<DeviceKey> {
  const db = await openDb();
  try {
    const existing = await idbGet<CryptoKeyPair>(db, KEY_ID);
    if (existing?.privateKey && existing.publicKey) {
      return {
        privateKey: existing.privateKey,
        publicJwk: await exportPublicJwk(existing.publicKey),
      };
    }
    const pair = (await crypto.subtle.generateKey(EC_PARAMS, false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    await idbPut(db, KEY_ID, pair);
    return { privateKey: pair.privateKey, publicJwk: await exportPublicJwk(pair.publicKey) };
  } finally {
    db.close();
  }
}
