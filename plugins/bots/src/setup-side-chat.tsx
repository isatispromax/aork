import { useId, useRef, useState } from 'react';
import { AGENT_SETTINGS_SECTIONS, type UiRuntime } from '@aork/sdk/client';
import type { AgentsOverview } from '@aork/contracts/agent';
import { newChat } from './data.js';
import { Icon, useAction } from './panel-parts.js';
import { agentOptions } from './setup-form.js';
import type { AgentChoice } from './setup-launch.js';
import type { Bot } from './types.js';
import css from './setup.module.css';

export function SideChatButton({ runtime, bot, label, disabled }: {
  runtime: UiRuntime; bot: Bot; label: string; disabled?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const [choices, setChoices] = useState<AgentChoice[]>();
  const action = useAction();
  function open(choice?: AgentChoice) {
    void action.run(async () => {
      const agent = choice && (choice.id.startsWith('profile:') ? { profileId: choice.id.slice(8) } : { providerId: choice.providerId });
      await newChat(runtime, bot, agent);
      panel.current?.hidePopover();
    });
  }
  async function load() {
    const managed = [...runtime.listExtensions(AGENT_SETTINGS_SECTIONS), ...runtime.listExtensions('aork.settings.sections@1')]
      .some(extension => extension.id === 'agent-proxy:agent-proxy');
    const overview = await runtime.query<AgentsOverview>('agents.overview', { cache: 'reload' });
    setChoices(agentOptions(overview, managed).filter(option => option.id !== 'profile:' + bot.profileId));
  }
  const locked = bot.paused || disabled || action.busy;
  return <div className={css.sideChat}>
    <button type="button" className={css.icon} aria-label={label} title={label} disabled={locked} onClick={() => open()}>
      <Icon name="plus" />
    </button>
    <button type="button" className={css.icon} aria-label={'为 ' + bot.name + ' 选择其他 Agent'} title="使用其他 Agent 新建会话"
      disabled={locked} popoverTarget={id} onClick={event => {
        const node = panel.current;
        if (!node || node.matches(':popover-open')) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        node.style.left = Math.max(8, Math.min(rect.left - 20, innerWidth - 260)) + 'px';
        node.style.top = Math.max(8, Math.min(rect.bottom + 5, innerHeight - 278)) + 'px';
        node.showPopover();
        void action.run(load);
      }}><Icon name="chevron" size={12} /></button>
    <div id={id} ref={panel} popover="auto" className={css.sideMenu}>
      <strong>新建独立会话</strong>
      <button type="button" disabled={locked} onClick={() => open()}>{bot.providerId} · Bot 默认</button>
      {choices?.map(choice => <button key={choice.id} type="button" disabled={locked || choice.disabled}
        onClick={() => open(choice)}>{choice.label}</button>)}
      {action.error ? <p className={css.error} role="alert">{action.error}</p> :
        <small>{!choices && action.busy ? '正在检测…' : choices?.length ? '只用于这个会话，不更改 Bot 默认设置。' : '未检测到其他 Agent 配置。'}</small>}
    </div>
    {action.error && <div role="alert" className={css.error}>{action.error}</div>}
  </div>;
}
