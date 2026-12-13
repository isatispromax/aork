import { expect, test } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DistributionProfile } from '@aork/sdk';
import { applyPendingEnable, queuePluginEnable } from '../apps/server/src/initial-enable.js';
import { loadRejection, recordRejection } from '../apps/server/src/diagnostics.js';
import { enablePluginWithInitialSchema } from '../apps/server/src/host.js';
import { inspectGraph, preflightRepositories, readRepositoryDeclaration } from '../packages/kernel/src/index.js';
import { openStorage } from '../packages/storage/src/index.js';

test.each(['offline', 'on restart'])('a saved profile can enable Bots %s, retain selections and reopen all owner tables', async mode => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-enable-bots-'));
  try {
    const profile: DistributionProfile = JSON.parse(await readFile('dist/profiles/personal-server.json', 'utf8'));
    const bots = profile.plugins.find(plugin => plugin.id === 'bots')!;
    expect(bots.enabled).toBe(true);
    profile.plugins = profile.plugins.filter(plugin => plugin !== bots);
    const original = await inspectGraph(profile, 'dist/plugins');
    const options = { dataDir, pluginId: bots.id, version: bots.version };
    const storage = await openStorage(dataDir);
    try {
      for (const pkg of original.packages) storage.durable.bind(pkg.manifest.id, await readRepositoryDeclaration(pkg));
      storage.saveProfile(original.profile);
      storage.scope('@host/lifecycle').set('started', true);
      const full = await inspectGraph({ ...profile, plugins: [...profile.plugins, bots] }, 'dist/plugins');
      const refusal = await preflightRepositories(full.packages, storage.durable.bind).catch(error => error);
      expect(refusal).toMatchObject({ code: 'PLUGIN_MAINTENANCE_REQUIRED' });
      await recordRejection(dataDir, refusal);
      expect(await applyPendingEnable(storage, 'dist')).toBeUndefined();
      expect((await loadRejection(dataDir))?.pluginId).toBe('bots');
      if (mode === 'on restart') {
        await expect(enablePluginWithInitialSchema(options)).rejects.toMatchObject({code: 'ELOCKED'});
        await queuePluginEnable(options);
        await expect(queuePluginEnable(options)).rejects.toMatchObject({code: 'PLUGIN_ENABLE_PENDING'});
        expect(storage.loadProfile()).toEqual(original.profile);
        await expect(preflightRepositories(full.packages, storage.durable.bind)).rejects.toMatchObject({code: 'PLUGIN_MAINTENANCE_REQUIRED'});
      }
    } finally { await storage.close(); }
    if (mode === 'offline') expect((await enablePluginWithInitialSchema(options)).enabled.id).toBe('bots');
    const upgraded = await openStorage(dataDir);
    try {
      if (mode === 'on restart') expect((await applyPendingEnable(upgraded, 'dist'))?.enabled.id).toBe('bots');
      expect(await applyPendingEnable(upgraded, 'dist')).toBeUndefined();
      expect(await loadRejection(dataDir)).toBeUndefined();
      const current = await inspectGraph(upgraded.loadProfile(), 'dist/plugins');
      expect(current.diagnostics).toEqual([]);
      expect(current.profile.ui).toEqual(original.profile.ui);
      expect(current.profile.plugins.filter(plugin => plugin.id !== 'bots')).toEqual(original.profile.plugins);
      const manifest = current.packages.find(pkg => pkg.manifest.id === 'bots')!.manifest;
      expect(manifest.ui.extensions.map(item => item.id)).toEqual(expect.arrayContaining(['rail', 'bar', 'home', 'mention', 'settings']));
      await preflightRepositories(current.packages, upgraded.durable.bind);
    } finally { await upgraded.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
}, 60_000);

test('on-restart maintenance rejects a changed package and cannot grant capabilities', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aork-enable-mismatch-'));
  const storage = await openStorage(dataDir);
  try {
    const profile: DistributionProfile = JSON.parse(await readFile('dist/profiles/personal-server.json', 'utf8'));
    profile.plugins = profile.plugins.filter(plugin => plugin.id !== 'bots');
    storage.saveProfile(profile);
    storage.scope('@host/lifecycle').set('started', true);
    await expect(queuePluginEnable({dataDir, pluginId: 'cc-switch', version: '0.1.0'}))
      .rejects.toMatchObject({ code: 'PLUGIN_OFFLINE_ENABLE_REQUIRED' });
    const { onRestart } = await queuePluginEnable({dataDir, pluginId: 'bots', version: '0.1.0'});
    await writeFile(join(dataDir, 'plugin-enable-on-restart.json'), JSON.stringify({...onRestart, hash: '0'.repeat(64)}));
    expect(await applyPendingEnable(storage, 'dist')).toBeUndefined();
    expect((await loadRejection(dataDir))?.code).toBe('PLUGIN_PACKAGE_CHANGED');
    expect(storage.loadProfile()).toEqual(profile);
    expect(await applyPendingEnable(storage, 'dist')).toBeUndefined();
  } finally { await storage.close(); await rm(dataDir, {recursive:true, force:true}); }
}, 60_000);
