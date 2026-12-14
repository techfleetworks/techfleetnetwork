/// <reference types="vite/client" />

// Build identifier injected by Vite at build time. Used by the deploy watcher
// to detect when a newer build has been shipped.
declare const __BUILD_ID__: string;

// TEMP(ci/e2e-gate-skip-fix): front-end-only touch to force detect-changes e2e=true for the gate-hole proof run; reverted before merge.
