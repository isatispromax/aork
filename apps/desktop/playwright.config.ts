import { defineConfig } from '@playwright/test';
import { join } from 'node:path';

// The Electron acceptance suite has its own configuration: the repository's browser configuration
// starts a Host for the browser projects through a global web server, which this suite must not
// pay for — the shell starts its own Local Host.
export default defineConfig({
  testDir: './tests/electron',
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  globalSetup: join(__dirname, 'tests', 'electron', 'global-setup.ts'),
});
