import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import { isAgentProxyProvider, sessionAgentProviders, type AgentsOverview } from '@aork/contracts/agent';
import type { ToolRef } from '@aork/contracts/tools';
import { withWorkbenchSelection, WORKSPACE_DIRECTORY_PICKER, type Workspace, type WorkspaceOverview } from '@aork/contracts/workspace';
import { command, openBot, useBots } from './data.js';
import { Icon, useAction } from './panel-parts.js';
import { describeSchedule } from './schedule.js';
import { BotNoticeFields, Computer, SkillSources } from './setup-preferences.js';
import { avatarColors, defaultNotifications, defaultPreferences } from './bot-preferences.js';
import { AvatarPicker, BotAvatar, type AvatarLook } from './setup-avatar.js';
import { Abilities } from './abilities.js';
import { catalog } from './abilities-catalog.js';
import { ImportDialog, ExportDialog } from './import-dialog.js';
import { abilityError, type Transfer } from './import-plan.js';
import { LaunchOptions, type AgentChoice } from './setup-launch.js';
import { WorkspaceTools, workspaceToolLimit } from './setup-tools.js';
import { categories, templates, type BotTemplate } from './templates.js';
import type { Bot } from './types.js';
import css from './setup.module.css';

function TemplateGallery({ choose }: { choose(template?: BotTemplate): void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('全部');
  const [picked, setPicked] = useState<BotTemplate>();
  const [preview, setPreview] = useState(false);
  const items = templates.filter(t => (filter === '全部' || filter === t.category)
    && [t.name, t.summary, t.purpose, t.connectors, t.ability, t.event].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const selected = picked && items.includes(picked) ? picked : items[0];

  return <div className={css.gallery} data-preview={preview && !!selected}>
    <div className={css.catalog}>
      <input type="search" autoFocus aria-label="搜索模板" placeholder="搜索模板…" value={query} onChange={event => setQuery(event.target.value)} />
      <div className={css.tabs}>{['全部', ...categories].map(category => <button key={category} type="button" aria-pressed={filter === category}
        onClick={() => setFilter(category)}>{category}</button>)}</div>
      <div className={css.results} key={filter + query}>
        {!items.length && <p className={css.hint}>没有匹配的模板。试试其他关键词，或从空白开始。</p>}
        {categories.map(category => {
          const rows = items.filter(t => t.category === category);
          return rows.length > 0 && <section key={category}><h3>{category}</h3>
            {rows.map(t => <button key={t.name} type="button" aria-pressed={t === selected}
              onClick={() => { setPicked(t); setPreview(true); }}>
              <BotAvatar avatar={t.avatar} size={36} />
              <span><strong>{t.name}</strong><small>{t.summary}</small></span>
              {!!t.schedules && <Icon name="clock" size={14} />}
            </button>)}
          </section>;
        })}
      </div>
      <button type="button" className={css.ghost} onClick={() => choose()}><Icon name="plus" />从空白开始</button>
    </div>
    {selected && <div key={selected.name} className={css.preview}>
      <button type="button" className={css.back} onClick={() => setPreview(false)}>‹ 全部模板</button>
      <BotAvatar avatar={selected.avatar} size={64} />
      <h3>{selected.name}</h3>
      <p>{selected.purpose}</p>
      <h4>输出示例</h4>
      <blockquote>{selected.example}</blockquote>
      {selected.ability && <details>
        <summary>附带能力 · {selected.ability}</summary>
        <pre>{catalog[selected.ability]}</pre>
      </details>}
      {selected.connectors && <div>
        <h4>可选连接器 · {selected.connectors}</h4>
        <p className={css.hint}>{selected.event && `触发建议：${selected.event}。`}创建后可在连接器中配置。</p>
      </div>}
      {selected.schedules && <><h4>自动化 · 默认关闭</h4>
        {selected.schedules.map((schedule, index) => <div key={index} className={css.schedule}><Icon name="clock" size={14} />{describeSchedule(schedule)}</div>)}
      </>}
      <button type="button" className={css.primary} onClick={() => choose(selected)}>使用此模板</button>
    </div>}
  </div>;
}

export function agentOptions(overview: AgentsOverview, managed: boolean): AgentChoice[] {
  const choices: AgentChoice[] = [];
  for (const provider of sessionAgentProviders(overview)) {
    if (provider.detection.status !== 'available') continue;
    const identity = { providerId: provider.id, adapterVersion: provider.detection.version };
    const current = managed && isAgentProxyProvider(provider.id) && provider.authentication.includes('api-key');
    const profiles = overview.profiles.filter(({ profile }) => profile.providerId === provider.id && profile.origin !== 'connection'
      && !(current && profile.origin === 'default' && profile.revision === 1));
    if (current || !profiles.length || (provider.id === 'codebuddy' && !profiles.some(({ profile }) => profile.authentication === 'host-login'))) {
      const needsLogin = !current && provider.defaultAuthentication === 'host-login' && provider.hostLogin === 'absent';
      const needsProfile = provider.parameters.some(field => !field.optional);
      const note = needsProfile ? '请先保存配置' : needsLogin ? '请先登录' : current ? '当前连接' : '';
      choices.push({ ...identity, id: `provider:${provider.id}`, label: provider.label + (note ? ' · ' + note : ''), disabled: needsLogin || needsProfile });
    }
    for (const { profile, availability } of profiles) {
      const disabled = availability !== 'available';
      choices.push({ ...identity, revision: profile.revision, id: `profile:${profile.id}`, label: `${provider.label} · ${profile.name}${disabled ? '（不可用）' : ''}`, disabled });
    }
  }
  return choices;
}

function useRunOptions(runtime: UiRuntime, bot: Bot | undefined) {
  const [agents, setAgents] = useState<AgentChoice[]>();
  const [workspaces, setWorkspaces] = useState<Workspace[]>();
  const original = bot && (bot.homeDirectory ? bot.targetWorkspaceId : bot.workspaceId);
  const [workspaceId, setWorkspace] = useState(original ?? '');
  const [agent, setAgent] = useState(bot && `profile:${bot.profileId}`);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const managed = [...runtime.listExtensions(AGENT_SETTINGS_SECTIONS), ...runtime.listExtensions('aork.settings.sections@1')]
      .some(extension => extension.id === 'agent-proxy:agent-proxy');
    const failed = (reason: Error) => { if (active) setError(reason.message); };
    void runtime.query<WorkspaceOverview>('workspace.overview', { cache: 'reload' }).then(overview => {
      if (active) setWorkspaces(overview.workspaces.filter(item => item.managedBy !== 'bots'));
    }, failed);
    void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(overview => {
      if (!active) return;
      const options = agentOptions(overview, managed);
      // Automatic connections do not normally appear as saved Profiles. Keep the specific
      // connection of an existing Bot available so it can still edit its model and permissions.
      if (bot && !options.some(entry => entry.id === `profile:${bot.profileId}`)) {
        const provider = sessionAgentProviders(overview).find(entry => entry.id === bot.providerId);
        const current = overview.profiles.find(entry => entry.profile.id === bot.profileId);
        if (provider?.detection.status === 'available' && current) {
          options.unshift({
            id: 'profile:' + bot.profileId, providerId: bot.providerId, label: provider.label + ' · 当前配置',
            adapterVersion: provider.detection.version, revision: current.profile.revision, disabled: current.availability !== 'available',
          });
        }
      }
      setAgents(options);
    }, failed);
    return () => { active = false; };
  }, [runtime, bot]);
  const choice = agent ?? agents?.find(item => !item.disabled)?.id ?? '';
  const valid = (!workspaceId || workspaces?.some(item => item.id === workspaceId)) &&
    (agents?.some(item => item.id === choice && !item.disabled) ||
      (!!bot && choice === 'profile:' + bot.profileId && workspaceId === (original ?? '')));
  const changedTarget = !!bot && workspaceId !== (original ?? '');
  return { agents, workspaces, workspaceId, choice, valid, changedTarget, setWorkspace, setAgent, setWorkspaces, error };
}

interface FormProps {
  runtime: UiRuntime;
  bot?: Bot | undefined;
  close(): void;
  browse?: boolean;
  importing?: boolean;
}

export function BotForm(props: FormProps) {
  const [reloaded, reload] = useState<Bot>();
  return <Editor key={reloaded ? reloaded.updatedAt + '/' + reloaded.homeRevision : 'initial'} {...props}
    bot={reloaded ?? props.bot} reload={reload} />;
}

function Editor({ runtime, bot: initial, close, browse = false, importing = false, reload }: FormProps & { reload(bot: Bot): void }) {
  const { data } = useBots(runtime);
  const [bot] = useState(initial);
  const latest = bot && data?.bots.find(item => item.id === bot.id);
  const conflict = latest && (latest.updatedAt !== bot.updatedAt || latest.homeRevision !== bot.homeRevision || latest.homeError !== bot.homeError);
  const [name, setName] = useState(bot?.name ?? '');
  const [purpose, setPurpose] = useState(bot?.purpose ?? '');
  const [avatar, setAvatar] = useState(bot?.avatar ?? 'A1');
  const [look, setLook] = useState<AvatarLook>({ avatarColor: bot?.avatarColor ?? avatarColors[0], avatarOutfit: bot?.avatarOutfit ?? 'none' });
  const [skillWorkspaceIds, setSkillWorkspaceIds] = useState(bot?.skillWorkspaceIds ?? []);
  const [notifications, setNotifications] = useState(bot?.notifications ?? defaultNotifications);
  const [itemsStale, setItemsStale] = useState<NonNullable<Bot['itemsStale']>>(bot?.itemsStale ?? 5);
  const [switching, setSwitching] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [preparingPhoto, setPreparingPhoto] = useState(false);
  const [gallery, setGallery] = useState(browse);
  const [template, setTemplate] = useState<BotTemplate>();
  const [transfer, setTransfer] = useState<'import' | 'export' | undefined>(importing ? 'import' : undefined);
  const [abilities, setAbilities] = useState(bot?.abilities ?? []);
  const [configuration, setConfiguration] = useState(bot?.configuration ?? {});
  const [toolsEnabled, setToolsEnabled] = useState(bot?.toolsEnabled ?? false);
  const [appsEnabled, setAppsEnabled] = useState(bot?.appsEnabled ?? false);
  const [workspaceTools, setWorkspaceTools] = useState<ToolRef[]>(bot?.workspaceTools ?? []);
  const [memory, setMemory] = useState<string>();
  const [recipes, setRecipes] = useState<Transfer['automations']>([]);
  const [topics, setTopics] = useState<NonNullable<Transfer['topics']>>([]);
  const [includeSchedules, setIncludeSchedules] = useState(true);
  const [includeImported, setIncludeImported] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [picking, setPicking] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const workspaceSelect = useId();
  const saveAttempt = useRef<{ payload: string; id: string } | undefined>(undefined);
  const options = useRunOptions(runtime, bot);
  const { agents, workspaces, choice, workspaceId, changedTarget } = options;
  const draft = { name, purpose, avatar, look, skillWorkspaceIds, notifications, itemsStale, abilities, configuration,
    toolsEnabled, appsEnabled, workspaceTools, memory, recipes, topics, choice, workspaceId };
  const [original] = useState(draft);
  const dirty = (Object.keys(draft) as (keyof typeof draft)[]).some(key => draft[key] !== original[key]);
  const action = useAction();
  const title = gallery ? 'Bot 模板' : transfer === 'import' ? '导入 Bot' : transfer === 'export' ? '导出 Bot' : bot ? '编辑 Bot' : '新建 Bot';
  const changingAgent = !!bot && choice !== 'profile:' + bot.profileId;
  const changedHome = bot && (!bot.homeDirectory || changingAgent
    || toolsEnabled !== !!bot.toolsEnabled || appsEnabled !== !!bot.appsEnabled
    || JSON.stringify(workspaceTools) !== JSON.stringify(bot.workspaceTools ?? []));
  const existing = data?.automations.filter(item => item.botId === bot?.id) ?? [];
  const templateRecipes = template?.schedules?.map(schedule => ({
    name: `${template.name} · ${describeSchedule(schedule)}`,
    prompt: `请按当前职责完成本次「${template.name}」任务，在此会话中汇报结果。若缺少资料，请说明需要补充的内容。`,
    schedule,
  })) ?? [];
  const schedules = [...(includeSchedules ? templateRecipes : []), ...(includeImported ? recipes : [])];
  const invalidAbility = abilityError(abilities);
  const limit = workspaceToolLimit(toolsEnabled, appsEnabled);
  const selectionError = workspaceTools.length > limit
    ? `工作台工具最多可选 ${limit} 项。请移除多余工具或关闭其他工具选项。`
    : schedules.length > 8 ? '每次最多添加 8 项自动化。请减少导入任务或取消勾选模板自动化。' : '';
  const names = new Set([...(data?.bots ?? []), ...(data?.remotes ?? [])].filter(item => item.id !== bot?.id).map(item => item.name.toLowerCase()));
  const duplicate = names.has(name.trim().toLowerCase());
  const canSubmit = !conflict && !bot?.homeError && name.trim() && options.valid && !duplicate && !invalidAbility && !selectionError && !preparingPhoto;

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    dialog.current?.scrollTo(0, 0);
    dialog.current?.querySelector<HTMLInputElement>('input:not([hidden])')?.focus();
  }, [gallery, transfer]);
  useEffect(() => {
    if (switching || confirm) dialog.current?.querySelector<HTMLButtonElement>('[data-confirm]')?.focus();
  }, [switching, confirm]);

  function choose(t?: BotTemplate) {
    setTemplate(t);
    setGallery(false);
    setSelecting(false);
    setIncludeSchedules(true);
    let next = t?.name ?? '';
    if (t) {
      for (let i = 2; names.has(next.toLowerCase()); i++) next = `${t.name} ${i}`;
    }
    setName(next);
    setAvatar(t?.avatar ?? 'A1');
    setLook({ avatarColor: avatarColors[0], avatarOutfit: 'none' });
    setPurpose(t?.purpose ?? '');
    setAbilities(t?.ability ? [{ name: t.ability, text: catalog[t.ability] }] : []);
    setMemory(undefined);
    setTopics([]);
    setRecipes([]);
  }

  function applyImport(next: Transfer) {
    if (!bot) {
      setName(next.name);
      if (next.avatar) {
        setAvatar(next.avatar);
        setLook({ avatarColor: next.avatarColor ?? avatarColors[0], avatarOutfit: next.avatarOutfit ?? 'none' });
      }
    }
    setPurpose(next.purpose);
    setAbilities(next.abilities);
    setMemory(next.memory);
    setTopics(next.topics ?? []);
    setRecipes([...recipes, ...next.automations]);
    setIncludeImported(true);
    setTransfer(undefined);
  }

  function chooseWorkspace(id: string) {
    if (id !== workspaceId) setWorkspaceTools([]);
    options.setWorkspace(id);
  }

  async function addWorkspace(directory: string) {
    const workspace = await command<Workspace>(runtime, 'workspace.create', { workspace: { directory } });
    if (workspace.managedBy === 'bots') throw new Error('请选择 Bot 主目录以外的工作区。');
    options.setWorkspaces(list => [...(list ?? []).filter(item => item.id !== workspace.id), workspace]);
    chooseWorkspace(workspace.id);
    setPicking(false);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || confirm) return;
    if (changingAgent && !switching && (data?.preferences ?? defaultPreferences).confirmAgentSwitch) {
      setSwitching(true);
      return;
    }
    void action.run(async () => {
      const payload = {
        ...(bot ? {
          id: bot.id, expectedUpdatedAt: bot.updatedAt, targetWorkspaceId: workspaceId || null,
          ...(bot.homeDirectory && {
            expectedPurpose: bot.purpose, expectedHomeRevision: bot.homeRevision,
            ...(memory !== undefined && memory !== bot.memory && { expectedMemory: bot.memory }),
          }),
        } : {
          ...(workspaceId && { targetWorkspaceId: workspaceId }),
          kickoff: memory !== undefined ? 'import' : template ? 'template' : 'blank',
        }),
        name: name.trim(), purpose, avatar, ...look, skillWorkspaceIds, notifications, itemsStale,
        abilities, configuration, toolsEnabled, appsEnabled, workspaceTools,
        ...(memory !== undefined && memory !== bot?.memory && { memory }),
        ...(schedules.length ? { automations: schedules } : {}),
        ...(choice.startsWith('profile:') ? { profileId: choice.slice(8) } : { providerId: choice.slice(9) }),
      };
      // Replaying the same submit after a lost response must not create another Home.
      const key = JSON.stringify({ ...payload, topics });
      if (saveAttempt.current?.payload !== key) saveAttempt.current = { payload: key, id: crypto.randomUUID() };
      const attempt = saveAttempt.current.id;
      if (topics.length) {
        await runtime.resource('bots.importTopics', { id: attempt, ...(bot && { botId: bot.id }) },
          new TextEncoder().encode(JSON.stringify(topics)));
      }
      const saved = await command<Bot>(runtime, bot ? 'bots.update' : 'bots.create', {
        ...payload, ...(topics.length && { topicImport: attempt }),
      }, attempt).catch(async error => {
        if (bot?.homeDirectory) await command(runtime, 'bots.refreshHome', { id: bot.id }).catch(() => undefined);
        throw error;
      });
      close();
      if (!bot || saved.homeSessionId !== bot.homeSessionId) openBot(saved);
    });
  }

  function dismiss() {
    if (action.busy) return;
    if (switching) setSwitching(false);
    else if (transfer) setTransfer(undefined);
    else if (selecting) setSelecting(false);
    else if (confirm) setConfirm(false);
    else close();
  }
  const add = runtime.bootstrap.ui.providers[WORKSPACE_DIRECTORY_PICKER];
  const noAgent = agents && !agents.some(item => !item.disabled) && !bot;
  const settings = runtime.listExtensions('aork.settings.sections@1').find(item => item.id === 'agent-profiles:agents');

  return createPortal(<>
    <dialog ref={dialog} className={css.dialog} data-gallery={gallery} aria-label={title} onCancel={event => { event.preventDefault(); dismiss(); }}>
      <div className={css.title}>
        <h2>{title}</h2>
        <button type="button" className={css.icon} aria-label="关闭" onClick={close} disabled={action.busy}>×</button>
      </div>
      {gallery ? <TemplateGallery choose={choose} />
        : transfer === 'import' ? <ImportDialog runtime={runtime} bot={bot} staged={recipes.length + (includeSchedules ? templateRecipes.length : 0)}
          current={{ name, purpose, memory: memory ?? bot?.memory ?? '', topics, abilities, automations: [...existing, ...templateRecipes, ...recipes] }}
          update={!!bot} apply={applyImport} back={() => setTransfer(undefined)} />
        : transfer === 'export' && bot ? <ExportDialog runtime={runtime} bot={bot} automations={existing} back={() => setTransfer(undefined)} />
        : <form onSubmit={submit}>
        <fieldset disabled={action.busy || preparingPhoto}>
          <div className={css.identity}>
            <button type="button" aria-label="选择头像" aria-expanded={selecting} onClick={() => setSelecting(!selecting)}>
              <BotAvatar avatar={avatar} size={56} look={look} />
            </button>
            <input aria-label="Bot 名称" placeholder="名称" value={name} onChange={event => setName(event.target.value)}
              maxLength={60} autoComplete="off" spellCheck={false} aria-invalid={duplicate || undefined} required />
          </div>
          {duplicate && <p className={css.error} role="alert">已有同名 Bot，请换个名称。</p>}
          {selecting && <AvatarPicker avatar={avatar} look={look} change={setLook} choose={setAvatar}
            preparing={setPreparingPhoto} done={() => setSelecting(false)} />}
          <textarea aria-label="职责" placeholder="它是谁，负责什么？（选填）" value={purpose}
            onChange={event => setPurpose(event.target.value)} maxLength={4000} rows={4} />
          <Computer directory={bot?.homeDirectory} />
          {bot && <nav aria-label="Bot 快捷入口" className={css.shortcuts}>
            {(['files', 'memory', 'connectors'] as const).map(page =>
              <button key={page} className={css.ghost} type="button" disabled={dirty}
                onClick={() => { close(); openBot(bot, undefined, page); }}>
                <Icon name={page} size={15} />{{ files: '主目录文件', memory: '记忆', connectors: '连接与本机 MCP' }[page]}
              </button>)}
            {dirty && <small className={css.hint}>请先保存设置，再打开其他页面。</small>}
          </nav>}
          {bot?.homeError && <p role="alert" className={css.error}>{bot.homeError}
            <button type="button" className={css.ghost} onClick={() => void action.run(() =>
              command(runtime, 'bots.refreshHome', { id: bot.id }))}>重新检查</button>
          </p>}
          {bot && !bot.homeDirectory && <p className={css.hint}>保存后将为这个 Bot 分配独立主目录。原会话留在原工作区。</p>}
          <div className={css.fields}>
            <div>
              <label htmlFor={workspaceSelect}>关联工作区</label>
              <select id={workspaceSelect} aria-label="工作区" value={workspaceId} onChange={event => chooseWorkspace(event.target.value)}>
                <option value="">不关联 · 仅使用主目录</option>
                {workspaceId && !workspaces?.some(item => item.id === workspaceId) && <option value={workspaceId} disabled>{!workspaces ? '正在读取…' : '原工作区已移除，请重新选择'}</option>}
                {workspaces?.map(item => <option key={item.id} value={item.id} title={item.directory}>{item.name}</option>)}
              </select>
              {add && <button type="button" className={css.icon} title="添加工作区" aria-label="添加工作区" disabled={!workspaces} onClick={() => setPicking(true)}><Icon name="plus" /></button>}
            </div>
            <label>Agent
              <select aria-label="Agent" value={choice} onChange={event => {
                options.setAgent(event.target.value);
                setSwitching(false);
                setConfiguration(bot && event.target.value === 'profile:' + bot.profileId ? bot.configuration ?? {} : {});
              }}>
                {!agents?.some(item => item.id === choice) && <option value={choice} disabled>{!agents ? '正在检测…' : bot ? `${bot.providerId} · 当前配置` : '暂无可用 Agent'}</option>}
                {agents?.map(item => <option key={item.id} disabled={item.disabled} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <LaunchOptions runtime={runtime} agent={agents?.find(item => item.id === choice)} workspaceId={bot?.homeDirectory ? bot.workspaceId : ''}
              value={configuration} onChange={setConfiguration} />
          </div>
          {noAgent && <div className={css.hint}>请先安装并登录 Agent，或选择可用的代理配置。
            {settings && <button type="button" className={css.ghost} onClick={() => {
              close(); location.hash = withWorkbenchSelection(location.hash, { settings: settings.id });
            }}>管理 Agent 选项</button>}
          </div>}
          <h3 className={css.sectionHeading}>工具与技能</h3>
          <label className={css.schedule}>
            <input type="checkbox" checked={toolsEnabled} onChange={event => setToolsEnabled(event.target.checked)} />
            <span>启用 Bot 工具<small>允许支持 MCP 的 Agent 管理本 Bot 的事项，提出职责、记忆和自动化建议。对新会话生效。</small></span>
          </label>
          <label className={css.schedule}>
            <input type="checkbox" checked={appsEnabled} onChange={event => setAppsEnabled(event.target.checked)} />
            <span>启用应用工具<small>需 Agent 支持 MCP。保存后，在「连接」中逐项授权 Google 或 Composio 操作。</small></span>
          </label>
          {changedTarget ? <p className={css.hint}>更换关联工作区会清空工作台工具与本机 MCP 变量授权。请保存后重新授权。</p>
            : <WorkspaceTools runtime={runtime} workspace={bot?.homeDirectory ?? '独立主目录'}
              toolsEnabled={toolsEnabled} appsEnabled={appsEnabled} value={workspaceTools} onChange={setWorkspaceTools} />}
          {selectionError && <p className={css.error} role="alert">{selectionError}</p>}
          {changedHome && <p className={css.hint}>更换 Agent、配置身份或工具将创建新主会话。{bot.appsEnabled && '已有应用授权会失效。'}原会话仍可查看。</p>}
          <Abilities entries={abilities} onChange={setAbilities} />
          <SkillSources workspaces={workspaces} value={skillWorkspaceIds} onChange={setSkillWorkspaceIds} />
          <BotNoticeFields value={notifications} onChange={setNotifications} stale={itemsStale} onStale={setItemsStale} />
          {invalidAbility && <p className={css.error} role="alert">{invalidAbility}</p>}
          {memory !== undefined && <details>
            <summary>导入后的记忆 · {memory.length} 字符</summary>
            <textarea aria-label="导入后的记忆" maxLength={8000} value={memory} onChange={event => setMemory(event.target.value)} />
          </details>}
          {!!topics.length && <details>
            <summary>待导入专题 · {topics.length} 个</summary>
            {topics.map(topic => <p key={topic.name}>memory/{topic.name} <button type="button" className={css.ghost}
              onClick={() => setTopics(topics.filter(item => item !== topic))}>移除</button></p>)}
          </details>}
          {recipes.length > 0 && <label className={css.schedule}>
            <input type="checkbox" checked={includeImported} onChange={event => setIncludeImported(event.target.checked)} />
            <span>添加 {recipes.length} 项自动化（默认关闭）<small>{recipes.map(item => item.name).join('、')}</small></span>
          </label>}
          {template?.schedules && <label className={css.schedule}>
            <input type="checkbox" checked={includeSchedules} onChange={event => setIncludeSchedules(event.target.checked)} />
            <span>添加自动化（默认关闭）<small>{template.schedules.map(describeSchedule).join('、')} · {data?.timeZone}</small></span>
          </label>}
          <div className={css.transferButtons}>
            <button type="button" className={css.ghost} onClick={() => setTransfer('import')}>{bot ? '从文件更新' : '从其他应用导入'}</button>
            {bot && <button type="button" className={css.ghost} onClick={() => setTransfer('export')}>导出 Bot</button>}
          </div>
          {(options.error || action.error) && <div className={css.error} role="alert">{action.error || options.error}</div>}
          {bot && latest && conflict && <div className={css.switchConfirm} role="alert">
            <p>{latest.homeError || '设置或文件已修改。当前草稿仍保留，请比对并复制要保留的部分，再重新加载。'}</p>
            {!latest.homeError && <>
              {latest.purpose !== purpose && <details><summary>最新职责</summary><textarea readOnly value={latest.purpose} /></details>}
              {latest.memory !== (memory ?? bot.memory) && <details><summary>最新记忆</summary><textarea readOnly value={latest.memory} /></details>}
              {JSON.stringify(latest.abilities) !== JSON.stringify(abilities) && <details><summary>最新技能</summary>
                {latest.abilities?.map(skill => <label key={skill.name}>{skill.name}<textarea readOnly value={skill.text} /></label>)}
              </details>}
              <button type="button" className={css.ghost} onClick={() => reload(latest)}>放弃草稿并重新加载</button>
            </>}
          </div>}
          {!bot && <p className={css.kickoff}>点击「创建」即同意自动启动首轮对话。Agent 会读取上述资料并开始设置，可能消耗模型额度。</p>}
          {bot && switching ? <div className={css.switchConfirm} role="alert">
            <p>确认将「{bot.name}」切换到 {agents?.find(agent => agent.id === choice)?.label}？</p>
            <p>新会话和使用默认配置的自动化将采用此设置。切换 Agent 后主会话从空白开始，历史记录仍可查看。</p>
            <button type="button" data-confirm onClick={() => setSwitching(false)}>返回编辑</button>
            <button type="submit" className={css.primary} disabled={!canSubmit}>确认切换</button>
          </div> : bot && confirm ? <div className={css.confirm}>
            <p>删除「{bot.name}」及其设置和自动化？已有会话会保留。主目录被占用时请先结束运行。
              {bot.homeDirectory ? <>记忆和文件仍保留在 <bdi>{bot.homeDirectory}</bdi>。</> : '此 Bot 的记忆会被删除。'}</p>
            <button type="button" data-confirm onClick={() => setConfirm(false)}>取消</button>
            <button type="button" className={css.delete} onClick={() => void action.run(async () => {
              await command(runtime, 'bots.delete', { id: bot.id }); close();
            })}>确认删除</button>
          </div> : <div className={css.footer}>
            {bot ? <>
              <button type="button" className={css.danger} onClick={() => setConfirm(true)}>删除 Bot</button>
              <button type="button" className={css.ghost} onClick={() => void action.run(async () => {
                await command(runtime, 'bots.pause', { id: bot.id, paused: !bot.paused }); close();
              })}>{bot.paused ? '恢复 Bot' : '暂停 Bot'}</button>
            </> : memory === undefined && (!name && !purpose || template) && <button type="button" className={css.ghost} onClick={() => setGallery(true)}><Icon name="memory" size={15} />浏览模板</button>}
            <span />
            <button type="button" className={css.ghost} onClick={close}>取消</button>
            <button type="submit" className={css.primary} disabled={!canSubmit}>{bot ? '保存' : '创建'}</button>
          </div>}
        </fieldset>
      </form>}
    </dialog>
    {picking && runtime.renderView(WORKSPACE_DIRECTORY_PICKER, { onConfirm: addWorkspace, onCancel: () => setPicking(false) })}
  </>, document.body);
}
