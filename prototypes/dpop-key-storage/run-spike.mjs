// P2 build-time spike runner (ADR 20261118 / B1+DPoP Spec, blocker B4 / spike S-dpop).
//
// Proves, across every engine in the support matrix, that the DPoP device key can be
// generated non-extractable, stored in IndexedDB, survive a fresh DB handle (reload),
// sign a DPoP-shaped payload and verify — while the PUBLIC key still exports as a JWK
// (for the proof `jwk` header and the `jkt` the BFF binds the session to) and the
// PRIVATE key refuses export.
//
// THROWAWAY spike, not production. Run:  node prototypes/dpop-key-storage/run-spike.mjs
// Requires: npx playwright install chromium firefox webkit
//
// Serves the harness over http://127.0.0.1 — a localhost origin is a secure context, so
// crypto.subtle is available without a TLS cert.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chromium, firefox, webkit, devices } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));

async function serveHarness() {
  const html = await readFile(join(here, "harness.html"));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

async function runOne(label, browserType, contextOptions, url) {
  const browser = await browserType.launch();
  try {
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(() => window.__DPOP_SPIKE__ !== undefined, null, { timeout: 15000 });
    const result = await page.evaluate(() => window.__DPOP_SPIKE__);
    await context.close();
    return { label, ...result };
  } finally {
    await browser.close();
  }
}

const matrix = [
  { label: "chromium-desktop", type: chromium, opts: {} },
  { label: "firefox-desktop", type: firefox, opts: {} },
  { label: "webkit-desktop", type: webkit, opts: {} },
  { label: "chromium-mobile(Pixel 7)", type: chromium, opts: devices["Pixel 7"] },
  { label: "webkit-mobile(iPhone 14)", type: webkit, opts: devices["iPhone 14"] },
];

const server = await serveHarness();
const results = [];
try {
  for (const m of matrix) {
    try {
      results.push(await runOne(m.label, m.type, m.opts, server.url));
    } catch (e) {
      results.push({ label: m.label, ok: false, error: String(e && e.message ? e.message : e) });
    }
  }
} finally {
  server.close();
}

const summary = {
  spike: "P2 dpop-key-storage",
  ran_at: new Date().toISOString(),
  engines: results.map((r) => ({
    label: r.label,
    ok: r.ok === true,
    privateExtractable: r.privateExtractable,
    roundTripped: r.roundTripped,
    publicJwkExported: r.publicJwkExported,
    privatePkcs8Blocked: r.privatePkcs8Blocked,
    privateJwkBlocked: r.privateJwkBlocked,
    verified: r.verified,
    tamperRejected: r.tamperRejected,
    jktSample: typeof r.jkt === "string" ? r.jkt.slice(0, 12) + "…" : undefined,
    error: r.error,
  })),
  all_ok: results.every((r) => r.ok === true),
};
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.all_ok ? 0 : 1);
