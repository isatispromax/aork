import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AGENT_PROVIDER_REGISTRY, CC_SWITCH_TOOL_IDS } from '@aork/contracts/agent';
import { AorkError } from '@aork/sdk';
import type { ServerPluginContext } from '@aork/sdk/server';
import { z } from 'zod';
import { findInstalledCcSwitchDirectory, readInstalledCcSwitchConfiguration } from './installed-config.js';
import { ALL_APPS, CC_SWITCH_APPS, ccSwitchVisibleApps, createNativeCcSwitch } from './native.js';
import { CC_SWITCH_RENDERER_MAX_BYTES } from './paths.js';
import { installPiAdapter } from './pi-adapter.js';
import { registerCcSwitchProviders, withCcSwitchProgramMaintenance } from './providers.js';
import { syncInstalledCcSwitch } from './sync-installed.js';

const app = z.enum(CC_SWITCH_APPS);
const desktopStatus = z.strictObject({ app: z.enum(['workbuddy', 'zcode']) });
const configStatus = z.strictObject({ app: z.union([app, desktopStatus.shape.app]) });
const cli = z.enum(CC_SWITCH_TOOL_IDS);
const lifecycleTools = z.array(cli).min(1).max(CC_SWITCH_TOOL_IDS.length);
const rpc = z.strictObject({ command: z.string().max(80), args: z.record(z.string(), z.json()) });
// appOrder uses application IDs, including grokbuild and a single qoder row for both editions.
const settingsInput = z.looseObject({
  appOrder: z.array(z.enum(ALL_APPS)).max(ALL_APPS.length).refine(ids => new Set(ids).size === ids.length).optional(),
  qoderEdition: z.enum(['global', 'cn']).optional(),
});
const settingsFields = [
  'appOrder', 'qoderEdition',
  'language', 'enableLocalProxy', 'enableStackMode', 'enableFailoverToggle', 'proxyConfirmed', 'failoverConfirmed',
  'firstRunNoticeConfirmed', 'onboardingTourSeen', 'newLayoutNoticeConfirmed', 'whatsNewSeenVersion',
  'commonConfigConfirmed', 'showProviderSearch', 'preserveCodexOfficialAuthOnSwitch', 'codexQuotaProtection',
  'codexProxyWithoutOfficialLogin', 'codexStackClassicTools', 'checkToolUpdatesOnStartup',
];
const optionalStackFields = ['codexStackSubagentModel', 'codexStackSubagentReasoningEffort', 'codexStackAutoReviewModel'];
const configurationWrites = new Set([
  'save_settings', 'add_provider', 'update_provider', 'delete_provider', 'switch_provider',
  'import_default_config', 'update_providers_sort_order', 'exit_proxy_apps_in_mode', 'start_proxy_server',
  'stop_proxy_server', 'stop_proxy_with_restore', 'set_proxy_takeover_for_app', 'set_proxy_route',
  'set_proxy_stack_member', 'update_global_proxy_config', 'set_proxy_client_host', 'update_proxy_config_for_app',
  'set_auto_failover_enabled', 'add_to_failover_queue', 'remove_from_failover_queue', 'set_global_proxy_url',
  'run_tool_lifecycle_action',
]);

// Match the CC Switch renderer/backend pair pinned in paths.ts. Only the settings and
// application management features use this bridge. Native files, windows and process APIs stay local.
const permitted = new Set([
  'get_init_error', 'get_settings', 'save_settings', 'get_models_dev_sync_config', 'get_migration_result',
  'fetch_models_dev', 'get_model_pricing', 'save_models_dev_sync_config', 'update_model_pricing_batch', 'record_models_dev_sync_result',
  'plugin:updater|check',
  'get_skills_migration_result', 'tray_app_page_seen', 'get_auto_update_status', 'peek_pending_deeplink',
  'take_tray_navigation', 'get_config_status', 'get_config_dir', 'is_desktop_app_installed', 'check_env_conflicts',
  'get_claude_desktop_status', 'get_agy_desktop_status', 'get_usage_summary', 'auth_get_status',
  'list_tool_installations', 'probe_tool_installations', 'get_tool_versions', 'prepare_tool_uninstall',
  'run_tool_lifecycle_action', 'get_providers', 'get_current_provider', 'get_unreadable_providers',
  'get_provider_editor_view', 'add_provider', 'update_provider', 'delete_provider', 'switch_provider',
  'import_default_config', 'update_providers_sort_order', 'get_custom_icons', 'fetch_models_for_config',
  'update_tray_menu', 'get_proxy_status', 'get_proxy_takeover_status', 'get_app_mode', 'get_proxy_stack',
  'take_startup_attach_failures', 'exit_proxy_apps_in_mode', 'start_proxy_server', 'stop_proxy_server',
  'stop_proxy_with_restore', 'set_proxy_takeover_for_app', 'set_proxy_route', 'set_proxy_stack_member',
  'get_global_proxy_config', 'update_global_proxy_config', 'get_proxy_client_host', 'set_proxy_client_host',
  'get_proxy_config_for_app', 'update_proxy_config_for_app', 'get_auto_failover_enabled', 'set_auto_failover_enabled',
  'get_failover_queue', 'add_to_failover_queue', 'remove_from_failover_queue', 'get_provider_health',
  'get_global_proxy_url', 'set_global_proxy_url', 'test_proxy_url',
]);

const toolQueries = new Set(['get_tool_versions', 'list_tool_installations', 'probe_tool_installations']);
const globalProxy = z.object({
  listenAddress: z.literal('127.0.0.1'), listenPort: z.number().int().min(0).max(65535),
  proxyEnabled: z.boolean(), enableLogging: z.boolean(),
});
const uninstallPlan = z.looseObject({ real_path: z.string() });
const uninstallCandidates = z.array(z.object({ plan: uninstallPlan.nullish() }));
const installedPrograms = z.array(z.object({ tool: cli, installs: z.array(z.object({ path: z.string() })) }));

function parsedRpc(payload: unknown) {
  const parsed = rpc.safeParse(payload);
  if (!parsed.success || !permitted.has(parsed.data.command)) throw new Error('此操作未接入 Aork 的 CC Switch 插件。');
  const { command, args } = parsed.data;
  // Only these two read-only probes may target WorkBuddy and ZCode.
  if (command === 'get_config_status' || command === 'is_desktop_app_installed') {
    const schema = command === 'get_config_status' ? configStatus : desktopStatus;
    if (!schema.safeParse(args).success) throw new Error('CC Switch 不支持查询此应用的状态。');
    return parsed.data;
  }
  if (toolQueries.has(command)) {
    args.tools = (Array.isArray(args.tools) ? args.tools : CC_SWITCH_TOOL_IDS).filter(tool => cli.safeParse(tool).success);
    delete args.wslShellByTool;
  }
  if (args.app !== undefined && !app.safeParse(args.app).success
    || args.appType !== undefined && !app.safeParse(args.appType).success) throw new Error('此 Agent 未接入 Aork 的 CC Switch 插件。');
  if (command === 'update_global_proxy_config') args.config = globalProxy.parse(args.config);
  if (command === 'update_proxy_config_for_app') {
    const config = z.looseObject({ appType: app }).safeParse(args.config);
    if (!config.success) throw new Error('此 Agent 未接入 Aork 的 CC Switch 插件。');
  }
  if (command === 'set_proxy_client_host' && args.host !== '' && args.host !== '127.0.0.1') {
    throw new Error('CC Switch 代理使用执行主机的回环地址。');
  }
  if (command === 'prepare_tool_uninstall') {
    if (!cli.safeParse(args.tool).success) throw new Error('Aork 暂不支持在 CC Switch 中管理此程序。');
    delete args.wslShellByTool;
  }
  return parsed.data;
}

export function activate(context: ServerPluginContext): void {
  const nativeHome = join(context.directories.pluginState, 'native-home');
  const native = createNativeCcSwitch(nativeHome);
  const ensureRunning = (options?: { verify?: boolean }) => {
    context.requireCapability('process.spawn');
    return native.ensureRunning(options);
  };
  let maintenance = 0;
  let installingPiAdapter = false;
  let removeProviders: (() => void) | undefined;
  function registerProviders() {
    if (!removeProviders && native.isAvailable() && context.owner.serviceOwners[AGENT_PROVIDER_REGISTRY]) {
      removeProviders = registerCcSwitchProviders(context, {
        nativeHome, isAvailable: native.isAvailable, ensureRunning,
        async installPiAdapter(signal) {
          context.requireCapability('process.spawn');
          if (installingPiAdapter) throw new AorkError('AGENT_PROGRAM_MAINTENANCE', 'Pi 适配器正在安装，请稍后重试。', 409);
          installingPiAdapter = true;
          maintenance++;
          try {
            await withCcSwitchProgramMaintenance(context, nativeHome, ['pi'], () => installPiAdapter(nativeHome, signal));
          } finally {
            maintenance--;
            installingPiAdapter = false;
          }
        },
      });
    }
  }
  registerProviders();
  context.effect(() => () => {
    removeProviders?.();
    return native.dispose();
  });

  let settingsWrite: Promise<unknown> = Promise.resolve();
  let nativeConfigurationWrites = 0;
  let readingInstalledConfig = false;
  context.lifecycleGuard({
    acquireChange(affected) {
      return { state: affected.includes(context.pluginId) && maintenance > 0 ? 'busy' : 'idle', release: () => undefined };
    },
  });

  context.query('cc-switch.status', {
    access: 'authenticated',
    async execute() {
      const state = native.status();
      const installedConfigAvailable = state.state !== 'unconfigured'
        && Boolean(await findInstalledCcSwitchDirectory().catch(() => undefined));
      return { ...state, installedConfigAvailable };
    },
  });
  context.resource('cc-switch.renderer', {
    maxBytes: CC_SWITCH_RENDERER_MAX_BYTES,
    async read() {
      const path = native.rendererPath();
      if (!path) throw new AorkError('CC_SWITCH_DEPENDENCY_MISSING', '执行主机尚未准备 CC Switch。', 404);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > CC_SWITCH_RENDERER_MAX_BYTES) throw new Error('CC Switch 界面文件无效。');
        const bytes = Buffer.alloc(stat.size);
        const read = await handle.read(bytes, 0, bytes.length, 0);
        if (read.bytesRead !== bytes.length) throw new Error('CC Switch 界面文件读取不完整。');
        return { bytes, mediaType: 'application/octet-stream' };
      } finally { await handle.close(); }
    },
  });
  context.snapshot('cc-switch.events', {
    maxBytes: 2 * 1024 * 1024,
    read(parameters) {
      const after = Number(parameters.after ?? 0);
      return native.events(Number.isSafeInteger(after) && after >= 0 ? after : 0);
    },
  });
  context.command('cc-switch.start', {
    access: 'authenticated',
    async execute() {
      await ensureRunning({ verify: true });
      registerProviders();
      return { ok: true };
    },
  });
  context.command('cc-switch.readInstalledConfig', {
    access: 'authenticated',
    async execute(payload) {
      z.strictObject({}).parse(payload);
      context.requireCapability('process.spawn');
      if (readingInstalledConfig || nativeConfigurationWrites) {
        throw new AorkError('CC_SWITCH_CONFIGURATION_BUSY', 'CC Switch 正在修改配置或管理程序，请稍后重试。', 409);
      }
      readingInstalledConfig = true;
      maintenance++;
      try {
        const installed = await readInstalledCcSwitchConfiguration();
        if (!installed) throw new AorkError('CC_SWITCH_INSTALLED_CONFIG_MISSING', '执行主机没有找到普通安装版的 CC Switch 配置。', 404);
        const relay = await ensureRunning({ verify: true });
        const result = await withCcSwitchProgramMaintenance(context, nativeHome, CC_SWITCH_APPS,
          () => syncInstalledCcSwitch(installed, relay));
        registerProviders();
        return result;
      } finally {
        maintenance--;
        readingInstalledConfig = false;
      }
    },
  });
  context.command('cc-switch.invoke', {
    access: 'authenticated',
    async execute(payload) {
      let writingConfiguration = false;
      try {
        const { command, args } = parsedRpc(payload);
        // This distribution updates the pinned CC Switch dependency through Aork, not Tauri's app installer.
        if (command === 'plugin:updater|check') return { ok: true, value: null };
        if (configurationWrites.has(command)) {
          if (readingInstalledConfig) throw new Error('正在读取普通安装的配置，请稍后重试。');
          nativeConfigurationWrites++;
          writingConfiguration = true;
        }
        const relay = await ensureRunning();
        let value: unknown;
        if (command === 'save_settings') {
          const settings = settingsInput.safeParse(args.settings);
          if (!settings.success) throw new Error('CC Switch 的应用排序或 Qoder 版本无效。');
          const submitted = settings.data;
          const patch = Object.fromEntries([...settingsFields, ...optionalStackFields].filter(field => Object.hasOwn(submitted, field)).map(field => [field, submitted[field]]));
          const write = settingsWrite.then(async () => {
            const current = await relay.invoke('get_settings') as Record<string, unknown>;
            for (const field of optionalStackFields) delete current[field];
            return relay.invoke(command, { settings: { ...current, ...patch, visibleApps: ccSwitchVisibleApps() } });
          });
          settingsWrite = write.catch(() => undefined);
          value = await write;
        } else if (command === 'run_tool_lifecycle_action') {
          const parsed = lifecycleTools.safeParse(args.tools);
          if (!parsed.success) throw new Error('Aork 暂不支持在 CC Switch 中管理所选程序。');
          const tools = parsed.data;
          const action = z.enum(['install', 'update', 'uninstall']).parse(args.action);
          maintenance++;
          try {
            if (action === 'uninstall') {
              if (tools.length !== 1) throw new Error('每次只能卸载一处 Agent 安装。');
              const tool = tools[0]!;
              const candidates = uninstallCandidates.parse(await relay.invoke('prepare_tool_uninstall', { tool }));
              const selected = candidates.find(candidate => candidate.plan && isDeepStrictEqual(candidate.plan, args.uninstallPlan))?.plan;
              if (!selected) throw new Error('卸载计划已变更，请重新确认。');
              value = await withCcSwitchProgramMaintenance(context, nativeHome, tools,
                () => native.runProgramOperation(relay, { tools, action, uninstallPlan: selected }), { [tool]: [selected.real_path] });
            } else {
              const install = () => native.runProgramOperation(relay, { tools, action });
              if (action === 'install') value = await withCcSwitchProgramMaintenance(context, nativeHome, tools, install);
              else {
                const rows = installedPrograms.parse(await relay.invoke('list_tool_installations', { tools }));
                const paths = Object.fromEntries(rows.map(row => [row.tool, row.installs.map(program => program.path)]));
                value = await withCcSwitchProgramMaintenance(context, nativeHome, tools, install, paths);
              }
            }
          } finally { maintenance--; }
        } else if (command === 'get_auto_update_status') {
          const status = await relay.invoke(command, args) as { routingInUse?: boolean } | null;
          value = { supported: false, enabled: false, downloading: false, ready: null, routingInUse: status?.routingInUse === true };
        } else if (command === 'fetch_models_dev') {
          value = await relay.invoke(command, {});
        } else {
          value = await relay.invoke(command, args);
        }
        return { ok: true, value: value ?? null };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'CC Switch 操作失败。' };
      } finally {
        if (writingConfiguration) nativeConfigurationWrites--;
      }
    },
  });
}
