import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { AorkError, isAorkError } from '@aork/sdk';
import type { AgentApplication, AgentAppInstallation, AgentAppPlan, AgentAppRequest, AgentAppsService } from '@aork/contracts/agent-apps';
import type { AgentLaunchDescription } from '@aork/contracts/agent';
import semver from 'semver';
import { CATALOG, isNpm } from './catalog.js';
import type { AdapterSpec, NpmApplication } from './catalog.js';
import { appPackage, globalPackageRoot, inspectNpmPackage } from './managed-install.js';
import type { ManagedInstall, ManagedRelease } from './managed-install.js';
import { versionOf } from './probe.js';

type Environment = Readonly<Record<string, string>>;
export type ApplicationCandidate = {
  path: string;
  resolvedPath: string;
  launch: AgentLaunchDescription;
} & ({ source: 'configured' | 'external' } | { source: 'managed'; release: ManagedRelease });

interface Installation {
  projection: AgentAppInstallation;
  resolvedPath: string;
  managed?: ManagedRelease;
  npm?: { prefix: string; version: string; writable: boolean };
}
interface Application { projection: AgentApplication; installations: Installation[] }
interface ApplicationOptions {
  installer: ManagedInstall;
  environment: () => Promise<Environment>;
  discover: (spec: AdapterSpec, environment: Environment) => AsyncIterable<ApplicationCandidate>;
  managedLaunch: (spec: AdapterSpec, path: string) => AgentLaunchDescription;
  latestVersion?: (recipe: NpmApplication) => Promise<string>;
  available: (id: string) => boolean;
}

const versionTtl = 5 * 60 * 1000;
const failedTtl = 30 * 1000;
type Latest = { version?: string; error?: string; expires: number };
const releaseError = '无法从 npm 注册表读取最新版本';

async function npmLatest(recipe: NpmApplication): Promise<string> {
  const response = await fetch(`https://registry.npmjs.org/-/package/${encodeURIComponent(recipe.package)}/dist-tags`, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(releaseError);
  const tags = await response.json() as { latest?: unknown };
  const version = typeof tags?.latest === 'string' ? semver.valid(tags.latest) : null;
  if (!version) throw new Error(releaseError);
  return version;
}

async function externalNpm(path: string, resolved: string, recipe: NpmApplication): Promise<Installation['npm']> {
  const bin = dirname(path);
  if (basename(path) !== recipe.bin || basename(bin) !== 'bin') return;
  try {
    if (!(await lstat(path)).isSymbolicLink()) return;
    const prefix = await realpath(dirname(bin));
    if (await realpath(bin) !== join(prefix, 'bin')) return;
    const installed = await inspectNpmPackage(prefix, recipe);
    if (installed?.path !== resolved) return;
    const root = globalPackageRoot(prefix, recipe.package);
    const writable = await Promise.all([root, dirname(root), join(prefix, 'bin')].map(directory => access(directory, constants.W_OK)))
      .then(() => true, () => false);
    return { prefix, version: installed.version, writable };
  } catch { return; }
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function npmPreview(recipe: NpmApplication, version: string | null, prefix: string): string {
  const operation = version === null ? 'uninstall' : 'install';
  const scripts = version === null || !recipe.lifecycleScripts ? ' --ignore-scripts' : '';
  return `npm ${operation} --global --prefix ${quote(prefix)}${scripts} ${version === null ? recipe.package : `${recipe.package}@${version}`}`;
}

async function manualNative(spec: AdapterSpec, environment: Environment, path: string, resolvedPath: string): Promise<AgentAppInstallation['manualCommands']> {
  const home = environment.HOME;
  if (spec.server.kind !== 'command' || !home || !isAbsolute(home) || path !== join(home, '.local', 'bin', spec.server.command)) return;
  if (await realpath(join(home, '.local', 'bin')).catch(() => undefined) !== dirname(resolvedPath)) return;
  if (spec.id === 'hermes' && !await exists(join(home, '.hermes', 'hermes-agent', 'pyproject.toml'))) return;
  // These are the documented default native launchers. Use the same executable for self-management.
  const { command: program, manualUpgrade, manualUninstall } = spec.server;
  const command = (reference: string) => reference.startsWith(`${program} `)
    ? `${quote(path)} ${reference.slice(reference.indexOf(' ') + 1)}`
    : reference;
  return {
    ...(manualUpgrade ? { upgrade: command(manualUpgrade) } : {}),
    ...(manualUninstall ? { uninstall: command(manualUninstall) } : {}),
  };
}

function fail(code: string, message: string, status = 409): never {
  throw new AorkError(code, message, status);
}

export function applications(options: ApplicationOptions): AgentAppsService & { busy(): boolean; close(): Promise<void> } {
  const latest = new Map<string, Latest>();
  const checking = new Map<string, Promise<Latest>>();
  const changes = new Map<string, { controller: AbortController; task: Promise<AgentApplication> }>();
  let closed = false;

  function check(recipe: NpmApplication, refresh: boolean): Promise<Latest> {
    const pending = checking.get(recipe.package);
    if (pending) return pending;
    const cached = latest.get(recipe.package);
    if (!refresh && cached && cached.expires > Date.now()) return Promise.resolve(cached);
    const lookup = (options.latestVersion ?? npmLatest)(recipe)
      .then(release => {
        const version = semver.valid(release);
        if (!version) throw new Error(releaseError);
        return { version, expires: Date.now() + versionTtl };
      })
      .catch((): Latest => ({ ...(cached?.version ? { version: cached.version } : {}), error: releaseError, expires: Date.now() + failedTtl }))
      .then(result => { latest.set(recipe.package, result); return result; })
      .finally(() => checking.delete(recipe.package));
    checking.set(recipe.package, lookup);
    return lookup;
  }

  function known(id: string): AdapterSpec {
    const spec = CATALOG.find(item => item.id === id);
    if (!spec || !options.available(id)) return fail('AGENT_APP_UNKNOWN', '应用在当前服务器上不可用', 404);
    return spec;
  }

  async function inspect(spec: AdapterSpec, environment: Environment, refresh: boolean, signal?: AbortSignal): Promise<Application> {
    signal?.throwIfAborted();
    const recipe = appPackage(spec);
    const releases = recipe && refresh ? check(recipe, true) : Promise.resolve(recipe ? latest.get(recipe.package) : undefined);
    const seen = new Set<string>();
    const pending: Array<Promise<Omit<Installation, 'projection'> & { projection: Omit<AgentAppInstallation, 'canUpgrade'> }>> = [];
    for await (const candidate of options.discover(spec, environment)) {
      const resolvedPath = await realpath(candidate.resolvedPath).catch(() => undefined);
      if (!resolvedPath || seen.has(resolvedPath)) continue;
      const active = seen.size === 0;
      seen.add(resolvedPath);
      pending.push((async () => {
        const npm = recipe && candidate.source === 'external' ? await externalNpm(candidate.path, resolvedPath, recipe) : undefined;
        const release = candidate.source === 'managed' ? candidate.release : undefined;
        const source = npm ? 'npm' : candidate.source;
        const probedVersion = await versionOf(spec, candidate.launch, environment, signal);
        const version = probedVersion ?? release?.version ?? npm?.version;
        const manualCommands: AgentAppInstallation['manualCommands'] = npm && recipe ? {
          upgrade: npmPreview(recipe, 'latest', npm.prefix),
          uninstall: npmPreview(recipe, null, npm.prefix),
        } : source === 'external' && !recipe && probedVersion
          ? await manualNative(spec, environment, candidate.path, resolvedPath)
          : undefined;
        const stat = await lstat(resolvedPath).catch(() => undefined);
        const id = createHash('sha256').update(JSON.stringify([
          spec.id, source, candidate.path, resolvedPath, release?.version ?? npm?.version ?? version, stat?.dev, stat?.ino, stat?.mtimeMs,
        ])).digest('hex');
        return {
          resolvedPath,
          projection: { id, source, path: candidate.path, ...(version ? { version } : {}), active, canUninstall: !!(release || npm?.writable),
            ...(!probedVersion ? { probeFailed: true as const } : {}), ...(manualCommands && Object.keys(manualCommands).length ? { manualCommands } : {}) },
          ...(release ? { managed: release } : {}), ...(npm ? { npm } : {}),
        };
      })());
    }
    const [found, release] = await Promise.all([Promise.all(pending), releases]);
    signal?.throwIfAborted();
    const installations = found.map((installation): Installation => {
      const version = installation.managed?.version ?? (installation.npm?.writable ? installation.npm.version : undefined);
      const canUpgrade = !!(version && release?.version && semver.lt(version, release.version));
      return { ...installation, projection: { ...installation.projection, canUpgrade } };
    });
    const active = installations.find(item => item.projection.active)?.projection;
    const program = spec.server.kind === 'npm' ? spec.server.bin : spec.server.command;
    const installCommand = recipe ? `npm install --global ${recipe.package}` : spec.server.kind === 'command' ? spec.server.manualInstall : undefined;
    const manualCommands = active ? active.manualCommands ?? {} : installCommand ? { install: installCommand } : {};
    return {
      installations,
      projection: {
        id: spec.id, label: spec.label, description: spec.description, program,
        ...(recipe ? { packageName: recipe.package } : {}),
        ...(active?.version ? { installedVersion: active.version } : {}),
        ...(active?.probeFailed ? { probeFailed: true as const } : {}),
        ...(release?.version ? { latestVersion: release.version } : {}),
        ...(release?.error ? { latestError: release.error } : {}),
        installations: installations.map(item => item.projection), manualCommands,
        canInstall: !!(recipe && installations.length === 0),
        canUpgrade: active?.canUpgrade === true,
        canUninstall: installations.some(item => item.projection.canUninstall),
      },
    };
  }

  async function prepare(spec: AdapterSpec, input: AgentAppRequest, environment: Environment, signal?: AbortSignal) {
    const recipe = appPackage(spec);
    if (!recipe) return fail('AGENT_APP_UNSUPPORTED', `${spec.label} 需要使用其原安装方式管理`);
    if (input.action !== 'uninstall') await check(recipe, false);
    const app = await inspect(spec, environment, false, signal);
    const active = app.installations.find(item => item.projection.active);
    const installation = input.installationId === undefined ? active : app.installations.find(item => item.projection.id === input.installationId);
    const base = { id: spec.id, action: input.action, label: spec.label, packageName: recipe.package };
    if (input.action === 'install') {
      if (active || input.installationId) return fail('AGENT_APP_CHANGED', '该应用已经安装，请刷新后选择升级或卸载');
      const targetVersion = app.projection.latestVersion ?? (isNpm(spec) ? spec.server.version : undefined);
      if (!targetVersion) return fail('AGENT_APP_VERSION_UNAVAILABLE', releaseError, 503);
      const plan: AgentAppPlan = { ...base, targetVersion, path: options.installer.location(spec), command: npmPreview(recipe, targetVersion, '<Aork 托管版本目录>') };
      return { plan, installation: undefined, recipe };
    }
    if (!installation) return fail('AGENT_APP_CHANGED', '安装位置或版本已改变，请刷新后重试');
    const { id: installationId, path } = installation.projection;
    const currentVersion = installation.managed?.version ?? (installation.npm?.writable ? installation.npm.version : undefined);
    if (!currentVersion) return fail('AGENT_APP_UNSUPPORTED', '无法确认该安装的来源，请使用原安装方式管理');
    const target = { ...base, installationId, currentVersion, path };
    if (input.action === 'uninstall') {
      const plan: AgentAppPlan = { ...target,
        command: installation.npm ? npmPreview(recipe, null, installation.npm.prefix) : '移除 Aork 托管的应用文件' };
      return { plan, installation, recipe };
    }
    const targetVersion = app.projection.latestVersion;
    if (!targetVersion) return fail('AGENT_APP_VERSION_UNAVAILABLE', releaseError, 503);
    if (!installation.projection.canUpgrade) return fail('AGENT_APP_CURRENT', '该安装已经是最新版本');
    const plan: AgentAppPlan = { ...target, targetVersion, command: npmPreview(recipe, targetVersion, installation.npm?.prefix ?? '<Aork 托管版本目录>') };
    return { plan, installation, recipe };
  }

  return {
    async list({ refresh = false, signal } = {}) {
      const environment = await options.environment();
      const result = await Promise.all(CATALOG.filter(spec => options.available(spec.id)).map(spec => inspect(spec, environment, refresh, signal)));
      return result.map(app => app.projection);
    },
    async plan(input, signal) {
      return (await prepare(known(input.id), input, await options.environment(), signal)).plan;
    },
    execute(input, callerSignal, withProgramMaintenance) {
      const spec = known(input.id);
      if (closed || changes.has(spec.id)) return fail('AGENT_APP_BUSY', `${spec.label} 正在执行另一项操作`);
      const controller = new AbortController();
      const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
      const task = (async () => {
        const environment = await options.environment();
        const { plan, installation, recipe } = await prepare(spec, input, environment, signal);
        if (input.installationId !== plan.installationId || input.targetVersion !== plan.targetVersion) {
          return fail('AGENT_APP_CHANGED', '安装位置或可用版本已改变，请刷新后确认操作');
        }
        const mutate = async () => {
          signal.throwIfAborted();
          if (installation?.managed && input.action === 'uninstall') {
            await options.installer.uninstall(spec, installation.managed);
          } else if (installation?.npm) {
            const { prefix } = installation.npm;
            await options.installer.changeGlobal(spec, prefix, plan.targetVersion ?? null, signal);
            const result = await inspectNpmPackage(prefix, recipe);
            const verified = plan.targetVersion === undefined
              ? !await exists(globalPackageRoot(prefix, recipe.package)) && !await exists(installation.projection.path)
              : result?.version === plan.targetVersion && !!(await versionOf(spec, options.managedLaunch(spec, result.path), environment, signal));
            if (!verified) fail('AGENT_APP_VERIFY_FAILED', `${spec.label} 的 npm 命令已完成，但服务器无法验证操作结果`, 503);
          } else if (plan.targetVersion) {
            await options.installer.installVersion(spec, plan.targetVersion, async path => {
              return !!(await versionOf(spec, options.managedLaunch(spec, path), environment, signal));
            }, signal);
          }
        };
        if (installation && withProgramMaintenance) await withProgramMaintenance(installation.resolvedPath, mutate);
        else await mutate();
        return (await inspect(spec, environment, false)).projection;
      })().catch(error => {
        if (isAorkError(error)) throw error;
        if (signal.aborted) return fail('AGENT_APP_CANCELLED', '应用操作已取消');
        return fail('AGENT_APP_FAILED', `${spec.label} 操作失败，请检查服务器权限与 npm 后重试`, 503);
      }).finally(() => { changes.delete(spec.id); });
      changes.set(spec.id, { controller, task });
      return task;
    },
    busy() { return changes.size > 0; },
    async close() {
      closed = true;
      for (const { controller } of changes.values()) controller.abort();
      await Promise.allSettled([...changes.values()].map(({ task }) => task));
    },
  };
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
