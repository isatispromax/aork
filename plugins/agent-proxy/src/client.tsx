/**
 * agent-proxy 设置界面总装入口（骨架的最终重写）。
 *
 * 作为「Aork 连接与代理」设置页面挂载。连接视图的扩展 ID 是 agent-proxy:agent-proxy。
 *
 * 接线内容：
 * - registerExtension('agent-proxy', …) → <AgentProxySettings providersSection={…}/>，
 *   供应商分区插槽把 ui-providers 的 ProviderList/ProviderForm 接到页面总成
 *   （AgentProxySettings 的 ProvidersSectionSlot seam）；页面骨架（左栏 Agent 导航 →
 *   Agent 页：页头→模式行→通知槽→列表）与卡片动作编排都在页面层，本文件只接
 *   「列表 + 新增/编辑表单 + 删除确认」。分区只在 Agent 页挂载：切到左栏的全局页
 *   （本地路由 / 出站代理 / 请求日志）时卸载，开着的编辑页随之关闭——换页前页面层
 *   已先过 registerEditorCloser 的未保存确认。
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
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ClientPluginContext, UiRuntime, ViewProps } from '@aork/sdk/client';
import type { CommandReceipt } from '@aork/sdk/durable';
import { AGENT_LABELS, PROXY_AUTH_PLACEHOLDER } from './contracts.js';
import type { AgentId, GlobalBinding } from './contracts.js';
import type { Provider, ProviderCategory, ProviderMeta } from './shared/types.js';
import { AgentProxySettings } from './ui/AgentProxySettings.js';
import type { ProvidersSlotContext } from './ui/AgentProxySettings.js';
import { ProviderForm } from './ui/ProviderForm.js';
import type { ProviderFormInitialData, ProviderFormValues } from './ui/ProviderForm.js';
import { ProviderList } from './ui/ProviderList.js';
import { ConfirmDialog, EditorFullScreenPanel, Notice, PROXY_UI_TEXT, Spinner, ToastHost, UnsavedLeaveHost, confirmUnsavedLeave, joinClasses, toast } from './ui/shared.js';
import { extractErrorMessage, useProviderActions } from './ui/useProviderActions.js';
import styles from './ui/proxy.module.css';

/** 表单 form 元素 id：底栏主按钮经 form 属性跨树提交（cc Add/EditProviderDialog 同款）。 */
const PROVIDER_FORM_ID = 'agent-proxy-provider-form';

export function activate(context: ClientPluginContext): void {
  context.registerExtension('agent-proxy', props => <AgentProxyPage {...props} />);
  void styles; // 样式表在模块图内即生效；骨架期的显式引用保留为防御。
}

/** 设置页宿主：挂一次 ToastHost（toast 总线宿主）与 UnsavedLeaveHost（未保存离开确认框），
 * 并把供应商插槽接到页面总成。 */
function AgentProxyPage(props: ViewProps): ReactNode {
  return (
    <div>
      <ToastHost />
      <UnsavedLeaveHost />
      <AgentProxySettings {...props} providersSection={slotContext => <ProvidersSection {...slotContext} />} />
    </div>
  );
}

/** 表单打开状态：编辑携带原行（initialData 投影 + createdAt/sortIndex 等保留字段）；
 * 新增携带打开时正在看的模式格（mode-view-add-form-link：聚合落地前透传不分支）。
 * session：编辑会话令牌（cc formSessionToken 等价），迟到的保存完成按令牌作废；
 * agent：打开时的页签——提交只用它，不读当前页签。 */
interface FormState {
  open: boolean;
  agent: AgentId;
  session: number;
  provider?: Provider | undefined;
  modeView?: 'direct' | 'route' | undefined;
}

/** 编辑正在生效的供应商（绑定或路由队列指向它）：表单上方显示中性通知条（cc isCurrent）。 */
function isActiveProvider(provider: Provider, binding: GlobalBinding | undefined): boolean {
  const mode = binding?.mode === 'route' ? 'route' : 'direct';
  const activeId = mode === 'direct'
    ? binding?.directProviderId ?? binding?.providerId
    : binding?.routeProviderId ?? binding?.providerId;
  return activeId === provider.id || provider.inFailoverQueue === true;
}

/** 供应商分区插槽（ui-providers 交互全集）：生效卡列表 + 新增/编辑页 + 删除确认。
 * 状态轮询、模式行、通知槽与卡片动作编排都在页面层（AgentProxySettings），
 * 本组件经 ProvidersSlotContext 接收编排产物（switchMode/searchOpen/loading/view）。
 * 编辑页只盖住页面层交下来的右栏内容区（slot.contentArea），左栏留着（cc FullScreenPanel
 * 只盖 <main id="content-area"> 的等价）。 */
function ProvidersSection(slot: ProvidersSlotContext): ReactNode {
  const { runtime, agent, providers, view } = slot;

  const actions = useProviderActions(agent, runtime);
  const [form, setForm] = useState<FormState>({ open: false, agent, session: 0 });
  // 待删除的供应商（卡片菜单「删除」先进确认框，确认后才调 deleteProvider）。
  const [pendingDelete, setPendingDelete] = useState<Provider | undefined>(undefined);
  // 提交中（含确认框里的提交）：底栏主按钮禁用 + 旋转图标；期间点其它卡的「编辑」不换对象。
  const [submitBusy, setSubmitBusy] = useState(false);
  // 新增的选预设步：正文去内边距、选择器撑满；未保存登记暂停（cc pick 步同语义）。
  const [presetStep, setPresetStep] = useState<'pick' | 'form'>('pick');
  // 第 2 步的返回信号（顶栏返回 / ESC 先回第 1 步，cc AddProviderDialog handlePanelClose；
  // 自增计数让同一次打开里可以反复来回）。
  const [backToPickSignal, setBackToPickSignal] = useState(0);
  // 编辑会话令牌（模块级递增）：迟到的保存完成只在本会话仍是当前会话时才关闭编辑页。
  const sessionRef = useRef(0);

  const openCreate = useCallback((): void => {
    const session = ++sessionRef.current;
    setPresetStep('pick');
    // 返回信号清零：表单按会话重挂，上一次打开残留的信号不得把新表单推回第 1 步
    setBackToPickSignal(0);
    setForm({ open: true, agent, session, modeView: view });
  }, [agent, view]);
  const openEdit = useCallback((provider: Provider): void => {
    // 提交中点其它卡的「编辑」不换编辑对象（cc EditProviderDialog 会话令牌语义）
    if (submitBusy) return;
    const session = ++sessionRef.current;
    setPresetStep('form');
    setBackToPickSignal(0);
    setForm({ open: true, agent, session, provider });
  }, [agent, submitBusy]);
  const closeForm = useCallback((): void => setForm(current => (current.open ? { open: false, agent: current.agent, session: current.session } : current)), []);
  /** 带未保存确认的关闭（返回钮 / ESC / 取消键 / 页面层切页签导航共用同一入口）。 */
  const requestCloseForm = useCallback((): void => {
    // confirmUnsavedLeave 只在有改动时接管（弹确认框）；没改动返回 false，要自己关
    if (confirmUnsavedLeave(closeForm)) return;
    closeForm();
  }, [closeForm]);
  /** 新增第 2 步的顶栏返回 / ESC：先回第 1 步不关面板（cc AddProviderDialog
   * handlePanelClose：form 步 backLabel=backToPick、关闭键 setStep('pick')），
   * 已选预设与已填内容都保留；第 1 步才真正走关闭确认。 */
  const requestBackToPick = useCallback((): void => {
    setBackToPickSignal(signal => signal + 1);
  }, []);

  // 新建入口注册给页头；编辑页开着时把「请求关闭」入口登记给页面层
  // （切 Agent / 模式页签前经它走未保存确认，免得 A 的表单存进 B）。
  useEffect(() => {
    slot.registerCreateOpener(openCreate);
    slot.registerEditorCloser(form.open ? requestCloseForm : undefined);
    return () => {
      slot.registerCreateOpener(undefined);
      slot.registerEditorCloser(undefined);
    };
  });

  const submitForm = async (values: ProviderFormValues): Promise<void> => {
    const session = form.session;
    // 提交只用打开编辑页当时的 agent，不读当前页签（cc 面板 appId 跟随打开时的应用）
    const formAgent = form.agent;
    // 凭据托管（agents.storeCredential）与记录组装段：失败 toast「保存失败：<原因>」并
    // 抛出——直接提交路径由表单吞掉（表单保持打开可重试），软校验确认框路径靠它
    // 保留待提交值（cc-switch mutations onError toast + 确认框 catch 保留）。
    let provider: Provider;
    try {
      provider = await buildProviderRecord(runtime, formAgent, values, form.provider);
    } catch (error) {
      toast.error(`保存失败：${extractErrorMessage(error) || '凭据托管或配置组装失败'}`);
      throw error instanceof Error ? error : new Error(String(error));
    }
    try {
      await actions.saveProvider({
        agent: formAgent,
        provider,
        ...(values.originalId !== undefined ? { originalId: values.originalId } : {}),
        ...(values.presetId !== undefined ? { presetId: values.presetId } : {}),
        ...(values.presetCategory !== undefined ? { presetCategory: values.presetCategory } : {}),
      });
    } catch (error) {
      // saveProvider 已 toast 错误详情（useProviderActions.ts）并 rethrow；表单保持打开可重试
      throw error instanceof Error ? error : new Error(String(error));
    }
    // 列表已由 saveProvider 刷新一次；本会话仍是当前会话才关闭编辑页（迟到的保存
    // 完成——提交期间又打开了别的会话——不得关掉下一次编辑，也不得重复刷新）。
    if (sessionRef.current === session) setForm(current => ({ ...current, open: false }));
  };

  const isEdit = form.provider !== undefined;
  const editorTitle = isEdit ? `编辑 ${form.provider!.name}` : '添加供应商';
  // 应用实际在直连时，非原生上游格式发不出请求（cc ProviderForm 851-856 同口径：按实际
  // 模式判断、不看从哪一格打开）：正在直连用的这张卡一保存就坏 → inUse，别的卡切不过去 → switch。
  const boundMode = slot.globalBinding?.mode === 'route' ? 'route' : 'direct';
  const directId = slot.globalBinding?.directProviderId ?? (boundMode === 'direct' ? slot.globalBinding?.providerId ?? null : null);
  const directModeFormatNotice: 'inUse' | 'switch' | undefined = boundMode === 'direct' ? (form.provider !== undefined && form.provider.id === directId ? 'inUse' : 'switch') : undefined;
  // 编辑正在生效的供应商（绑定或路由队列指向它）：表单上方中性通知条（不带路径——
  // aork 保存走本地代理托管，无 live 配置文件直写）。
  const currentNotice = isEdit && isActiveProvider(form.provider!, slot.globalBinding) ? (
    <Notice tone="neutral" title="这是正在使用的供应商。保存后立即生效，下一次请求就用新的设置。" />
  ) : null;
  const pickingPreset = !isEdit && presetStep === 'pick';
  // 新增第 2 步（表单步）：顶栏返回与 ESC 先回第 1 步（cc 同款两条回退，「更换」为主回退）
  const addingInFormStep = !isEdit && presetStep === 'form';

  return (
    <div>
      <EditorFullScreenPanel
        open={form.open}
        title={editorTitle}
        subtitle={AGENT_LABELS[form.agent]}
        backLabel={addingInFormStep ? '返回选择预设' : '返回供应商列表'}
        onClose={addingInFormStep ? requestBackToPick : requestCloseForm}
        trackUnsavedChanges={form.open && (isEdit || presetStep === 'form')}
        contentClassName={pickingPreset ? styles.editorBodyFill : undefined}
        contentArea={slot.contentArea}
        footer={
          pickingPreset ? undefined : (
            <>
              <button type="button" className={joinClasses(styles.buttonPrimary, styles.buttonNeutral)} onClick={requestCloseForm}>
                取消
              </button>
              <button type="submit" form={PROVIDER_FORM_ID} className={styles.buttonPrimary} disabled={submitBusy}>
                {submitBusy && <Spinner size={16} label="保存中" />}
                {isEdit ? '保存' : '添加'}
              </button>
            </>
          )
        }
      >
        {currentNotice}
        {form.open && (
          <ProviderForm
            key={form.session}
            agent={form.agent}
            runtime={runtime}
            credentials={slot.credentials}
            initialData={form.provider !== undefined ? initialDataOf(form.provider) : undefined}
            modeView={form.modeView}
            directModeFormatNotice={directModeFormatNotice}
            formId={PROVIDER_FORM_ID}
            onSubmittingChange={setSubmitBusy}
            onPresetStepChange={setPresetStep}
            backToPickSignal={backToPickSignal}
            onSubmit={values => submitForm(values)}
          />
        )}
      </EditorFullScreenPanel>
      <ProviderList
        agent={agent}
        providers={[...providers]}
        runtime={runtime}
        onEdit={openEdit}
        onDelete={provider => setPendingDelete(provider)}
        onDuplicate={provider => { void actions.copyProvider(provider, [...providers]).then(() => slot.refresh()).catch(() => undefined); }}
        onCreate={openCreate}
        switchMode={slot.switchMode}
        isLoading={slot.loading}
        searchOpen={slot.searchOpen}
        onSearchOpenChange={slot.onSearchOpenChange}
        searchSlot={slot.searchSlot}
      />
      <ConfirmDialog
        open={pendingDelete !== undefined}
        variant="danger"
        title={PROXY_UI_TEXT.confirm.deleteProvider}
        message={PROXY_UI_TEXT.confirm.deleteProviderMessage(pendingDelete?.name ?? '')}
        confirmText="删除"
        onConfirm={() => {
          const provider = pendingDelete;
          setPendingDelete(undefined);
          if (provider) void actions.deleteProvider(provider.id).then(() => slot.refresh()).catch(() => undefined);
        }}
        onCancel={() => setPendingDelete(undefined)}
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
  // claude 落点（cc getApiKeyFromConfig/setApiKeyInConfig 同一套优先级）：Bedrock 的
  // Key 在 env.AWS_BEARER_TOKEN_BEDROCK，旧版顶层 apiKey 是它的另一形态——两个都不补，
  // Bedrock（API Key）预设的 Key 会以明文入库被服务端红线（store.ts:212）拒绝。
  const locations = [
    { read: () => env['AWS_BEARER_TOKEN_BEDROCK'], write: (value: string) => { env['AWS_BEARER_TOKEN_BEDROCK'] = value; } },
    { read: () => record['apiKey'], write: (value: string) => { record['apiKey'] = value; } },
    { read: () => env['ANTHROPIC_AUTH_TOKEN'], write: (value: string) => { env['ANTHROPIC_AUTH_TOKEN'] = value; } },
    { read: () => env['ANTHROPIC_API_KEY'], write: (value: string) => { env['ANTHROPIC_API_KEY'] = value; } },
  ];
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
  if (values.selectedCredentialRef !== undefined) {
    if (plaintext !== undefined) throw new Error('选择已有凭据时，请清空配置编辑器中的 API Key。');
    apiKeyRef = values.selectedCredentialRef;
  } else if (plaintext !== undefined) {
    // 凭据托管（agent-profiles durable command；payload 契约 = storeCredentialSchema）。
    // 写入托管前同样 trim（cc 三个 hooks 的写入前 trim 语义，#7593 与表单口径一致）。
    const receipt = await runtime.command<CommandReceipt<{ id: string }>>('agents.storeCredential', {
      providerId: agent,
      label: values.name.trim() || `${AGENT_LABELS[agent]} 供应商凭据`,
      secret: plaintext.trim(),
    }, crypto.randomUUID());
    apiKeyRef = receipt.result.id;
    for (const location of locations) {
      if (isPlaintextSecret(location.read())) location.write(PROXY_AUTH_PLACEHOLDER);
    }
  }

  // 编辑：以原行为底展开再覆盖表单字段（cc EditProviderDialog 346-358 同语义）——
  // createdAt/sortIndex/inFailoverQueue/icon/iconColor/apiKeyRef 等未触碰字段原样保留；
  // 表单清空的行级键（备注 / 官网 / 分类）显式删除。新增：全新记录。
  const record: Provider = original
    ? {
        ...original,
        id: values.originalId ?? original.id,
        name: values.name.trim(),
        settingsConfig,
        ...(values.websiteUrl ? { websiteUrl: values.websiteUrl } : {}),
        ...(values.notes ? { notes: values.notes } : {}),
        ...(values.category !== undefined ? { category: values.category as ProviderCategory } : {}),
        ...(values.meta !== undefined && Object.keys(values.meta).length > 0 ? { meta: values.meta as ProviderMeta } : {}),
        ...(apiKeyRef !== undefined ? { apiKeyRef } : {}),
      }
    : {
        id: values.originalId ?? newProviderId(agent),
        name: values.name.trim(),
        settingsConfig,
        ...(values.websiteUrl ? { websiteUrl: values.websiteUrl } : {}),
        ...(values.notes ? { notes: values.notes } : {}),
        ...(values.category !== undefined ? { category: values.category as ProviderCategory } : {}),
        ...(values.meta !== undefined && Object.keys(values.meta).length > 0 ? { meta: values.meta as ProviderMeta } : {}),
        createdAt: Date.now(),
        inFailoverQueue: false,
        ...(apiKeyRef !== undefined ? { apiKeyRef } : {}),
      };
  // trim 后为空的备注 / 官网不写入记录（cc Add 329-331 / Edit 348-351：空白视为没有）
  if (!values.websiteUrl?.trim()) delete record.websiteUrl;
  if (!values.notes?.trim()) delete record.notes;
  // 图标与图标色：表单选择器写入（icon-picker）；清空（空串/空白）= 未选，删键回落首字母
  const iconName = values.icon?.trim() ?? '';
  const iconColor = values.iconColor?.trim() ?? '';
  if (iconName) record.icon = iconName;
  else delete record.icon;
  if (iconColor) record.iconColor = iconColor;
  else delete record.iconColor;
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
    ...(provider.apiKeyRef !== undefined ? { apiKeyRef: provider.apiKeyRef } : {}),
    ...(provider.websiteUrl !== undefined ? { websiteUrl: provider.websiteUrl } : {}),
    ...(provider.notes !== undefined ? { notes: provider.notes } : {}),
    ...(provider.category !== undefined ? { category: provider.category } : {}),
    ...(provider.meta !== undefined ? { meta: provider.meta } : {}),
    ...(provider.icon !== undefined ? { icon: provider.icon } : {}),
    ...(provider.iconColor !== undefined ? { iconColor: provider.iconColor } : {}),
  };
}
