import { randomUUID } from 'node:crypto';
import { link, lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { inspectGraph, preflightRepositories, readRepositoryDeclaration } from '@aork/kernel';
import { AorkError, distributionProfileSchema } from '@aork/sdk';
import { openStorage, type Storage } from '@aork/storage';
import { GraphPreflightError, loadRejection, PREFLIGHT_REPORT, recordRejection } from './diagnostics.js';

interface EnableOptions {
  dataDir: string;
  distributionDir?: string;
  pluginId: string;
  version: string;
  grants?: string[];
}

/** Both callers hold the instance lock, before any Plugin has been activated. */
async function enableLocked(storage: Storage, options: EnableOptions, expectedHash?: string) {
  const { pluginId, version } = options;
  const savedProfile = storage.loadProfile();
  if (!savedProfile || storage.scope('@host/lifecycle').get('started') !== true) {
    throw new AorkError('PLUGIN_INSTANCE_NOT_INITIALIZED', 'Start the Host successfully before using offline plugin enable', 409);
  }
  const profile = distributionProfileSchema.parse(savedProfile);
  const selection = profile.plugins.find(plugin => plugin.id === pluginId);
  if (selection) {
    if (selection.version !== version) throw new AorkError('PLUGIN_VERSION_CHANGE_REQUIRES_MAINTENANCE', 'Replacing a previously selected version requires upgrade maintenance', 409);
    selection.enabled = true;
    if (options.grants?.length) selection.grants = [...new Set([...(selection.grants ?? []), ...options.grants])];
  } else {
    profile.plugins.push({ id: pluginId, version, enabled: true, ...(options.grants?.length ? { grants: [...new Set(options.grants)] } : {}) });
  }

  const distributionDir = resolve(options.distributionDir ?? 'dist');
  const graph = await inspectGraph(profile, join(distributionDir, 'plugins'), join(storage.dataDir, 'plugins'));
  if (graph.diagnostics.length) throw new GraphPreflightError(graph.diagnostics[0]!);
  storage.checkProfile(graph.profile);
  const target = graph.packages.find(pkg => pkg.manifest.id === pluginId);
  if (!target) throw new AorkError('PLUGIN_NOT_INSTALLED', `${pluginId}@${version} is not installed`, 404);
  if (expectedHash && target.hash !== expectedHash)
    throw new AorkError('PLUGIN_PACKAGE_CHANGED', `${pluginId}@${version} changed after the request. Review the current package before enabling it.`, 409);
  await preflightRepositories(graph.packages.filter(pkg => pkg !== target), storage.durable.bind);

  try {
    const declaration = await readRepositoryDeclaration(target);
    storage.saveProfileWithInitialRepository(graph.profile, pluginId, declaration);
  } catch (error) {
    if (error instanceof AorkError) throw error;
    throw new AorkError('PLUGIN_INITIAL_SCHEMA_FAILED', `${pluginId}@${version} could not initialize or validate its repository`, 409);
  }
  // The rejection is diagnostic history only. It never authorizes an enable request.
  try {
    const report = await loadRejection(storage.dataDir);
    if (report?.code === 'PLUGIN_MAINTENANCE_REQUIRED' && report.pluginId === pluginId && report.version === version)
      await unlink(join(storage.dataDir, PREFLIGHT_REPORT));
  } catch { /* A diagnostic cleanup failure cannot undo the committed transaction. */ }
  return { enabled: { id: pluginId, version }, pluginGraphHash: graph.hash };
}

export async function enablePluginWithInitialSchema(options: EnableOptions) {
  const storage = await openStorage(options.dataDir, { fileMustExist: true });
  try {
    return await enableLocked(storage, options);
  } catch (error) {
    await recordRejection(storage.dataDir, error);
    throw error;
  } finally {
    await storage.close();
  }
}

const pendingFile = 'plugin-enable-on-restart.json';
const pending = z.strictObject({
  pluginId: z.string().regex(/^[a-z][a-z0-9.-]*$/), version: z.string().min(1),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});

async function bundledHash(distributionDir: string, pluginId: string, version: string) {
  const profile = JSON.parse(await readFile(join(distributionDir, 'profiles/personal-server.json'), 'utf8'));
  const defaults = await inspectGraph(profile, join(distributionDir, 'plugins'));
  const pkg = defaults.packages.find(p => p.manifest.id === pluginId && p.manifest.version === version);
  if (!pkg || pkg.manifest.capabilities.length)
    throw new AorkError('PLUGIN_OFFLINE_ENABLE_REQUIRED', 'Only bundled defaults without capabilities can be enabled on restart. Use offline plugin enable for other packages.', 409);
  return pkg.hash;
}

/** Local CLI only. Publish one complete, pinned request without opening the running Host's DB. */
export async function queuePluginEnable(options: Omit<EnableOptions, 'grants'>) {
  const { dataDir, pluginId, version } = options;
  if (!(await lstat(join(dataDir, 'aork.sqlite'))).isFile())
    throw new AorkError('PLUGIN_INSTANCE_NOT_INITIALIZED', 'An existing instance is required', 409);
  const hash = await bundledHash(resolve(options.distributionDir ?? 'dist'), pluginId, version);
  const request = pending.parse({ pluginId, version, hash });
  const path = join(dataDir, pendingFile);
  const temp = path + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new AorkError('PLUGIN_ENABLE_PENDING', 'A plugin enable is already pending. Restart the Host or cancel the pending request first.', 409);
    throw error;
  } finally { await unlink(temp); }
  return { onRestart: request };
}

/** Consume once under the same exclusive lock as offline maintenance. A refused request
 * leaves the previously saved graph available. Never infer intent from a preflight failure. */
export async function applyPendingEnable(storage: Storage, distributionDir: string) {
  const path = join(storage.dataDir, pendingFile);
  const claimed = path + '.' + randomUUID();
  try {
    if (!(await lstat(path)).isFile()) return;
    await rename(path, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const info = await lstat(claimed);
    if (!info.isFile() || info.size > 4096 || (process.getuid && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid())))
      throw new AorkError('PLUGIN_ENABLE_INVALID', 'Expected a private local plugin enable request', 409);
    const { pluginId, version, hash } = pending.parse(JSON.parse(await readFile(claimed, 'utf8')));
    if (await bundledHash(distributionDir, pluginId, version) !== hash)
      throw new AorkError('PLUGIN_PACKAGE_CHANGED', `${pluginId}@${version} changed after the request. Review the current package before enabling it.`, 409);
    return await enableLocked(storage, { dataDir: storage.dataDir, distributionDir, pluginId, version }, hash);
  } catch (error) {
    const report = await recordRejection(storage.dataDir, error);
    console.warn('[plugin enable]', report.code, report.message);
  } finally { await unlink(claimed); }
}
