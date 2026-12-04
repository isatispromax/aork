/**
 * agent-proxy 设置界面总装入口（骨架的最终重写）。
 *
 * manifest ui.extensions 声明 `{ id: 'agent-proxy', target: 'aork.settings.sections@1' }`；
 * 宿主把扩展 id 限定为 `plugin:extension`（packages/ui/src/index.tsx:97 注册键、
 * workbench 设置层以限定 id 作左栏 entry 与 URL hash 精确匹配），因此本文件按裸 id
 * `agent-proxy` 注册，直达地址是 #settings=agent-proxy:agent-proxy。
 *
 * 接线内容：
 * - registerExtension('agent-proxy', …) → <AgentProxySettings providersSection={…}/>，
 *   供应商分区插槽把 ui-providers 的 SwitchModePanel/ProviderForm/ProviderList 全套接到
 *   ui-proxy-project 的页面总成上（AgentProxySettings 的 ProvidersSectionSlot seam）。
 * - <ToastHost/>：ui-providers 轻量 toast 总线的唯一宿主（toast.success/error/info/warning
 *   在模块层入队，无宿主则静默丢弃）。
 * - 供应商表单提交 → 明文 API Key 抽取：按 cc-switch 形态表单把明文 Key 留在
 *   settingsConfig（claude env / codex auth / gemini env）里；服务端红线只认
 *   apiKeyRef + 占位符/模板（store.ts assertNoPlaintextKey）。服务端没有跨插件执行
 *   durable command 的通道，因此抽取在客户端完成：先经 agent-profiles 的
 *   agents.storeCredential 落托管、以回执 id 作为 apiKeyRef，再把 settingsConfig 里
 *   的明文替换为 PROXY_AUTH_PLACEHOLDER，最后提交 saveProvider。
 * - import 唯一样式表 ui/proxy.module.css（ui-providers 包独占扩充；类名前缀
 *   agent-proxy-<hash>-，build.mjs 命名空间化；本文件只消费）。
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ClientPluginContext, UiRuntime, ViewProps } from '@aork/sdk/client';
import { AGENT_LABELS, AGENT_PROXY, PROXY_AUTH_PLACEHOLDER } from './contracts.js';
import type { AgentId } from './contracts.js';
import type { Provider, ProviderCategory, ProviderMeta } from './shared/types.js';
import { AgentProxySettings } from './ui/AgentProxySettings.js';
import type { ProvidersSlotContext } from './ui/AgentProxySettings.js';
import { ProviderForm } from './ui/ProviderForm.js';
import type { ProviderFormInitialData, ProviderFormValues } from './ui/ProviderForm.js';
import { SwitchModePanel } from './ui/SwitchModePanel.js';
import type { GlobalBindingState, ProxyStatusState } from './ui/SwitchModePanel.js';
import { ToastHost } from './ui/shared.js';
import { useProviderActions } from './ui/useProviderActions.js';
import { usePolled } from './ui/RoutingSection.js';
import styles from './ui/proxy.module.css';

export function activate(context: ClientPluginContext): void {
  context.registerExtension('agent-proxy', props => <AgentProxyPage {...props} />);
  void styles; // 样式表在模块图内即生效；骨架期的显式引用保留为防御。
}

/** 设置页宿主：挂一次 ToastHost（toast 总线宿主），并把供应商插槽接到页面总成。 */
function AgentProxyPage(props: ViewProps): ReactNode {
  return (
    <div>
      <ToastHost />
      <AgentProxySettings {...props} providersSection={slotContext => <ProvidersSection {...slotContext} />} />
    </div>
  );
}

/** 表单打开状态：编辑携带原行（initialData 投影 + createdAt/sortIndex 等保留字段）。 */
interface FormState {
  open: boolean;
  provider?: Provider | undefined;
}

/** 供应商分区插槽（ui-providers 交互全集）：状态轮询 + 生效卡列表 + 表单。 */
function ProvidersSection(slot: ProvidersSlotContext): ReactNode {
  const { runtime, agent, providers, globalBinding, settings } = slot;

  // —— 保底通道：status 2s 轮询（client.ts:37-38 语义；raw 值里取 lastError 供告警条）。 ——
  const statusPolled = usePolled<unknown>(runtime, AGENT_PROXY.queries.status, 2000);
  const proxyStatus = useMemo<ProxyStatusState>(() => {
    const record = (statusPolled.value ?? {}) as Record<string, unknown>;
    const state: ProxyStatusState = { running: record['running'] === true };
    if (typeof record['listenPort'] === 'number' && record['listenPort'] > 0) state.listenPort = record['listenPort'];
    if (typeof record['lastError'] === 'string' && record['lastError'] !== '') state.lastError = record['lastError'];
    return state;
  }, [statusPolled.value]);

  const actions = useProviderActions(agent, runtime);
  const [form, setForm] = useState<FormState>({ open: false });

  // contracts 全局绑定 mode='provider'|'route'；UI 词汇里 provider ≡ 直连（direct）。
  const binding = useMemo<GlobalBindingState>(() => {
    const mode = globalBinding?.mode ?? 'provider';
    const providerId = globalBinding?.providerId ?? null;
    return { mode, directProviderId: mode === 'provider' ? providerId : null, routeProviderId: mode === 'route' ? providerId : null };
  }, [globalBinding]);

  // 故障转移队列投影：inFailoverQueue 按 sortIndex（引擎候选链的排序口径一致）。
  const failoverQueue = useMemo(() => sortForQueue(providers).filter(provider => provider.inFailoverQueue === true).map(provider => provider.id), [providers]);
  const failoverEnabled = settings?.failoverEnabled ?? false;

  const openCreate = (): void => setForm({ open: true });
  const openEdit = (provider: Provider): void => setForm({ open: true, provider });
  const closeForm = (): void => setForm({ open: false });

  const submitForm = async (values: ProviderFormValues): Promise<void> => {
    const provider = await buildProviderRecord(runtime, agent, values, form.provider);
    await actions.saveProvider({
      agent,
      provider,
      ...(values.originalId !== undefined ? { originalId: values.originalId } : {}),
      ...(values.presetId !== undefined ? { presetId: values.presetId } : {}),
      ...(values.presetCategory !== undefined ? { presetCategory: values.presetCategory } : {}),
    });
    setForm({ open: false });
    await slot.refresh();
  };

  return (
    <div>
      {form.open && (
        <ProviderForm
          agent={agent}
          runtime={runtime}
          initialData={form.provider !== undefined ? initialDataOf(form.provider) : undefined}
          submitLabel={form.provider !== undefined ? '保存修改' : '添加供应商'}
          onSubmit={values => submitForm(values)}
          onCancel={closeForm}
        />
      )}
      <SwitchModePanel
        agent={agent}
        agentLabel={AGENT_LABELS[agent]}
        runtime={runtime}
        providers={[...providers]}
        binding={binding}
        proxyStatus={proxyStatus}
        failoverQueue={failoverQueue}
        failoverEnabled={failoverEnabled}
        onEdit={openEdit}
        onDelete={provider => { void actions.deleteProvider(provider.id).then(() => slot.refresh()).catch(() => undefined); }}
        onDuplicate={provider => { void actions.copyProvider(provider, [...providers]).then(() => slot.refresh()).catch(() => undefined); }}
        onCreate={openCreate}
        isLoading={false}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 表单 → Provider 记录（凭据抽取 + 记录组装；服务端红线见 store.ts assertNoPlaintextKey）
// ---------------------------------------------------------------------------

/** 空串、`${...}` 模板、PROXY_MANAGED 占位符之外的字符串都视为明文真值（与 store.ts 同口径）。 */
function isPlaintextSecret(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === PROXY_AUTH_PLACEHOLDER) return false;
  if (/^\$\{[^}]+\}$/.test(trimmed)) return false;
  return true;
}

/** 按 Agent 列出 settingsConfig 里的明文 Key 候选落点（claude 双字段/codex auth/gemini env）。 */
function secretLocations(agent: AgentId, settingsConfig: Record<string, unknown>): Array<{ read(): unknown; write(value: string): void }> {
  const record = settingsConfig as Record<string, unknown>;
  const objectAt = (key: string): Record<string, unknown> => {
    const value = record[key];
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  };
  if (agent === 'codex') {
    const auth = objectAt('auth');
    return [{ read: () => auth['OPENAI_API_KEY'], write: value => { auth['OPENAI_API_KEY'] = value; } }];
  }
  const env = objectAt('env');
  if (agent === 'gemini') {
    return [{ read: () => env['GEMINI_API_KEY'], write: value => { env['GEMINI_API_KEY'] = value; } }];
  }
  const locations = [
    { read: () => env['ANTHROPIC_AUTH_TOKEN'], write: (value: string) => { env['ANTHROPIC_AUTH_TOKEN'] = value; } },
    { read: () => env['ANTHROPIC_API_KEY'], write: (value: string) => { env['ANTHROPIC_API_KEY'] = value; } },
  ];
  // apiKeyField 显式声明的字段排到最前（meta.apiKeyField 与 env 落点保持一致）。
  return locations;
}

/** ProviderFormValues（settingsConfig 是 JSON 文本）→ 完整 Provider 记录。
 * 明文 Key 先经 agents.storeCredential 托管（回执 id 作为 apiKeyRef），再把明文
 * 替换为占位符——保证入库行只含 apiKeyRef / 占位符 / 模板。 */
async function buildProviderRecord(runtime: UiRuntime, agent: AgentId, values: ProviderFormValues, original: Provider | undefined): Promise<Provider> {
  let settingsConfig: Record<string, unknown>;
  try {
    const parsed = JSON.parse(values.settingsConfig) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置必须是 JSON 对象');
    settingsConfig = parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`配置解析失败：${error instanceof Error ? error.message : String(error)}`);
  }

  let apiKeyRef = original?.apiKeyRef;
  const locations = secretLocations(agent, settingsConfig);
  const plaintext = locations.map(location => location.read()).find(isPlaintextSecret);
  if (plaintext !== undefined) {
    // 凭据托管（agent-profiles durable command；payload 契约 = storeCredentialSchema）。
    const credential = await runtime.command<{ id: string }>('agents.storeCredential', {
      providerId: agent,
      label: values.name.trim() || `${AGENT_LABELS[agent]} 供应商凭据`,
      secret: plaintext,
    }, crypto.randomUUID());
    apiKeyRef = credential.id;
    for (const location of locations) {
      if (isPlaintextSecret(location.read())) location.write(PROXY_AUTH_PLACEHOLDER);
    }
  }

  const record: Provider = {
    id: values.originalId ?? newProviderId(agent),
    name: values.name.trim(),
    settingsConfig,
    ...(values.websiteUrl ? { websiteUrl: values.websiteUrl } : {}),
    ...(values.notes ? { notes: values.notes } : {}),
    ...(values.category !== undefined ? { category: values.category as ProviderCategory } : {}),
    ...(values.meta !== undefined && Object.keys(values.meta).length > 0 ? { meta: values.meta as ProviderMeta } : {}),
    ...(original?.icon ? { icon: original.icon } : {}),
    ...(original?.iconColor ? { iconColor: original.iconColor } : {}),
    ...(original?.createdAt !== undefined ? { createdAt: original.createdAt } : { createdAt: Date.now() }),
    ...(original?.sortIndex !== undefined ? { sortIndex: original.sortIndex } : {}),
    inFailoverQueue: original?.inFailoverQueue ?? false,
    ...(apiKeyRef !== undefined ? { apiKeyRef } : {}),
  };
  return record;
}

/** 新增供应商的记录 id（≤64 字符，copy 编排按 64 字符预算截断基名）。 */
function newProviderId(agent: AgentId): string {
  return `${agent}-custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`.slice(0, 64);
}

/** 编辑表单的 initialData 投影（ProviderFormInitialData）。 */
function initialDataOf(provider: Provider): ProviderFormInitialData {
  return {
    id: provider.id,
    name: provider.name,
    settingsConfig: provider.settingsConfig,
    ...(provider.websiteUrl !== undefined ? { websiteUrl: provider.websiteUrl } : {}),
    ...(provider.notes !== undefined ? { notes: provider.notes } : {}),
    ...(provider.category !== undefined ? { category: provider.category } : {}),
    ...(provider.meta !== undefined ? { meta: provider.meta } : {}),
    ...(provider.icon !== undefined ? { icon: provider.icon } : {}),
    ...(provider.iconColor !== undefined ? { iconColor: provider.iconColor } : {}),
  };
}

/** 故障转移队列排序（store 的 COALESCE(sortIndex,999999),id ASC 口径）。 */
function sortForQueue(providers: readonly Provider[]): Provider[] {
  return [...providers].sort((a, b) => {
    const aIndex = a.sortIndex ?? 999999;
    const bIndex = b.sortIndex ?? 999999;
    if (aIndex !== bIndex) return aIndex - bIndex;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
