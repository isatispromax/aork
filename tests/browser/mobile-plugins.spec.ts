import { expect, test } from '@playwright/test';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { openPanel } from '../fixtures/right-region.js';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test('touch navigation scrolls, exposes workspace details and reorders rows without dragging', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { workspace, input } = await sessionEnvironment(f);
    const directory = join(f.directory, 'another');
    await mkdir(directory);
    expect((await f.command('workspace.create', { workspace: { name: 'Another', directory } })).ok).toBe(true);
    for (const name of ['First', 'Second']) expect((await f.command('sessions.create', { ...input, name })).ok).toBe(true);
    await page.goto(f.host.accessUrl);
    await page.getByRole('button', { name: '切换导航', exact: true }).tap();
    const drawer = page.getByRole('dialog', { name: '工作台侧栏' });
    const row = drawer.getByRole('treeitem', { name: 'Notes', exact: true });
    const more = row.getByRole('button', { name: '工作区“Notes”的操作' });
    await expect(row).toHaveCSS('touch-action', /pan-y/);
    await row.tap();
    await expect(row).toHaveAttribute('aria-expanded', 'false');
    await more.tap();
    await page.getByRole('menuitem', { name: '查看工作区信息' }).tap();
    const details = page.getByRole('dialog', { name: '工作区信息' });
    await expect(details.getByText(workspace.directory, { exact: true })).toBeVisible();
    await details.getByRole('button', { name: '关闭' }).tap();
    await more.tap();
    await page.getByRole('menuitem', { name: '下移工作区' }).tap();
    await expect(drawer.locator('[data-workspace-group]').last()).toHaveAttribute('data-workspace-group', workspace.id);
    await row.tap();
    const sessions = drawer.locator('[data-session-row]');
    await expect(sessions).toHaveCount(2);
    const before = await sessions.first().getAttribute('data-session-row');
    await expect(sessions.first()).toHaveCSS('touch-action', /pan-y/);
    await sessions.first().getByRole('button', { name: /的操作$/ }).tap();
    await page.getByRole('menuitem', { name: '下移会话' }).tap();
    await expect(sessions.last()).toHaveAttribute('data-session-row', before!);
  } finally { await page.close(); await f.close(); }
});

test('file menu and editor work with touch and no secondary click', async ({ page }) => {
  const f = await sessionHost();
  try {
    const { workspace, input } = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', input)).json()).result;
    const path = join(workspace.directory, 'note.txt');
    await writeFile(path, 'begin');
    await page.goto(f.host.accessUrl);
    await page.evaluate(value => { location.hash = new URLSearchParams(value).toString(); }, { workspace: workspace.id, session: session.id });
    await openPanel(page, '文件');
    const more = page.getByRole('button', { name: '更多操作：note.txt' });
    await expect(more).toHaveCSS('opacity', '1');
    await more.tap();
    await page.getByRole('menuitem', { name: '编辑', exact: true }).tap();
    const editor = page.getByRole('textbox', { name: '文件文本' });
    await expect(editor).toHaveValue('begin');
    await editor.fill('修改后的内容');
    await page.getByRole('button', { name: '保存文件' }).tap();
    await expect(page.getByText('文件已保存', { exact: true })).toBeVisible();
    expect(await readFile(path, 'utf8')).toBe('修改后的内容');
  } finally { await page.close(); await f.close(); }
});

test('camera photos are compressed without workspace writes and reconnect leaves the draft unsent', async ({ page, context }) => {
  const f = await sessionHost();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent());
    const { workspace, input } = await sessionEnvironment(f);
    const session = (await (await f.command('sessions.create', input)).json()).result;
    await page.goto(f.host.accessUrl);
    await page.evaluate(value => { location.hash = new URLSearchParams(value).toString(); }, { workspace: workspace.id, session: session.id });
    await page.getByRole('button', { name: '启动 Agent', exact: true }).tap();
    await expect(page.locator('[data-composer="docked"] [data-run-state="ready"]')).toBeVisible();
    const message = page.getByRole('textbox', { name: '消息输入', exact: true });
    await message.fill('分析照片');
    await page.getByRole('button', { name: '添加上下文', exact: true }).tap();
    const panel = page.getByRole('dialog', { name: '添加上下文', exact: true });
    await expect(panel.getByRole('button', { name: '选择图片' })).toBeVisible();
    await expect(panel.getByLabel('相机照片')).toHaveAttribute('capture', 'environment');
    const photo = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 800;
      const ctx = canvas.getContext('2d')!;
      const data = ctx.createImageData(800, 800);
      for (let i = 0; i < data.data.length; i++) data.data[i] = i % 4 === 3 ? 255 : Math.random() * 255;
      ctx.putImageData(data, 0, 0);
      return canvas.toDataURL('image/jpeg', 0.99).split(',')[1]!;
    });
    const buffer = Buffer.from(photo, 'base64');
    expect(buffer.length).toBeGreaterThan(128 * 1024);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), panel.getByRole('button', { name: '拍照' }).tap()]);
    await chooser.setFiles({ name: 'phone.jpg', mimeType: 'image/jpeg', buffer });
    await expect(page.getByRole('button', { name: '移除附件 phone.jpg' })).toBeVisible();
    expect(await readdir(workspace.directory)).not.toContain('phone.jpg');
    const send = page.getByRole('button', { name: '发送消息', exact: true });
    let sent = 0;
    page.on('request', request => { if (request.url().endsWith('/api/commands/sessions.sendText')) sent++; });
    await context.setOffline(true);
    await expect(send).toBeDisabled();
    await expect(page.getByText(/连接恢复后请手动发送/)).toBeVisible();
    await context.setOffline(false);
    await expect(send).toBeEnabled();
    await expect(message).toHaveValue('分析照片');
    expect(sent).toBe(0);
    await send.tap();
    await expect(page.getByText('Negotiated answer', { exact: true })).toBeVisible();
    const wire = (await readFile(join(workspace.directory, 'negotiated-wire'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const image = wire.find(r => r.method === 'session/prompt').params.prompt[1];
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(Buffer.from(image.data, 'base64').length).toBeLessThanOrEqual(128 * 1024);
    expect(sent).toBe(1);
  } finally { await page.close(); await f.close(); }
});
