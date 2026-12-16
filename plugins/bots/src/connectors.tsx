import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot, BotsOverview } from './types.js';
import { command, openBot } from './data.js';
import { AppAccess } from './apps.js';
import { Fold, Icon, stamp, useAction, useSubmit } from './panel-parts.js';
import {
  connectorInput, credentialName, eventLabels, providers, sources,
  type Connector, type ConnectorRule, type Delivery, type Source, type Trigger,
} from './connector-model.js';
import css from './panel.module.css';
import styles from './connector.module.css';

type Props = { runtime: UiRuntime; bot: Bot; data: BotsOverview };
type CardProps = Props & { item: Connector };
const replies: Record<Delivery['state'], string> = {
  local: '仅在 Aork', sent: '已回传', pending: '等待回传', uncertain: '请核对回传结果', skipped: '未回传',
};

function Add({ runtime, bot, close }: Pick<Props, 'runtime' | 'bot'> & { close(): void }) {
  const [provider, setProvider] = useState<Source>('github');
  const spec = providers[provider];
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  return <form className={css.editor} onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void run(async () => {
      const result = connectorInput.safeParse({
        provider, botId: bot.id, scope: values.get('scope'), owner: values.get('owner') ?? '',
        handle: values.get('handle') ?? '', reply: values.has('reply'),
      });
      if (!result.success) throw new Error('请检查来源范围、提及名和所有者 ID。GitHub、Telegram 和 Discord 请使用数字用户 ID。');
      await submit('bots.addConnector', result.data);
      close();
    });
  }}>
    <h3>添加连接</h3>
    <label>服务<select value={provider} onChange={event => setProvider(event.target.value as Source)}>
      {sources.map(value => <option key={value} value={value}>{providers[value].title}</option>)}
    </select></label>
    <div key={provider} className={styles.stack}>
      <label>{spec.scope}<input name="scope" required maxLength={180} placeholder={spec.example} /></label>
      {spec.mention && <>
        <label>{spec.mention}<input name="handle" required maxLength={64} placeholder="不含 @" /></label>
        <label>你的用户 ID<input name="owner" required maxLength={100} placeholder="使用服务中的唯一 ID，非显示名" /></label>
        <label className={css.checkbox}><input type="checkbox" name="reply" />把 Bot 的最终回复发回提问处</label>
        <p className={css.hint}>启用回传后，原频道或问题的读者可能看到工作区信息。请仅对可信来源开启。</p>
      </>}
      {provider === 'telegram' && <p className={css.hint}>需要独占 Bot 令牌。只处理指定聊天，将确认收到该 Bot 的所有更新。</p>}
      {provider === 'gmail' && <p className={css.hint}>读取匹配邮件的发件人和主题。使用 Gmail 只读权限。</p>}
      {provider === 'calendar' && <p className={css.hint}>在日程开始前 15 分钟内读取标题和开始时间。</p>}
      {provider === 'webhook' && <p className={css.hint}>调用沿用 Aork 登录和请求校验。仅支持已授权客户端。</p>}
    </div>
    {error && <p className={css.error} role="alert">{error}</p>}
    <div className={css.actions}>
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button className={css.primary} disabled={busy}>添加并保持暂停</button>
    </div>
  </form>;
}

function Askers({ runtime, item }: CardProps) {
  const { busy, run, error } = useAction();
  const manage = (actor: string, allow: boolean) => command(runtime, 'bots.manageAsker', { id: item.id, actor, allow });
  return <details className={styles.details} open={item.requests.length > 0 || undefined}>
    <summary>谁可以提问 · {1 + item.allowed.length}{item.requests.length ? '（' + item.requests.length + ' 项申请）' : ''}</summary>
    <div className={styles.stack}>
      <p className={css.hint}>获准用户可通过你的 Agent 和工作区权限发起任务。添加后请对方重新提问。</p>
      <span className={styles.name}>{item.owner} · 所有者</span>
      {item.allowed.map(actor => <div key={actor} className={css.actions}>
        <span className={styles.name}>{actor}</span>
        <button disabled={busy} onClick={() => void run(() => manage(actor, false))}>移除</button>
      </div>)}
      {item.allowed.length > 0 && <div className={css.actions}><button disabled={busy}
        onClick={() => void run(() => command(runtime, 'bots.clearAskers', { id: item.id }))}>仅保留我</button></div>}
      {item.requests.map(({ actor, at }) => <div key={actor} className={css.actions}>
        <span className={styles.name}>{actor} · {stamp(at)}</span>
        <button disabled={busy} onClick={() => void run(() => manage(actor, false))}>拒绝</button>
        <button disabled={busy} onClick={() => void run(() => manage(actor, true))}>允许</button>
      </div>)}
      <form className={css.actions} onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const actor = String(new FormData(form).get('actor')).trim();
        void run(async () => { await manage(actor, true); form.reset(); });
      }}>
        <label className={styles.name}><input required name="actor" aria-label="允许提问的用户 ID" placeholder="用户 ID" maxLength={100} /></label>
        <button disabled={busy}>添加用户</button>
      </form>
      {error && <p className={css.error} role="alert">{error}</p>}
    </div>
  </details>;
}

function Rules({ item, runtime }: CardProps) {
  const { busy, run, error } = useAction();
  const submit = useSubmit(runtime);
  const [editing, edit] = useState<ConnectorRule | 'new'>();
  const current = editing === 'new' ? undefined : editing;
  const options = providers[item.provider].events;
  return <details className={styles.details}>
    <summary>事件自动化 · {item.rules.length}</summary>
    <div className={styles.stack}>
      <p className={css.hint}>来源内的所有用户都可能触发事件，按顺序运行第一条匹配的规则。结果仅在 Aork 中显示。</p>
      {item.rules.map(({ id, ...rule }) => <div className={styles.rule} key={id}>
        <strong>{eventLabels[rule.event]}{rule.contains && ' · ' + rule.contains}</strong>
        <p className={css.prompt}>{rule.prompt}</p>
        <div className={css.actions}>
          <button disabled={busy} onClick={() => void run(async () => {
            await command(runtime, 'bots.deleteConnectorRule', { id: item.id, ruleId: id });
            if (id === current?.id) edit(undefined);
          })}>删除</button>
          <button disabled={busy} onClick={() => edit({ id, ...rule })}>编辑</button>
          <button disabled={busy} onClick={() => void run(() => command(runtime, 'bots.saveConnectorRule', {
            id: item.id, ruleId: id, rule: { ...rule, enabled: !rule.enabled },
          }))}>{rule.enabled ? '暂停规则' : '启用规则'}</button>
        </div>
      </div>)}
      {editing ? <form key={current?.id ?? 'new'} className={styles.stack} onSubmit={event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const rule = { event: values.get('event') as Trigger, contains: values.get('contains'), prompt: values.get('prompt'), enabled: values.has('enabled') };
        void run(async () => {
          await submit('bots.saveConnectorRule', { id: item.id, ...(current && { ruleId: current.id }), rule });
          edit(undefined);
        });
      }}>
        <label>当发生<select name="event" defaultValue={current?.event}>{options.map(key => <option key={key} value={key}>{eventLabels[key]}</option>)}</select></label>
        <label>包含文字<input name="contains" defaultValue={current?.contains} maxLength={120} placeholder="可选，留空匹配全部" /></label>
        <label>执行任务<textarea name="prompt" defaultValue={current?.prompt} required maxLength={2000} rows={3} /></label>
        <label className={css.checkbox}><input name="enabled" type="checkbox" defaultChecked={current?.enabled} />启用规则</label>
        <div className={css.actions}>
          <button type="button" disabled={busy} onClick={() => edit(undefined)}>取消</button>
          <button className={css.primary} disabled={busy}>保存规则</button>
        </div>
      </form> : <div className={css.actions}><button disabled={busy} onClick={() => edit('new')}>添加规则</button></div>}
      {error && <p className={css.error} role="alert">{error}</p>}
    </div>
  </details>;
}

function Connection(props: CardProps) {
  const { item, runtime, bot } = props;
  const { id, provider, enabled } = item;
  const source = providers[provider];
  const { busy, run, error } = useAction();
  const [confirm, setConfirm] = useState(false);
  return <section className={css.editor} aria-label={source.title + ' 连接'}>
    <p className={css.hint}>{enabled ? '已启用' : '已暂停'}{item.checkedAt && ' · 上次同步 ' + stamp(item.checkedAt)}</p>
    {source.mention && <p className={css.hint}>在消息或标题开头{['discord', 'slack'].includes(provider) ? '提及 Bot ' : '输入 @'}{item.handle}。
      {provider === 'linear' && '也可在创建问题时添加标签 bot:' + item.handle + '。'}
      {['slack', 'discord', 'telegram'].includes(provider) && '一对一私信可直接提问。'}
      {provider === 'telegram' && '群组中可直接回复该 Bot 的消息。'}
      {item.reply ? '原频道或问题的读者可能看到工作区信息。' : '回复仅在 Aork 中显示。'}</p>}
    {source.mention && <label className={css.checkbox}>
      <input type="checkbox" checked={item.reply} disabled={busy} onChange={event => {
        const reply = event.target.checked;
        void run(() => command(runtime, 'bots.setConnectorReply', { id, reply }));
      }} />向提问处回传最终回复
    </label>}
    {provider === 'webhook' && <p className={css.hint}>使用已登录客户端提交 <code>bots.triggerWebhook</code>，参数为 <code>{JSON.stringify({ id, eventId: 'build-47', text: '内容' })}</code>。每次新事件请使用不同的编号。</p>}
    {item.lastError && <p className={css.error} role="status">{item.lastError}</p>}
    <form className={styles.stack} onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const token = String(new FormData(form).get('token') ?? '').trim();
      void run(async () => {
        if (token) {
          await runtime.command('bots.authorizeConnector', { id, token }, crypto.randomUUID());
          form.reset();
        }
        await command(runtime, 'bots.toggleConnector', { id, enabled: !enabled });
      });
    }}>
      {!enabled && source.auth && <>
        <label>{source.auth}<input type="password" name="token" autoComplete="off" maxLength={8192} placeholder="留空沿用现有令牌" /></label>
        <p className={css.hint}>填写的令牌仅保存在当前宿主进程。重启后，请重新填写或设置宿主环境变量 <code>{credentialName(id)}</code>。</p>
      </>}
      <div className={css.actions}>
        <button type="button" disabled={busy} onClick={() => setConfirm(!confirm)}>{confirm ? '取消' : '移除连接'}</button>
        {confirm ? <button className={css.danger} type="button" disabled={busy}
          onClick={() => void run(() => command(runtime, 'bots.deleteConnector', { id }))}>确认移除</button>
          : <button disabled={busy || (!enabled && bot.paused)} className={enabled ? '' : css.primary}>{enabled ? '暂停连接' : '启用连接'}</button>}
      </div>
    </form>
    {error && <p className={css.error} role="alert">{error}</p>}
    {source.mention && <Askers {...props} />}
    <Rules {...props} />
    {item.deliveries.length > 0 && <details className={styles.details}><summary>最近记录 · {item.deliveries.length}</summary>
      {item.deliveries.map(d => <button key={d.jobId} className={css.record} onClick={() => openBot(bot, d)}>
        <span className={css.title}>{eventLabels[d.event]} · {d.actor}</span>
        <small>{stamp(d.at)} · {replies[d.state]}</small>
      </button>)}
    </details>}
  </section>;
}

export function Connectors(props: Props & { active?: boolean }) {
  const list = props.data.connectors?.filter(c => c.botId === props.bot.id) ?? [];
  const [adding, add] = useState(false);
  return <div className={styles.list}>
    {adding ? <Add runtime={props.runtime} bot={props.bot} close={() => add(false)} /> : <>
      <div className={css.actions}>
        <span className={css.hint}>{list.length} 个连接</span>
        <button type="button" onClick={() => add(true)}><Icon name="plus" />添加连接</button>
      </div>
      {!list.length && <div className={css.intro}>
        <strong>从常用服务接收任务</strong>
        <p>在 GitHub、Slack、Linear、Telegram 或 Discord 里提问，也可以用邮件、日程或 Webhook 触发任务。</p>
        <p>由宿主直接连接服务。请先核对 Agent 权限，外部消息会发送给 Agent。</p>
      </div>}
      {props.active !== false && <AppAccess runtime={props.runtime} bot={props.bot} />}
      {list.map(item => <Fold title={providers[item.provider].title + ' · ' + item.scope} key={item.id} count={item.requests.length}>
        <Connection item={item} {...props} />
      </Fold>)}
    </>}
  </div>;
}
