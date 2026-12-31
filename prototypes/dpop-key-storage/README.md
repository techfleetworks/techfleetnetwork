# P2 — DPoP non-extractable device-key storage spike (B4 / S-dpop / D-43)

A **build-time technical spike** (not production code) required by ADR
`20261118-auth-data-access-bff-dpop` before the session store / BFF slices are called done.
It answers the `not-assessed` ledger item: _can a browser hold a non-extractable ECDSA
P-256 private key in IndexedDB, survive a reload, and sign a DPoP proof across the whole
support matrix — while still exposing the **public** key as a JWK (needed for the proof
`jwk` header and the `jkt` thumbprint the BFF binds the session to)?_

## Run it

```
npx playwright install chromium firefox webkit
node prototypes/dpop-key-storage/run-spike.mjs
```

Exit code `0` and `"all_ok": true` mean every engine passed. The latest run is captured in
[`result.json`](./result.json).

## What each engine must prove (all must be true)

| Check                                      | Why it matters                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `privateExtractable === false`             | The device key is non-extractable at generation.                                                                                                                                                                                                                                |
| `roundTripped === true`                    | The `CryptoKey` survives a structured-clone into IndexedDB and a fresh DB handle (a reload).                                                                                                                                                                                    |
| `loadedPrivateExtractable === false`       | Non-extractability survives the round-trip.                                                                                                                                                                                                                                     |
| `privatePkcs8Blocked && privateJwkBlocked` | `exportKey` on the private key **throws** — the secret can never leave the device.                                                                                                                                                                                              |
| `publicJwkExported === true` + a `jkt`     | The **public** key still exports as JWK, so the DPoP `jwk` header and the RFC 7638 `jkt` thumbprint are derivable. This is the subtle, load-bearing fact: WebCrypto forces the public half of a generated pair to stay extractable regardless of the pair's `extractable` flag. |
| `verified === true`                        | Signing with the loaded private key and verifying with the public key works end-to-end.                                                                                                                                                                                         |
| `tamperRejected === true`                  | A tampered payload does **not** verify (verifier sanity).                                                                                                                                                                                                                       |

## Outcome — `observed: PASS`, no fallback needed

`all_ok: true` across **Chromium, Firefox, WebKit** (desktop) and **Pixel 7 (Chromium)** +
**iPhone 14 (WebKit)** mobile emulation. The non-extractable device key signs DPoP proofs
on every engine in the matrix; the ADR ledger item moves `not-assessed → observed`.

## Named limitations (what this does NOT prove)

- These are Playwright's **bundled** engine builds and **device-descriptor emulation**, not
  physical iOS/Android hardware or vendor browser builds. `[observed on emulated engines; not-assessed on physical devices]`
- Not exercised: Safari **private browsing** / ITP storage eviction, or IndexedDB eviction
  under storage pressure. Mitigation is already in the design — the device key is
  **re-generatable**: if the key is evicted, the client re-enrolls a new device key (a new
  `jkt`, a fresh bind on next `create`); eviction degrades to a re-enroll, not a security
  failure. The recorded **fallback** if a supported engine ever cannot store a
  non-extractable key is unchanged from the ADR: fall back to a session-scoped key held in
  memory for the tab (device-binding for the tab's lifetime only) and force re-enroll on
  reload — strictly weaker, flagged for that engine, never silently.
