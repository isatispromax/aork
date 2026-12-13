import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import { isAgentProxyProvider, sessionAgentProviders, type AgentsOverview } from '@aork/contracts/agent';
import { readWorkbenchSelection, withWorkbenchSelection, WORKSPACE_DIRECTORY_PICKER, type Workspace, type WorkspaceOverview } from '@aork/contracts/workspace';
import { command, openBot, useBots } from './data.js';
import { Icon, useAction } from './panel-parts.js';
import { describeSchedule } from './schedule.js';
import { BotAvatar, mascots } from './setup-avatar.js';
import { categories, templates, type BotTemplate } from './templates.js';
import type { Bot } from './types.js';
import css from './setup.module.css';

function TemplateGallery({ choose }: { choose(template?: BotTemplate): void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('全部');
  const [picked, setPicked] = useState<BotTemplate>();
  const [preview, setPreview] = useState(false);
  const items = templates.filter(t => (filter === '全部' || filter === t.category)
    && `${t.name} ${t.summary} ${t.purpose}`.toLowerCase().includes(query.trim().toLowerCase()));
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
      {selected.schedules && <><h4>自动化 · 默认关闭</h4>
        {selected.schedules.map((schedule, index) => <div key={index} className={css.schedule}><Icon name="clock" size={14} />{describeSchedule(schedule)}</div>)}
      </>}
      <button type="button" className={css.primary} onClick={() => choose(selected)}>使用此模板</button>
    </div>}
  </div>;
}

interface Option { id: string; label: string; disabled: boolean }
function agentOptions(overview: AgentsOverview, managed: boolean): Option[] {
  const choices: Option[] = [];
  for (const provider of sessionAgentProviders(overview)) {
    const current = managed && isAgentProxyProvider(provider.id) && provider.authentication.includes('api-key');
    const profiles = overview.profiles.filter(({ profile }) => profile.providerId === provider.id && profile.origin !== 'connection'
      && !(current && profile.origin === 'default' && profile.revision === 1));
    if (current || !profiles.length || (provider.id === 'codebuddy' && !profiles.some(({ profile }) => profile.authentication === 'host-login'))) {
      const needsLogin = !current && provider.defaultAuthentication === 'host-login' && provider.hostLogin === 'absent';
      const needsProfile = provider.parameters.some(field => !field.optional);
      const note = needsProfile ? '请先保存配置' : needsLogin ? '请先登录' : current ? '当前连接' : '';
      choices.push({ id: `provider:${provider.id}`, label: provider.label + (note ? ' · ' + note : ''), disabled: needsLogin || needsProfile });
    }
    for (const { profile, availability } of profiles) {
      const disabled = availability !== 'available';
      choices.push({ id: `profile:${profile.id}`, label: `${provider.label} · ${profile.name}${disabled ? '（不可用）' : ''}`, disabled });
    }
  }
  return choices;
}

function useRunOptions(runtime: UiRuntime, bot: Bot | undefined) {
  const [agents, setAgents] = useState<Option[]>();
  const [workspaces, setWorkspaces] = useState<Workspace[]>();
  const [workspace, setWorkspace] = useState(bot?.workspaceId);
  const [agent, setAgent] = useState(bot && `profile:${bot.profileId}`);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const managed = [...runtime.listExtensions(AGENT_SETTINGS_SECTIONS), ...runtime.listExtensions('aork.settings.sections@1')]
      .some(extension => extension.id === 'agent-proxy:agent-proxy');
    const failed = (reason: Error) => { if (active) setError(reason.message); };
    void runtime.query<WorkspaceOverview>('workspace.overview', { cache: 'reload' }).then(overview => {
      if (active) setWorkspaces(overview.workspaces);
    }, failed);
    void runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' }).then(overview => {
      if (active) setAgents(agentOptions(overview, managed));
    }, failed);
    return () => { active = false; };
  }, [runtime]);
  const selected = readWorkbenchSelection(location.hash).workspaceId;
  const workspaceId = workspace ?? workspaces?.find(item => item.id === selected)?.id ?? workspaces?.[0]?.id ?? '';
  const choice = agent ?? agents?.find(item => !item.disabled)?.id ?? '';
  const valid = workspaces?.some(item => item.id === workspaceId) && (agents?.some(item => item.id === choice && !item.disabled)
    || (!!bot && choice === `profile:${bot.profileId}` && workspaceId === bot.workspaceId));
  return { agents, workspaces, workspaceId, choice, valid, setWorkspace, setAgent, setWorkspaces, error };
}

interface FormProps {
  runtime: UiRuntime;
  bot?: Bot | undefined;
  close(): void;
  browse?: boolean;
}

export function BotForm({ runtime, bot, close, browse = false }: FormProps) {
  const { data } = useBots(runtime);
  const [name, setName] = useState(bot?.name ?? '');
  const [purpose, setPurpose] = useState(bot?.purpose ?? '');
  const [avatar, setAvatar] = useState(bot?.avatar ?? 'A1');
  const [selecting, setSelecting] = useState(false);
  const [gallery, setGallery] = useState(browse);
  const [template, setTemplate] = useState<BotTemplate>();
  const [includeSchedules, setIncludeSchedules] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [picking, setPicking] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const workspaceSelect = useId();
  const saveAttempt = useRef<{ payload: string; id: string } | undefined>(undefined);
  const options = useRunOptions(runtime, bot);
  const { agents, workspaces, choice, workspaceId } = options;
  const action = useAction();
  const title = gallery ? 'Bot 模板' : bot ? '编辑 Bot' : '新建 Bot';
  const changedHome = bot && (workspaceId !== bot.workspaceId || choice !== `profile:${bot.profileId}`);
  const duplicate = data?.bots.some(item => item.id !== bot?.id && item.name.toLowerCase() === name.trim().toLowerCase());

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    dialog.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [gallery]);

  function choose(t?: BotTemplate) {
    setTemplate(t);
    setGallery(false);
    setSelecting(false);
    setIncludeSchedules(true);
    let next = t?.name ?? '';
    if (t) {
      const names = new Set(data?.bots.map(item => item.name.toLowerCase()));
      for (let i = 2; names.has(next.toLowerCase()); i++) next = `${t.name} ${i}`;
    }
    setName(next);
    setAvatar(t?.avatar ?? 'A1');
    setPurpose(t?.purpose ?? '');
  }

  async function addWorkspace(directory: string) {
    const workspace = await command<Workspace>(runtime, 'workspace.create', { workspace: { directory } });
    options.setWorkspaces(list => [...(list ?? []).filter(item => item.id !== workspace.id), workspace]);
    options.setWorkspace(workspace.id);
    setPicking(false);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || duplicate || !options.valid || confirm) return;
    void action.run(async () => {
      const schedules = !bot && includeSchedules && template?.schedules;
      const payload = {
        ...(bot && { id: bot.id }),
        name: name.trim(), purpose: purpose.trim(), avatar, workspaceId,
        ...(choice.startsWith('profile:') ? { profileId: choice.slice(8) } : { providerId: choice.slice(9) }),
        ...(schedules ? { automations: schedules.map(schedule => ({
          name: `${template.name} · ${describeSchedule(schedule)}`,
          prompt: `请按当前职责完成本次「${template.name}」任务，在此会话中汇报结果。若缺少资料，请说明需要补充的内容。`,
          schedule,
        })) } : {}),
      };
      // Replaying the same submit after a lost response must not create another Home.
      const key = JSON.stringify(payload);
      if (saveAttempt.current?.payload !== key) saveAttempt.current = { payload: key, id: crypto.randomUUID() };
      const saved = await command<Bot>(runtime, bot ? 'bots.update' : 'bots.create', payload, saveAttempt.current.id);
      close();
      if (!bot || saved.homeSessionId !== bot.homeSessionId) openBot(saved);
    });
  }

  function dismiss() {
    if (action.busy) return;
    if (selecting) setSelecting(false);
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
      {gallery ? <TemplateGallery choose={choose} /> : <form onSubmit={submit}>
        <fieldset disabled={action.busy}>
          <div className={css.identity}>
            <button type="button" aria-label="选择头像" aria-expanded={selecting} onClick={() => setSelecting(!selecting)}>
              <BotAvatar avatar={avatar} size={56} />
            </button>
            <input aria-label="Bot 名称" placeholder="名称" value={name} onChange={event => setName(event.target.value)}
              maxLength={60} autoComplete="off" spellCheck={false} aria-invalid={duplicate || undefined} required />
          </div>
          {duplicate && <p className={css.error} role="alert">已有同名 Bot，请换个名称。</p>}
          {selecting && <div className={css.avatars}>
            {mascots.map(id => <button type="button" key={id} aria-label={`头像 ${id}`} aria-pressed={id === avatar}
              onClick={() => { setAvatar(id); setSelecting(false); }}><BotAvatar avatar={id} size={34} /></button>)}
          </div>}
          <textarea aria-label="职责" placeholder="它是谁，负责什么？（选填）" value={purpose}
            onChange={event => setPurpose(event.target.value)} maxLength={4000} rows={4} />
          <div className={css.fields}>
            <div>
              <label htmlFor={workspaceSelect}>工作区</label>
              <select id={workspaceSelect} aria-label="工作区" value={workspaceId} onChange={event => options.setWorkspace(event.target.value)}>
                {!workspaces?.some(item => item.id === workspaceId) && <option value={workspaceId} disabled>{!workspaces ? '正在读取…' : bot ? '工作区已移除' : '请先添加工作区'}</option>}
                {workspaces?.map(item => <option key={item.id} value={item.id} title={item.directory}>{item.name}</option>)}
              </select>
              {add && <button type="button" className={css.icon} title="添加工作区" aria-label="添加工作区" disabled={!workspaces} onClick={() => setPicking(true)}><Icon name="plus" /></button>}
            </div>
            <label>Agent
              <select aria-label="Agent" value={choice} onChange={event => options.setAgent(event.target.value)}>
                {!agents?.some(item => item.id === choice) && <option value={choice} disabled>{!agents ? '正在检测…' : bot ? `${bot.providerId} · 当前配置` : '暂无可用 Agent'}</option>}
                {agents?.map(item => <option key={item.id} disabled={item.disabled} value={item.id}>{item.label}</option>)}
              </select>
            </label>
          </div>
          {noAgent && <div className={css.hint}>请先安装并登录 Agent，或选择可用的代理配置。
            {settings && <button type="button" className={css.ghost} onClick={() => {
              close(); location.hash = withWorkbenchSelection(location.hash, { settings: settings.id });
            }}>管理 Agent 选项</button>}
          </div>}
          {changedHome && <p className={css.hint}>更换工作区或 Agent 会撤回未派发的任务并创建新主会话。已有会话仍可查看。</p>}
          {template?.schedules && <label className={css.schedule}>
            <input type="checkbox" checked={includeSchedules} onChange={event => setIncludeSchedules(event.target.checked)} />
            <span>添加自动化（默认关闭）<small>{template.schedules.map(describeSchedule).join('、')} · {data?.timeZone}</small></span>
          </label>}
          {(options.error || action.error) && <div className={css.error} role="alert">{action.error || options.error}</div>}
          {bot && confirm ? <div className={css.confirm}>
            <p>删除「{bot.name}」及其记忆和自动化？已有会话会保留，正在执行的工作会继续运行。</p>
            <button type="button" onClick={() => setConfirm(false)}>取消</button>
            <button type="button" className={css.delete} onClick={() => void action.run(async () => {
              await command(runtime, 'bots.delete', { id: bot.id }); close();
            })}>确认删除</button>
          </div> : <div className={css.footer}>
            {bot ? <>
              <button type="button" className={css.danger} onClick={() => setConfirm(true)}>删除 Bot</button>
              <button type="button" className={css.ghost} onClick={() => void action.run(async () => {
                await command(runtime, 'bots.pause', { id: bot.id, paused: !bot.paused }); close();
              })}>{bot.paused ? '恢复 Bot' : '暂停 Bot'}</button>
            </> : (!name && !purpose || template) && <button type="button" className={css.ghost} onClick={() => setGallery(true)}><Icon name="memory" size={15} />浏览模板</button>}
            <span />
            <button type="button" className={css.ghost} onClick={close}>取消</button>
            <button type="submit" className={css.primary} disabled={!name.trim() || duplicate || !options.valid}>{bot ? '保存' : '创建'}</button>
          </div>}
        </fieldset>
      </form>}
    </dialog>
    {picking && runtime.renderView(WORKSPACE_DIRECTORY_PICKER, { onConfirm: addWorkspace, onCancel: () => setPicking(false) })}
  </>, document.body);
}
