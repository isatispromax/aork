import { agentRequests, controlledAgent } from '../fixtures/acp-agent.js';
import { negotiatedAgent } from '../fixtures/negotiated-agent.js';
import { chooseRunOption, completedTurn, expectNoHorizontalOverflow, heroCardTrigger, heroRegion, openAgentTypeMenu, pickAgentType, pickWorkspace } from '../fixtures/session-ui.js';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { SessionsProjection } from '@aork/contracts/session';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from '../fixtures/session-host.js';

/** The formal journeys of the redesigned new-Session hero: Workspace chip → Agent type chip →
 * Enter creates the Session, names it after the message and sends it once the Agent is ready
 * (spec 验收边界·浏览器 F-09), plus the toolbar's trigger state (D-05), the mode and model
 * chips of the type's last negotiation (D-11), stopping the waiting first message (D-12) and
 * the type menu's manage footer walking the public selection contract into Settings (C-17).
 * Every test ends on an empty page-error list. */

/** The first line of the hero's message names the Session (heading markers stripped per the
 * server's title rule); the rest proves the multiline input went out whole. */
const FIRST_LINE = 'Hero 回车建会话的首行标题';
const FIRST_MESSAGE = `## ${FIRST_LINE}\n第二行说明先选工作区、再显式选类型。\n第三行收尾。`;
const REPLY = '首轮回复完成。';

/** Opens the workbench and puts it on the hero without naming a Workspace: the card starts as
 * the picker trigger. */
async function openHero(page: Page, f: Awaited<ReturnType<typeof sessionHost>>): Promise<void> {
  await page.goto(f.host.accessUrl!);
  await page.evaluate(() => { location.hash = new URLSearchParams({ createSession: '1' }).toString(); });
  await expect(heroRegion(page)).toBeVisible();
  await expect(heroCardTrigger(page)).toBeVisible();
}

/** Captures the payload of every sessions.create while letting each request through unchanged. */
async function watchSessionCreate(page: Page): Promise<Array<Record<string, unknown>>> {
  const payloads: Array<Record<string, unknown>> = [];
  await page.route('**/api/commands/sessions.create', async route => {
    const body = JSON.parse(route.request().postData() ?? '{}') as { payload?: Record<string, unknown> };
    if (body.payload) payloads.push(body.payload);
    await route.continue();
  });
  return payloads;
}

/** The ordered journey: Workspace first (a change of Workspace remounts the hero), then the
 * Agent type explicitly, then the multiline message and Enter. */
async function createThroughHero(page: Page, type: string): Promise<void> {
  await pickWorkspace(page, 'Notes');
  await pickAgentType(page, type);
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill(FIRST_MESSAGE);
  await input.press('Enter');
}

/** The first message has gone out exactly once and with exactly the typed text: one prompt on
 * the wire, and the Session named itself after the message's first line. */
async function expectFirstMessage(page: Page, f: Awaited<ReturnType<typeof sessionHost>>, env: Awaited<ReturnType<typeof sessionEnvironment>>): Promise<void> {
  await expect(page.getByRole('heading', { name: FIRST_LINE, exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await agentRequests(env.workspace.directory)).filter(method => method === 'session/prompt')).toHaveLength(1);
  const sessionId = new URLSearchParams(page.url().split('#')[1] ?? '').get('session');
  const timeline = await (await page.request.get(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`)).json() as { messages: Array<{ role: string; text: string }> };
  expect(timeline.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual([FIRST_MESSAGE]);
  await expect(page.getByText(REPLY)).toBeVisible();
}

test('the hero picks a Workspace and an Agent type, and Enter creates the Session and sends the first message (F-09 Profile path)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    // The default controlled-agent.mjs answers nothing; the Run needs this ACP script on disk
    // before the Session spawns it.
    await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到首条输入。' } }], reply: REPLY }));
    const payloads = await watchSessionCreate(page);
    await openHero(page, f);
    await createThroughHero(page, 'Controlled Agent');
    // The create named the chosen Profile, not the Provider: one payload, and nothing else —
    // the Run's tool selection travels with it as the (still empty) default.
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({ workspaceId: env.workspace.id, profileId: env.profile.id, tools: [] });
    await expectFirstMessage(page, f, env);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the same journey with the parameterless Provider creates through providerId instead of a Profile (F-09 providerId path)', async ({ page }) => {
  test.setTimeout(120_000);
  // The optional test Providers register only when their switch file exists at plugin
  // activation, so it is written in the hook that runs before the Host launches.
  const f = await sessionHost(false, async ({ directory }) => { await writeFile(extraProvidersFlag(directory), ''); });
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到首条输入。' } }], reply: REPLY }));
    const payloads = await watchSessionCreate(page);
    await openHero(page, f);
    await createThroughHero(page, 'Controlled Plain Agent');
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({ workspaceId: env.workspace.id, providerId: 'session.plain', tools: [] });
    await expectFirstMessage(page, f, env);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('without a Workspace the Agent type chip stays locked and Enter on the card opens only the Workspace menu (D-05)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await sessionEnvironment(f);
    await openHero(page, f);
    const typeChip = page.getByRole('button', { name: '选择 Agent 类型', exact: true });
    await expect(typeChip).toBeDisabled();
    // The card opens the Workspace menu while the Agent selector is locked.
    await heroCardTrigger(page).press('Enter');
    await expect(page.getByRole('menu', { name: '选择工作区', exact: true })).toBeVisible();
    expect(await page.getByRole('menu').count()).toBe(1);
    await page.getByRole('menu', { name: '选择工作区', exact: true }).getByRole('menuitemradio', { name: 'Notes' }).click();
    await expect(typeChip).toBeEnabled();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

async function buttonBox(scope: Locator, name: string) {
  const button = scope.getByRole('button', { name, exact: true });
  await expect(button).toBeInViewport();
  return (await button.boundingBox())!;
}

async function expectComposerToolbar(composer: Locator) {
  const [context, permission, model, send] = await Promise.all([
    buttonBox(composer, '添加上下文'),
    buttonBox(composer, '运行模式'),
    buttonBox(composer, 'Research model'),
    buttonBox(composer, '发送消息'),
  ]);
  for (const [left, right] of [[context, permission], [permission, model], [model, send]] as const) {
    expect(left.x + left.width).toBeLessThanOrEqual(right.x);
    expect(Math.abs(left.y + left.height / 2 - (right.y + right.height / 2))).toBeLessThan(2);
  }
  await expect(composer.getByRole('button', { name: 'Reasoning effort', exact: true })).toHaveCount(0);
}

async function openReasoningSlider(page: Page, model: Locator) {
  await model.click();
  const slider = page.getByRole('slider', { name: 'Reasoning effort', exact: true });
  await expect(slider).toBeVisible();
  await expect(page.getByRole('menu', { name: 'Research model', exact: true })).toBeVisible();
  return slider;
}

test('both narrow composers share a model and reasoning picker and the new session remembers its settings (D-11)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent(true, [
      { id: 'permissions', name: 'Permissions', category: 'mode', type: 'select', currentValue: 'workspace-read', options: [
        { value: 'workspace-read', name: 'Read workspace files' }, { value: 'workspace-write', name: 'Edit workspace files' },
      ] },
      { id: 'effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [
        { value: 'low', name: 'Brief reasoning' }, { value: 'medium', name: 'Balanced' }, { value: 'high', name: 'Extended reasoning' },
      ] },
    ]));
    await sessionEnvironment(f);
    await openHero(page, f);
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('跑完一轮，让协商结果写进该类型的本地缓存');
    await input.press('Enter');
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 30_000 });
    const active = page.getByRole('region', { name: '会话输入', exact: true });
    const activeModel = active.getByRole('button', { name: 'Research model', exact: true });
    await expectComposerToolbar(active);
    // What this round chose is what the type starts from again: change the model before leaving.
    await chooseRunOption(page, 'Research model', 'Research Large');
    await expect(activeModel).toContainText('Research Large');
    await page.keyboard.press('Escape');
    await chooseRunOption(page, '运行模式', 'Edit workspace files');
    await expect(active.getByRole('button', { name: '运行模式', exact: true })).toHaveText('Edit workspace files');
    const activeSlider = await openReasoningSlider(page, activeModel);
    await expect(activeSlider).toHaveAttribute('aria-valuetext', 'Balanced');
    await activeSlider.press('ArrowUp');
    await expect(activeSlider).toHaveAttribute('aria-valuetext', 'Extended reasoning');
    await expect(activeSlider).toBeEnabled();
    await expect(activeModel).toHaveAttribute('aria-expanded', 'true');
    await expect(activeModel).toContainText('Extended reasoning');
    await page.keyboard.press('Escape');
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    const projection: SessionsProjection = await (await f.query()).json();
    const run = projection.sessions[0]?.execution;
    if (run?.state !== 'ready') throw new Error('Expected the first session to have a ready run');
    expect((await f.command('sessions.endRun', { runId: run.runId, requireIdle: true })).status).toBe(200);
    await expect.poll(async () => (await (await f.query()).json()).sessions[0]?.execution.state).toBe('stopped');

    await page.getByRole('button', { name: '切换导航', exact: true }).click();
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    const hero = heroRegion(page);
    const draft = hero.locator('[data-composer-card]');
    await expect(draft.getByRole('button', { name: '运行模式', exact: true })).toHaveText('Edit workspace files');
    const draftModel = draft.getByRole('button', { name: 'Research model', exact: true });
    await expect(draftModel).toContainText('Research Large');
    await expectComposerToolbar(draft);
    await expect(draft.getByRole('button', { name: '选择 Agent 类型', exact: true })).toHaveCount(0);
    const agent = await buttonBox(hero, '选择 Agent 类型');
    const card = (await draft.boundingBox())!;
    expect(agent.y + agent.height).toBeLessThanOrEqual(card.y);
    expect(Math.abs(agent.x + agent.width - (card.x + card.width))).toBeLessThan(25);
    expect(await expectNoHorizontalOverflow(page)).toBe(true);
    const draftSlider = await openReasoningSlider(page, draftModel);
    await expect(draftSlider).toHaveAttribute('aria-valuetext', 'Extended reasoning');
    const track = (await draftSlider.boundingBox())!;
    const trackY = track.y + track.height / 2;
    await page.mouse.move(track.x + track.width * 0.95, trackY);
    await page.mouse.down();
    try {
      await page.mouse.move(track.x + track.width / 2, trackY, { steps: 5 });
      await expect(draftSlider).toHaveAttribute('aria-valuetext', 'Balanced');
      await expect(draftModel).toContainText('Extended reasoning');
      await page.mouse.move(track.x + track.width * 0.05, trackY, { steps: 5 });
      await expect(draftSlider).toHaveAttribute('aria-valuetext', 'Brief reasoning');
      await expect(draftModel).toContainText('Extended reasoning');
    } finally { await page.mouse.up(); }
    await expect(draftSlider).toHaveAttribute('aria-valuetext', 'Brief reasoning');
    await expect(draftModel).toContainText('Brief reasoning');
    await page.keyboard.press('Escape');

    const newMessage = '用选定的模型、权限和思考等级开始新会话';
    await input.fill(newMessage);
    await input.press('Enter');
    await expect(page.locator('article[data-state="completed"]').filter({ hasText: newMessage })).toContainText('Negotiated answer', { timeout: 30_000 });
    await expect(active.getByRole('button', { name: '运行模式', exact: true })).toHaveText('Edit workspace files');
    await expect(activeModel).toContainText('Research Large');
    await expect(await openReasoningSlider(page, activeModel)).toHaveAttribute('aria-valuetext', 'Brief reasoning');
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('model switches use each model’s observed reasoning levels in active and fresh draft pickers', async ({ page, context }) => {
  test.setTimeout(120_000);
  const f = await sessionHost();
  let draftPage: Page | undefined;
  const modelTrigger = (view: Locator) => view.getByRole('button', { name: 'Research model', exact: true });
  const modelMenu = (view: Page) => view.getByRole('menu', { name: 'Research model', exact: true });
  const smallReasoning = (view: Page) => view.getByRole('slider', { name: 'Small reasoning', exact: true });
  const largeReasoning = (view: Page) => view.getByRole('slider', { name: 'Large reasoning', exact: true });
  const pickModel = (view: Page, name: string) => modelMenu(view).getByRole('menuitemradio', { name, exact: true }).click();
  try {
    await writeFile(join(f.directory, 'controlled-agent.mjs'), negotiatedAgent(true, [], [
      { value: 'research-small', name: 'Research Small', reasoning: { id: 'effort-small', name: 'Small reasoning', type: 'select', currentValue: 'quick', options: [
        { value: 'quick', name: 'Quick' }, { value: 'thorough', name: 'Thorough' },
      ] } },
      { value: 'research-large', name: 'Research Large', reasoning: { id: 'effort-large', name: 'Large reasoning', type: 'select', currentValue: 'deep', options: [
        { value: 'deep', name: 'Deep' }, { value: 'exhaustive', name: 'Exhaustive' },
      ] } },
      { value: 'research-fast', name: 'Research Fast' },
    ]));
    const env = await sessionEnvironment(f);
    await openHero(page, f);
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');
    const warmMessage = page.getByRole('textbox', { name: '消息输入', exact: true });
    await warmMessage.fill('Observe each model’s Agent configuration');
    await warmMessage.press('Enter');
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 30_000 });

    const activeTrigger = modelTrigger(page.getByRole('region', { name: '会话输入', exact: true }));
    await activeTrigger.click();
    await expect(smallReasoning(page)).toHaveAttribute('aria-valuetext', 'Quick');
    const pickerId = await activeTrigger.getAttribute('aria-controls');
    await pickModel(page, 'Research Large');
    await expect(largeReasoning(page)).toHaveAttribute('aria-valuetext', 'Deep');
    await expect(smallReasoning(page)).toHaveCount(0);
    await expect(activeTrigger).toHaveAttribute('aria-expanded', 'true');
    await expect(activeTrigger).toHaveAttribute('aria-controls', pickerId!);
    await expect(largeReasoning(page)).toBeEnabled();
    const projection: SessionsProjection = await (await f.query()).json();
    const run = projection.sessions[0]?.execution;
    if (run?.state !== 'ready') throw new Error('Expected the observed models to share a ready run');
    expect((await f.command('sessions.endRun', { runId: run.runId, requireIdle: true })).status).toBe(200);
    await expect.poll(async () => (await (await f.query()).json()).sessions[0]?.execution.state).toBe('stopped');

    // A fresh tab has no draft or browser-side observations from the active picker.
    await page.goto('about:blank');
    draftPage = await context.newPage();
    await openHero(draftPage, f);
    await pickWorkspace(draftPage, 'Notes');
    await pickAgentType(draftPage, 'Controlled Agent');
    const draftTrigger = modelTrigger(heroRegion(draftPage));
    await draftTrigger.click();
    await pickModel(draftPage, 'Research Small');
    const draftSmall = smallReasoning(draftPage);
    const draftLarge = largeReasoning(draftPage);
    await expect(draftSmall).toHaveAttribute('aria-valuetext', 'Quick');
    await draftSmall.press('End');
    await expect(draftSmall).toHaveAttribute('aria-valuetext', 'Thorough');
    await pickModel(draftPage, 'Research Large');
    await expect(draftLarge).toHaveAttribute('aria-valuetext', 'Deep');
    await draftLarge.press('End');
    await expect(draftLarge).toHaveAttribute('aria-valuetext', 'Exhaustive');

    await pickModel(draftPage, 'Research Fast');
    await expect(draftTrigger).toContainText('Research Fast');
    await expect(draftPage.getByRole('slider')).toHaveCount(0);
    await expect(draftPage.getByText('启动 Agent 后读取思考等级', { exact: true })).toBeVisible();
    await pickModel(draftPage, 'Research Small');
    await expect(draftSmall).toHaveAttribute('aria-valuetext', 'Thorough');
    await pickModel(draftPage, 'Research Large');
    await expect(draftLarge).toHaveAttribute('aria-valuetext', 'Exhaustive');
    await draftPage.keyboard.press('Escape');

    const input = draftPage.getByRole('textbox', { name: '消息输入', exact: true });
    const first = 'Start with the model-specific reasoning level';
    await input.fill(first);
    await input.press('Enter');
    await expect(draftPage.locator('article[data-state="completed"]').filter({ hasText: first })).toContainText('Negotiated answer', { timeout: 30_000 });
    const wire = (await readFile(join(env.workspace.directory, 'negotiated-wire'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {
      method: string;
      params?: { configId?: string; value?: string };
    });
    const start = wire.findLastIndex(entry => entry.method === 'session/new');
    const prompt = wire.findLastIndex(entry => entry.method === 'session/prompt');
    expect(prompt).toBeGreaterThan(start);
    expect(wire.slice(start + 1, prompt).filter(entry => entry.method === 'session/set_config_option').map(entry => [entry.params?.configId, entry.params?.value])).toEqual([
      ['engine', 'research-large'], ['effort-large', 'exhaustive'],
    ]);

    const newActiveTrigger = modelTrigger(draftPage.getByRole('region', { name: '会话输入', exact: true }));
    await newActiveTrigger.click();
    await expect(draftLarge).toHaveAttribute('aria-valuetext', 'Exhaustive');
    await pickModel(draftPage, 'Research Fast');
    await expect(newActiveTrigger).toContainText('Research Fast');
    await expect(draftPage.getByRole('slider')).toHaveCount(0);
    await expect(newActiveTrigger).toHaveAttribute('aria-expanded', 'true');
  } finally { await draftPage?.close(); await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('first send keeps the fallback model’s default when the draft model has disappeared', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost();
  try {
    const agent = join(f.directory, 'controlled-agent.mjs');
    const reasoning = { id: 'shared-effort', name: 'Reasoning effort', type: 'select' as const, currentValue: 'balanced', options: [
      { value: 'balanced', name: 'Balanced' }, { value: 'extended', name: 'Extended' },
    ] };
    const fallback = { value: 'research-small', name: 'Research Small', reasoning };
    const removed = { value: 'research-large', name: 'Research Large', reasoning };
    await writeFile(agent, negotiatedAgent(true, [], [fallback, removed]));
    const env = await sessionEnvironment(f);
    const create = await f.command('sessions.create', env.input);
    expect(create.status).toBe(200);
    const sessionId = (await create.json()).result.id;
    const warmExecution = async () => {
      const projection: SessionsProjection = await (await f.query()).json();
      return projection.sessions.find(item => item.session.id === sessionId)?.execution;
    };
    expect((await f.command('sessions.startRun', { sessionId })).status).toBe(200);
    await expect.poll(async () => (await warmExecution())?.state, { timeout: 25_000 }).toBe('ready');
    const warm = await warmExecution();
    if (warm?.state !== 'ready' || !warm.negotiated) throw new Error('Expected the Agent to advertise model options');
    expect((await f.command('sessions.configureRun', {
      runId: warm.runId, generation: warm.generation, expectedRevision: warm.negotiated.revision,
      change: { kind: 'option', configId: 'engine', value: removed.value },
    })).status).toBe(200);
    await expect.poll(async () => {
      const execution = await warmExecution();
      return execution?.state === 'ready' && execution.negotiated?.configOptions.find(option => option.id === 'engine')?.currentValue;
    }).toBe(removed.value);
    expect((await f.command('sessions.endRun', { runId: warm.runId, requireIdle: true })).status).toBe(200);
    await expect.poll(async () => (await warmExecution())?.state).toBe('stopped');
    await writeFile(agent, negotiatedAgent(true, [], [fallback]));

    await openHero(page, f);
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');
    const draftModel = heroRegion(page).getByRole('button', { name: 'Research model', exact: true });
    const slider = await openReasoningSlider(page, draftModel);
    const removedModel = page.getByRole('menuitemradio', { name: 'Research Large', exact: true });
    await removedModel.click();
    await expect(draftModel).toContainText('Research Large');
    await expect(slider).toHaveAttribute('aria-valuetext', 'Balanced');
    await slider.press('End');
    await expect(draftModel).toContainText('Extended');
    await page.keyboard.press('Escape');

    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('Send after the selected model becomes unavailable');
    await input.press('Enter');
    await expect(completedTurn(page, 1)).toContainText('Negotiated answer', { timeout: 30_000 });
    const activeModel = page.getByRole('region', { name: '会话输入', exact: true }).getByRole('button', { name: 'Research model', exact: true });
    await expect(activeModel).toContainText('Research Small');
    await expect(await openReasoningSlider(page, activeModel)).toHaveAttribute('aria-valuetext', 'Balanced');
    const methods = (await readFile(join(env.workspace.directory, 'negotiated-wire'), 'utf8')).trim().split('\n')
      .map(line => (JSON.parse(line) as { method: string }).method);
    const start = methods.lastIndexOf('session/new');
    const prompt = methods.lastIndexOf('session/prompt');
    expect(prompt).toBeGreaterThan(start);
    expect(methods.slice(start + 1, prompt)).not.toContain('session/set_config_option');
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('stopping the first message while the Agent starts ends the Run, sends nothing and offers retry or edit (D-12)', async ({ page }) => {
  test.setTimeout(120_000);
  // initialize answers only after 30s — beyond the Host's 20s bound, so the round cannot start
  // by itself while the test acts, and 停止 is the only way out.
  const slowAgent = `import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync('agent-requests', request.method + '\\n');
  if (request.method === 'initialize') { setTimeout(() => send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'slow-acp', version: '1.2.3' }, authMethods: [] } }), 30000); return; }
  if (request.method === 'session/new') { send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'slow-native' } }); return; }
  send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'unsupported' } });
});
`;
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    await writeFile(join(f.directory, 'controlled-agent.mjs'), slowAgent);
    await openHero(page, f);
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');
    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill('首条消息停在启动中，等停止');
    await input.press('Enter');
    await expect(page.getByText('正在启动 Agent…', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    const stop = page.getByRole('button', { name: '停止', exact: true });
    await expect(stop).toBeEnabled();
    // 停止 may enable before the adapter process spawned; the contract under test is that the
    // Agent was reached and never prompted, so wait until initialize is on the wire first.
    for (let tries = 0; tries < 100 && !(await agentRequests(env.workspace.directory)).includes('initialize'); tries++) await page.waitForTimeout(100);
    await stop.click();
    await expect(page.locator('[data-run-state="stopped"]').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: '重试启动', exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: '编辑消息', exact: true })).toBeVisible();
    // The Agent was reached but never prompted: the stopped Run carried no message.
    const requests = await agentRequests(env.workspace.directory);
    expect(requests).toContain('initialize');
    expect(requests.filter(method => method === 'session/prompt')).toHaveLength(0);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});

test('the type menu footer opens Agent options through the public selection contract (C-17)', async ({ page }) => {
  test.setTimeout(120_000);
  const f = await sessionHost(); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    await sessionEnvironment(f);
    await openHero(page, f);
    // The Agent selector becomes available after choosing a Workspace (D-05).
    await pickWorkspace(page, 'Notes');
    const menu = await openAgentTypeMenu(page);
    await menu.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: '管理 Agent 选项…' }).click();
    const layer = page.getByRole('dialog', { name: '设置', exact: true });
    await expect(layer).toBeVisible();
    await expect(layer.getByRole('region', { name: '设置内容' }).locator('header strong').first()).toHaveText('Agent 选项');
    await expect(layer.getByRole('complementary', { name: '设置导航' }).getByRole('button', { name: 'Agent 选项', exact: true })).toHaveAttribute('aria-current', 'page');
    await layer.getByRole('button', { name: '返回工作台', exact: true }).click();
    await expect(heroRegion(page)).toBeVisible();
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
