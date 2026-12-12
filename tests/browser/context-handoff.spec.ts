import { expect, test } from '@playwright/test';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSessionWithTurn, handoffHost } from '../fixtures/context-handoff.js';
import { openMenu } from '../fixtures/menu.js';
import { completedTurn, openAddContext, startRun } from '../fixtures/session-ui.js';

const wire = async (path: string) => (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

test('a registered artifact version is reused as input in the same session through the composer', async ({ page }) => {
  test.setTimeout(150000);
  const host = await handoffHost();
  try {
    const { f, env } = host;
    await writeFile(join(env.workspace.directory, 'result.md'), 'browser reusable artifact bytes');
    const artifact = (await (await f.command('artifacts.register', { workspaceId: env.workspace.id, title: 'Browser report', source: { kind: 'captured-file', workspaceId: env.workspace.id, relativePath: 'result.md' } })).json()).result;
    const session = (await (await f.command('sessions.create', { name: 'Reuse session', workspaceId: env.workspace.id, profileId: env.profile.id })).json()).result;
    await page.goto(f.host.accessUrl!);
    await page.evaluate(values => { location.hash = new URLSearchParams({ workspace: values.workspaceId, session: values.sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: session.id });
    const composer = page.getByRole('region', { name: '会话输入', exact: true });
    await expect(composer.getByRole('button', { name: '启动运行', exact: true })).toBeVisible();
    await startRun(page);
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 30000 });
    // The composer's own ready hint shares the Run view its send reads; sending before it shows
    // races the start receipt and reads RUN_NOT_READY.
    await expect(page.getByText('Enter 发送 · Shift+Enter 换行', { exact: true })).toBeVisible({ timeout: 30000 });
    // The artifact version picker lives in the composer's「添加上下文」panel.
    await openAddContext(page);
    await page.getByText('添加产物版本作为输入').click();
    await page.getByLabel('输入产物选择').selectOption({ label: 'Browser report（1 个版本）' });
    // The panel placed itself before the picker's content grew, so its lower controls start below
    // the fold; a viewport change is the popover's own trigger to re-place itself inside the window.
    await page.setViewportSize({ width: 1280, height: 1100 });
    await page.getByRole('button', { name: '添加产物版本' }).click();
    await expect(composer).toContainText(`产物版本 ${artifact.versionId}`);
    await composer.getByRole('textbox', { name: '消息输入', exact: true }).fill('Continue from the saved version.');
    await composer.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(completedTurn(page, 1)).toBeVisible({ timeout: 30000 });
    const messages = page.getByRole('region', { name: '会话消息', exact: true });
    await expect(messages).toContainText('Continue from the saved version.');
    await expect(messages).toContainText(`产物版本 ${artifact.versionId}`);
    const overview = await (await f.query()).json();
    const sessionId = overview.sessions[0].session.id;
    const readTimeline = () => fetch(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`, { headers: { Cookie: f.cookie } }).then(value => value.json());
    let timeline: any;
    for (let attempt = 0; attempt < 200; attempt++) { timeline = await readTimeline(); if (timeline.turns?.[0]?.attachments) break; await page.waitForTimeout(50); }
    expect(timeline.turns[0].attachments).toEqual([{ artifactVersionId: artifact.versionId, kind: 'text', size: 31, sha256: timeline.turns[0].attachments[0].sha256 }]);
    const prompts = (await wire(join(f.directory, 'agent-a-wire'))).filter(value => value.method === 'session/prompt');
    expect(prompts.at(-1)!.params.prompt).toEqual([
      { type: 'text', text: 'Continue from the saved version.' },
      { type: 'resource', resource: { uri: `aork-artifact://version/${artifact.versionId}`, mimeType: 'text/plain', text: 'browser reusable artifact bytes' } },
    ]);
  } finally { await page.goto('about:blank'); await host.f.close(); }
});

test('handing off to another Provider creates a linked session with explicit carry, from history without native recovery', async ({ page }) => {
  test.setTimeout(150000);
  const host = await handoffHost();
  try {
    const { f, env, altProfile } = host;
    await writeFile(join(env.workspace.directory, 'handoff-notes.md'), 'notes to carry across providers');
    const artifact = (await (await f.command('artifacts.register', { workspaceId: env.workspace.id, title: 'Carried study', source: { kind: 'captured-file', workspaceId: env.workspace.id, relativePath: 'handoff-notes.md' } })).json()).result;
    await page.goto(f.host.accessUrl!);
    // A session on the alternate provider, which never supports native session loading; its Run is
    // started, used and ended through the same public commands the composer drives.
    const source = await createSessionWithTurn(f, { ...env, input: { name: 'Alternate history', workspaceId: env.workspace.id, profileId: altProfile.id } }, 'Work that cannot be natively recovered');
    await page.evaluate(values => { location.hash = new URLSearchParams({ workspace: values.workspaceId, session: values.sessionId }).toString(); }, { workspaceId: env.workspace.id, sessionId: source.id });
    await expect(page.getByRole('heading', { name: 'Alternate history', exact: true })).toBeVisible();
    // No recovery control remains for a Session whose Agent cannot load its native session: the
    // explicit handoff below is the reader's way to carry exactly what they choose.
    await expect(page.getByRole('region', { name: '原生会话恢复', exact: true })).toHaveCount(0);
    // A stale file reference is rejected with a correctable error and creates no Session.
    const menu = await openMenu(page);
    await menu.getByRole('button', { name: '交接到新会话…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '交接新会话' });
    await expect(dialog.getByText('新会话只会携带你在下面选定的内容。', { exact: true })).toBeVisible();
    await expect(dialog).not.toContainText('原生');
    await dialog.getByLabel('目标 Agent Profile（可换 Agent Provider）').selectOption({ label: 'Research Agent · Controlled Agent' });
    await dialog.getByLabel('携带摘要（将成为新会话的第一条输入文本）').fill('We stopped on the alternate agent; continue here.');
    await dialog.getByRole('button', { name: '查找来源工作区文件' }).click();
    // The file search fills the select asynchronously; poll for the known file.
    const fileSelect = dialog.getByLabel('携带文件选择');
    let notes: string | undefined;
    await expect.poll(async () => {
        notes = (await fileSelect.locator('option').allTextContents()).find(option => option.includes('handoff-notes.md'));
        return notes;
    }, { timeout: 10_000 }).toBeTruthy();
    await dialog.getByLabel('携带文件选择').selectOption({ label: notes! });
    await dialog.getByLabel('携带产物选择').selectOption({ label: 'Carried study（1 个版本）' });
    await unlink(join(env.workspace.directory, 'handoff-notes.md'));
    await dialog.getByRole('button', { name: '创建关联新会话' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 20000 });
    expect((await (await f.query()).json()).sessions).toHaveLength(1);
    // Correct the reference: drop the stale file, keep summary and artifact version.
    await dialog.getByRole('button', { name: '移除', exact: true }).click();
    await dialog.getByRole('button', { name: '创建关联新会话' }).click();
    await expect(page.getByRole('heading', { name: '交接自 Alternate history' })).toBeVisible({ timeout: 30000 });
    const linkage = page.getByRole('region', { name: '会话关联', exact: true });
    await expect(linkage).toContainText('关联自会话 Alternate history');
    await expect(linkage).not.toContainText('原生');
    await expect(linkage).toContainText('待发送的交接上下文');
    await expect(linkage).toContainText('产物版本 1 · handoff-notes.md');
    await expect(page.getByRole('button', { name: '发送交接上下文' })).toBeDisabled();
    const composer = page.getByRole('region', { name: '会话输入', exact: true });
    await expect(composer.getByRole('button', { name: '启动运行', exact: true })).toBeVisible();
    await startRun(page);
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: '发送交接上下文' }).click();
    // The linked Session's own first input is this carry; acceptance order counts across Sessions.
    await expect(page.locator('article[data-state="completed"]').first()).toBeVisible({ timeout: 30000 });
    const messages = page.getByRole('region', { name: '会话消息', exact: true });
    await expect(messages).toContainText('We stopped on the alternate agent; continue here.');
    await expect(messages).toContainText(`产物版本 ${artifact.versionId}`);
    const overview = await (await f.query()).json();
    expect(overview.sessions).toHaveLength(2);
    const linked = overview.sessions.find((item: any) => item.session.linkedFrom);
    const sourceEntry = overview.sessions.find((item: any) => item.session.id === linked.session.linkedFrom.sessionId);
    expect(sourceEntry.linkedTo).toEqual([{ sessionId: linked.session.id }]);
    // The old session keeps its own readable history and received no native load anywhere.
    const oldTimeline = await (await fetch(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sourceEntry.session.id}`, { headers: { Cookie: f.cookie } })).json();
    expect(oldTimeline.messages.filter((message: any) => message.role === 'user').map((message: any) => message.text)).toEqual(['Work that cannot be natively recovered']);
    const wireA = await wire(join(f.directory, 'agent-a-wire'));
    expect(wireA.filter(value => value.method === 'session/load')).toHaveLength(0);
    const prompts = wireA.filter(value => value.method === 'session/prompt');
    expect(prompts.at(-1)!.params.prompt).toEqual([
      { type: 'text', text: 'We stopped on the alternate agent; continue here.' },
      { type: 'resource', resource: { uri: `aork-artifact://version/${artifact.versionId}`, mimeType: 'text/plain', text: 'notes to carry across providers' } },
    ]);
  } finally { await page.goto('about:blank'); await host.f.close(); }
});
