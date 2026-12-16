import { createRequire } from 'node:module';
import { expect, test } from 'vitest';
import type { SessionsProjection } from '@aork/contracts/session';
import type { Bot, BotsOverview, Chat } from '../plugins/bots/src/types.js';
import { blockedReason, filterHistory, type ChatHistoryPage, type HistoryRow } from '../plugins/bots/src/chat-history-model.js';
import { ChatRows } from '../plugins/bots/src/chat-history.js';
import { botHost } from './fixtures/bot-host.js';

test('Bot history separates owners and bots, keeps archived and superseded conversations, and forgets deletions', async () => {
  const { command, snapshot, workspaceId, profileId, restart, close } = await botHost();
  try {
    const spec = { workspaceId, profileId, name: '会话助手', avatar: 'A1', purpose: '维护产品计划' };
    const bot = await command<Bot>('bots.create', spec);
    await command('bots.create', { ...spec, name: '其他助手' });
    const { sessionId } = await command<Chat>('bots.newChat', { id: bot.id });
    const history = () => snapshot<ChatHistoryPage>('bots.chatHistory', { botId: bot.id }).rows;
    const session = () => snapshot<SessionsProjection>('sessions.overview').sessions.find(row => row.session.id === sessionId);
    const rows = history();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ sessionId, source: 'chat' });
    expect(rows).toContainEqual({ sessionId: bot.homeSessionId, source: 'home' });
    expect(snapshot('bots.chatHistory', { botId: bot.id, after: rows[0]!.sessionId }).rows).toEqual(rows.slice(1));
    expect(() => snapshot('bots.chatHistory', { botId: bot.id }, 'other')).toThrow('找不到这个 Bot');

    const target = { id: sessionId };
    await command('sessions.rename', { ...target, name: '本周计划' });
    expect(session()?.session.name).toBe('本周计划');
    const { runId } = await command('sessions.startRun', { sessionId });
    const wait = { timeout: 12_000, interval: 100 };
    await expect.poll(() => session()?.execution.state, wait).toBe('ready');
    expect(blockedReason(session(), undefined, false)).toContain('请先停止');
    await expect(command('sessions.archive', target)).rejects.toMatchObject({ code: 'SESSION_RUN_ACTIVE' });
    await command('sessions.endRun', { runId });
    await expect.poll(() => session()?.execution.state, wait).toBe('stopped');
    expect(blockedReason(session(), undefined, false)).toBeUndefined();
    expect(blockedReason(session(), undefined, true)).toContain('待办');
    expect(blockedReason(undefined, undefined, false)).toContain('无法确认');

    await command('sessions.archive', target);
    await restart();
    expect(session()?.session).toMatchObject({ name: '本周计划', status: 'archived' });
    expect(snapshot<BotsOverview>('bots.overview').chats.some(chat => chat.sessionId === sessionId)).toBe(false);
    expect(history()).toEqual(rows);
    await command('sessions.unarchive', target);
    expect(session()?.session.status).toBe('open');
    const replacement = await command<Chat>('bots.resetHome', { id: bot.id });
    expect(history()).toContainEqual({ sessionId: bot.homeSessionId, source: 'chat' });
    expect(history()).toContainEqual({ sessionId: replacement.sessionId, source: 'home' });
    await expect(command('sessions.delete', target)).rejects.toMatchObject({ code: 'SESSION_NOT_ARCHIVED' });
    await command('sessions.archive', target);
    await command('sessions.delete', target);
    expect(history().map(row => row.sessionId)).not.toContain(sessionId);
    expect(session()).toBeUndefined();
  } finally { await close(); }
});

test('title search combines with Bot chat source and archival or execution state', () => {
  const chat: Chat = {
    kind: 'chat', name: 'Review', sessionId: 'side', workspaceId: 'ws', botId: 'bot', createdAt: '2026-03-04',
  };
  const rows: HistoryRow[] = [
    { chat, title: 'Review', at: chat.createdAt, source: 'chat', status: 'archived' },
    { chat, title: 'Review PR', at: chat.createdAt, source: 'worker', status: 'working' },
    { chat, title: 'Review notes', at: chat.createdAt, source: 'worker', status: 'completed' },
    { chat, title: '编译', at: chat.createdAt, source: 'worker', status: 'working' },
  ];
  expect(filterHistory(rows, '  review ', 'worker', 'working')).toEqual([rows[1]]);
  expect(filterHistory(rows, '', '', 'open')).toEqual(rows.slice(1));
  expect(filterHistory(rows, '', 'chat', 'archived')).toEqual([rows[0]]);
  expect(filterHistory(rows, '', 'chat', 'working')).toEqual([]);
});

test('row menus expose reset only on the main chat and explain why a running chat cannot be deleted', () => {
  // Render against the same React installation used by the Bot plugin.
  const require = createRequire(new URL('../plugins/bots/package.json', import.meta.url));
  const { createElement } = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  function render(id: string, status: HistoryRow['status']): string {
    return renderToStaticMarkup(createElement(ChatRows, {
      runtime: {}, bot: { homeSessionId: 'home' }, open() {}, jobs: new Map(), pending: new Set(), labels: {},
      items: [{ chat: { kind: 'chat', sessionId: id }, title: id, at: '2026-03-04', status }],
      sessions: new Map([[id, { execution: { state: status === 'working' ? 'ready' : 'stopped' } }]]),
    }));
  }
  const main = render('home', 'idle');
  expect(main).toMatch(/popovertarget=/i);
  expect(main).toContain('重新开始主会话');
  expect(main).not.toMatch(/删除会话|重命名|归档会话/);
  const running = render('side', 'working');
  expect(running).toContain('重命名');
  expect(running).toMatch(/<button[^>]*disabled[^>]*>删除会话/);
  expect(running).toContain('请先停止此会话的运行');
  const archived = render('side', 'archived');
  expect(archived).toContain('恢复会话');
  expect(archived).toContain('删除会话');
  expect(archived).not.toMatch(/归档会话|重命名/);
});
