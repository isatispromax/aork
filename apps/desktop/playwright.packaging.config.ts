import { defineConfig } from '@playwright/test';

// The packaged-artifact acceptance seam has its own configuration: it builds the package and
// inspects that build, so it must not run the development shape the end-to-end suite starts.
export default defineConfig({
  testDir: './tests/packaging',
  workers: 1,
  timeout: 600_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
});
