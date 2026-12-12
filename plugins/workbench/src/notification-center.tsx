import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { pendingIndexSchema, type PendingIndex } from '@aork/contracts/interaction';
import { backgroundTaskIndexSchema, SESSION_BACKGROUND_TASK_INDEX, sessionReferencesSchema, type BackgroundTaskIndex } from '@aork/contracts/session';
import { unreadPageSchema } from '@aork/contracts/workbench';
import { withWorkbenchSelection } from '@aork/contracts/workspace';
import { useSaved } from './saved-snapshot.js';
import styles from './notification-center.module.css';

const newestReplies = { order: 'newest' };
const backgroundEvents = ['sessions.toolChanged', 'sessions.turnChanged', 'sessions.runChanged', 'sessions.sessionChanged', 'sessions.archived', 'sessions.deleted'];
const backgroundStatus: Record<BackgroundTaskIndex['items'][number]['status'], string> = {
    pending: '等待中', running: '运行中', paused: '已暂停', completed: '已完成', failed: '失败', cancelled: '已取消', unknown: '状态未知',
};

export function useUnreadReplies(runtime: UiRuntime, after = '') {
    return useSaved(runtime, 'workbench.unread', unreadPageSchema.parse, after ? { ...newestReplies, after } : newestReplies);
}

export function MarkAllRepliesRead({ runtime, throughActivityId, unavailable, restoreFocus }: {
    runtime: UiRuntime;
    throughActivityId: string;
    unavailable?: boolean;
    restoreFocus?(): void;
}) {
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(false);
    const attempt = useRef<{ throughActivityId: string; commandId: string } | null>(null);

    async function markAll(shouldRestoreFocus: boolean) {
        if (saving || unavailable) return;
        if (shouldRestoreFocus) restoreFocus?.();
        const request = attempt.current ?? { throughActivityId, commandId: crypto.randomUUID() };
        attempt.current = request;
        setSaving(true);
        setError(false);
        try {
            await runtime.command('workbench.markAllRead', { throughActivityId: request.throughActivityId }, request.commandId);
            attempt.current = null;
        } catch {
            setError(true);
        } finally {
            setSaving(false);
        }
    }

    return <span className={styles.markAll}>
        <button className={styles.action} type="button" aria-disabled={saving || unavailable}
            onClick={event => void markAll(document.activeElement === event.currentTarget)}>
            {saving ? '正在标记…' : '全部标为已读'}
        </button>
        {error && <span className={styles.actionError} role="alert">标记失败，请重试。</span>}
    </span>;
}

function Bell({ size = 17 }: { size?: number }) {
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 17.5h16l-1.6-2a4 4 0 0 1-.9-2.5V9a5.5 5.5 0 0 0-11 0v4a4 4 0 0 1-.9 2.5zM10 20.5a2.1 2.1 0 0 0 4 0" />
    </svg>;
}

type NoticePage = { count: number; items: readonly unknown[]; next?: string | undefined; truncated?: true | undefined };
type NoticeSnapshot<Page> = ReturnType<typeof useSaved<Page>>;
type SessionTarget = { workspaceId: string; sessionId: string };

function NoticeGroup<Page extends NoticePage>({ runtime, name, parse, parameters, first, title, action, renderItems }: {
    runtime: UiRuntime;
    name: string;
    parse(value: unknown): Page;
    parameters?: Record<string, string>;
    first: NoticeSnapshot<Page>;
    title: string;
    action?: ReactNode;
    renderItems(page: Page, unavailable: boolean): ReactNode;
}) {
    const [cursors, setCursors] = useState<string[]>([]);
    const after = cursors.at(-1);
    const heading = useRef<HTMLHeadingElement>(null);
    const count = first.value?.count;
    if (count === 0 && !first.error) return null;

    function changePage(nextCursors: string[]) {
        heading.current?.focus();
        setCursors(nextCursors);
    }

    function content({ value, error }: NoticeSnapshot<Page>) {
        const unavailable = Boolean(error || first.error);
        const next = unavailable ? undefined : value?.next;
        return <>
            {unavailable && <p className={styles.message} role="status">暂时无法刷新{title}。</p>}
            {!value && !unavailable && <p className={styles.message} role="status">正在加载…</p>}
            {value && value.items.length > 0 && <ul className={styles.list}>{renderItems(value, unavailable)}</ul>}
            {value?.truncated && <p className={styles.message}>显示 {value.items.length} 项，优先显示未结束的任务。</p>}
            {after && value?.items.length === 0 && !unavailable && <p className={styles.message}>本页暂无通知。</p>}
            {(after || next) && <div className={styles.pager}>
                {after && <button className={styles.action} type="button" onClick={() => changePage(cursors.slice(0, -1))}>上一页</button>}
                {next && <button className={styles.action} type="button" onClick={() => changePage([...cursors, next])}>下一页</button>}
            </div>}
        </>;
    }

    return <section className={styles.group} aria-label={title}>
        <div className={styles.groupHeading}>
            <h3 ref={heading} tabIndex={-1}>{title}{count !== undefined && <span className={styles.groupCount}> {count}</span>}</h3>
            {action}
        </div>
        {after ? <NoticePageSnapshot runtime={runtime} name={name} parse={parse} parameters={{ ...parameters, after }} render={content} /> : content(first)}
    </section>;
}

function NoticePageSnapshot<Page>({ runtime, name, parse, parameters, render }: {
    runtime: UiRuntime;
    name: string;
    parse(value: unknown): Page;
    parameters: Record<string, string>;
    render(snapshot: NoticeSnapshot<Page>): ReactNode;
}) {
    return render(useSaved(runtime, name, parse, parameters));
}

function NoticeRow({ kind, title, caption, label, state, disabled, open }: {
    kind: 'pending' | 'unread' | 'background';
    title: string;
    caption: string;
    label: string;
    state?: BackgroundTaskIndex['items'][number]['status'];
    disabled?: boolean;
    open(): void;
}) {
    return <li><button className={styles.row} data-kind={kind} data-state={state} type="button" aria-label={label} disabled={disabled} onClick={open}>
        <span className={styles.dot} aria-hidden="true" />
        <span className={styles.rowText}><strong title={title}>{title}</strong><span>{caption}</span></span>
        {kind === 'pending' && <span className={styles.statusTag}>等待确认</span>}
        {state && <span className={styles.statusTag}>{backgroundStatus[state]}</span>}
        <svg className={styles.chevron} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4" /></svg>
    </button></li>;
}

export function NotificationCenter({ runtime }: { runtime: UiRuntime }) {
    const pending = useSaved(runtime, 'interactions.pendingIndex', pendingIndexSchema.parse);
    const unread = useUnreadReplies(runtime);
    const newest = unread.value?.items[0];
    const count = (pending.value?.count ?? 0) + (unread.value?.count ?? 0);
    const [open, setOpen] = useState(false);
    const hasSessions = runtime.bootstrap.plugins.some(plugin => plugin.id === 'sessions');
    const background = useSaved(runtime, SESSION_BACKGROUND_TASK_INDEX, backgroundTaskIndexSchema.parse, {}, {
        enabled: open && hasSessions,
        eventTypes: backgroundEvents,
    });
    const empty = pending.value?.count === 0 && unread.value?.count === 0 && !pending.error && !unread.error
        && (!hasSessions || (background.value?.count === 0 && !background.error));
    const anchor = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const closeButton = useRef<HTMLButtonElement>(null);
    const panelId = useId();
    const titleId = useId();

    function dismiss() {
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
    }

    function openSession({ workspaceId, sessionId }: SessionTarget) {
        dismiss();
        location.hash = withWorkbenchSelection(location.hash, { workspaceId, sessionId, creatingSession: false });
    }

    useLayoutEffect(() => {
        const button = trigger.current;
        const surface = panel.current;
        if (!open || !button || !surface) return;
        const position = () => {
            const bounds = button.getBoundingClientRect();
            const width = surface.getBoundingClientRect().width;
            const top = bounds.bottom + 8;
            surface.style.left = `${Math.max(8, Math.min(bounds.right - width, innerWidth - width - 8))}px`;
            surface.style.top = `${top}px`;
            surface.style.setProperty('--notice-available-height', `${Math.max(0, innerHeight - top - 8)}px`);
        };
        const outside = (event: Event) => {
            if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            event.preventDefault();
            dismiss();
        };
        const navigate = () => setOpen(false);
        position();
        closeButton.current?.focus({ preventScroll: true });
        document.addEventListener('keydown', escape);
        document.addEventListener('pointerdown', outside);
        document.addEventListener('focusin', outside);
        addEventListener('hashchange', navigate);
        addEventListener('resize', position);
        return () => {
            document.removeEventListener('keydown', escape);
            document.removeEventListener('pointerdown', outside);
            document.removeEventListener('focusin', outside);
            removeEventListener('hashchange', navigate);
            removeEventListener('resize', position);
        };
    }, [open]);

    return <div ref={anchor} className={styles.center}>
        <button ref={trigger} className={styles.trigger} type="button" aria-label={count ? `通知中心 · ${count}` : '通知中心'} title="通知中心" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => setOpen(!open)}>
            <Bell />
            {count > 0 && <span className={styles.badge} aria-hidden="true">{count > 99 ? '99+' : count}</span>}
        </button>
        {open && <div ref={panel} id={panelId} className={styles.panel} role="dialog" aria-labelledby={titleId} data-no-drag="" data-notification-panel="">
            <header className={styles.header}>
                <h2 id={titleId}>通知中心</h2>
                <button ref={closeButton} className={styles.close} type="button" aria-label="关闭通知中心" onClick={dismiss}>×</button>
            </header>
            <div className={styles.body}>
                {empty
                    ? <div className={styles.empty}><Bell size={24} /><p>暂无通知</p></div>
                    : <>
                        <NoticeGroup runtime={runtime} name="interactions.pendingIndex" parse={pendingIndexSchema.parse} first={pending} title="待处理请求"
                            renderItems={(page, unavailable) => <PendingNotices runtime={runtime} requested={page.items} unavailable={unavailable} openSession={openSession} />} />
                        <NoticeGroup runtime={runtime} name="workbench.unread" parse={unreadPageSchema.parse} parameters={newestReplies} first={unread} title="未读回复"
                            action={newest && <MarkAllRepliesRead runtime={runtime} throughActivityId={newest.activityId}
                                unavailable={Boolean(unread.error)} restoreFocus={() => closeButton.current?.focus()} />}
                            renderItems={page => page.items.map(item => {
                                const name = item.sessionName ?? '未命名会话';
                                return <NoticeRow key={item.activityId} kind="unread" label={`打开未读回复：${name}`} title={name} caption="Agent 已完成回复" open={() => openSession(item)} />;
                            })} />
                        {hasSessions && <NoticeGroup runtime={runtime} name={SESSION_BACKGROUND_TASK_INDEX} parse={backgroundTaskIndexSchema.parse} first={background} title="后台任务"
                            renderItems={(page, unavailable) => page.items.map(item => {
                                const name = item.sessionName ?? '未命名会话';
                                const kind = item.kind === 'workflow' ? '工作流' : '子代理';
                                return <NoticeRow key={`${item.sessionId}:${item.turnId}:${item.toolCallId}`} kind="background" state={item.status} disabled={unavailable}
                                    label={`打开后台任务：${item.title}，${name}，${backgroundStatus[item.status]}`} title={item.title} caption={`${name} · ${kind}`}
                                    open={() => openSession(item)} />;
                            })} />}
                    </>}
            </div>
        </div>}
    </div>;
}

function PendingNotices({ runtime, requested, unavailable, openSession }: {
    runtime: UiRuntime;
    requested: PendingIndex['items'];
    unavailable: boolean;
    openSession(target: SessionTarget): void;
}) {
    const ids = [...new Set(requested.map(item => item.sessionId))].join(',');
    const references = useSaved(runtime, 'sessions.references', sessionReferencesSchema.parse, { ids });
    return <>{requested.map(item => {
        const session = references.value?.sessions.find(entry => entry.id === item.sessionId);
        const action = item.kind === 'form' ? '补充信息' : '权限选择';
        const name = session ? session.name ?? '未命名会话' : references.error || references.value ? '会话暂不可用' : '正在加载会话…';
        return <NoticeRow key={item.id} kind="pending" label={`打开请求：${item.title}`} title={item.title} caption={`${name} · ${action}`} disabled={!session || unavailable || Boolean(references.error)} open={() => {
            if (session) openSession({ workspaceId: session.workspaceId, sessionId: session.id });
        }} />;
    })}</>;
}
