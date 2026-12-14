import { openSettings } from '../fixtures/settings.js';
import { expect, test } from '@playwright/test';
import type { Locator, Request } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Agent settings manage login per Agent and share credentials with its connections', async ({ page }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(12_000);
  const directory = await mkdtemp(join(tmpdir(), 'aork-agent-browser-')); const dataDir = join(directory, 'data');
  const distributionDir = join(directory, 'distribution'); await cp('dist', distributionDir, { recursive: true });
  const provider = join(distributionDir, 'plugins/test-agent/0.1.0'); await mkdir(provider, { recursive: true });
  await writeFile(join(provider, 'aork.plugin.json'), JSON.stringify({ manifestVersion: 1, id: 'test-agent', version: '0.1.0', sdkRange: '^0.1.0', server: 'server.js', requires: ['aork.agent.providers@1'], ui: { providers: [] } }));
  await writeFile(join(provider, 'server.js'), `export function activate(context) {
    const registry = context.service('aork.agent.providers@1');
    const launch = { executable: process.execPath, arguments: ['controlled-acp.cjs'], protocol: 'acp-stdio' };
    const detect = () => ({ status: 'available', version: '1.2.0' });
    let claudeInstalled = false;
    registry.register({ id: 'test.acp', label: 'Controllable ACP test Provider', version: '1.2.0', launch, parameters: [{name:'model',label:'Model',type:'string'}], authentication: ['none','api-key'], parseParameters(value) { if(Object.keys(value).some(key=>key!=='model')) throw new Error('invalid'); return value; }, detect });
    registry.register({ id: 'claude', label: 'Claude Code', version: '1.2.0', launch, parameters: [], authentication: ['host-login','api-key'], defaultAuthentication: 'host-login', login: [{ authentication: 'host-login', command: ['controlled-claude', 'login'] }], observeHostLogin: () => 'absent', parseParameters(value) { return value; }, installProgram() { claudeInstalled = true; }, detect() { return claudeInstalled ? detect() : { status: 'unavailable', reason: 'adapter-missing', installable: true }; } });
    registry.register({ id: 'codex', label: 'Codex', version: '1.2.0', launch, parameters: [], authentication: ['host-login','api-key'], defaultAuthentication: 'host-login', login: [{ authentication: 'host-login', command: ['controlled-codex', 'login'] }], observeHostLogin: () => 'observed', parseParameters(value) { return value; }, detect: () => ({ status: 'unavailable', reason: 'adapter-missing' }) });
    registry.register({ id: 'gemini', label: 'Gemini CLI', version: '1.2.0', launch, parameters: [], authentication: ['host-login','api-key'], defaultAuthentication: 'host-login', login: [{ authentication: 'host-login', command: ['controlled-gemini', 'login'] }], observeHostLogin: () => 'absent', parseParameters(value) { return value; }, detect });
    registry.register({ id: 'codebuddy', label: 'CodeBuddy', version: '1.2.0', launch, parameters: [{ name: 'baseUrl', label: '网关地址', type: 'string', optional: true }], authentication: ['host-login','api-key'], defaultAuthentication: 'host-login', login: [{ authentication: 'host-login', command: ['controlled-codebuddy', 'login'] }], observeHostLogin: () => 'observed', parseParameters(value) { return value; }, detect });
    registry.register({ id: 'test.native', label: 'Native Login Agent', version: '1.2.0', launch, parameters: [], authentication: ['host-login'], defaultAuthentication: 'host-login', login: [{ authentication: 'host-login', command: ['controlled-agent', 'login'] }], observeHostLogin: () => 'absent', parseParameters(value) { return value; }, detect });
    registry.register({ id: 'test.native-unknown', label: 'Agent With Login Probe Error', version: '1.2.0', launch, parameters: [], authentication: ['host-login','none'], defaultAuthentication: 'host-login', observeHostLogin() { throw new Error('test probe failure'); }, parseParameters(value) { return value; }, detect });
    registry.register({ id: 'zzz.missing-acp', label: 'Missing ACP binary', version: '1.0.0', launch: { executable: '/absent/acp-binary', arguments: [], protocol: 'acp-stdio' }, parameters: [], authentication: ['none'], parseParameters(value) { return value; }, detect() { return { status: 'unavailable', reason: 'binary-missing' }; } });
  }`);
  const key = join(directory, 'master.key'); await writeFile(key, randomBytes(32), { mode: 0o600 });
  const profile = JSON.parse(await readFile('profiles/personal-server.json', 'utf8'));
  // This test registers its own controlled Providers; disable the built-in ACP catalogue so overview reads never probe the machine's real adapters or login state.
  for (const plugin of profile.plugins) {
    if (['providers-acp', 'agent-applications', 'cc-switch'].includes(plugin.id)) plugin.enabled = false;
  }
  profile.plugins.push({ id: 'test-agent', version: '0.1.0', enabled: true }); profile.plugins.find((item: { id: string }) => item.id === 'agent-profiles').config = { masterKeyFile: key };
  // profile apply is a public local-maintenance entry and takes the same exclusive Host lock.
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util'); const execute = promisify(execFile);
  const file = join(directory, 'profile.json'); await writeFile(file, JSON.stringify(profile));
  await execute(process.execPath, ['dist/server/main.mjs', 'profile', 'apply', file, '--data-dir', dataDir, '--distribution-dir', distributionDir]);
  async function launch() {
    const child = spawn(process.execPath, ['dist/server/main.mjs', '--data-dir', dataDir, '--distribution-dir', distributionDir, '--port', '0', '--insecure-loopback']); const exited = once(child, 'exit');
    const info = await new Promise<{ url: string; accessUrl: string }>((resolve, reject) => { let output = ''; let error = ''; child.stdout.on('data', data => { output += data; const line = output.split('\n').find(line => line.includes('host.listening')); if (line) resolve(JSON.parse(line)); }); child.stderr.on('data', data => { error += data; }); child.once('error', reject); child.once('exit', () => reject(new Error(`Host failed: ${error}`))); });
    return { ...info, async close() { child.kill('SIGTERM'); await exited; } };
  }
  let host: Awaited<ReturnType<typeof launch>> | undefined; const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  let modelSupplier: ReturnType<typeof createServer> | undefined;
  try {
    host = await launch(); await page.goto(host.accessUrl);
    const settings = await openSettings(page, 'Aork 连接与代理');
    const navigation = settings.getByRole('complementary', { name: '设置导航' });
    const agentNavigation = settings.getByRole('navigation', { name: 'Agent 配置导航' });
    const login = settings.getByRole('region', { name: '登录', exact: true });
    const connectionMode = settings.getByRole('group', { name: '连接模式', exact: true });
    const openOfficial = () => connectionMode.getByRole('button', { name: /^官方直连/ }).click();
    const openRouting = () => connectionMode.getByRole('button', { name: /^路由/ }).click();
    const chooseAgent = async (label: string) => {
      await agentNavigation.getByRole('button', { name: label, exact: true }).click();
      await expect(settings.getByRole('heading', { name: label, exact: true })).toBeVisible();
      await expect(login).toBeVisible();
    };
    const openCredentials = () => login.getByText('服务器 API 凭据', { exact: true }).click();
    const openConfiguration = () => login.getByText('会话配置', { exact: true }).click();
    const expectOfficialOnly = async () => {
      await expect(connectionMode.getByRole('button', { name: /^供应商/ })).toHaveCount(0);
      await expect(connectionMode.getByRole('button', { name: '会话配置', exact: true })).toHaveCount(0);
      await expect(login.getByRole('heading', { name: '官方账号', exact: true })).toBeVisible();
      await expect(login.getByText('服务器 API 凭据', { exact: true })).toHaveCount(0);
      await expect(login.getByText('会话配置', { exact: true })).toHaveCount(0);
      await expect(settings.locator('#agent-proxy-providers')).toHaveCount(0);
      await expect(settings.getByRole('button', { name: '搜索供应商', exact: true })).toHaveCount(0);
      await expect(settings.getByRole('button', { name: '添加供应商', exact: true })).toHaveCount(0);
      await expect(settings.getByRole('button', { name: '切换为官方直连', exact: true })).toHaveCount(0);
    };
    await expect(navigation.getByRole('button', { name: 'Agent 代理', exact: true })).toHaveCount(0);
    await page.evaluate(() => { location.hash = 'settings=agent-proxy:agent-proxy'; });
    await expect(navigation.getByRole('button', { name: 'Aork 连接与代理', exact: true })).toHaveAttribute('aria-current', 'page');
    await page.route('**/api/queries/terminal.shells', route => route.fulfill({ json: { shells: [], default: '' } }));
    await chooseAgent('Native Login Agent');
    await expect(login.getByText('未登录', { exact: true })).toBeVisible();
    await login.getByRole('button', { name: '登录', exact: true }).click();
    const officialLoginDialog = page.getByRole('dialog', { name: '登录 Native Login Agent 官方账号', exact: true });
    await expect(officialLoginDialog.getByText('controlled-agent login', { exact: true })).toBeVisible();
    await officialLoginDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(officialLoginDialog).toHaveCount(0);
    await expect(login.getByRole('button', { name: '添加登录方式', exact: true })).toHaveCount(0);
    await chooseAgent('Agent With Login Probe Error');
    await openConfiguration();
    await login.getByRole('button', { name: '添加登录方式', exact: true }).click();
    await login.getByLabel('配置名称').fill('Server account after probe error');
    await login.getByRole('button', { name: '保存', exact: true }).click();
    await expect(login.locator('[data-profile]').filter({ hasText: 'Server account after probe error' })).toContainText('暂时无法确认服务器登录状态');
    await chooseAgent('Controllable ACP test Provider');
    await expect(settings.getByRole('button', { name: '运行配置', exact: true })).toHaveCount(0);
    await expect(settings.getByRole('heading', { name: '运行配置', exact: true })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: '添加供应商', exact: true })).toHaveCount(0);
    await openCredentials();
    await login.getByLabel('凭据名称').fill('Draft for test.acp');
    await login.getByLabel('新 API 凭据').fill('unsent-test-credential');
    await chooseAgent('Missing ACP binary');
    await expect(login.getByText('未找到程序。', { exact: true })).toBeVisible();
    await expect(login.getByLabel('新 API 凭据')).toHaveCount(0);
    await chooseAgent('Controllable ACP test Provider');
    await openCredentials();
    await expect(login.getByLabel('凭据名称')).toHaveValue('');
    await expect(login.getByLabel('新 API 凭据')).toHaveValue('');
    await login.getByLabel('凭据名称').fill('Browser credential');
    const secret = `browser-private-${crypto.randomUUID()}`;
    await login.getByLabel('新 API 凭据').fill(secret);
    await page.route('**/api/queries/agents.overview', route => route.fulfill({ status: 503, json: { error: { code: 'TEST_OVERVIEW_UNAVAILABLE', message: 'overview unavailable' } } }), { times: 1 });
    await login.getByRole('button', { name: '保存新凭据' }).click();
    await expect(login.getByRole('status')).toHaveText('凭据已保存');
    await expect(login.getByLabel('新 API 凭据')).toHaveValue('');
    await expect(login.getByRole('alert')).toContainText('暂时无法刷新');
    await login.getByRole('button', { name: '重新检测' }).click();
    await expect(login.getByRole('list', { name: '服务器凭据' }).getByText('Browser credential', { exact: true })).toBeVisible();
    await openConfiguration();
    await login.getByRole('button', { name: '添加登录方式', exact: true }).click();
    await login.getByLabel('配置名称').fill('Browser agent');
    await login.getByLabel('版本要求').fill('^1.0.0');
    await login.getByLabel('Model', { exact: true }).fill('first-model');
    await login.getByRole('combobox', { name: '登录方式', exact: true }).selectOption('api-key');
    await login.getByLabel('凭据引用').selectOption({ label: 'Browser credential' });
    await login.getByRole('button', { name: '保存', exact: true }).click();
    await expect(login.getByRole('status')).toHaveText('登录方式已保存');
    const savedLogin = login.locator('[data-profile]').filter({ hasText: 'Browser agent' });
    await expect(savedLogin).toContainText('凭据可用');
    expect(await page.locator('body').textContent()).not.toContain(secret);
    const overview = await (await page.request.get(`${host.url}/api/queries/agents.overview`)).text(); expect(overview).not.toContain(secret); expect(overview).not.toContain('masterKeyFile');
    await login.getByRole('button', { name: '编辑 Browser agent' }).click();
    await login.getByLabel('配置名称').fill('Edited browser agent');
    await login.getByRole('button', { name: '保存更改', exact: true }).click();
    await expect(login.getByText('Edited browser agent', { exact: true })).toBeVisible();

    await chooseAgent('Codex');
    await expectOfficialOnly();
    await expect(login.getByText('已登录', { exact: true })).toBeVisible();
    await expect(login.getByText(/适配器未安装/)).toBeVisible();
    await expect(login.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);

    await chooseAgent('Gemini CLI');
    await expectOfficialOnly();
    await expect(login.getByText('未登录', { exact: true })).toBeVisible();
    await expect(login.getByRole('button', { name: '登录', exact: true })).toBeVisible();

    await chooseAgent('CodeBuddy');
    await expect(connectionMode.getByRole('button', { name: /^官方直连/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(connectionMode.getByRole('button', { name: '路由', exact: true })).toHaveCount(0);
    await expectOfficialOnly();
    await expect(login.getByText('检测到本机登录记录，尚未验证授权是否有效。', { exact: true })).toBeVisible();
    await expect(login.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);
    await expect(login.getByRole('button', { name: '重新登录', exact: true })).toHaveCount(0);
    await login.getByText('账号授权失效？', { exact: true }).click();
    await expect(login.getByRole('button', { name: '重新登录', exact: true })).toBeVisible();
    await login.getByText('账号授权失效？', { exact: true }).click();
    const manageGateway = settings.getByRole('button', { name: '管理网关', exact: true });
    await manageGateway.focus();
    await manageGateway.press('Enter');
    await expect(settings.getByRole('button', { name: '返回官方直连', exact: true })).toBeFocused();
    await expect(connectionMode).toHaveCount(0);
    await expect(login).toHaveCount(0);
    const codeBuddySuppliers = settings.getByRole('region', { name: '供应商直连', exact: true });
    const codeBuddyHeader = settings.locator('header').filter({ has: page.getByRole('heading', { name: 'CodeBuddy', exact: true }) });
    await expect(codeBuddySuppliers.getByRole('button', { name: '添加供应商', exact: true })).toBeVisible();
    await codeBuddyHeader.getByRole('button', { name: '添加供应商', exact: true }).click();
    const createCodeBuddySupplier = page.getByRole('dialog', { name: '添加供应商', exact: true });
    await expect(createCodeBuddySupplier).toBeVisible();
    await createCodeBuddySupplier.getByRole('textbox', { name: '供应商名称', exact: true }).fill('CodeBuddy Chat gateway');
    await createCodeBuddySupplier.getByRole('textbox', { name: '请求地址', exact: true }).fill('https://codebuddy-gateway.example');
    const codeBuddySecret = `codebuddy-test-${crypto.randomUUID()}`;
    await createCodeBuddySupplier.getByLabel('新 API Key').fill(codeBuddySecret);
    let releaseCredential!: () => void;
    const credentialCanFinish = new Promise<void>(resolve => { releaseCredential = resolve; });
    await page.route('**/api/commands/agents.storeCredential', async route => {
      await credentialCanFinish;
      await route.continue();
    }, { times: 1 });
    let codeBuddySave: Request;
    try {
      await Promise.all([
        page.waitForRequest(request => request.url().endsWith('/api/commands/agents.storeCredential')),
        createCodeBuddySupplier.getByRole('button', { name: '添加', exact: true }).click(),
      ]);
      await agentNavigation.getByRole('button', { name: 'Controllable ACP test Provider', exact: true }).click();
      await expect(page.getByText('正在保存供应商，请保存完成后再切换。', { exact: true })).toBeVisible();
      await expect(createCodeBuddySupplier).toBeVisible();
      await expect(codeBuddyHeader.getByRole('heading', { name: 'CodeBuddy', exact: true })).toBeVisible();
      const profileRequest = page.waitForRequest(request => request.url().endsWith('/api/commands/agents.createProfile'));
      releaseCredential();
      codeBuddySave = await profileRequest;
    } finally {
      releaseCredential();
    }
    expect(codeBuddySave.postDataJSON().payload).toMatchObject({
      providerId: 'codebuddy', authentication: 'api-key', parameters: { baseUrl: 'https://codebuddy-gateway.example' },
    });
    expect(typeof codeBuddySave.postDataJSON().payload.credentialRef === 'string').toBe(true);
    expect(JSON.stringify(codeBuddySave.postDataJSON())).not.toContain(codeBuddySecret);
    await expect(createCodeBuddySupplier).toBeHidden();
    await expect(codeBuddySuppliers.getByRole('heading', { name: 'CodeBuddy Chat gateway', exact: true })).toBeVisible();
    await codeBuddySuppliers.getByRole('button', { name: '编辑 CodeBuddy Chat gateway', exact: true }).click();
    const editCodeBuddySupplier = page.getByRole('dialog', { name: '编辑 CodeBuddy Chat gateway', exact: true });
    await expect(editCodeBuddySupplier.getByRole('textbox', { name: '请求地址', exact: true })).toHaveValue('https://codebuddy-gateway.example');
    await editCodeBuddySupplier.getByRole('textbox', { name: '供应商名称', exact: true }).fill('CodeBuddy team gateway');
    const [codeBuddyEdit] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agents.editProfile')),
      editCodeBuddySupplier.getByRole('button', { name: '保存', exact: true }).click(),
    ]);
    expect(codeBuddyEdit.postDataJSON().payload).toMatchObject({
      name: 'CodeBuddy team gateway', credentialRef: codeBuddySave.postDataJSON().payload.credentialRef,
    });
    await expect(editCodeBuddySupplier).toBeHidden();
    await expect(codeBuddySuppliers.getByRole('heading', { name: 'CodeBuddy team gateway', exact: true })).toBeVisible();
    await codeBuddyHeader.getByRole('button', { name: '搜索供应商', exact: true }).click();
    const codeBuddySearch = settings.getByRole('textbox', { name: '搜索供应商', exact: true });
    await codeBuddySearch.fill('nothing-matches');
    await expect(codeBuddySuppliers.getByRole('heading', { name: 'CodeBuddy team gateway', exact: true })).toHaveCount(0);
    await codeBuddySearch.fill('team gateway');
    await expect(codeBuddySuppliers.getByRole('heading', { name: 'CodeBuddy team gateway', exact: true })).toBeVisible();
    const returnToOfficial = settings.getByRole('button', { name: '返回官方直连', exact: true });
    await returnToOfficial.focus();
    await returnToOfficial.press('Enter');
    await expect(manageGateway).toBeFocused();
    await expectOfficialOnly();
    await expect(login.getByText('检测到本机登录记录，尚未验证授权是否有效。', { exact: true })).toBeVisible();
    await expect(settings.getByText('CodeBuddy team gateway', { exact: true })).toHaveCount(0);

    await chooseAgent('Claude Code');
    await expectOfficialOnly();
    await expect(login.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);
    await login.getByRole('button', { name: '安装 ACP 适配器', exact: true }).click();
    await expect(login.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect(login.getByText('未登录', { exact: true })).toBeVisible();
    await openRouting();
    await expect(login).toHaveCount(0);
    await expect(settings.locator('#agent-proxy-providers')).toBeVisible();
    await openOfficial();
    await expect(login.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect(login.getByText('Edited browser agent', { exact: true })).toHaveCount(0);

    // Seed an existing credential and official API profile through the public Host API.
    const baseUrl = host.url;
    const bootstrapResponse = await page.request.get(`${baseUrl}/api/bootstrap`);
    await expect(bootstrapResponse).toBeOK();
    const bootstrap = await bootstrapResponse.json();
    const saveExisting = (command: string, payload: Record<string, unknown>) => page.request.post(`${baseUrl}/api/commands/${command}`, {
      headers: { Origin: baseUrl, 'X-Aork-CSRF': bootstrap.access.csrfToken },
      data: { apiVersion: 1, commandVersion: 1, commandId: crypto.randomUUID(), pluginGraphHash: bootstrap.pluginGraphHash, payload },
    });
    const sharedSecret = `claude-private-${crypto.randomUUID()}`;
    const credentialResponse = await saveExisting('agents.storeCredential', { providerId: 'claude', label: 'Shared Claude credential', secret: sharedSecret });
    await expect(credentialResponse).toBeOK();
    const credentialRef = (await credentialResponse.json()).result.id;
    const legacyProfile = {
      providerId: 'claude', name: 'Claude official API', authentication: 'api-key',
      credentialRef, versionRequirement: '*', parameters: {},
    };
    const profileResponse = await saveExisting('agents.createProfile', legacyProfile);
    await expect(profileResponse).toBeOK();
    const legacyProfileId = (await profileResponse.json()).result.id;

    const modelId = 'controlled-claude-model';
    const supplierPath = `/${'controlled-models-prefix-'.repeat(7)}draft/v1`;
    let authorizedModelRequests = 0;
    modelSupplier = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== `${supplierPath}/models`) {
        response.writeHead(404).end();
        return;
      }
      if (request.headers.authorization !== `Bearer ${sharedSecret}`) {
        response.writeHead(401).end();
        return;
      }
      authorizedModelRequests += 1;
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{ id: modelId, owned_by: 'Controlled supplier' }],
      }));
    });
    const listening = once(modelSupplier, 'listening');
    modelSupplier.listen(0, '127.0.0.1');
    await listening;
    const supplierAddress = modelSupplier.address();
    if (!supplierAddress || typeof supplierAddress === 'string') throw new Error('Supplier fixture did not bind a TCP port');
    const supplierBaseUrl = `http://127.0.0.1:${supplierAddress.port}${supplierPath}`;
    await page.route('**/api/commands/agentProxy.modelsDev', route => route.fulfill({ json: {} }));

    await login.getByRole('button', { name: '重新检测', exact: true }).click();
    await openRouting();
    await page.locator('#agent-proxy-providers').getByRole('button', { name: '添加供应商' }).click();
    await page.getByRole('button', { name: '自定义配置', exact: true }).click();
    await page.locator('#provider-name').fill('Controlled gateway');
    await page.getByRole('textbox', { name: '请求地址' }).fill(supplierBaseUrl, { timeout: 8000 });
    const credentials = page.getByLabel('复用服务器凭据');
    await expect(credentials.locator('option').filter({ hasText: 'Browser credential' })).toHaveCount(0);
    await credentials.selectOption({ label: 'Shared Claude credential' }, { timeout: 8000 });
    await expect(page.getByPlaceholder('使用所选凭据')).toHaveValue('');

    const supplierEditor = page.getByRole('dialog', { name: '添加供应商', exact: true });
    const advancedOptions = supplierEditor.getByRole('button', { name: '高级选项', exact: true });
    if (await advancedOptions.getAttribute('aria-expanded') === 'false') await advancedOptions.click();
    const [modelFetch] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agentProxy.fetchModels'), { timeout: 8000 }),
      supplierEditor.getByRole('button', { name: '获取模型列表', exact: true }).click(),
    ]);
    const modelRequest = modelFetch.postDataJSON();
    expect(modelRequest.payload).toMatchObject({ agent: 'claude', baseUrl: supplierBaseUrl, credentialRef });
    expect(modelRequest.payload).not.toHaveProperty('apiKey');
    expect(modelRequest.payload).not.toHaveProperty('providerId');
    expect(JSON.stringify(modelRequest)).not.toContain(sharedSecret);
    expect(modelRequest.commandId.length).toBeGreaterThanOrEqual(8);
    expect(modelRequest.commandId.length).toBeLessThanOrEqual(128);
    expect(modelRequest.commandId).not.toContain(supplierBaseUrl);
    const fallbackModel = supplierEditor.getByRole('textbox', { name: '默认兜底模型', exact: true });
    await fallbackModel.locator('..').getByRole('button', { name: '从已获取的列表中选择模型', exact: true }).click();
    const modelList = page.getByRole('listbox', { name: '模型列表', exact: true });
    await expect(modelList).toBeVisible();
    await modelList.getByRole('option', { name: modelId, exact: true }).click();
    await expect(fallbackModel).toHaveValue(modelId);
    expect(authorizedModelRequests).toBe(1);

    const [supplierSave] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agentProxy.saveProvider'), { timeout: 8000 }),
      page.getByRole('button', { name: '添加', exact: true }).click(),
    ]);
    const supplierRequest = supplierSave.postDataJSON();
    const supplierId = supplierRequest.payload.provider.id;
    expect(supplierRequest.payload.provider.apiKeyRef).toBe(credentialRef);
    expect(supplierRequest.payload.provider.settingsConfig.env.ANTHROPIC_MODEL).toBe(modelId);
    expect(JSON.stringify(supplierRequest)).not.toContain(sharedSecret);
    await expect(page.getByText('Controlled gateway', { exact: true })).toBeVisible();

    const [supplierSwitch] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agentProxy.switchProvider')),
      settings.locator('#agent-proxy-providers').getByRole('button', { name: '直连此供应商', exact: true }).click(),
    ]);
    expect(supplierSwitch.postDataJSON().payload).toMatchObject({ agent: 'claude', mode: 'provider', providerId: supplierId });
    await openOfficial();
    await expectOfficialOnly();
    await expect(login.getByText('Claude official API', { exact: true })).toHaveCount(0);
    await expect(settings.getByText('Controlled gateway', { exact: true })).toHaveCount(0);
    await expect(login.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await openRouting();

    await settings.getByRole('button', { name: '开始路由', exact: true }).click();
    const enterRoute = page.locator('dialog[open]').filter({
      has: page.getByRole('heading', { name: '让 Claude Code 使用路由模式？', exact: true }),
    });
    await expect(enterRoute.getByRole('combobox', { name: '路由到', exact: true })).toHaveValue(supplierId);
    const cancelRoute = enterRoute.getByRole('button', { name: '取消', exact: true });
    const confirmRoute = enterRoute.getByRole('button', { name: '开始路由', exact: true });
    const buttonStyle = (button: Locator) => button.evaluate(element => {
      const { display, minHeight, height, borderRadius, borderTopWidth, fontFamily, fontSize, fontWeight, lineHeight } = getComputedStyle(element);
      return { display, minHeight, height, borderRadius, borderTopWidth, fontFamily, fontSize, fontWeight, lineHeight };
    });
    expect(await buttonStyle(cancelRoute)).toEqual(await buttonStyle(confirmRoute));
    await expect(cancelRoute).toHaveCSS('border-top-style', 'solid');
    const [routeSwitch] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agentProxy.switchProvider')),
      confirmRoute.click(),
    ]);
    expect(routeSwitch.postDataJSON().payload).toEqual({ agent: 'claude', mode: 'route', providerId: supplierId });
    await expect(enterRoute).toBeHidden();

    await settings.getByRole('button', { name: 'Controlled gateway 的更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '直连此供应商', exact: true }).click();
    const exitRoute = page.locator('dialog[open]').filter({
      has: page.getByRole('heading', { name: '把 Claude Code 从「路由」切回直连？', exact: true }),
    });
    const [routeExit] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agentProxy.switchProvider')),
      exitRoute.getByRole('button', { name: '回到直连', exact: true }).click(),
    ]);
    expect(routeExit.postDataJSON().payload).toEqual({ agent: 'claude', mode: 'provider', providerId: supplierId });
    await expect(exitRoute).toBeHidden();

    const officialDirect = settings.getByRole('button', { name: '切换为官方直连', exact: true });
    await expect(officialDirect).toBeVisible();
    const [officialSwitch] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/commands/agentProxy.switchProvider')),
      officialDirect.click(),
    ]);
    expect(officialSwitch.postDataJSON().payload).toEqual({ agent: 'claude', mode: 'provider' });
    await expect(officialDirect).toHaveCount(0);
    await openOfficial();
    await expectOfficialOnly();

    await chooseAgent('Codex');
    await openRouting();
    await page.locator('#agent-proxy-providers').getByRole('button', { name: '添加供应商' }).click();
    await page.getByRole('button', { name: '自定义配置', exact: true }).click();
    const codexEditor = page.getByRole('dialog', { name: '添加供应商', exact: true });
    await codexEditor.locator('#codex-api-key').fill('codex-model-picker-fixture');
    await codexEditor.getByRole('textbox', { name: 'API 端点', exact: true }).fill('https://codex-gateway.invalid/v1');
    let codexModelRequests = 0;
    await page.route('**/api/commands/agentProxy.fetchModels', route => {
      codexModelRequests += 1;
      const ids = codexModelRequests === 1
        ? ['pending-codex-model', 'previous-codex-model']
        : ['pending-codex-model', 'refreshed-codex-model'];
      return route.fulfill({ json: ids.map(id => ({ id, ownedBy: 'Controlled supplier' })) });
    });

    await codexEditor.getByRole('button', { name: '获取模型列表', exact: true }).click();
    const codexPicker = codexEditor.getByRole('group', { name: '选择模型', exact: true });
    await expect(codexPicker).toBeVisible();
    const pendingModel = codexPicker.getByRole('checkbox', { name: 'pending-codex-model', exact: true });
    await pendingModel.check();
    await codexPicker.getByRole('button', { name: '刷新模型列表', exact: true }).click();
    const refreshedModel = codexPicker.getByRole('checkbox', { name: 'refreshed-codex-model', exact: true });
    await expect(refreshedModel).toBeVisible();
    await expect(refreshedModel).not.toBeChecked();
    await expect(codexPicker.getByRole('checkbox', { name: 'previous-codex-model', exact: true })).toHaveCount(0);
    await expect(pendingModel).toBeChecked();
    expect(codexModelRequests).toBe(2);
    await codexPicker.getByRole('button', { name: '应用', exact: true }).click();
    await expect(codexPicker).toBeHidden();
    const listedModels = codexEditor.getByRole('textbox', { name: '实际请求模型', exact: true });
    await expect.poll(() => listedModels.evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value))).toContain('pending-codex-model');

    await page.reload();
    await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible();
    await openSettings(page, 'Aork 连接与代理');
    await chooseAgent('Controllable ACP test Provider');
    await openConfiguration();
    await expect(login.getByText('Edited browser agent', { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: '/tmp/aork-ticket09-settings-mobile.png', fullPage: true }); await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: '/tmp/aork-ticket09-settings.png', fullPage: true });
    await page.goto('about:blank'); await host.close(); host = await launch(); await page.goto(host.accessUrl); await openSettings(page, 'Aork 连接与代理');
    await chooseAgent('Controllable ACP test Provider');
    await openConfiguration();
    await expect(login.getByText('Edited browser agent', { exact: true })).toBeVisible();
    await openCredentials();
    await expect(login.getByLabel('新 API 凭据')).toHaveValue('');
    const afterRestart = await page.request.get(`${host.url}/api/queries/agents.overview`);
    await expect(afterRestart).toBeOK();
    const afterRestartBody = await afterRestart.text();
    expect(afterRestartBody).not.toContain(sharedSecret);
    expect(JSON.parse(afterRestartBody).profiles).toContainEqual(expect.objectContaining({
      profile: expect.objectContaining({ id: legacyProfileId, ...legacyProfile }),
    }));

    await page.goto('about:blank'); await host.close(); await rm(key); host = await launch(); await page.goto(host.accessUrl); await openSettings(page, 'Aork 连接与代理');
    await chooseAgent('Controllable ACP test Provider');
    await openCredentials();
    await expect(login.getByText('请检查宿主账号的密钥目录和主密钥权限，恢复原来的主密钥后重启宿主。')).toBeVisible({ timeout: 30_000 });
    await expect(login.getByRole('button', { name: '保存新凭据' })).toBeDisabled();
    expect(errors).toEqual([]);
  } finally {
    const supplierClosed = modelSupplier?.listening ? once(modelSupplier, 'close') : undefined;
    if (supplierClosed) modelSupplier?.close();
    try {
      await Promise.all([host?.close(), supplierClosed]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
