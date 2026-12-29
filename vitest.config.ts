import { defineConfig } from 'vitest/config';

/**
 * Vitest = the hermetic browser-free suite (wire vectors, custody, sync
 * engine, bg journey on fakes). The Playwright lane under test/e2e is a
 * separate pipeline (`npm run e2e`) that boots a real WoTcher site and a
 * real Chromium — it must not be picked up here, and this suite must never
 * need a browser.
 */
export default defineConfig({
  test: {
    include: ['test/*.test.ts'],
  },
});
