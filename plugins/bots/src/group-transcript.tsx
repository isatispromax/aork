import { useLayoutEffect, useRef } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { SESSION_REPLY_BODY, type SessionReplyBodyContext } from '@aork/contracts/session';
import { PERMISSION_FORM, type PendingIndex, type InteractionTarget } from '@aork/contracts/interaction';
import { STRUCTURED_FORM } from '@aork/contracts/structured-input';
import { openSessionAtEnd, openWorkbenchItem } from '@aork/contracts/workbench';
import { activeJob } from './group-data.js';
import { stamp } from './panel-parts.js';
import { BotAvatar } from './setup-avatar.js';
import type { GroupMember } from './group-types.js';
import type { Job, Post } from './types.js';
import styles from './group.module.css';

const states: Record<Job['status'], string> = {
  pending: '排队中', starting: '正在启动', running: '正在处理', completed: '已完成', failed: '执行失败', cancelled: '已取消',
};

type Request = PendingIndex['items'][number];

export function Approval({ runtime, job, request, close }: {
  runtime: UiRuntime; job: Job; request: Request; close(): void;
}) {
  const form = request.kind === 'form';
  const contract = form ? STRUCTURED_FORM : PERMISSION_FORM;
  // A legacy replacement may follow the browser URL and show an unrelated
  // request. Only embed providers that understand explicit request targeting.
  const embedded = runtime.bootstrap.ui.providers[contract] === (form ? 'interactions:form' : 'interactions:permission');
  return <section className={styles.request} aria-label="待处理请求">
    {embedded && runtime.renderView(contract, { sessionId: job.sessionId, requestId: request.id } satisfies InteractionTarget)}
    <button type="button" className={styles.requestLink} onClick={() => {
      close();
      openWorkbenchItem(job, form ? 'input' : 'interaction', request.id);
    }}>{embedded ? '在会话中查看' : (form ? '补充信息 · ' : '处理权限请求 · ') + request.title} ↗</button>
  </section>;
}

export function Transcript({ runtime, posts, bots, close, quote, stop, busy, search, remember, requests, pendingError }: {
  runtime: UiRuntime; posts: Post[] | undefined; bots: GroupMember[]; close(): void;
  requests: Request[]; pendingError: boolean; remember(post: Post, botId: string, text: string): void;
  quote(post: Post, botId?: string): void; stop(botId: string): void; busy: boolean; search: string;
}) {
  const renderer = runtime.listExtensions(SESSION_REPLY_BODY)[0];
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastId = useRef<string | undefined>(undefined);
  // Markdown may grow after the posts update, for example on a streamed code block or image load.
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !content.current) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = viewport.current;
    const latest = posts?.at(-1)?.id;
    if (node && (follow.current || latest !== lastId.current)) {
      follow.current = true;
      node.scrollTop = node.scrollHeight;
    }
    lastId.current = latest;
  }, [posts, requests]);
  return <div className={styles.history} role="log" aria-label="群聊记录" ref={viewport} onScroll={event => {
    const node = event.currentTarget;
    follow.current = node.scrollHeight - node.clientHeight - node.scrollTop < 36;
  }}>
    {!posts?.length && <div className={styles.empty}>{posts ? search ? '没有匹配的消息' : <>
      <strong>一起处理一个任务</strong><span>选择回复成员，或在消息开头输入 @成员名。</span>
    </> : '正在加载群聊…'}</div>}
    {pendingError && <p className={styles.warning}>暂时无法查看待处理请求，请打开会话确认。</p>}
    <div ref={content}>{posts?.map(post => <article key={post.id}>
      <time dateTime={post.createdAt}>{stamp(post.createdAt)}{post.automationName && ' · 自动化 · ' + post.automationName}</time>
      <div className={styles.question}>
        <button type="button" disabled={busy} onClick={() => quote(post)}>引用</button>
        <div className={styles.user}>
          {post.replyTo && <small className={styles.quoted}>回复 · {post.replyTo.excerpt}</small>}
          {post.text && <p>{post.text}</p>}
          {post.attachments?.map((item, index) => <small className={styles.file} key={index}>
            {item.kind === 'image' ? '图片' : '附件'} · {item.filename}
          </small>)}
        </div>
      </div>
      {post.jobs.map(job => {
        const bot = bots.find(item => item.id === job.botId);
        const text = job.preview ?? job.reply;
        return <section key={job.id} className={styles.reply}>
          {job.requestedBy && <small className={styles.peer}>{job.requestedBy.name} 邀请 {job.botName} 协作</small>}
          <div className={styles.byline}>
            <BotAvatar avatar={bot?.avatar ?? '🤖'} look={bot} size={23} />
            <strong>{job.botName}</strong>
            <small>{states[job.status]}</small>
            <div className={styles.jobActions}>
              {activeJob(job) && <button type="button" disabled={busy} onClick={() => stop(job.botId)} aria-label={'停止 ' + job.botName}>停止</button>}
              {bot && !bot.paused && <button type="button" disabled={busy} onClick={() => quote(post, job.botId)} aria-label={'回复 ' + job.botName}>回复</button>}
              {bot && !bot.paused && job.status === 'completed' && <button type="button" disabled={busy}
                onClick={() => remember(post, job.botId, job.reply)}>记为事项</button>}
              <button type="button" onClick={() => { close(); openSessionAtEnd(job); }}>打开会话 ↗</button>
            </div>
          </div>
          {job.status === 'running' && requests.filter(item => item.sessionId === job.sessionId).map(request =>
            <Approval key={request.id} runtime={runtime} job={job} request={request} close={close} />)}
          {text && <div className={styles.replyBody}>
            {renderer ? runtime.renderExtension(SESSION_REPLY_BODY, renderer.id, {
              text, streaming: job.status === 'running',
            } satisfies SessionReplyBodyContext) : <p className={styles.plain}>{text}</p>}
          </div>}
          {job.error && <p className={styles.warning}>{job.error}</p>}
        </section>;
      })}
      {post.remoteAsks?.map(ask => {
        const member = bots.find(bot => bot.id === ask.botId);
        return <section key={ask.id} className={styles.reply}>
          <div className={styles.byline}>
            <BotAvatar avatar={member?.avatar ?? '🤖'} look={member} size={23} />
            <strong>{ask.name}</strong>
            <small title={member && 'host' in member ? member.host : undefined}>远程 · {states[ask.status]}</small>
          </div>
          {ask.reply && ask.status === 'completed' && <div className={styles.replyBody}>
            {renderer ? runtime.renderExtension(SESSION_REPLY_BODY, renderer.id, {
              text: ask.reply, streaming: false,
            } satisfies SessionReplyBodyContext) : <p className={styles.plain}>{ask.reply}</p>}
          </div>}
          {ask.error && <p className={styles.warning}>{ask.error}</p>}
        </section>;
      })}
    </article>)}</div>
  </div>;
}
