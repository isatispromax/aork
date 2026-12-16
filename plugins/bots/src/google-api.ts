import { z } from 'zod';

// A Bot can request these operations only. Its inputs never select a URL, method,
// credential, header, response fields, or raw Google API request.
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const calendar = 'https://www.googleapis.com/calendar/v3/calendars/';
const drive = 'https://www.googleapis.com/drive/v3/files';
const docs = 'https://docs.googleapis.com/v1/documents';
const sheets = 'https://sheets.googleapis.com/v4/spreadsheets/';
const queryString = (params: Record<string, string>) => '?' + new URLSearchParams(params);
const singleLine = z.string().min(1).regex(/^[^\p{Cc}]+$/u);
const title = singleLine.max(180);
const text = z.string().min(1).max(20000);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const byId = z.strictObject({ id });
const limit = z.number().int().min(1).max(25).default(10);
const search = z.strictObject({ query: singleLine.max(600), limit });
const windowFields = {
  calendarId: z.string().max(254).regex(/^[\w#+-][\w#+@.-]*$/).default('primary'),
  start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }),
};
const ordered = ({ start, end }: { start: string; end: string }) => Date.parse(start) < Date.parse(end);
const cell = z.union([z.string().max(8000), z.number().finite(), z.boolean()]);
const rows = z.array(z.array(cell).min(1).max(50)).min(1).max(100)
  .refine(values => values.every(row => row.length === values[0]!.length) && JSON.stringify(values).length <= 48000);
// A1, A1:C10 and A:C, optionally with a quoted or unquoted tab name.
const a1 = z.string().max(160).regex(/^(?:(?:[\p{L}\p{N}_ -]+|'(?:[^'\p{Cc}\/?!#%]|'')+')!)?(?:[a-z]{1,3}[1-9]\d{0,6}(?::[a-z]{1,3}(?:[1-9]\d{0,6})?)?|[a-z]{1,3}:[a-z]{1,3})$/iu);
const sheet = z.strictObject({ id, range: a1 });
const date = z.object({ date: z.string().optional(), dateTime: z.string().optional() });
const event = z.object({
  id, summary: z.string().optional(), description: z.string().optional(), location: z.string().optional(),
  start: date, end: date, htmlLink: z.string().optional(),
});
const file = z.object({ id, name: z.string(), mimeType: z.string(), modifiedTime: z.string().optional(), webViewLink: z.string().optional() });
const message = z.object({ id, threadId: id.optional() });
const doc = z.object({ documentId: id, title: z.string().optional() });

function draft(to: string, subject: string, body: string) {
  // Fold RFC 2047 encoded words on code point boundaries and keep body text out of headers.
  const chunks: string[] = [];
  let chunk = '';
  for (const point of subject) {
    if (Buffer.byteLength(chunk + point) > 42) { chunks.push(chunk); chunk = ''; }
    chunk += point;
  }
  chunks.push(chunk);
  const encoded = chunks.map(part => '=?UTF-8?B?' + Buffer.from(part).toString('base64') + '?=').join('\r\n ');
  const mime = [
    'To: ' + to, 'Subject: ' + encoded, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64').match(/.{1,76}/g)!.join('\r\n'),
  ].join('\r\n');
  return { message: { raw: Buffer.from(mime).toString('base64url') } };
}

const part = z.object({
  mimeType: z.string().optional(), filename: z.string().optional(), parts: z.array(z.unknown()).optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  body: z.object({ data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
});
function readMessage(value: unknown) {
  const { payload, snippet, ...meta } = message.extend({ payload: part, snippet: z.string().optional() }).parse(value);
  const headers = payload.headers?.filter(h => /^(from|to|date|subject|cc)$/i.test(h.name)) ?? [];
  const plain: string[] = [];
  const html: string[] = [];
  const visit = (node: z.infer<typeof part>, depth: number) => {
    if (depth > 12 || node.filename || node.body?.attachmentId) return;
    if (node.body?.data && (node.mimeType === 'text/plain' || node.mimeType === 'text/html')) {
      const content = Buffer.from(node.body.data, 'base64url').toString('utf8');
      if (node.mimeType === 'text/plain') plain.push(content);
      else html.push(content.replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ').trim());
    }
    for (const child of node.parts ?? []) visit(part.parse(child), depth + 1);
  };
  visit(payload, 0);
  return { ...meta, headers, body: plain.join('\n') || html.join('\n') || snippet || '' };
}

// Docs paragraphs can be nested in tables, and tabs can themselves have children.
// Only extract text runs, never arbitrary object metadata or linked content.
function readDocument(value: unknown) {
  const chunks: string[] = [];
  const visit = (node: unknown, depth: number) => {
    if (depth > 32 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) visit(child, depth + 1); return; }
    const row = node as Record<string, unknown>;
    if (row.textRun) {
      const run = z.object({ content: z.string().optional() }).parse(row.textRun);
      if (run.content) chunks.push(run.content);
    }
    for (const key of ['tabs', 'documentTab', 'childTabs', 'body', 'content', 'paragraph', 'elements', 'table', 'tableRows', 'tableCells']) {
      if (row[key]) visit(row[key], depth + 1);
    }
  };
  visit(value, 0);
  return { ...doc.parse(value), text: chunks.join('') };
}

type Request = { url: string; json?: object; project(value: unknown): unknown };
function operation<T>(description: string, write: boolean, schema: z.ZodType<T>, build: (args: T) => Request) {
  return { description, write, request: (args: unknown) => build(schema.parse(args)) };
}

const operations = {
  'gmail.search': operation('搜索邮件 ID {query: Gmail 查询, limit?: 1..25}', false, search, ({ query, limit }) => ({
    url: gmail + '/messages' + queryString({ q: query, maxResults: String(limit) }),
    project: value => z.object({ messages: z.array(message).default([]), resultSizeEstimate: z.number().optional() }).parse(value),
  })),
  'gmail.message': operation('读取邮件正文，不下载附件 {id: 邮件 ID}', false, byId, ({ id }) => ({
    url: gmail + '/messages/' + id + '?format=full', project: readMessage,
  })),
  'gmail.draft': operation('创建邮件草稿，不发送 {to: 单个邮箱, subject: 主题, body: 纯文本}', true,
    z.strictObject({ to: z.email().max(254), subject: title, body: text }), ({ to, subject, body }) => ({
      url: gmail + '/drafts', json: draft(to, subject, body),
      project: value => z.object({ id, message: message.optional() }).parse(value),
    })),
  'calendar.list': operation('列出日程 {start: ISO 时间含时区, end: ISO 时间含时区, calendarId?: 日历 ID, limit?: 1..25}', false,
    z.strictObject({ ...windowFields, limit }).refine(ordered), ({ calendarId, start, end, limit }) => ({
      url: calendar + encodeURIComponent(calendarId) + '/events' + queryString({
        timeMin: start, timeMax: end, maxResults: String(limit), singleEvents: 'true', orderBy: 'startTime',
      }),
      project: value => z.object({ items: z.array(event).default([]) }).parse(value),
    })),
  'calendar.create': operation('创建日程，不邀请他人 {title: 标题, start: ISO 时间含时区, end: ISO 时间含时区, description?: 描述, calendarId?: 日历 ID}', true,
    z.strictObject({ ...windowFields, title, description: text.optional() }).refine(ordered), ({ calendarId, title, start, end, description }) => ({
      url: calendar + encodeURIComponent(calendarId) + '/events?sendUpdates=none',
      json: { summary: title, start: { dateTime: start }, end: { dateTime: end }, description },
      project: value => event.parse(value),
    })),
  'drive.search': operation('按文件名搜索云端硬盘 {query: 名称片段, limit?: 1..25}', false, search, ({ query, limit }) => ({
    url: drive + queryString({
      q: "trashed = false and name contains '" + query.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'",
      pageSize: String(limit), fields: 'files(id,name,mimeType,modifiedTime,webViewLink)', orderBy: 'modifiedTime desc',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    }),
    project: value => z.object({ files: z.array(file).default([]) }).parse(value),
  })),
  'docs.get': operation('读取文档正文 {id: 文档 ID}', false, byId, ({ id }) => ({
    url: docs + '/' + id + '?includeTabsContent=true', project: readDocument,
  })),
  'docs.create': operation('创建空白文档 {title: 标题}', true, z.strictObject({ title }), ({ title }) => ({
    url: docs, json: { title }, project: value => doc.parse(value),
  })),
  'docs.append': operation('在文档首个标签页末尾追加文字 {id: 文档 ID, text: 纯文本}', true,
    byId.extend({ text }), ({ id, text }) => ({
      url: docs + '/' + id + ':batchUpdate', json: { requests: [{ insertText: { endOfSegmentLocation: {}, text } }] },
      project: value => doc.parse(value),
    })),
  'sheets.read': operation('读取单元格 {id: 表格 ID, range: A1 范围，例如 Sheet1!A1:C10}', false, sheet, ({ id, range }) => ({
    url: sheets + id + '/values/' + encodeURIComponent(range),
    project: value => z.object({ range: z.string(), values: z.array(z.array(z.union([z.string(), z.number(), z.boolean()]))).default([]) }).parse(value),
  })),
  'sheets.append': operation('按原值追加数据行 {id: 表格 ID, range: A1 范围, values: 二维数组，至多 100 行 50 列}', true,
    sheet.extend({ values: rows }), ({ id, range, values }) => ({
      url: sheets + id + '/values/' + encodeURIComponent(range) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS',
      json: { majorDimension: 'ROWS', values },
      project: value => z.object({ updates: z.object({ updatedRange: z.string(), updatedRows: z.number() }) }).parse(value),
    })),
};

export const googleOperations: Record<string, { description: string; write: boolean }> = Object.fromEntries(
  Object.entries(operations).map(([name, { description, write }]) => [name, { description, write }]),
);

async function readJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 4 * 1024 * 1024) { await reader.cancel(); throw new Error(); }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export async function googleCall(token: string, operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (!Object.hasOwn(operations, operation)) throw new Error('不支持该 Google 操作。');
  if (!/^[!-~]{1,8192}$/.test(token)) throw new Error('请先配置 Google 访问令牌。');
  const spec = operations[operation as keyof typeof operations];
  let request: Request;
  try { request = spec.request(args); }
  catch { throw new Error('Google 操作参数无效，请检查必填字段、时间和 ID。'); }
  if (signal.aborted) throw new Error('Google 操作已取消。');
  let response: Response;
  const uncertain = '无法确认 Google 写入结果。请先核对原服务，避免重复操作。';
  try {
    response = await fetch(request.url, {
      method: spec.write ? 'POST' : 'GET', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json', ...(spec.write && { 'content-type': 'application/json' }) },
      ...(spec.write && { body: JSON.stringify(request.json) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    });
  } catch { throw new Error(spec.write ? uncertain : '无法连接 Google，请检查网络。'); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Google 请求失败（HTTP ' + response.status + '），请核对账号权限和资源。');
  }
  try {
    const result = request.project(await readJson(response));
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized) <= 24000) return result;
    return { truncated: true, preview: Buffer.from(serialized).subarray(0, 10000).toString('utf8') };
  } catch { throw new Error(spec.write ? uncertain : 'Google 返回的数据过大或格式无效。'); }
}
