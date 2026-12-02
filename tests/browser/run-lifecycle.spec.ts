import { openMenu } from '../fixtures/menu.js';
import { openSessionDetails, startRun } from '../fixtures/session-ui.js';
import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from '../fixtures/session-host.js';
test('public Session UI starts a real ACP Run, survives browser disconnect and ends with a fresh-native-context warning',async({page})=>{
  const f=await sessionHost();const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  try{
    const agentSource=`import {createInterface} from 'node:readline';if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}for await(const line of createInterface({input:process.stdin})){const r=JSON.parse(line);let result;if(r.method==='initialize')result={protocolVersion:1,agentCapabilities:{loadSession:false},agentInfo:{name:'controlled-browser-acp',version:'1.2.3'},authMethods:[]};else if(r.method==='session/new')result={sessionId:'browser-native-context'};else continue;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');}`;await writeFile(join(f.directory,'controlled-agent.mjs'),agentSource);
    const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
    // The Session is created through the public command (the fake Agent never answers a prompt,
    // so a first message would hang) and its Run is started from the Session UI itself.
    await page.goto(f.host.accessUrl!);await page.evaluate(({workspace,session})=>{location.hash=new URLSearchParams({workspace,session}).toString();},{workspace:env.workspace.id,session:session.id});
    await startRun(page);await expect(page.getByText('运行已就绪',{exact:true})).toBeVisible();
    const details=await openSessionDetails(page);await expect(details.getByText('1.2.3',{exact:true})).toHaveCount(2);await expect(details.getByText('不支持',{exact:true})).toBeVisible();await expect(details.getByText('工作区占用用于协调可信 Agent 和插件，不构成操作系统安全沙箱。',{exact:true})).toBeVisible();await details.getByRole('button',{name:'关闭',exact:true}).click();await expect(details).toHaveCount(0);
    const url=page.url();await page.goto('about:blank');expect((await(await f.query()).json()).sessions[0].execution.state).toBe('ready');await page.goto(url);await expect(page.getByText('运行已就绪',{exact:true})).toBeVisible();
    const detailsAgain=await openSessionDetails(page);await expect(detailsAgain.getByText('结束运行将停止受管进程与登记任务后释放占用；下次启动会创建新的原生会话。此处不自动休眠。',{exact:true})).toBeVisible();await detailsAgain.getByRole('button',{name:'关闭',exact:true}).click();await expect(detailsAgain).toHaveCount(0);
    await openMenu(page);await page.getByRole('button',{name:'结束运行',exact:true}).click();await expect(page.getByText('运行已结束',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'新建原生上下文',exact:true})).toBeDisabled();await page.getByLabel('选择新的原生上下文，保留已有工作台记录').check();await writeFile(join(f.directory,'controlled-agent.mjs'),agentSource.replace("agentInfo:{name:'controlled-browser-acp',version:'1.2.3'},",''));await page.getByRole('button',{name:'新建原生上下文',exact:true}).click();await expect(page.getByText('运行已就绪',{exact:true})).toBeVisible();
    const restarted=await openSessionDetails(page);await expect(restarted.getByText('未报告',{exact:true})).toBeVisible();await expect(restarted.getByText('1.2.3',{exact:true})).toHaveCount(1);await restarted.getByRole('button',{name:'关闭',exact:true}).click();await expect(restarted).toHaveCount(0);
    const metadata=(await(await f.query()).json()).sessions[0].execution;expect(metadata.detectedVersion).toBe('1.2.3');expect(metadata).not.toHaveProperty('agentVersion');
    await openMenu(page);await page.getByRole('button',{name:'结束运行',exact:true}).click();await expect(page.getByText('运行已结束',{exact:true})).toBeVisible();await page.screenshot({path:'/tmp/aork-ticket11-run.png',fullPage:true});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'/tmp/aork-ticket11-run-mobile.png',fullPage:true});expect(errors).toEqual([]);
  }finally{await page.goto('about:blank').catch(()=>{});await f.close();}
});
