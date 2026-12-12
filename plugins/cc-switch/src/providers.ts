import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { AorkError } from '@aork/sdk';
import { resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { ServerPluginContext } from '@aork/sdk/server';
import { AGENT_PROVIDER_REGISTRY } from '@aork/contracts/agent';
import type { AgentLaunchDescription, AgentProviderRegistry, ProviderDetection } from '@aork/contracts/agent';
import { ACP_RUNTIME } from '@aork/contracts/runtime';
import type { AcpRuntime } from '@aork/contracts/runtime';

const execute = promisify(execFile);
const agents = {
  claude: { configDirectory: '.claude', configVariable: 'CLAUDE_CONFIG_DIR', executableVariable: 'CLAUDE_CODE_EXECUTABLE' },
  codex: { configDirectory: '.codex', configVariable: 'CODEX_HOME', executableVariable: 'CODEX_PATH' },
  gemini: { arguments: ['--experimental-acp'] },
} as const;
type Agent = keyof typeof agents;
const agentIds = ['claude', 'codex', 'gemini'] as const;
const unavailable: ProviderDetection = { status: 'unavailable', reason: 'binary-missing' };

function providerId(agent: Agent): string {
  return `cc-switch.${agent}`;
}

async function findProgram(agent: Agent, nativeHome: string, hostPath?: string): Promise<string | undefined> {
  const directories = [
    join(nativeHome, '.local', 'bin'),
    join(nativeHome, '.npm-global', 'bin'),
    ...(hostPath?.split(delimiter) ?? []),
    join(nativeHome, '.volta', 'bin'),
    join(nativeHome, '.bun', 'bin'),
    join(nativeHome, 'Library', 'pnpm'),
    join(nativeHome, '.local', 'share', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const directory of new Set(directories)) {
    if (!isAbsolute(directory) || directory.includes('\0')) continue;
    try {
      const path = await realpath(join(directory, agent));
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Continue to the next installation directory. */ }
  }
}

interface ProviderOptions {
  nativeHome: string;
  isAvailable(): boolean;
  ensureRunning(): Promise<unknown>;
}

/** Separate choices retain existing Profiles and use cc-switch's own native configuration. */
export function registerCcSwitchProviders(context: Pick<ServerPluginContext, 'service'>, options: ProviderOptions): () => void {
  const { nativeHome, isAvailable, ensureRunning } = options;
  if (!isAbsolute(nativeHome) || nativeHome.includes('\0')) throw new AorkError('CC_SWITCH_HOME_INVALID', 'cc-switch 配置目录无效', 503);
  const registry = context.service<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY);
  const disposers: Array<() => void> = [];

  for (const agent of agentIds) {
    const base = registry.get(agent);
    if (!base) continue;
    const spec = agents[agent];
    const fixed = { ...base.launchEnvironment?.['host-login']?.fixed, HOME: nativeHome };
    if ('configVariable' in spec) Object.assign(fixed, { [spec.configVariable]: join(nativeHome, spec.configDirectory) });

    disposers.push(registry.register({
      id: providerId(agent),
      label: `${base.label} · cc-switch`,
      version: base.version,
      description: '使用执行主机上由 cc-switch 管理的程序与原生配置。',
      authentication: ['host-login'],
      defaultAuthentication: 'host-login',
      parameters: [],
      parseParameters(parameters) {
        if (Object.keys(parameters).length) throw new Error('cc-switch Profiles do not take launch parameters');
        return {};
      },
      launchEnvironment: { 'host-login': { fixed, stateDirectoryNames: [] } },
      async detect(options) {
        if (!isAvailable() || options?.signal?.aborted) return unavailable;
        const { PATH } = await resolveLoginShellEnvironment();
        const executable = await findProgram(agent, nativeHome, PATH);
        if (!executable) return unavailable;
        if ('executableVariable' in spec) return registry.get(agent)?.detect(options) ?? unavailable;
        try {
          const { stdout } = await execute(executable, ['--version'], {
            timeout: 2500, maxBuffer: 32 * 1024, env: { PATH, ...fixed },
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const version = /(?:^|\s)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=\s|$)/.exec(stdout)?.[1];
          return version ? { status: 'available', version } : { status: 'unavailable', reason: 'provider-failed' };
        } catch { return { status: 'unavailable', reason: 'provider-failed' }; }
      },
      async resolveLaunch(input): Promise<AgentLaunchDescription> {
        input.signal.throwIfAborted();
        const executable = isAvailable() && await findProgram(agent, nativeHome, input.environment.PATH);
        if (!executable) throw new AorkError('CC_SWITCH_AGENT_UNAVAILABLE', `请在 cc-switch 中安装 ${base.label}，然后重新启动会话`, 409);
        await ensureRunning();
        input.signal.throwIfAborted();
        if ('arguments' in spec) return { executable, arguments: [...spec.arguments], protocol: 'acp-stdio' };
        const adapter = registry.get(agent);
        const launch = adapter?.resolveLaunch ? await adapter.resolveLaunch(input) : adapter?.launch;
        if (!launch) throw new AorkError('CC_SWITCH_ADAPTER_UNAVAILABLE', `请在 Aork 应用管理中安装 ${base.label} 的 ACP 适配器`, 409);
        return { ...launch, nativeExecutable: { name: spec.executableVariable, path: executable } };
      },
    }));
  }
  return () => { for (const dispose of disposers.reverse()) dispose(); };
}

/** Excludes Run admission while cc-switch upgrades or removes a shared native CLI. */
export async function withCcSwitchProgramMaintenance<T>(
  context: Pick<ServerPluginContext, 'owner' | 'service'>,
  nativeHome: string,
  tools: readonly string[],
  operation: () => Promise<T>,
  verifiedPaths?: Readonly<Record<string, readonly string[]>>,
): Promise<T> {
  const selected = agentIds.filter(agent => tools.includes(agent));
  if (!selected.length || !context.owner.serviceOwners[ACP_RUNTIME]) return operation();
  const runtime = context.service<AcpRuntime>(ACP_RUNTIME);
  if (!runtime.withProgramMaintenance) throw new AorkError('AGENT_PROGRAM_MAINTENANCE_UNAVAILABLE', '当前 Runtime 无法确认程序是否正在使用，无法升级或卸载', 409);
  const { PATH } = await resolveLoginShellEnvironment();
  const programs = await Promise.all(selected.map(async agent => {
    const active = await findProgram(agent, nativeHome, PATH);
    const paths = verifiedPaths?.[agent] ?? [];
    if (paths.some(path => !isAbsolute(path) || path.includes('\0'))) throw new AorkError('CC_SWITCH_PROGRAM_PATH_INVALID', 'cc-switch 返回了无效的安装路径', 409);
    const canonical = await Promise.all(paths.map(path => realpath(path)));
    return { id: providerId(agent), paths: [...paths, ...canonical, ...(active ? [active] : [])] };
  }));
  const seen = new Set<string>();
  const locks = programs.map(({ id, paths }) => ({
    id,
    paths: paths.filter(path => {
      if (seen.has(path)) return false;
      seen.add(path);
      return true;
    }),
  }));
  const guarded = locks.reduceRight((next, { id, paths }) => () => runtime.withProgramMaintenance!(id, paths, next), operation);
  return guarded();
}
