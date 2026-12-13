import { useState } from 'react';
import type { ViewProps } from '@aork/sdk/client';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import { useArchivePolicy, sessionTitle } from './data.js';
import { useBrowserData } from './browser-data.js';
import { selectSession, useSessionManagement } from './session-management.js';
import { relativeTime } from './session-rows.js';
import { useFollowupMode } from './followup.js';
import styles from './session-settings.module.css';

/** The Sessions section of the settings layer, as other parts of this Plugin name its entry. */
export const SESSION_SETTINGS_SECTION = 'sessions:settings';
/** Day counts offered as they are; any other count is entered under 自定义. */
const PRESET_DAYS: readonly number[] = [0, 1, 3, 7, 14, 30];
const CUSTOM = 'custom';
/** Above this many archived Sessions the list offers to filter them by name. */
const FILTER_THRESHOLD = 8;
const DAY_LIMIT = 3650;

/** The choice the select shows for a saved rule: a preset's own number, or 自定义 for any other. */
function choiceOf(inactiveDays: number): string { return PRESET_DAYS.includes(inactiveDays) ? String(inactiveDays) : CUSTOM; }
/** How long ago an instant lies, in the Workspace browser's compact units followed by 前; nothing
 * for an instant there is none of. */
function ago(iso: string | undefined, now: number): string | undefined {
  const time = relativeTime(iso, '', now);
  return !time ? undefined : time === '刚刚' ? time : `${time}前`;
}

/** Settings → 会话: the automatic archival rule, and the archived Sessions the Workspace browser
 * no longer lists. A title opens that Session's read-only view; restoring one counts as activity. */
export function SessionSettings({ runtime }: ViewProps) {
  const { projection } = useBrowserData(runtime);
  const rule = useArchivePolicy(runtime);
  const followup = useFollowupMode(runtime.bootstrap.access.identity ?? '');
  const management = useSessionManagement(runtime);
  const [choice, setChoice] = useState<string>();
  // What the reader typed under 自定义; undefined until then, so a saved custom count shows as it is.
  const [customDays, setCustomDays] = useState<string>();
  const [filter, setFilter] = useState('');
  const policy = rule.policy;
  // The select follows the saved rule until the reader picks something else.
  const selected = choice ?? (policy ? choiceOf(policy.inactiveDays) : '');
  // Whether what the select shows is the rule in force, rather than a choice not saved yet.
  const settled = policy !== undefined && selected === choiceOf(policy.inactiveDays);
  const savedCustom = policy && !PRESET_DAYS.includes(policy.inactiveDays) ? String(policy.inactiveDays) : '';
  const typed = customDays ?? savedCustom;
  const days = Number(typed);
  const validDays = typed !== undefined && typed.trim() !== '' && Number.isInteger(days) && days >= 1 && days <= DAY_LIMIT;
  const now = Date.now();
  const archived = (projection?.sessions ?? []).filter(({ session }) => session.status === 'archived')
    .sort((a, b) => Date.parse(b.session.updatedAt ?? b.session.createdAt) - Date.parse(a.session.updatedAt ?? a.session.createdAt));
  const showFilter = archived.length > FILTER_THRESHOLD || (archived.length > 0 && filter !== '');
  const needle = filter.trim().toLowerCase();
  const shown = needle ? archived.filter(({ session }) => `${sessionTitle(session)}\n${session.workspace.name}`.toLowerCase().includes(needle)) : archived;

  async function choose(value: string) {
    if (value === CUSTOM) { setCustomDays(undefined); setChoice(CUSTOM); return; }
    setChoice(value);
    // A choice that could not be saved is not a rule: the select goes back to what is saved.
    if (!await rule.save(Number(value))) setChoice(undefined);
  }

  return <div className={styles.root}>
    <section className={styles.card} aria-label="交互行为">
      <div className={styles.row}>
        <div className={styles.text}>
          <strong>{runtime.renderIcon?.('followup')}交互行为</strong>
          <span>Agent 工作时，按 Enter 将消息加入队列，或直接引导当前任务。不支持引导的 Agent 会使用队列。</span>
        </div>
        <select className={styles.select} aria-label="交互行为" value={followup.mode}
          onChange={event => followup.save(event.target.value === 'guide' ? 'guide' : 'queue')}>
          <option value="queue">队列</option>
          <option value="guide">引导</option>
        </select>
      </div>
    </section>
    <section className={styles.card} aria-label="自动归档规则">
      <div className={styles.row}>
        <div className={styles.text}>
          <strong>{runtime.renderIcon?.('auto-archive')}自动归档</strong>
          {!policy && <span>正在读取…</span>}
          {policy?.inactiveDays === 0 && <span>不会自动归档会话。</span>}
          {policy && policy.inactiveDays > 0 && <span>距最后一次活动满 {policy.inactiveDays} 天后归档；发送消息、收到回复或重命名都算活动。置顶的会话、运行尚未结束的会话，以及还有排队输入的会话不会归档。</span>}
        </div>
        <div className={styles.control}>
          <select className={styles.select} aria-label="自动归档" value={selected} disabled={!policy || rule.saving} onChange={event => void choose(event.target.value)}>
            {!policy && <option value="">读取中…</option>}
            <option value="0">不自动归档</option>
            {PRESET_DAYS.filter(value => value > 0).map(value => <option key={value} value={String(value)}>{value} 天</option>)}
            <option value={CUSTOM}>自定义…</option>
          </select>
          {selected === CUSTOM && <>
            <input className={styles.input} type="number" inputMode="numeric" min={1} max={DAY_LIMIT} step={1} aria-label="自定义天数" value={typed} disabled={rule.saving}
              onChange={event => setCustomDays(event.target.value)} onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && validDays) { event.preventDefault(); void rule.save(days); }
              }} />
            <button type="button" className={styles.button} disabled={rule.saving || !validDays} onClick={() => void rule.save(days)}>{rule.saving ? '正在保存…' : '保存'}</button>
          </>}
        </div>
      </div>
      {(rule.status && settled || rule.error || policy?.inactiveDays) && <p className={styles.note}>
        {rule.status && settled && <span role="status">{rule.status} · </span>}
        {rule.error && <span role="alert">{rule.error} · </span>}
        {policy?.inactiveDays && <span>上次自动归档：{ago(policy.lastAutoArchiveAt ?? undefined, now) ?? '尚未归档过会话'}</span>}
      </p>}
    </section>
    <section className={styles.card} aria-label="已归档会话">
      <div className={styles.cardHead}>
        <h3>{runtime.renderIcon?.('archive')}已归档会话 <span className={styles.count}>{archived.length}</span></h3>
        {showFilter && <input className={styles.input} type="search" aria-label="筛选已归档会话" placeholder="按名称筛选" value={filter} onChange={event => setFilter(event.target.value)} />}
      </div>
      {!archived.length ? <p className={styles.empty}>没有已归档的会话。</p>
        : !shown.length ? <p className={styles.empty}>没有匹配的已归档会话。</p>
        : <ul className={styles.list} role="list" aria-label="已归档会话">
          {shown.map(({ session }) => <li key={session.id} className={styles.item}>
            <button type="button" className={styles.title} title={`${session.workspace.name} / ${sessionTitle(session)}`} onClick={() => selectSession(session)}>{sessionTitle(session)}</button>
            <span className={styles.workspace}>{session.workspace.name}</span>
            <span className={styles.time}>{ago(session.updatedAt ?? session.createdAt, now)}</span>
            <button type="button" className={styles.restore} aria-label={`恢复会话 ${sessionTitle(session)}`} disabled={management.busy} onClick={() => void management.restore(session)}>恢复</button>
            <button type="button" className={styles.remove} aria-label={`删除会话 ${sessionTitle(session)}`} disabled={management.busy} onClick={() => management.requestDelete(session)}>删除</button>
          </li>)}
        </ul>}
      {management.feedback}
    </section>
    {management.dialog}
  </div>;
}

/** The top menu's way to the archived Sessions, which the Workspace browser no longer lists: the
 * settings layer opens on the Sessions section. The address key is the public selection contract. */
export function ArchivedSessionsMenu() {
  return <button type="button" role="menuitem" onClick={() => { location.hash = withWorkbenchSelection(location.hash, { settings: SESSION_SETTINGS_SECTION }); }}>已归档会话…</button>;
}
