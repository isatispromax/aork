import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { googleCall, googleOperations } from '../plugins/bots/src/google-api.js';

const token = 'redacted-test-token';
const controller = new AbortController();
const call = (op: string, args: Record<string, unknown>) => googleCall(token, op, args, controller.signal);
const fetcher = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
beforeEach(() => { vi.stubGlobal('fetch', fetcher.mockReset()); });
afterEach(() => { vi.unstubAllGlobals(); });
const answer = (value: unknown) => fetcher.mockResolvedValueOnce(Response.json(value));
const url = (i: number) => new URL(fetcher.mock.calls[i]![0]);
const body = (i: number) => JSON.parse(fetcher.mock.calls[i]![1].body as string);
const start = '2026-03-04T10:00:00+08:00';
const end = '2026-03-04T11:00:00+08:00';

test('Google operation grants identify all mutation methods, refuse unknown routes, header injection and argument smuggling', async () => {
  expect(Object.keys(googleOperations).filter(name => googleOperations[name]?.write).sort()).toEqual([
    'calendar.create', 'docs.append', 'docs.create', 'gmail.draft', 'sheets.append',
  ]);
  const invalid: [string, Record<string, unknown>][] = [
    ['gmail.send', {}], ['__proto__', {}], ['constructor', {}],
    ['gmail.search', { query: 'hello', limit: 500 }],
    ['gmail.message', { id: '../me/drafts/send' }],
    ['gmail.draft', { to: 'a@example.org', subject: 'Hi\r\nBcc: other@example.org', body: 'X' }],
    ['gmail.draft', { to: 'a@example.org\nBcc: other@example.org', subject: 'Hi', body: 'X' }],
    ['calendar.list', { start, end, calendarId: 'https://other.invalid' }],
    ['calendar.create', { title: 'X', start, end, attendees: [] }],
    ['calendar.create', { title: 'X', start: end, end: start }],
    ['drive.search', { query: 'a', url: 'https://other.invalid' }],
    ['docs.get', { id: '..' }], ['docs.append', { id: 'a', text: 'ok', requests: [] }],
    ['sheets.read', { id: 'x', range: '../other' }],
    ['sheets.append', { id: 'x', range: 'A1', values: [['a'], ['b', 'c']] }],
    ['sheets.append', { id: 'x', range: 'A1', values: [['a']], valueInputOption: 'USER_ENTERED' }],
  ];
  for (const [op, args] of invalid) await expect(call(op, args)).rejects.toThrow();
  await expect(googleCall('invalid\nheader', 'docs.get', { id: 'abc' }, controller.signal)).rejects.toThrow();
  await expect(googleCall(token, 'docs.get', { id: 'abc' }, AbortSignal.abort())).rejects.toThrow('已取消');
  expect(fetcher).not.toHaveBeenCalled();
});

test('Gmail search and message only read requested details, skip attachments and compose a UTF-8 draft without sending', async () => {
  const b64 = (s: string) => Buffer.from(s).toString('base64url');
  answer({ messages: [{ id: 'm1', threadId: 't1', unexpected: 'excluded' }] });
  answer({ id: 'm1', threadId: 't1', payload: {
    headers: [{ name: 'Subject', value: 'New' }, { name: 'Authentication-Results', value: 'excluded' }],
    parts: [
      { mimeType: 'text/plain', filename: 'report.txt', body: { data: b64('excluded') } },
      { mimeType: 'multipart/alternative', parts: [
        { mimeType: 'text/html', body: { data: b64('<b>ignored</b>') } },
        { mimeType: 'text/plain', body: { data: b64('中文正文') } },
      ] },
    ],
  } });
  answer({ id: 'd1', message: { id: 'm2' } });
  const result = await call('gmail.search', { query: 'from:news@example.org', limit: 3 });
  expect(result).toEqual({ messages: [{ id: 'm1', threadId: 't1' }] });
  expect(url(0).searchParams.get('maxResults')).toBe('3');
  expect(url(0).searchParams.get('q')).toBe('from:news@example.org');
  expect(await call('gmail.message', { id: 'm1' })).toEqual({
    id: 'm1', threadId: 't1', body: '中文正文', headers: [{ name: 'Subject', value: 'New' }],
  });
  const subject = '中文邮件'.repeat(10);
  expect(await call('gmail.draft', { to: 'a@example.org', subject, body: '正文' })).toMatchObject({ id: 'd1' });
  expect(url(2).href).toBe('https://gmail.googleapis.com/gmail/v1/users/me/drafts');
  const mime = Buffer.from(body(2).message.raw, 'base64url').toString();
  expect(mime).toContain('To: a@example.org\r\n');
  expect([...mime.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(m => Buffer.from(m[1]!, 'base64').toString()).join('')).toBe(subject);
  expect(Buffer.from(mime.split('\r\n\r\n')[1]!, 'base64').toString()).toBe('正文');
  expect(fetcher.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'GET', 'POST']);
  for (const [path, options] of fetcher.mock.calls) {
    expect(path).not.toContain(token);
    expect(options).toMatchObject({ redirect: 'error', headers: { authorization: 'Bearer ' + token } });
  }
});

test('Calendar preserves the requested offset and calendar without inviting attendees', async () => {
  const event = { id: 'event_123', start: { dateTime: start }, end: { dateTime: end }, summary: '发布' };
  answer({ items: [event] });
  answer(event);
  expect(await call('calendar.list', { start, end })).toEqual({ items: [event] });
  expect(url(0).pathname).toBe('/calendar/v3/calendars/primary/events');
  expect(url(0).searchParams.get('timeMin')).toBe(start);
  expect(await call('calendar.create', { start, end, title: '发布', calendarId: 'team@example.org' })).toEqual(event);
  expect(url(1).pathname).toContain('team%40example.org');
  expect(url(1).searchParams.get('sendUpdates')).toBe('none');
  expect(body(1)).toEqual({ summary: '发布', start: { dateTime: start }, end: { dateTime: end } });
});

test('Drive escapes filenames and Docs reads nested text runs and appends to the end of the document', async () => {
  answer({ files: [{ id: 'd', name: "Team's", mimeType: 'application/vnd.google-apps.document' }] });
  const paragraph = (content: string) => ({ paragraph: { elements: [{ textRun: { content } }] } });
  answer({ documentId: 'd', tabs: [{ documentTab: { body: { content: [
    paragraph('标题\n'), { table: { tableRows: [{ tableCells: [{ content: [paragraph('表格')] }] }] } },
  ] } } }] });
  answer({ documentId: 'new', title: '报告' });
  answer({ documentId: 'new', replies: [{}] });
  await call('drive.search', { query: "Team's" });
  expect(url(0).searchParams.get('q')).toBe("trashed = false and name contains 'Team\\'s'");
  expect(await call('docs.get', { id: 'd' })).toEqual({ documentId: 'd', text: '标题\n表格' });
  expect(await call('docs.create', { title: '报告' })).toEqual({ documentId: 'new', title: '报告' });
  expect(body(2)).toEqual({ title: '报告' });
  await call('docs.append', { id: 'new', text: '记录' });
  expect(url(3).href).toBe('https://docs.googleapis.com/v1/documents/new:batchUpdate');
  expect(body(3)).toEqual({ requests: [{ insertText: { endOfSegmentLocation: {}, text: '记录' } }] });
});

test('Sheets reads A1 ranges and appends rows using literal values', async () => {
  const range = "'销售 记录'!A:C";
  const values = [['=1+2', 4, true]];
  answer({ range, values });
  answer({ updates: { updatedRange: 'Sheet1!A2:C2', updatedRows: 1 } });
  expect(await call('sheets.read', { id: 'sheet', range })).toEqual({ range, values });
  expect(decodeURIComponent(url(0).pathname)).toBe('/v4/spreadsheets/sheet/values/' + range);
  await call('sheets.append', { id: 'sheet', range: 'Sheet1!A1:C10', values });
  expect(url(1).searchParams.get('valueInputOption')).toBe('RAW');
  expect(url(1).searchParams.get('insertDataOption')).toBe('INSERT_ROWS');
  expect(body(1)).toEqual({ majorDimension: 'ROWS', values });
});

test('Google output is bounded and transport failures never reveal tokens, bodies or trigger automatic write retries', async () => {
  answer({ documentId: 'x', body: { content: [{ paragraph: { elements: [{ textRun: { content: '字'.repeat(20000) } }] } }] } });
  const result = await call('docs.get', { id: 'x' });
  expect(result).toMatchObject({ truncated: true });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(24000);
  fetcher.mockResolvedValueOnce(new Response(token, { status: 403 }));
  fetcher.mockRejectedValueOnce(new Error('Bearer ' + token));
  fetcher.mockResolvedValueOnce(new Response('invalid ' + token, { status: 200 }));
  await expect(call('docs.get', { id: 'x' })).rejects.toThrow(/^Google 请求失败（HTTP 403），请核对账号权限和资源。$/);
  for (let i = 0; i < 2; i++) await expect(call('docs.create', { title: 'test' })).rejects.toThrow(/^无法确认 Google 写入结果。请先核对原服务，避免重复操作。$/);
  expect(fetcher).toHaveBeenCalledTimes(4);
});
