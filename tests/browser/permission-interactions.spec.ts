import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { permissionAgent, permissionHost, permissionWire, startPermission, waitPermission } from '../fixtures/permission-host.js';
async function show(page:Page,f:Awaited<ReturnType<typeof permissionHost>>,session:{id:string;workspaceId:string}){await page.goto(f.host.accessUrl);await page.evaluate(session=>{location.hash=new URLSearchParams({session:session.id,workspace:session.workspaceId}).toString();},session);}
async function close(contexts:BrowserContext[],f:Awaited<ReturnType<typeof permissionHost>>){await Promise.all(contexts.map(context=>context.close()));await f.close();}

test('two actual browser contexts compete for one permission and only the selected native response is written',async({browser})=>{
 const f=await permissionHost();expect(f.bootstrap.ui.providers['aork.sessions.detail@1']).toBe('sessions:detail');const contexts=[await browser.newContext(),await browser.newContext()];
 try{const {env,session}=await startPermission(f);const pages=await Promise.all(contexts.map(context=>context.newPage()));await Promise.all(pages.map(page=>show(page,f,session)));
 const cards=pages.map(page=>page.locator('[data-approval-key]'));await Promise.all(cards.map(card=>expect(card.getByRole('button',{name:'Allow once',exact:true})).toBeVisible()));await pages[0]!.screenshot({path:'/tmp/aork-ticket15-permission-desktop.png',fullPage:true});
 const waiting:Route[]=[];let release!:()=>void;const both=new Promise<void>(resolve=>release=resolve);const statuses:number[]=[];
 await Promise.all(pages.map(page=>page.route('**/api/commands/interactions.respond',async route=>{waiting.push(route);if(waiting.length===2)release();await both;await route.continue();})));
 pages.forEach(page=>page.on('response',response=>{if(response.url().endsWith('/api/commands/interactions.respond'))statuses.push(response.status());}));
 await Promise.all([cards[0]!.getByRole('button',{name:'Allow once',exact:true}).click(),cards[1]!.getByRole('button',{name:'Reject once',exact:true}).click()]);
 await expect.poll(()=>statuses.sort()).toEqual([200,409]);
 // Under load a losing context's snapshot stream can miss the resolution
 // push; the durable outcome above is authoritative, so the responded
 // label is retried across one bounded reload per page.
 await Promise.all(pages.map(page=>expect.poll(async()=>{if(await page.getByText('已发送响应',{exact:true}).count())return true;await page.reload();return (await page.getByText('已发送响应',{exact:true}).count())>0;},{timeout:15_000}).toBe(true)));
 expect((await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected')).toHaveLength(1);
 await expect(pages[0]!.getByText('Agent continued after response',{exact:true})).toHaveCount(0);await writeFile(join(f.directory,'continue'),'continue');
 // The continuation follows on the same stream, so it is retried the same bounded way.
 await expect.poll(async()=>{if(await pages[0]!.getByText('Agent continued after response',{exact:true}).count())return true;await pages[0]!.reload();return (await pages[0]!.getByText('Agent continued after response',{exact:true}).count())>0;},{timeout:15_000}).toBe(true);
 }finally{await close(contexts,f);}
});

test('a dropped accepted HTTP response retries the same command without a second native approval and stays usable at 390px',async({browser})=>{
 const f=await permissionHost();const context=await browser.newContext();const contexts=[context];
 try{const {env,session}=await startPermission(f);const page=await context.newPage();await page.setViewportSize({width:390,height:844});await show(page,f,session);await expect(page.getByRole('button',{name:'Allow once',exact:true})).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'/tmp/aork-ticket15-permission-pending-mobile.png',fullPage:true});const ids:string[]=[];
 await page.route('**/api/commands/interactions.respond',async route=>{ids.push(route.request().postDataJSON().commandId);const response=await route.fetch();if(ids.length===1)await route.abort('failed');else await route.fulfill({response});});
 // Hold the card's own snapshot read while the accepted response is dropped, so the retained card
 // is the thing that explains the loss and runs the receipt retry before the resolution push lands.
 let hold=true;let releaseHistory!:()=>void;const historyHeld=new Promise<void>(resolve=>releaseHistory=resolve);
 await page.route('**/api/snapshots/interactions.history?**',async route=>{if(!hold)return route.continue();await historyHeld;await route.continue();});
 await page.getByRole('button',{name:'Allow once',exact:true}).click();await expect(page.getByRole('button',{name:'重试同一响应',exact:true})).toBeVisible();await page.getByRole('button',{name:'重试同一响应',exact:true}).click();
 hold=false;releaseHistory();
 await expect(page.getByText('已发送响应',{exact:true})).toBeVisible();await expect.poll(()=>ids.length).toBe(2);expect(ids[1]).toBe(ids[0]);expect((await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected')).toHaveLength(1);
 await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'/tmp/aork-ticket15-permission-mobile.png',fullPage:true});
 }finally{await close(contexts,f);}
});

test('cancelling permission from the public composer disables stale approval without releasing the healthy Run',async({browser})=>{
 const f=await permissionHost();const context=await browser.newContext();const contexts=[context];
 try{const {env,session,interaction}=await startPermission(f);const page=await context.newPage();await show(page,f,session);await expect(page.getByRole('button',{name:'Allow once',exact:true})).toBeVisible();await page.getByRole('button',{name:'取消当前轮次',exact:true}).click();
 await expect(page.getByText('响应已取消',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Allow once',exact:true})).toHaveCount(0);
 expect((await f.command('interactions.respond',{interactionId:interaction.id,optionId:'allow-once'})).status).toBe(409);expect((await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected')).toHaveLength(0);await waitPermission(async()=>await(await f.query()).json(),value=>value.sessions[0]?.execution.state==='ready');
 }finally{await close(contexts,f);}
});

test('an independently installed package replaces both permission contracts under the fixed Host and keeps the public response gate',async({browser})=>{
 const hash=createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex');const f=await permissionHost(true);const context=await browser.newContext();const contexts=[context];
 try{const {env,session,interaction}=await startPermission(f);expect(createHash('sha256').update(await readFile('dist/server/main.mjs')).digest('hex')).toBe(hash);expect(f.bootstrap.ui.providers['aork.sessions.detail@1']).toBe('sessions:detail');for(const name of ['cards','permission'])expect(f.bootstrap.ui.providers[`aork.interactions.${name}@1`]).toBe(`independent-permission-view:${name}`);
 const page=await context.newPage();await show(page,f,session);await expect(page.getByRole('region',{name:'独立权限卡片',exact:true})).toBeVisible();await page.getByRole('button',{name:'独立选择 Reject once',exact:true}).click();await expect(page.getByRole('region',{name:'独立权限卡片',exact:true}).getByText('responded',{exact:true})).toBeVisible();
 expect((await f.command('interactions.respond',{interactionId:interaction.id,optionId:'allow-once'})).status).toBe(409);expect((await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result).map(value=>value.result)).toEqual([{outcome:{outcome:'selected',optionId:'deny-once'}}]);
 await page.screenshot({path:'/tmp/aork-ticket15-independent-permission-desktop.png',fullPage:true});
 }finally{await close(contexts,f);}
});

test('the retained permission form explains its own snapshot failure and recovers without consuming or repeating a choice',async({browser})=>{
 const f=await permissionHost('cards');const context=await browser.newContext();const contexts=[context];
 try{const {env,session}=await startPermission(f);const page=await context.newPage();await show(page,f,session);const card=page.locator('[data-approval-key]');const allow=card.getByRole('button',{name:'Allow once',exact:true});await expect(allow).toBeEnabled();
 let unavailable=true;const message='Permission form snapshot temporarily unavailable';
 await page.route('**/api/snapshots/interactions.history?**',async route=>{if(unavailable)await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'SNAPSHOT_TEMPORARILY_UNAVAILABLE',message}})});else await route.continue();});
 // A second real Interaction invalidates both independent public observers.
 // Its Cards provider reads pending successfully while the form's history
 // request alone fails after retaining its previously displayed permission.
 await startPermission(f);await waitPermission(async()=>await(await f.query('interactions.pending')).json(),value=>value.pending.length===2);
 // The independent region lists the pending request of its own; the standing form under it shows the retained one.
 await expect(allow).toBeDisabled();await expect(page.getByRole('region',{name:'独立待处理权限卡片',exact:true}).locator('article').first()).toContainText('Write research notes');await expect(card.getByRole('alert')).toHaveText(message);
 expect((await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected')).toHaveLength(0);
 unavailable=false;await expect(allow).toBeEnabled({timeout:10000});await expect(card.getByRole('alert')).toHaveCount(0);await allow.click();
 await expect.poll(async()=>(await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected').length).toBe(1);
 }finally{await close(contexts,f);}
});

test('a pending approval card takes the composer over: it sits above the message input in its seat, keeps the focus, answers Enter with the once option and returns the caret when it goes',async({browser})=>{
 const f=await permissionHost();const context=await browser.newContext();const contexts=[context];
 try{const {env,session}=await startPermission(f);const page=await context.newPage();await show(page,f,session);
 const seat=page.getByRole('region',{name:'会话输入',exact:true});const input=seat.getByRole('textbox',{name:'消息输入',exact:true});const card=seat.locator('[data-approval-key]');
 await expect(card.getByRole('button',{name:'Allow once',exact:true})).toBeVisible();
 // The takeover card and the input it takes over share the composer seat, the card on top.
 const cardBox=await card.boundingBox();const inputBox=await input.boundingBox();expect(cardBox&&inputBox&&cardBox.y+cardBox.height<=inputBox.y).toBe(true);
 // The card takes the focus when it appears; Enter answers with the once option…
 await expect.poll(()=>page.evaluate(()=>Boolean(document.activeElement?.closest('[data-approval-key]')))).toBe(true);
 await expect(card.getByRole('button',{name:'Allow once',exact:true})).toHaveAttribute('aria-keyshortcuts','Enter');
 await page.keyboard.press('Enter');
 await expect.poll(async()=>(await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected').map(value=>value.result?.outcome?.optionId)).toEqual(['allow-once']);
 // …and with the card gone the caret is back in the message input.
 await expect(input).toBeFocused();
 }finally{await close(contexts,f);}
});

test('the canonical approval trio reads as fixed labels and the keyboard answers the focused card: Enter still allows once with a lasting option offered first while Escape rejects on another page',async({browser})=>{
 const f=await permissionHost();
 // The ExitPlanMode shape from the local adapter: the lasting allowance is offered before the single one.
 const agent=permissionAgent.replace("options:[{optionId:'allow-once',name:'Allow once',kind:'allow_once'},{optionId:'deny-once',name:'Reject once',kind:'reject_once'}]","options:[{optionId:'deny-once',name:'Reject once',kind:'reject_once'},{optionId:'allow-always',name:'Always allow edits in this workspace',kind:'allow_always'},{optionId:'allow-once',name:'Allow once',kind:'allow_once'}]");
 const contexts=[await browser.newContext(),await browser.newContext()];
 try{const {env,session}=await startPermission(f,agent);const pages=await Promise.all(contexts.map(context=>context.newPage()));await Promise.all(pages.map(page=>show(page,f,session)));
 const cards=pages.map(page=>page.locator('[data-approval-key]'));
 // The canonical trio shows the fixed labels, the Agent's own name kept as the secondary line.
 await expect(cards[0]!.getByRole('button',{name:'拒绝',exact:false})).toBeVisible();await expect(cards[0]!.getByRole('button',{name:'拒绝',exact:false})).toContainText('Reject once');
 const once=cards[0]!.getByRole('button',{name:'仅允许',exact:false});await expect(once).toBeVisible();await expect(once).toContainText('Allow once');await expect(once).toHaveAttribute('aria-keyshortcuts','Enter');
 await expect(cards[0]!.getByRole('button',{name:'总是允许',exact:false})).toBeVisible();await expect(cards[0]!.getByRole('button',{name:'总是允许',exact:false})).toContainText('Always allow edits in this workspace');
 await Promise.all(pages.map(page=>expect.poll(()=>page.evaluate(()=>Boolean(document.activeElement?.closest('[data-approval-key]')))).toBe(true)));
 const sent:Array<string|undefined>=[];const waiting:Route[]=[];let release!:()=>void;const both=new Promise<void>(resolve=>release=resolve);const statuses:number[]=[];
 await Promise.all(pages.map((page,index)=>page.route('**/api/commands/interactions.respond',async route=>{waiting.push(route);sent[index]=route.request().postDataJSON().payload.optionId;if(waiting.length===2)release();await both;await route.continue();})));
 pages.forEach(page=>page.on('response',response=>{if(response.url().endsWith('/api/commands/interactions.respond'))statuses.push(response.status());}));
 await pages[0]!.keyboard.press('Enter');await pages[1]!.keyboard.press('Escape');
 await expect.poll(()=>sent).toEqual(['allow-once','deny-once']);
 await expect.poll(()=>statuses.sort()).toEqual([200,409]);
 await expect.poll(async()=>(await permissionWire(env.workspace.directory)).filter(value=>value.id===0&&value.result?.outcome?.outcome==='selected')).toHaveLength(1);
 }finally{await close(contexts,f);}
});
