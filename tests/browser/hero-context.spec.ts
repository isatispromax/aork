import { expect, test } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
import { heroRegion, openAddContext, pickAgentType, pickWorkspace, refitAddContext } from '../fixtures/session-ui.js';

/** The formal journey of the Hero's ＋ panel (D-06): with a Workspace chosen it opens the
 * 「添加上下文」dialog that holds, in order, the Workspace attachment section, the artifacts
 * plugin's「添加产物版本作为输入」input extension and the tools section drafting from
 * `tools.catalog`. A checked catalog entry enters the hero's draft as a ToolRef and
 * `sessions.create` submits exactly that array; the registered artifact version joins the
 * first message and reaches the fake Agent as an inline resource after the text. The test
 * ends on an empty page-error list. */

const MESSAGE = '带着产物版本与所选工具开始第一轮';
const REPLY = 'hero context acknowledged';
const TOOL_TITLE = 'Read workspace text';
const ARTIFACT_TITLE = 'Hero study';
const ARTIFACT_CONTENT = 'hero context artifact bytes';

/** A controlled ACP agent that logs every request it receives (so a test can read the prompt
 * it was sent) and answers one prompt with a message chunk; embedded context is advertised,
 * so artifact versions may travel inline in the prompt. */
function heroAgentScript(wirePath: string): string {
  return `import {appendFileSync} from 'node:fs';import{createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
for await(const line of createInterface({input:process.stdin})){const request=JSON.parse(line);appendFileSync(${JSON.stringify(wirePath)},JSON.stringify(request)+'\\n');if(!request.method)continue;let result={};
if(request.method==='initialize')result={protocolVersion:1,agentCapabilities:{loadSession:false,promptCapabilities:{image:true,audio:false,embeddedContext:true}},agentInfo:{name:'hero-context-agent',version:'1.2.3'},authMethods:[]};
else if(request.method==='session/new')result={sessionId:'hero-native'};
else if(request.method==='session/prompt'){send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:${JSON.stringify(REPLY)}}}}});result={stopReason:'end_turn'};}
else continue;
send({id:request.id,result});}
`;
}

test('the hero ＋ panel drafts an artifact version and a catalog tool, and Enter submits both into sessions.create and the first prompt (D-06)', async ({ page }) => {
  test.setTimeout(150_000);
  const f = await sessionHost();
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  try {
    const env = await sessionEnvironment(f);
    const wirePath = join(f.directory, 'agent-wire');
    // The default controlled-agent.mjs answers nothing; the Run needs this ACP script on disk
    // before the Session spawns it.
    await writeFile(join(f.directory, 'controlled-agent.mjs'), heroAgentScript(wirePath));
    // The artifact version is registered the way the composer surface consumes it, before the
    // browser opens: the picker reads the Workspace's artifacts.list snapshot.
    await writeFile(join(env.workspace.directory, 'result.md'), ARTIFACT_CONTENT);
    const artifact = (await (await f.command('artifacts.register', { workspaceId: env.workspace.id, title: ARTIFACT_TITLE, source: { kind: 'captured-file', workspaceId: env.workspace.id, relativePath: 'result.md' } })).json()).result as { artifactId: string; versionId: string; ordinal: number };
    // The catalog the tools section drafts from; the ref it offers is what creation submits.
    const catalog = (await (await f.query('tools.catalog')).json()).tools as Array<{ id: string; definitionVersion: string; title: string }>;
    const read = catalog.find(tool => tool.title === TOOL_TITLE);
    expect(read?.id).toBe('workspace-tools.read_text');

    // Capture the payload of every sessions.create while letting each request through unchanged.
    const payloads: Array<Record<string, unknown>> = [];
    await page.route('**/api/commands/sessions.create', async route => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { payload?: Record<string, unknown> };
      if (body.payload) payloads.push(body.payload);
      await route.continue();
    });

    await page.goto(f.host.accessUrl!);
    await page.evaluate(() => { location.hash = new URLSearchParams({ createSession: '1' }).toString(); });
    await expect(heroRegion(page)).toBeVisible();
    await pickWorkspace(page, 'Notes');
    await pickAgentType(page, 'Controlled Agent');

    // The ＋ panel opens as the 「添加上下文」dialog, and its sections sit in order: Workspace
    // attachments, then the artifacts input extension, then the tool selection.
    const panel = await openAddContext(page);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('region', { name: '添加工作区附件', exact: true })).toBeVisible();
    const tools = panel.getByRole('group', { name: '工作台工具', exact: true });
    await expect(tools).toContainText('勾选随会话创建一起启用的工具');
    await panel.evaluate(dialog => {
      const attachment = dialog.querySelector('section[aria-label="添加工作区附件"]');
      const artifactSummary = [...dialog.querySelectorAll('summary')].find(item => item.textContent === '添加产物版本作为输入');
      const tools = dialog.querySelector('section[aria-label="下次运行的工具"]');
      if (!attachment || !artifactSummary || !tools) throw new Error('添加上下文面板缺少分区');
      const before = (first: Element, second: Element) => !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (!before(attachment, artifactSummary) || !before(artifactSummary, tools)) throw new Error('添加上下文面板分区顺序不符');
    });

    // A checked catalog entry joins the draft as its ToolRef.
    await tools.getByLabel(TOOL_TITLE, { exact: true }).check();
    await expect(tools.getByLabel(TOOL_TITLE, { exact: true })).toBeChecked();

    // The registered artifact joins the draft as well: pick it (latest version) and add it.
    await panel.getByText('添加产物版本作为输入', { exact: true }).click();
    const artifactSelect = panel.getByLabel('输入产物选择', { exact: true });
    await expect.poll(async () => (await artifactSelect.locator('option').allTextContents()).find(text => text === `${ARTIFACT_TITLE}（1 个版本）`))
      .toBe(`${ARTIFACT_TITLE}（1 个版本）`);
    await artifactSelect.selectOption({ label: `${ARTIFACT_TITLE}（1 个版本）` });
    // The panel placed itself before the picker's content grew, so its lower controls start below
    // the fold; a resize event is the popover's own trigger to place itself again.
    await refitAddContext(page);
    await panel.getByRole('button', { name: '添加产物版本', exact: true }).click();
    await expect(heroRegion(page).getByText(`产物版本 ${artifact.versionId}`, { exact: true })).toBeVisible();

    const input = page.getByRole('textbox', { name: '消息输入', exact: true });
    await input.fill(MESSAGE);
    await input.press('Enter');

    // Creation submits exactly the chosen ToolRef alongside the Workspace and the Profile.
    await expect.poll(async () => payloads.length, { timeout: 10_000 }).toBe(1);
    expect(payloads[0]).toEqual({ workspaceId: env.workspace.id, tools: [{ id: read!.id, definitionVersion: read!.definitionVersion }], profileId: env.profile.id });

    await expect(page.getByRole('heading', { name: MESSAGE, exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('运行已就绪', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(REPLY)).toBeVisible({ timeout: 30_000 });
    const messages = page.getByRole('region', { name: '会话消息', exact: true });
    await expect(messages).toContainText(MESSAGE);
    await expect(messages).toContainText(`产物版本 ${artifact.versionId}`);

    // The fake Agent received the first message with the artifact version inline after the text.
    let prompts: Array<{ method?: string; params?: { prompt?: unknown } }> = [];
    await expect.poll(async () => {
      try { prompts = (await readFile(wirePath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(value => value.method === 'session/prompt'); }
      catch { prompts = []; }
      return prompts.length;
    }, { timeout: 30_000 }).toBe(1);
    expect(prompts[0]!.params!.prompt).toEqual([
      { type: 'text', text: MESSAGE },
      { type: 'resource', resource: { uri: `aork-artifact://version/${artifact.versionId}`, mimeType: 'text/plain', text: ARTIFACT_CONTENT } },
    ]);
    expect(errors).toEqual([]);
  } finally { await page.goto('about:blank').catch(() => {}); await f.close(); }
});
