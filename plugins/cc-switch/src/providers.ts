import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { AorkError } from '@aork/sdk';
import { resolveLoginShellEnvironment } from '@aork/sdk/server';
import type { ServerPluginContext } from '@aork/sdk/server';
import { AGENT_PROVIDER_REGISTRY, CC_SWITCH_TOOL_IDS, ccSwitchAgentId, ccSwitchProviderId } from '@aork/contracts/agent';
import type { AgentLaunchDescription, AgentProviderRegistry, CcSwitchToolId, ProviderDetection } from '@aork/contracts/agent';
import { ACP_RUNTIME } from '@aork/contracts/runtime';
import type { AcpRuntime } from '@aork/contracts/runtime';
import { observeCodeBuddyLogin } from './codebuddy.js';
import { managedPiAdapter } from './pi-adapter.js';

const execute = promisify(execFile);

type ProgramSpec = {
  command?: string;
  directories?: string[];
  config?: [variable: string, directory: string];
  login?: string[];
  label?: string;
  description?: string;
} & (
  | { arguments: string[] }
  | { adapter: 'CLAUDE_CODE_EXECUTABLE' | 'CODEX_PATH' | 'PI_ACP_PI_COMMAND' }
);

// Tool IDs come from CC Switch. Program names and the Agent IDs used by the
// runtime can differ. Keep login, detection, launch and maintenance in sync.
const programs: Record<CcSwitchToolId, ProgramSpec> = {
  claude: { config: ['CLAUDE_CONFIG_DIR', '.claude'], adapter: 'CLAUDE_CODE_EXECUTABLE' },
  codex: { config: ['CODEX_HOME', '.codex'], adapter: 'CODEX_PATH' },
  gemini: { arguments: ['--experimental-acp'] },
  grok: { arguments: ['agent', 'stdio'], login: ['login'], directories: ['.grok/bin'] },
  opencode: { arguments: ['acp'], login: ['auth', 'login'], directories: ['.opencode/bin', 'bin', 'go/bin'] },
  openclaw: {
    label: 'OpenClaw', arguments: ['acp'], login: ['onboard'],
    description: '首次使用请通过登录入口完成 OpenClaw 初始化，并确保相同配置的 Gateway 已运行。暂不支持添加 Aork 会话工具。',
  },
  hermes: { arguments: ['acp'], login: ['setup'], directories: ['.hermes/venv/bin'] },
  pi: {
    label: 'Pi', adapter: 'PI_ACP_PI_COMMAND', login: [], directories: ['.pi/agent/bin'],
    description: '需要 Pi 0.99.0 或更高版本和 pi-acp 适配器。进入 Pi 后可运行 /login 登录。暂不支持添加 Aork 会话工具。',
  },
  mcode: { arguments: ['acp'], login: ['login'], directories: ['.minimax-code/bin'] },
  kimi: { arguments: ['acp'], login: ['login'], config: ['KIMI_CODE_HOME', '.kimi-code'], directories: ['.kimi-code/bin'] },
  dsh: { arguments: ['--profile', 'acp'], login: ['web'] },
  agy: { arguments: ['acp'], login: ['acp', '--login'], directories: ['.gemini/bin'] },
  omp: { arguments: ['acp'], login: [], directories: ['.bun/bin'] },
  copilot: { arguments: ['--acp', '--stdio'], login: ['login'] },
  codebuddy: { config: ['CODEBUDDY_CONFIG_DIR', '.codebuddy'], arguments: ['--acp'], login: [] },
  qoder: { label: 'Qoder CLI 国际版', command: 'qodercli', arguments: ['--acp'], login: [], directories: ['.qoder/bin'] },
  qodercn: { label: 'Qoder CLI 国内版', command: 'qoderclicn', arguments: ['--acp'], login: [], directories: ['.qoder-cn/bin'] },
};
const unavailable: ProviderDetection = { status: 'unavailable', reason: 'binary-missing' };

async function versionedBinDirectories(home: string, tool: CcSwitchToolId | 'pi-acp') {
  const roots = ['.local/share/mise/installs/node', '.local/state/fnm_multishells', '.nvm/versions/node'];
  if (tool === 'hermes' && process.platform === 'darwin') roots.push('Library/Python');
  const bins = await Promise.all(roots.map(async root => {
    const directory = join(home, root);
    const versions = await readdir(directory).catch(() => []);
    return versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(name => join(directory, name, 'bin'));
  }));
  return bins.flat();
}

async function findProgram(tool: CcSwitchToolId | 'pi-acp', nativeHome: string, hostPath?: string): Promise<string | undefined> {
  const spec = tool === 'pi-acp' ? undefined : programs[tool];
  const directories = [
    ...(spec?.directories ?? []), '.local/bin', '.npm-global/bin', 'n/bin', '.volta/bin', '.local/share/mise/shims',
    '.bun/bin', 'Library/pnpm/bin', 'Library/pnpm', '.local/share/pnpm/bin', '.local/share/pnpm',
  ].map(directory => join(nativeHome, directory));
  directories.push(...await versionedBinDirectories(nativeHome, tool), ...(hostPath?.split(delimiter) ?? []),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  for (const directory of new Set(directories)) {
    if (!isAbsolute(directory) || directory.includes('\0')) continue;
    try {
      const candidate = join(directory, spec?.command ?? tool);
      const path = await realpath(candidate);
      // VS Code can put its 'CLI not installed' launcher first on PATH.
      if (tool === 'copilot' && [candidate, path].some(file => file.toLowerCase().includes('/copilot-shim/'))) continue;
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Continue to the next installation directory. */ }
  }
}

async function piAdapter(nativeHome: string, hostPath?: string) {
  const entry = await managedPiAdapter(nativeHome);
  if (entry) return { executable: process.execPath, arguments: [entry] };
  const executable = await findProgram('pi-acp', nativeHome, hostPath);
  return executable ? { executable, arguments: [] } : undefined;
}

interface ProviderOptions {
  nativeHome: string;
  isAvailable(): boolean;
  ensureRunning(): Promise<unknown>;
  installPiAdapter?(signal?: AbortSignal): Promise<void>;
}

/** Separate choices retain existing Profiles and use cc-switch's own native configuration. */
export function registerCcSwitchProviders(context: Pick<ServerPluginContext, 'service'>, options: ProviderOptions): () => void {
  const { nativeHome, isAvailable, ensureRunning, installPiAdapter } = options;
  if (!isAbsolute(nativeHome) || nativeHome.includes('\0')) throw new AorkError('CC_SWITCH_HOME_INVALID', 'cc-switch 配置目录无效', 503);
  const registry = context.service<AgentProviderRegistry>(AGENT_PROVIDER_REGISTRY);
  const disposers: Array<() => void> = [];

  for (const tool of CC_SWITCH_TOOL_IDS) {
    const baseId = tool === 'qodercn' ? 'qoder' : ccSwitchAgentId(tool);
    const base = registry.get(baseId);
    if (!base && tool !== 'openclaw' && tool !== 'pi') continue;
    const spec = programs[tool];
    const label = spec.label ?? base?.label ?? baseId;
    const fixed: Record<string, string> = { ...base?.launchEnvironment?.['host-login']?.fixed, HOME: nativeHome };
    const login = spec.login;
    const loginEnvironment = [`HOME=${nativeHome}`];
    if (spec.config) {
      const [variable, directory] = spec.config;
      fixed[variable] = join(nativeHome, directory);
      loginEnvironment.push(`${variable}=${fixed[variable]}`);
    }

    disposers.push(registry.register({
      id: ccSwitchProviderId(tool),
      label: `${label} · cc-switch`,
      version: base?.version ?? '0.1.0',
      description: spec.description ?? '使用执行主机上由 cc-switch 管理的程序与原生配置。',
      authentication: ['host-login'],
      defaultAuthentication: 'host-login',
      parameters: [],
      parseParameters(parameters) {
        if (Object.keys(parameters).length) throw new Error('cc-switch Profiles do not take launch parameters');
        return {};
      },
      launchEnvironment: { 'host-login': { fixed, stateDirectoryNames: [] } },
      ...(tool === 'codebuddy' ? { observeHostLogin: () => observeCodeBuddyLogin(nativeHome) } : {}),
      ...(tool === 'pi' && installPiAdapter ? {
        installProgram: (input?: { signal: AbortSignal }) => installPiAdapter(input?.signal),
      } : {}),
      ...(login ? {
        async resolveLoginCommands() {
          const { PATH } = await resolveLoginShellEnvironment();
          const executable = await findProgram(tool, nativeHome, PATH);
          if (!executable) return;
          return [{
            authentication: 'host-login' as const,
            ...(tool === 'codebuddy' ? { reauthenticate: '/login' as const } : {}),
            command: ['/usr/bin/env', ...loginEnvironment, executable, ...login],
          }];
        },
      } : {}),
      async detect(input) {
        if (!isAvailable() || input?.signal?.aborted) return unavailable;
        const { PATH } = await resolveLoginShellEnvironment();
        const executable = await findProgram(tool, nativeHome, PATH);
        if (!executable) return unavailable;
        if ('adapter' in spec && spec.adapter !== 'PI_ACP_PI_COMMAND') return registry.get(baseId)?.detect(input) ?? unavailable;
        try {
          const { stdout, stderr } = await execute(executable, ['--version'], {
            timeout: 5000, maxBuffer: 32 * 1024, env: { PATH, ...fixed },
            ...(input?.signal ? { signal: input.signal } : {}),
          });
          const version = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/i.exec(stdout + '\n' + stderr)?.[1];
          if (!version) return { status: 'unavailable', reason: 'provider-failed' };
          if (tool === 'pi') {
            const [major, minor] = version.split('.');
            if (major === '0' && Number(minor) < 99) return { status: 'unavailable', reason: 'unsupported-version' };
            if (!await piAdapter(nativeHome, PATH)) return {
              status: 'unavailable', reason: 'adapter-missing', ...(installPiAdapter ? { installable: true as const } : {}),
            };
          }
          return { status: 'available', version };
        } catch { return { status: 'unavailable', reason: 'provider-failed' }; }
      },
      async resolveLaunch(input): Promise<AgentLaunchDescription> {
        input.signal.throwIfAborted();
        const executable = isAvailable() && await findProgram(tool, nativeHome, input.environment.PATH);
        if (!executable) throw new AorkError('CC_SWITCH_AGENT_UNAVAILABLE', `请在 cc-switch 中安装 ${label}，然后重新启动会话`, 409);
        await ensureRunning();
        input.signal.throwIfAborted();
        if ('arguments' in spec) return { executable, arguments: [...spec.arguments], protocol: 'acp-stdio' };
        const nativeExecutable = { name: spec.adapter, path: executable };
        if (spec.adapter === 'PI_ACP_PI_COMMAND') {
          const launch = await piAdapter(nativeHome, input.environment.PATH);
          if (launch) return { ...launch, protocol: 'acp-stdio', nativeExecutable };
        } else {
          const adapter = registry.get(baseId);
          const launch = adapter?.resolveLaunch ? await adapter.resolveLaunch(input) : adapter?.launch;
          if (launch) return { ...launch, nativeExecutable };
        }
        throw new AorkError('CC_SWITCH_ADAPTER_UNAVAILABLE', `请在 Agent 设置中安装 ${label} 的 ACP 适配器`, 409);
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
  const selected = CC_SWITCH_TOOL_IDS.filter(agent => tools.includes(agent));
  if (!selected.length || !context.owner.serviceOwners[ACP_RUNTIME]) return operation();
  const runtime = context.service<AcpRuntime>(ACP_RUNTIME);
  if (!runtime.withProgramMaintenance) throw new AorkError('AGENT_PROGRAM_MAINTENANCE_UNAVAILABLE', '当前 Runtime 无法确认程序是否正在使用，无法升级或卸载', 409);
  const { PATH } = await resolveLoginShellEnvironment();
  const programs = await Promise.all(selected.map(async agent => {
    const active = await findProgram(agent, nativeHome, PATH);
    const paths = verifiedPaths?.[agent] ?? [];
    if (paths.some(path => !isAbsolute(path) || path.includes('\0'))) throw new AorkError('CC_SWITCH_PROGRAM_PATH_INVALID', 'cc-switch 返回了无效的安装路径', 409);
    const canonical = await Promise.all(paths.map(path => realpath(path)));
    return { id: ccSwitchProviderId(agent), paths: [...paths, ...canonical, ...(active ? [active] : [])] };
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
