import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { AorkError } from '@aork/sdk';
import { pickEnvironment, resolveLoginShellEnvironment, type ServerPluginContext } from '@aork/sdk/server';
import { HOST_LAUNCH_ENVIRONMENT_NAMES, mergeLaunchOverrides, type AgentLaunchSnapshot, type AgentProfilesService,
  type LaunchEnvironmentOverrides, type LaunchEnvironmentService } from '@aork/contracts/agent';
import type { LocalRunner, ManagedProcess } from '@aork/contracts/runner';
import type { AcpRuntime } from '@aork/contracts/runtime';
import type { WorkspaceService } from '@aork/contracts/workspace';

const unavailable = () => new AorkError('BOT_ANALYSIS_UNAVAILABLE', '无法启动受限分析，请检查 Claude 或 Codex 的版本和登录状态。', 409);

// Use the bundled CLI delegate just as provider login detection does. Never forward ACP
// adapter arguments, profile options, a shell command, or instructions in the process argv.
export function restrictedArguments(agent: AgentLaunchSnapshot): string[] {
  const entry = agent.launch.arguments[0];
  if (agent.providerOwner.pluginId !== 'providers-acp' || agent.launch.executable !== process.execPath ||
      !entry || !isAbsolute(entry)) throw unavailable();
  if (agent.profile.providerId === 'claude') return [entry, '--cli', '--print', '--output-format', 'text',
    '--restricted', '--safe-mode', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config',
    '--settings', '{"disableAllHooks":true}', '--no-session-persistence', '--disable-slash-commands'];
  if (agent.profile.providerId !== 'codex') throw unavailable();
  // No user config (including MCP), project, plugins, shell, external actions or agent delegation.
  // An older CLI must reject unsupported flags rather than silently fall back to normal execution.
  const disabled = ['plugins', 'hooks', 'shell_tool', 'unified_exec', 'view_image', 'image_generation',
    'apps', 'browser_use', 'in_app_browser', 'computer_use', 'multi_agent', 'memories', 'code_mode'];
  return [entry, 'cli', 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    ...disabled.flatMap(key => ['--disable', key]), '-'];
}

async function absent(path: string) {
  try { await stat(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export async function collectAnalysis(handle: ManagedProcess, text: string, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let answer = '';
  let reject!: () => void;
  const cancelled = new Promise<never>((_, fail) => { reject = () => fail(unavailable()); });
  try {
    signal.addEventListener('abort', reject, { once: true });
    handle.stdout.setEncoding('utf8').on('data', (part: string) => {
      if (answer.length + part.length > 32_768) reject();
      else answer += part;
    });
    timer = setTimeout(reject, 90_000);
    const done = Promise.all([handle.exited, finished(handle.stdout), finished(handle.stdin)]);
    handle.stdin.end(text);
    if (signal.aborted) reject();
    await Promise.race([done, cancelled]);
    if (handle.exitCode !== 0 || !answer.trim()) throw unavailable();
    return answer.trim();
  } finally {
    signal.removeEventListener('abort', reject);
    clearTimeout(timer);
    if (!(await handle.stop()).confirmed) throw unavailable();
  }
}

export async function analyzeBotData(input: Parameters<NonNullable<AcpRuntime['analyzeBotData']>>[0], deps: {
  context: ServerPluginContext; profiles: AgentProfilesService; runner: LocalRunner; workspaces: WorkspaceService;
  currentLaunchEnvironment(): LaunchEnvironmentService; currentLaunchOverrides(): LaunchEnvironmentOverrides | undefined;
  check(): void;
}) {
  const { profileId, workspaceId, providerId, signal } = input;
  const { profiles, context, runner, workspaces } = deps;
  const profile = profiles.snapshot(profileId);
  if (!['claude', 'codex'].includes(providerId) || profile.providerId !== providerId || signal.aborted ||
      !input.text || input.text.length > 48_000) throw unavailable();
  // Pre-Home Bots keep their original registered workspace. Neither kind of
  // workspace is used as the working directory for a background analysis.
  workspaces.requireWorkspace(workspaceId);
  if (providerId === 'codex' && !(await absent('/etc/codex/config.toml') && await absent('/etc/codex/managed_config.toml'))) throw unavailable();
  const agent = await profiles.prepareLaunch(profile);
  const args = restrictedArguments(agent);
  const host = pickEnvironment(await resolveLoginShellEnvironment(), HOST_LAUNCH_ENVIRONMENT_NAMES);
  const cwd = await mkdtemp(join(tmpdir(), 'aork-analysis-'));
  try {
    deps.check();
    signal.throwIfAborted();
    context.transactions.run(tx => {
      profiles.validateLaunch(agent, tx);
      workspaces.requireWorkspace(workspaceId, tx);
    });
    const launcher = deps.currentLaunchEnvironment();
    const grant = launcher.bind(agent, { runId: randomUUID(), generation: 1, hostEpoch: context.owner.hostEpoch });
    const spawned: { handle?: ManagedProcess } = {};
    launcher.consume(grant, (environment, overrides) => {
      spawned.handle = runner.spawn(context.owner, { executable: agent.launch.executable, arguments: args, cwd,
        environment: mergeLaunchOverrides({ ...host, ...environment }, overrides ?? {}) });
    }, () => deps.currentLaunchOverrides()?.resolveOverrides({ workspaceId, providerId, profileId, authentication: profile.authentication }) ?? {});
    if (!spawned.handle) throw unavailable();
    return await collectAnalysis(spawned.handle, input.text, signal);
  } finally {
    await rmdir(cwd).catch(() => undefined);
  }
}
