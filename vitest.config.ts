import { defineConfig, configDefaults } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import type { TestSpecification } from 'vitest/node';
import { availableParallelism } from 'node:os';

// The pure unit files never touch dist/, a Host process or the test fixtures, so they run
// in a shared threads pool with no per-file process isolation; everything else (SQLite, in-process
// Hosts, child-process Hosts) keeps the default forks pool and full isolation. `pnpm test` still
// runs both projects — every test file in the repository, with no test moved or dropped.
// Inline Vitest 4 projects do not inherit root testTimeout/server.deps, so both are declared here
// explicitly per project.
const unitTests = [
  'tests/agent-types.test.ts',
  'tests/auto-archive-select.test.ts',
  'tests/browser-panel.test.ts',
  'tests/contracts.test.ts',
  'tests/directory-picker.test.ts',
  'tests/dock-engine.test.ts',
  'tests/first-send.test.ts',
  'tests/run-control.test.ts',
  'tests/preview-panel.test.ts',
  'tests/settings-nav.test.ts',
  'tests/structured-input-contract.test.ts',
  'tests/terminal-panel.test.ts',
  'tests/timeline-model.test.ts',
  'tests/workspace-browse.test.ts',
  'tests/workspace-file-tree.test.ts',
  'tests/workspace-nav-tree.test.ts',
  'tests/workspace-path-suffix.test.ts',
  'tests/login-shell-environment.test.ts',
  'tests/desktop-shell.test.ts',
  'tests/desktop-runtime.test.ts',
];

// Built plugin bundles are final esbuild ESM artifacts: importing them through Node's native
// loader instead of the Vite pipeline avoids re-transforming ~20 MB per copied distribution and
// stops the transformed modules from accumulating in the module graph (the historical OOM).
// Mutated plugin files written by tests still hit the same regex, so they keep loading normally.
const distPluginBundle = /[/\\]plugins[/\\][^/\\]+[/\\][^/\\]+[/\\][^/\\]+\.js$/;

// The 31s process-lock case must not sit at the tail of the run: pinning it to the front hides its
// wall clock entirely behind the other integration files. Everything else keeps the default
// sequencing (failed and longest first).
class SlowFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    const pinned = sorted.filter(file => /tests[\\/]process-lock\.test\.ts$/.test(file.moduleId));
    return [...pinned, ...sorted.filter(file => !pinned.includes(file))];
  }
}

export default defineConfig({
  test: {
    sequence: { sequencer: SlowFirstSequencer },
    projects: [
      {
        test: {
          name: 'integration',
          // groupOrder must differ between projects that declare different maxWorkers; the heavy
          // suite starts first so the long pole is never queued behind the sub-second unit group.
          sequence: { groupOrder: 0 },
          include: ['tests/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...unitTests],
          pool: 'forks',
          isolate: true,
          testTimeout: 30_000,
          maxWorkers: Number(process.env.AORK_TEST_MAX_WORKERS) || 6,
          server: { deps: { external: [distPluginBundle] } },
        },
      },
      {
        test: {
          name: 'unit',
          sequence: { groupOrder: 1 },
          include: unitTests,
          pool: 'threads',
          isolate: false,
          testTimeout: 30_000,
          maxWorkers: Math.min(8, Math.max(2, availableParallelism())),
          server: { deps: { external: [distPluginBundle] } },
        },
      },
    ],
  },
});
