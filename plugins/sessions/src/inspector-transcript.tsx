import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { WorkflowAgentDetail } from '@aork/contracts/session';
import { workflowAgentDetailSchema } from '@aork/contracts/session';
import { defaultConversationDisplay, type ConversationDisplayMode } from '@aork/contracts/workbench';
import type { UiRuntime } from '@aork/sdk/client';
import { buildAgentTranscript } from './agent-transcript-model.js';
import { useTranscriptFollow } from './transcript-follow.js';
import { ConversationBlocks, ConversationReplyActions, ConversationUserMessage, formatWorkDuration, RunningStatus } from './turn.js';
import conversationCss from './conversation.module.css';
import css from './turn.module.css';
import inspectorCss from './workflow-inspector.module.css';

const refreshInterval = 1200;
const decoder = new TextDecoder();
type Entry = WorkflowAgentDetail['entries'][number];

export function useInspectorTranscript(runtime: UiRuntime, resource: string, sessionId: string | null, turnId: string | undefined,
  toolCallId: string | undefined, agentId: string | undefined, follow: boolean) {
  const identity = runtime.bootstrap.access.identity;
  const key = sessionId && turnId && toolCallId ? JSON.stringify([identity, resource, sessionId, turnId, toolCallId, agentId]) : undefined;
  const [snapshot, setSnapshot] = useState<{ key: string; encoded?: string; detail?: WorkflowAgentDetail; failed?: boolean }>();
  useEffect(() => {
    if (!key || !sessionId || !turnId || !toolCallId) return;
    const snapshotKey = key;
    const parameters = { sessionId, turnId, toolCallId, ...(agentId === undefined ? {} : { agentId }) };
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const response = await runtime.resource(resource, parameters);
        if (!active) return;
        const encoded = decoder.decode(response.bytes);
        const detail = workflowAgentDetailSchema.parse(JSON.parse(encoded));
        setSnapshot(previous => previous?.key === snapshotKey && previous.encoded === encoded && !previous.failed
          ? previous : { key: snapshotKey, encoded, detail });
      } catch {
        if (active) setSnapshot(previous => previous?.key === snapshotKey ? { ...previous, failed: true } : { key: snapshotKey, failed: true });
      } finally {
        if (active && follow) timer = setTimeout(() => { void read(); }, refreshInterval);
      }
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [runtime, resource, sessionId, turnId, toolCallId, agentId, follow, key]);
  const current = snapshot?.key === key ? snapshot : undefined;
  return { detail: current?.detail, failed: current?.failed ?? false, loading: Boolean(key && !current) };
}

export function InspectorTranscriptViewport({ running, children }: { running: boolean; children: ReactNode }) {
  const followedLive = useRef(false);
  const enabled = running || followedLive.current;
  const follow = useTranscriptFollow(enabled);
  useLayoutEffect(() => { followedLive.current ||= running; }, [running]);
  return <div ref={follow.body} className={conversationCss.scrollBody} data-following-tail={enabled && !follow.away || undefined} role="region" aria-label="会话记录" tabIndex={0}>
    <div className={conversationCss.column} data-conversation-column>{children}</div>
  </div>;
}

function resultReply(text: string): string {
  if (!/^[\[{]/u.test(text.trimStart())) return text;
  try { JSON.parse(text); }
  catch { return text; }
  return `\`\`\`json\n${text}\n\`\`\``;
}

export function InspectorTranscript({ turnId, recordKey, entries, prompt, report, reportTruncated, running, mode = defaultConversationDisplay,
  label = '执行记录', empty, failed, truncated, durationMs, completed = !running }: {
  turnId: string;
  recordKey: string;
  entries?: readonly Entry[] | undefined;
  prompt?: string | undefined;
  report?: string | undefined;
  reportTruncated?: boolean | undefined;
  running: boolean;
  completed?: boolean;
  durationMs?: number | undefined;
  mode?: ConversationDisplayMode | undefined;
  label?: string;
  empty: string;
  failed?: boolean;
  truncated?: boolean;
}) {
  const blocks = useMemo(() => buildAgentTranscript(entries ?? [], report, running, turnId, recordKey, reportTruncated),
    [entries, report, running, turnId, recordKey, reportTruncated]);
  const copyText = blocks.flatMap(block => block.kind === 'assistant' ? [block.text] : []).join('\n\n');
  const workLabel = durationMs !== undefined ? `已工作 ${formatWorkDuration(durationMs)}`
    : blocks.length > 1 || blocks[0]?.kind === 'process' ? '工作过程' : undefined;
  const hadContent = useRef(false);
  useLayoutEffect(() => { hadContent.current ||= blocks.length > 0; }, [blocks.length]);

  return <article className={css.turn} data-inspector-transcript>
    {prompt?.trim() && <ConversationUserMessage text={prompt} label="交给子代理的任务" copyLabel="复制子代理的任务" />}
    <section className={css.agentColumn} aria-label={label}>
      <ConversationBlocks turnId={turnId} blocks={blocks} mode={mode} workKey={`${recordKey}:work`}
        completed={completed} workLabel={completed && blocks.length ? workLabel : undefined}
        revealNewBlocks={hadContent.current} formatFinal={resultReply} />
      {running && blocks.length > 0 && <RunningStatus />}
      {!blocks.length && <p className={inspectorCss.message} role="status">{empty}</p>}
      {!running && copyText && <footer className={css.tail}><ConversationReplyActions text={copyText} /></footer>}
      {truncated && <p className={inspectorCss.message}>当前显示部分输出。</p>}
      {failed && blocks.length > 0 && <p className={inspectorCss.message} role="status">执行记录更新失败。</p>}
    </section>
  </article>;
}
