import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Response } from '@playwright/test';
import { sessionHost } from '../fixtures/session-host.js';
import { revealProcessGroups } from '../fixtures/session-ui.js';
import { answer, choiceFormRequest, formRequest, inputWire, startStructured, structuredAgent, structuredHost } from '../fixtures/structured-host.js';
async function show(page: Page, f: Awaited<ReturnType<typeof sessionHost>>, session: {
    id: string;
    workspaceId: string;
}) { await page.goto(f.host.accessUrl); await page.evaluate(session => { location.hash = new URLSearchParams({ session: session.id, workspace: session.workspaceId }).toString(); }, session); }
test('default work form validates fields, reloads its live request, and sends reviewed content at 390px', async ({ browser }) => {
    const f = await sessionHost();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
        const { env, session } = await startStructured(f);
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        await expect(form.getByLabel('Topic', { exact: true })).toBeVisible();
        await form.getByLabel('Topic', { exact: true }).fill('x');
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await expect(form.getByText('长度须为 3–20 个字符', { exact: true })).toBeVisible();
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result)).toHaveLength(0);
        await page.reload();
        await expect(form.getByLabel('Topic', { exact: true })).toBeVisible();
        await form.getByLabel('Topic', { exact: true }).fill(answer.topic);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: '/tmp/aork-ticket16-form-mobile.png', fullPage: true });
        const submitted = page.waitForResponse(response => response.url().endsWith('/api/commands/interactions.submit'), { timeout: 20_000 });
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await submitted;
        // The submitted response above is durable, but the responded label reaches the page
        // through the events stream, whose socket connect can lag under load; the label is
        // retried across one bounded reload (same rationale as the competing-contexts case).
        await expect.poll(async () => {
            if (await page.getByText('已发送响应', { exact: true }).count()) return true;
            await page.reload();
            return (await page.getByText('已发送响应', { exact: true }).count()) > 0;
        }, { timeout: 15_000 }).toBe(true);
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result).map(value => value.result)).toEqual([{ action: 'accept', content: answer }]);
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('two real browser contexts submit competing form actions and only one native action wins', async ({ browser }) => {
    const f = await sessionHost();
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
        const { env, session } = await startStructured(f);
        const pages = await Promise.all(contexts.map(context => context.newPage()));
        await Promise.all(pages.map(page => show(page, f, session)));
        const forms = pages.map(page => page.getByRole('form', { name: '结构化输入表单', exact: true }));
        await Promise.all(forms.map(form => form.getByLabel('Topic', { exact: true }).fill(answer.topic)));
        let release!: () => void;
        const both = new Promise<void>(resolve => release = resolve);
        let count = 0;
        const statuses: number[] = [];
        await Promise.all(pages.map(page => page.route('**/api/commands/interactions.submit', async (route) => { if (++count === 2)
            release(); await both; await route.continue(); })));
        pages.forEach(page => page.on('response', response => { if (response.url().endsWith('/api/commands/interactions.submit'))
            statuses.push(response.status()); }));
        await Promise.all([forms[0]!.getByRole('button', { name: '发送回答', exact: true }).click(), forms[1]!.getByRole('button', { name: '跳过', exact: true }).click()]);
        await expect.poll(() => statuses.sort()).toEqual([200, 409]);
        // Under load a losing context's snapshot stream can miss the resolution
        // push; the durable outcome above is authoritative, so the responded
        // label is retried across one bounded reload per page.
        await Promise.all(pages.map(page => expect.poll(async () => {
            if (await page.getByText('已发送响应', { exact: true }).count()) return true;
            await page.reload();
            return (await page.getByText('已发送响应', { exact: true }).count()) > 0;
        }, { timeout: 15_000 }).toBe(true)));
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result)).toHaveLength(1);
    }
    finally {
        await Promise.all(contexts.map(context => context.close()));
        await f.close();
    }
});
test('a dropped accepted form reply retains the same command receipt retry, and cancelling a live form disables stale fields', async ({ browser }) => {
    test.setTimeout(60_000);
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const { env, session } = await startStructured(f);
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        await form.getByLabel('Topic', { exact: true }).fill(answer.topic);
        const ids: string[] = [];
        await page.route('**/api/commands/interactions.submit', async (route) => { ids.push(route.request().postDataJSON().commandId); const response = await route.fetch(); if (ids.length === 1)
            await route.abort('failed');
        else
            await route.fulfill({ response }); });
        // The first submit's admission arrives as the responding state over the events stream;
        // once it applies, the live card is replaced by its settled line and the retry button is
        // unmounted. Hold this page's input-history reads while the receipt retry is exercised,
        // so the button it depends on stays mounted, then release and assert the settled label.
        let holdHistory = false; let releaseHistory!: () => void;
        const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
        await page.route('**/api/snapshots/interactions.inputHistory**', async route => {
            if (!holdHistory) { await route.continue(); return; }
            const response = await route.fetch(); await historyGate;
            await route.fulfill({ response }).catch(() => { /* the page may have re-read past the hold */ });
        });
        holdHistory = true;
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await expect(page.getByRole('button', { name: '重试同一响应', exact: true })).toBeVisible();
        const retried = page.waitForResponse(response => response.url().endsWith('/api/commands/interactions.submit'), { timeout: 20_000 });
        await page.getByRole('button', { name: '重试同一响应', exact: true }).click();
        await retried;
        releaseHistory();
        await page.unroute('**/api/snapshots/interactions.inputHistory**');
        // The receipt replay above is durable, but the responded label reaches the page through
        // the events stream, whose socket connect can lag under load; the label is retried
        // across one bounded reload (same rationale as the competing-contexts case).
        await expect.poll(async () => {
            if (await page.getByText('已发送响应', { exact: true }).count()) return true;
            await page.reload();
            return (await page.getByText('已发送响应', { exact: true }).count()) > 0;
        }, { timeout: 15_000 }).toBe(true);
        // The receipt replay above is durable, but the responded label reaches the page through
        // the events stream, whose socket connect can lag under load; the label is retried
        // across one bounded reload (same rationale as the competing-contexts case).
        await expect.poll(async () => {
            if (await page.getByText('已发送响应', { exact: true }).count()) return true;
            await page.reload();
            return (await page.getByText('已发送响应', { exact: true }).count()) > 0;
        }, { timeout: 15_000 }).toBe(true);
        expect(ids).toHaveLength(2);
        expect(ids[0]).toBe(ids[1]);
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result)).toHaveLength(1);
        const next = await startStructured(f);
        await show(page, f, next.session);
        await expect(form.getByLabel('Topic', { exact: true })).toBeVisible();
        const cancelled = page.waitForResponse(response => response.url().endsWith('/api/commands/sessions.cancelTurn'), { timeout: 20_000 });
        // The stop control exists only once the second Session's execution state has arrived over
        // its own stream, whose socket connect can lag under load; the click waits for it.
        await page.getByRole('button', { name: '取消当前轮次', exact: true }).click({ timeout: 20_000 });
        await cancelled;
        await expect.poll(async () => {
            if (await page.getByText('响应已取消', { exact: true }).count()) return true;
            await page.reload();
            return (await page.getByText('响应已取消', { exact: true }).count()) > 0;
        }, { timeout: 15_000 }).toBe(true);
        await expect(form).toHaveCount(0);
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('a real independently installed form replaces only its public contract under the unchanged Host and default Session', async ({ browser }) => {
    const hash = createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');
    const f = await structuredHost();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
        const { env, session } = await startStructured(f);
        expect(f.bootstrap.ui.providers['aork.sessions.detail@1']).toBe('sessions:detail');
        expect(f.bootstrap.ui.providers['aork.interactions.input-cards@1']).toBe('interactions:input-cards');
        expect(f.bootstrap.ui.providers['aork.interactions.form@1']).toBe('independent-structured-view:form');
        expect(f.bootstrap.ui.providers['aork.interactions.permission@1']).toBe('interactions:permission');
        expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(hash);
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '独立信息表单', exact: true });
        await expect(form).toBeVisible();
        await expect(form.getByRole('button', {name:'独立拒绝提供',exact:true})).toBeVisible();
        await expect(form.getByRole('button', {name:'独立取消填写',exact:true})).toBeVisible();
        await form.getByLabel('独立 Topic', { exact: true }).fill('x');
        await form.getByRole('button', { name: '独立发送信息', exact: true }).click();
        await expect(form.getByRole('alert')).toContainText('长度须为 3–20');
        await form.getByLabel('独立 Topic', { exact: true }).fill(answer.topic);
        await form.getByRole('button', { name: '独立发送信息', exact: true }).click();
        await expect(page.getByText('已发送响应', { exact: true })).toBeVisible();
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result).map(value => value.result)).toEqual([{ action: 'accept', content: answer }]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: '/tmp/aork-ticket16-independent-form-mobile.png', fullPage: true });
        // The independent view draws the same choice shapes through the public fieldChoices: a
        // oneOf select and an array of checkbox choices, submitted under the Agent's own keys.
        const choice = await startStructured(f, structuredAgent(choiceFormRequest));
        await show(page, f, choice.session);
        await expect(form).toBeVisible();
        await form.getByLabel('独立 实现方式', { exact: true }).selectOption('chip');
        const independentTags = form.getByLabel('独立 标签', { exact: true });
        await independentTags.getByRole('checkbox', { name: '规格' }).check();
        await independentTags.getByRole('checkbox', { name: '跟进' }).check();
        await form.getByRole('button', { name: '独立发送信息', exact: true }).click();
        await expect(page.getByText('已发送响应', { exact: true })).toBeVisible();
        expect((await inputWire(choice.env.workspace.directory)).filter(value => value.id === 0 && value.result).map(value => value.result)).toEqual([{ action: 'accept', content: { question_0: 'chip', tags: ['spec', 'followup'] } }]);
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('unsupported peers retain ordinary chat and unsafe URL elicitations show only a bounded capability diagnostic', async ({ browser }) => {
    const question = 'Which topic should we research?';
    const questionSource = structuredAgent().replace(`send({id:0,method:'elicitation/create',params:${JSON.stringify(formRequest)}});`, `send({method:'session/update',params:{sessionId:'input-native',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:${JSON.stringify(question)}}}}});send({id:r.id,result:{stopReason:'end_turn'}});`);
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const { session } = await startStructured(f, questionSource);
        const page = await context.newPage();
        await show(page, f, session);
        await expect(page.getByText(question, { exact: true })).toBeVisible();
        await expect(page.getByRole('form', { name: '结构化输入表单', exact: true })).toHaveCount(0);
        await expect(page.getByRole('region', { name: '信息请求', exact: true })).toHaveCount(0);
        const secret = 'must-not-render-auth-secret';
        const next = await startStructured(f, structuredAgent({ ...formRequest, mode: 'url', url: `https://auth.example/?token=${secret}`, elicitationId: secret }));
        await show(page, f, next.session);
        await expect(page.getByText('此 Agent 请求超出当前工作表单能力；认证、URL 或未知字段约束未启用。', { exact: true })).toBeVisible();
        await expect(page.getByRole('form', { name: '结构化输入表单', exact: true })).toHaveCount(0);
        await expect(page.getByText(secret, { exact: false })).toHaveCount(0);
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('an uncertain actual native write stays unresolved in the browser and remains closed after reload', async ({ browser }) => {
    const source = structuredAgent().replace("import{appendFileSync}from'node:fs';", "import{appendFileSync,existsSync}from'node:fs';import{dirname,join}from'node:path';import{fileURLToPath}from'node:url';").replace('prompt=r;send({id:0', "prompt=r;process.stdin.pause();setInterval(()=>{if(existsSync(join(dirname(fileURLToPath(import.meta.url)),'disconnect')))process.exit(0);},10);send({id:'fill',method:'unknown'+('X'.repeat(400000)),params:{}});send({id:0");
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const { env, session } = await startStructured(f, source);
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        await form.getByLabel('Topic', { exact: true }).fill(answer.topic);
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await expect(page.getByText('响应已受理，等待发送确认', { exact: true })).toBeVisible();
        await expect(page.getByText('已发送响应', { exact: true })).toHaveCount(0);
        await writeFile(join(f.directory, 'disconnect'), 'disconnect');
        await expect(page.getByText('响应交付结果未知，请勿重复发送', { exact: true })).toBeVisible();
        await page.reload();
        await expect(page.getByText('响应交付结果未知，请勿重复发送', { exact: true })).toBeVisible();
        await expect(form).toHaveCount(0);
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result?.action === 'accept')).toHaveLength(0);
        await page.screenshot({ path: '/tmp/aork-ticket16-delivery-unknown-desktop.png', fullPage: true });
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('a retained form disables fresh submission on snapshot failure and recovers without consuming its pending request', async ({ browser }) => {
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const { env, session } = await startStructured(f);
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        const topic = form.getByLabel('Topic', { exact: true });
        await expect(topic).toBeEnabled();
        await topic.fill(answer.topic);
        let unavailable = true;
        const message = 'Form snapshot temporarily unavailable';
        await page.route('**/api/snapshots/interactions.inputHistory?**', async (route) => { if (unavailable)
            await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SNAPSHOT_TEMPORARILY_UNAVAILABLE', message } }) });
        else
            await route.continue(); });
        await startStructured(f);
        await expect(topic).toBeDisabled();
        await expect(page.getByRole('alert').filter({ hasText: message }).first()).toBeVisible();
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result)).toHaveLength(0);
        unavailable = false;
        await expect(topic).toBeEnabled({ timeout: 10000 });
        await expect(topic).toHaveValue(answer.topic);
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await expect(page.getByText('已发送响应', { exact: true })).toBeVisible();
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result)).toHaveLength(1);
    }
    finally {
        await context.close();
        await f.close();
    }
});

test('a selected form stays disabled when its exact request read fails and history recovers', async ({ browser }) => {
    const f = await sessionHost();
    const context = await browser.newContext();
    let releaseHistory!: () => void;
    let releaseDetail!: () => void;
    let releaseFailures!: () => void;
    const history = new Promise<void>(resolve => { releaseHistory = resolve; });
    const detail = new Promise<void>(resolve => { releaseDetail = resolve; });
    const failures = new Promise<void>(resolve => { releaseFailures = resolve; });
    try {
        const second = { ...formRequest, message: 'Pick a second topic' };
        const source = structuredAgent().replace(
            `send({id:0,method:'elicitation/create',params:${JSON.stringify(formRequest)}});`,
            `send({id:0,method:'elicitation/create',params:${JSON.stringify(formRequest)}});send({id:1,method:'elicitation/create',params:${JSON.stringify(second)}});`,
        );
        const { session } = await startStructured(f, source);
        const page = await context.newPage();
        await show(page, f, session);
        const cards = page.getByRole('region', { name: '信息请求', exact: true });
        const firstCard = cards.getByRole('article').filter({ hasText: formRequest.message });
        const secondCard = cards.getByRole('article').filter({ hasText: second.message });
        await expect(secondCard).toBeVisible();
        let openedReads = 0;
        const recordOpened = (response: Response) => {
            if (response.url().includes('/api/snapshots/interactions.request?') && response.ok()) openedReads++;
        };
        page.on('response', recordOpened);
        // The card no longer carries an open button: the address names the request directly.
        const listed = await (await f.query('interactions.inputPending')).json();
        const first = listed.pending.find((request: { title: string }) => request.title === formRequest.message);
        await page.evaluate(id => { const params = new URLSearchParams(location.hash.slice(1)); params.set('input', id); location.hash = params.toString(); }, first.id);
        await expect.poll(() => openedReads).toBeGreaterThanOrEqual(2);
        page.off('response', recordOpened);
        await expect(page.getByRole('heading', { name: `信息请求：${formRequest.message}`, exact: true })).toBeFocused();
        const topic = page.getByRole('article').filter({ hasText: `信息请求：${formRequest.message}` }).getByLabel('Topic', { exact: true });
        await expect(topic).toBeEnabled();
        await topic.fill(answer.topic);

        const message = 'Selected request temporarily unavailable';
        let failedReads = 0;
        let recoveredHistory = 0;
        page.on('response', response => {
            if (response.url().includes('/api/snapshots/interactions.inputHistory?') && response.ok()) recoveredHistory++;
        });
        await page.route('**/api/snapshots/interactions.request?**', async route => {
            if (failedReads++ < 2) {
                // Fail both the card and the form's read before either observer retries.
                if (failedReads === 2) releaseFailures();
                await failures;
                await route.fulfill({ status: 503, json: { error: { code: 'SNAPSHOT_TEMPORARILY_UNAVAILABLE', message } } });
                return;
            }
            await detail;
            await route.continue();
        });
        await page.route('**/api/snapshots/interactions.inputHistory?**', async route => {
            await history;
            await route.continue();
        });
        const { pending } = await (await f.query('interactions.inputPending')).json();
        const other = pending.find((request: { title: string }) => request.title === second.message);
        expect((await f.command('interactions.submit', { interactionId: other.id, action: 'decline' })).status).toBe(200);
        const alert = cards.getByRole('alert').filter({ hasText: message }).first();
        await expect(alert).toBeVisible();
        await expect(topic).toBeDisabled();
        releaseHistory();
        await expect(secondCard.getByText('已发送响应', { exact: true })).toBeVisible();
        await expect.poll(() => recoveredHistory).toBeGreaterThanOrEqual(2);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(topic).toBeDisabled();
        await expect(alert).toBeVisible();
        releaseDetail();
        await expect(topic).toBeEnabled();
        await expect(topic).toHaveValue(answer.topic);
    } finally {
        releaseFailures();
        releaseHistory();
        releaseDetail();
        await context.close();
        await f.close();
    }
});

test('the question card pairs 其他 with its question, takes bounded multi-select chips, and the Turn records the answer', async ({ browser }) => {
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const { env, session } = await startStructured(f, structuredAgent(choiceFormRequest));
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        const approach = form.getByRole('radiogroup', { name: '实现方式', exact: true });
        // A chip's accessible name carries its description, so the radio is matched without exact.
        await expect(approach.getByRole('radio', { name: '芯片菜单' })).toBeVisible();
        const tags = form.getByRole('group', { name: '标签', exact: true });
        await expect(tags.getByRole('checkbox', { name: '规格', exact: true })).toBeVisible();
        // The adapter's question_0_custom renders as the question's own 其他, directly under its chips.
        const paired = await page.evaluate(() => {
            const form = document.querySelector('form[aria-label="结构化输入表单"]');
            if (!form) return false;
            const question = [...form.querySelectorAll('[role="radiogroup"]')].find(group => group.textContent?.includes('实现方式'));
            if (!question) return false;
            const next = question.nextElementSibling;
            const label = next?.querySelector('label');
            return next?.tagName === 'DIV' && Boolean(label) && (label?.textContent ?? '').startsWith('其他');
        });
        expect(paired).toBe(true);
        await approach.getByRole('radio', { name: '芯片菜单' }).click();
        await tags.getByRole('checkbox', { name: '规格', exact: true }).click();
        await tags.getByRole('checkbox', { name: '跟进', exact: true }).click();
        const other = form.getByLabel('其他', { exact: true });
        await other.fill('见备注：优先芯片方案');
        // Picking a chip is a note's occasion, not its eraser: the free text stays.
        await approach.getByRole('radio', { name: '芯片菜单' }).click();
        await expect(other).toHaveValue('见备注：优先芯片方案');
        await form.getByRole('button', { name: '发送回答', exact: true }).click();
        await expect(page.getByText('已发送响应', { exact: true })).toBeVisible();
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result).map(value => value.result)).toEqual([{ action: 'accept', content: { question_0: 'chip', question_0_custom: '见备注：优先芯片方案', tags: ['spec', 'followup'] } }]);
        // The Turn keeps the question beside the answers: the row's summary is the first answer.
        const row = page.locator('[data-tool="question"]');
        await expect(row).toBeAttached();
        await revealProcessGroups(page.locator('article[data-turn-id]'));
        await expect(row).toBeVisible();
        await expect(row).toContainText('向你提问');
        await expect(row).toContainText('chip');
    }
    finally {
        await context.close();
        await f.close();
    }
});
test('skipping a question reads the decline natively and the Turn record says 已跳过', async ({ browser }) => {
    const f = await sessionHost();
    const context = await browser.newContext();
    try {
        const { env, session } = await startStructured(f);
        const page = await context.newPage();
        await show(page, f, session);
        const form = page.getByRole('form', { name: '结构化输入表单', exact: true });
        await form.getByLabel('Topic', { exact: true }).fill(answer.topic);
        await form.getByRole('button', { name: '跳过', exact: true }).click();
        await expect(page.getByText('已发送响应', { exact: true })).toBeVisible();
        expect((await inputWire(env.workspace.directory)).filter(value => value.id === 0 && value.result).map(value => value.result)).toEqual([{ action: 'decline' }]);
        const row = page.locator('[data-tool="question"]');
        await expect(row).toBeAttached();
        await revealProcessGroups(page.locator('article[data-turn-id]'));
        await expect(row).toBeVisible();
        await expect(row).toContainText('向你提问');
        await expect(row).toContainText('已跳过');
    }
    finally {
        await context.close();
        await f.close();
    }
});
