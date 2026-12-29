import { defineConfig } from '@playwright/test';

/**
 * The Phase-3 gate lane: real Chromium, the built MV3 extension loaded
 * unpacked, and a real WoTcher site over real HTTPS (see test/e2e setup).
 * Separate from `npm test` on purpose: the unit layer stays hermetic and
 * fast; this lane is the thin end-to-end proof.
 */
export default defineConfig({
  testDir: './test/e2e',
  timeout: 240_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1, // one fixture site; the journal is shared state
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    headless: true,
    trace: 'retain-on-failure',
    actionTimeout: 20_000, // never silently ride out the test timeout
    navigationTimeout: 20_000,
  },
  globalSetup: './test/e2e/site.setup',
});
