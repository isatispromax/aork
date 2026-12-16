import { useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Bot } from './types.js';
import { command } from './data.js';
import { stamp, useAction } from './panel-parts.js';
import type { CleanupPreview, CleanupRecord } from './worker-types.js';
import css from './panel.module.css';
import styles from './workers.module.css';

type Props = { runtime: UiRuntime; bot: Bot };

export function WorkerCleanupSwitch({ runtime, bot }: Props) {
  const { busy, run, error } = useAction();
  const enabled = bot.workerCleanup !== false;
  if (!bot.homeDirectory) return null;
  return <>
    <button type="button" className={styles.toggle} role="switch" aria-checked={enabled}
      aria-label={bot.name + ' 自动清理 Worker 工作树'} disabled={busy}
      onClick={() => void run(() => command(runtime, 'bots.setWorkerCleanup', { id: bot.id, enabled: !enabled }))}>
      自动清理 · {enabled ? '开' : '关'}
    </button>
    {error && <span className={css.error} role="alert">{error}</span>}
  </>;
}

export function WorkerCleanup({ runtime, bot, records }: Props & { records: CleanupRecord[] }) {
  const { busy, run, error } = useAction();
  const [rows, setRows] = useState<CleanupPreview[]>();
  const [confirmed, setConfirmed] = useState<string>();
  const id = bot.id;
  const preview = async () => {
    setConfirmed(undefined);
    setRows(await runtime.command<CleanupPreview[]>('bots.previewWorkerCleanup', { id }, crypto.randomUUID()));
  };
  return <details className={styles.cleanup}>
    <summary>工作树清理 · {bot.workerCleanup === false ? '手动' : '自动'}</summary>
    <p className={css.hint}>仅清理已成功结束、已合入来源分支或闲置满 7 天的干净工作树。保留分支和对话。置顶会话可阻止清理。</p>
    <div className={styles.tools}>
      <WorkerCleanupSwitch bot={bot} runtime={runtime} />
      <button type="button" disabled={busy} onClick={() => void run(preview)}>{busy ? '检查中…' : '预览清理'}</button>
    </div>
    {error && <p role="alert" className={css.error}>{error}</p>}
    {rows?.length === 0 && <p className={css.hint}>暂无托管工作树。</p>}
    {rows?.map(row => <div key={row.sessionId} className={styles.row}>
      <strong>{row.branch}</strong>
      <p className={css.hint}>{row.reason}</p>
      {row.eligible && <div className={styles.tools}>
        {confirmed === row.sessionId ? <>
          <button type="button" disabled={busy} onClick={() => setConfirmed(undefined)}>取消</button>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            await runtime.command('bots.cleanWorker', { id, sessionId: row.sessionId }, crypto.randomUUID());
            await preview();
          })}>确认移除工作树</button>
        </> : <button type="button" onClick={() => setConfirmed(row.sessionId)}>清理</button>}
      </div>}
    </div>)}
    {records.length > 0 && <details>
      <summary>清理记录 · {records.length}</summary>
      {records.map(record => <p key={record.sessionId} className={css.hint}>
        {stamp(record.at)} · {record.state === 'removed' ? '已移除' : record.state === 'failed' ? '移除失败' : '已解除登记，待核实'}
        <br />{record.branch} · {record.reason}<br />{record.directory}
      </p>)}
    </details>}
  </details>;
}
