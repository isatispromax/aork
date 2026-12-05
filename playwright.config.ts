import { defineConfig } from '@playwright/test';

const port = process.env.AORK_BROWSER_PORT ?? '6693';
// Every spec except bootstrap spawns its own isolated Host (mkdtemp + port 0 + a fresh
// BrowserContext per test), so those tests parallelize safely across workers; bootstrap.spec.ts
// is the only consumer of the shared webServer Host and keeps running serially. File-level
// worker count stays bounded so dozens of Chromium instances plus their Host processes never
// oversubscribe the machine.
export default defineConfig({
  testDir: './tests/browser',
  workers: Number(process.env.AORK_PLAYWRIGHT_WORKERS) || (process.env.CI ? 2 : 6),
  use: { baseURL: `http://127.0.0.1:${port}`, viewport: { width: 1280, height: 900 }, screenshot: 'only-on-failure' },
  webServer: { command: 'node scripts/browser-host.mjs', url: `http://127.0.0.1:${port}/api/bootstrap`, reuseExistingServer: false, timeout: 20_000 },
  projects: [
    { name: 'shared-host', testMatch: /bootstrap\.spec\.ts/ },
    { name: 'isolated-host', testIgnore: /bootstrap\.spec\.ts/, fullyParallel: true },
  ],
});
