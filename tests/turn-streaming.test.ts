import { afterEach, expect, test } from 'vitest';
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { turnSchema } from '@aork/contracts/session';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { waitUntil as waitFor } from './fixtures/wait-until.js';
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
const agent=`import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.method)appendFileSync('turn-wire',JSON.stringify(r)+'\\n');
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
if(r.method==='session/new')send({id:r.id,result:{sessionId:'native-turn'}});
if(r.method==='session/prompt'){send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Hello 🌏'}}}});send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'display-only',title:'Read notes',status:'in_progress',kind:'read'}}});send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'display-only',status:'completed'}}});send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:' — saved'}}}});send({id:r.id,result:{stopReason:'end_turn'}});}});`;
async function open(source=agent,augment?:Parameters<typeof sessionHost>[1],providerId?:string){const f=await sessionHost(false,augment);cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),source);const env=await sessionEnvironment(f,providerId);const session=(await(await f.command('sessions.create',env.input)).json()).result;const run=(await(await f.command('sessions.startRun',{sessionId:session.id})).json()).result;await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0]?.execution.state==='ready');return{f,env,session,run};}
async function timeline(f:Awaited<ReturnType<typeof sessionHost>>,sessionId:string){return await(await fetch(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`,{headers:{Cookie:f.cookie}})).json();}
test('text is accepted once with its whitespace, durable ordered chunks and display-only tools survive refresh and another Turn',async()=>{
 const {f,env,session}=await open();const commandId=crypto.randomUUID();const payload={sessionId:session.id,text:'  Research\n世界  '};
 const accepted=await f.command('sessions.sendText',payload,commandId);expect(accepted.status).toBe(200);const receipt=await accepted.json();expect(receipt.result.state).toBe('queued');
 expect(await(await f.command('sessions.sendText',payload,commandId)).json()).toEqual(receipt);
 const value=await waitFor(()=>timeline(f,session.id),v=>v.turns?.[0]?.state==='completed');
 expect(value.messages.map((m:{text:string})=>m.text)).toEqual(['  Research\n世界  ','Hello 🌏',' — saved']);expect(value.tools).toEqual([expect.objectContaining({toolCallId:'display-only',title:'Read notes',status:'completed'})]);expect(value.turns[0].stopReason).toBe('end_turn');expect(value.turns[0].usage).toBeUndefined();
 const { events } = await (await fetch(`${f.host.url}/api/events?after=0&limit=100`, { headers: { Cookie: f.cookie } })).json() as {
   events: Array<{ type: string; entityId: string; payload: { state?: string } }>;
 };
 const completed = events.filter(event => event.entityId === receipt.result.id && (
   event.type === 'sessions.replyCompleted' || (event.type === 'sessions.turnChanged' && event.payload.state === 'completed')
 ));
 expect(completed.map(event => event.type)).toEqual(['sessions.replyCompleted', 'sessions.turnChanged']);
 expect(completed[0]?.payload).toEqual({ activityId: receipt.result.id, sessionId: session.id, turnId: receipt.result.id });
 expect(turnSchema.safeParse(completed[1]?.payload).success).toBe(true);
 expect((await f.command('sessions.sendText',{...payload,text:'changed'},commandId)).status).toBe(409);
 const wire=(await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).split('\n').filter(Boolean).map(x=>JSON.parse(x));expect(wire.filter(r=>r.method==='session/prompt').map(r=>r.params.prompt)).toEqual([[{type:'text',text:payload.text}]]);
 expect(await timeline(f,session.id)).toEqual(value);expect((await f.command('sessions.sendText',{sessionId:session.id,text:'next'})).status).toBe(200);await waitFor(()=>timeline(f,session.id),v=>v.turns?.length===2&&v.turns[1].state==='completed');
});
const waitingAgent=`import {createInterface} from 'node:readline';import{appendFileSync}from'node:fs';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}let prompt;let last='';const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);appendFileSync('turn-wire',JSON.stringify(r)+'\\n');if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});else if(r.method==='session/new')send({id:r.id,result:{sessionId:'native-turn'}});else if(r.method==='session/prompt'){prompt=r;last=r.params.prompt[0].text;send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'May I read it?'}}}});if(last==='permission')send({id:'permission-1',method:'session/request_permission',params:{sessionId:'native-turn',toolCall:{toolCallId:'read-1',title:'Read controlled notes',status:'pending'},options:[{optionId:'once',name:'Allow once',kind:'allow_once'}]}});}else if(r.method==='session/cancel'&&last!=='ignore'){setTimeout(()=>{send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Cancelled safely'}}}});send({id:prompt.id,result:{stopReason:'cancelled'}});},300);}});`;
test('a written prompt awaiting a silent Agent has distinct evidence from Agent progress', async () => {
  const source = agent.replace("import {appendFileSync} from 'node:fs'", "import {appendFileSync, existsSync} from 'node:fs'")
    .replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
      if (r.params.prompt[0].text === 'wait for Agent') {
        const release = setInterval(() => {
          if (!existsSync('release-silent-prompt')) return;
          clearInterval(release);
          send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'First Agent reply'}}}});
          send({id:r.id,result:{stopReason:'end_turn'}});
        }, 20);
        return;
      }`);
  const { f, env, session } = await open(source);
  const response = await f.command('sessions.sendText', { sessionId: session.id, text: 'wait for Agent' });
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.promptSentAt).toBeUndefined();
  const awaiting = await waitFor(() => timeline(f, session.id), value => Boolean(value.turns[0]?.promptSentAt), 8_000);
  expect(awaiting.turns[0]).toMatchObject({ id: result.id, state: 'dispatching' });
  expect(awaiting.turns[0].hasAgentProgress).toBeUndefined();
  expect(awaiting.messages.map((message: { role: string }) => message.role)).toEqual(['user']);
  await writeFile(join(env.workspace.directory, 'release-silent-prompt'), 'reply');
  const finished = await waitFor(() => timeline(f, session.id), value => value.turns[0]?.state === 'completed');
  expect(finished.turns[0]).toMatchObject({ promptSentAt: awaiting.turns[0].promptSentAt, hasAgentProgress: true });
  expect(finished.messages.map((message: { text: string }) => message.text)).toEqual(['wait for Agent', 'First Agent reply']);
  await f.restart();
  expect((await timeline(f, session.id)).turns[0]).toEqual(finished.turns[0]);
});

test('a Claude rate-limit retry is attributed once to its waiting prompt without publishing the native warning', async () => {
  const source = agent.replace("import {appendFileSync} from 'node:fs'", "import {appendFileSync, existsSync} from 'node:fs'")
    .replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt' && r.params.prompt[0].text === 'try provider') {
      const notice = {
        id: '514bdc61-8f46-4615-b8dd-6f4d29376558:error', revision: 1, category: 'limit', severity: 'warning',
        title: 'Private native warning', details: 'HTTP 429 (rate limited). Next attempt in 8s. Private native data', actions: [],
      };
      const update = (update, sessionId = 'native-turn') => send({method:'session/update',params:{sessionId,update}});
      const warning = (changes, sessionId) => update({sessionUpdate:'session_info_update',_meta:{jetbrains:{air:{version:1,sessionFailure:{...notice,...changes}}}}}, sessionId);
      warning({}, 'unowned-native-session');
      warning({id:'native-turn:session-error:workflow:1'});
      warning({details:'HTTP 400 (output token limit). Next attempt now.'});
      update({sessionUpdate:'usage_update',used:1,size:4096});
      const retry = setInterval(() => {
        if (!existsSync('release-provider-warning')) return;
        clearInterval(retry);
        warning({});
        warning({revision:2});
      }, 20);
      const reply = setInterval(() => {
        if (!existsSync('release-provider-reply')) return;
        clearInterval(reply);
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Provider replied'}});
        send({id:r.id,result:{stopReason:'end_turn'}});
      }, 20);
      return;
    }
    if(r.method==='session/prompt' && r.params.prompt[0].text === 'provider terminal failure') {
      send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'Thinking before provider failure'}}}});
      send({id:r.id,result:{stopReason:'end_turn',_meta:{jetbrains:{air:{version:1,sessionFailure:{
        id:'21112dc7-c66f-434d-8fe1-924b492c144e:error',revision:1,category:'service',severity:'error',title:'Private terminal error',actions:['retry'],
      }}}}}});
      return;
    }
    if(r.method==='session/prompt'){`);
  const { f, env, session } = await open(source, async ({ distributionDir }) => {
    const provider = join(distributionDir, 'plugins/session-test-agent/0.1.0/server.js');
    await writeFile(provider, (await readFile(provider, 'utf8')).replace("id: 'session.test'", "id: 'claude'"));
  }, 'claude');
  const response = await f.command('sessions.sendText', { sessionId: session.id, text: 'try provider' });
  expect(response.status).toBe(200);
  const { result } = await response.json();
  const before = await waitFor(() => timeline(f, session.id), value => value.turns[0]?.promptSentAt && value.turns[0]?.usage?.used === 1);
  expect(before.turns[0].rateLimited).toBeUndefined();
  await writeFile(join(env.workspace.directory, 'release-provider-warning'), 'retry');
  const retrying = await waitFor(() => timeline(f, session.id), value => value.turns[0]?.rateLimited === true, 8_000);
  expect(retrying.turns[0]).toMatchObject({ state: 'dispatching', rateLimited: true });
  expect(retrying.turns[0].hasAgentProgress).toBeUndefined();
  expect(JSON.stringify(retrying)).not.toContain('Private native');
  await writeFile(join(env.workspace.directory, 'release-provider-reply'), 'reply');
  const finished = await waitFor(() => timeline(f, session.id), value => value.turns[0]?.state === 'completed');
  expect(finished.turns[0].hasAgentProgress).toBe(true);
  const wire = (await readFile(join(env.workspace.directory, 'turn-wire'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(wire.find(request => request.method === 'initialize').params.clientCapabilities._meta.jetbrains.air.capabilities).toContain('sessionFailure');
  expect(wire.filter(request => request.method === 'session/prompt')).toHaveLength(1);
  const { events } = await (await fetch(`${f.host.url}/api/events?after=0&limit=100`, { headers: { Cookie: f.cookie } })).json();
  expect(events.filter((event: { entityId: string; type: string; payload: { state: string; rateLimited?: boolean } }) =>
    event.entityId === result.id && event.type === 'sessions.turnChanged' && event.payload.state === 'dispatching' && event.payload.rateLimited
  )).toHaveLength(1);
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'provider terminal failure' })).status).toBe(200);
  const failed = await waitFor(() => timeline(f, session.id), value => ['completed', 'failed'].includes(value.turns[1]?.state));
  expect(failed.turns[1]).toMatchObject({ state: 'failed', hasAgentProgress: true });
  expect(failed.dispatchPaused).toBe(true);
  expect(failed.completedReplies.map((reply: { turnId: string }) => reply.turnId)).toEqual([result.id]);
  expect(failed.messages.some((message: { text: string }) => message.text === 'Thinking before provider failure')).toBe(true);
  expect(JSON.stringify(failed)).not.toContain('Private terminal error');
});

test('pending permission does not block cancel; channels close before semantic cancel and the healthy Run keeps its Claim',async()=>{
 const {f,env,session,run}=await open(waitingAgent);const commandId=crypto.randomUUID();const payload={sessionId:session.id,text:'permission'};const receipt=await(await f.command('sessions.sendText',payload,commandId)).json();
 const pending=await waitFor(async()=>await(await f.query('interactions.pending')).json(),v=>v.pending?.length===1);expect(pending.pending[0]).toMatchObject({turnId:receipt.result.id,runId:run.runId,generation:1,requestId:'permission-1',title:'Read controlled notes'});
 expect(await(await f.command('sessions.sendText',payload,commandId)).json()).toEqual(receipt);const queued=await f.command('sessions.sendText',{sessionId:session.id,text:'extra'});expect(queued.status).toBe(200);expect(await queued.json()).toMatchObject({result:{state:'queued'}});
 const cancelled=await f.command('sessions.cancelTurn',{turnId:receipt.result.id});expect(cancelled.status).toBe(200);expect((await cancelled.json()).result.state).toBe('cancelling');
 await waitFor(async()=>await(await f.query('interactions.pending')).json(),v=>v.pending?.length===0);const result=await waitFor(()=>timeline(f,session.id),v=>v.turns?.[0]?.state==='cancelled');expect(result.turns[0].stopReason).toBe('cancelled');expect(result.messages.map((m:{text:string})=>m.text)).toEqual(['permission','May I read it?','extra','Cancelled safely']);
 const overview=await(await f.query()).json();expect(overview.sessions[0].execution.state).toBe('ready');const wire=(await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).split('\n').filter(Boolean).map(x=>JSON.parse(x));const response=wire.findIndex(r=>r.id==='permission-1'&&r.result);expect(response).toBeGreaterThan(-1);expect(wire[response].result).toEqual({outcome:{outcome:'cancelled'}});expect(wire.findIndex(r=>r.method==='session/cancel')).toBeGreaterThan(response);
 const write=await fetch(`${f.host.url}/api/resources/workspace.text?workspaceId=${env.workspace.id}&path=still-held`,{method:'POST',headers:{'Content-Type':'application/octet-stream',Cookie:f.cookie,Origin:f.host.url,'X-Aork-CSRF':f.bootstrap.access.csrfToken!,'X-Aork-Graph':f.bootstrap.pluginGraphHash},body:'blocked'});expect(write.status).toBe(409);
 expect((await f.command('sessions.sendText',{sessionId:session.id,text:'again'})).status).toBe(200);
});
test('ordinary Agent questions remain running without creating pending Interactions; cancelling never fabricates completion',async()=>{
 const {f,session}=await open(waitingAgent);const receipt=await(await f.command('sessions.sendText',{sessionId:session.id,text:'wait'})).json();await waitFor(()=>timeline(f,session.id),v=>v.messages?.length===2);const state=await timeline(f,session.id);expect(state.turns[0].state).toBe('running');expect(await(await f.query('interactions.pending')).json()).toEqual({pending:[]});expect((await f.command('sessions.cancelTurn',{turnId:receipt.result.id})).status).toBe(200);expect((await timeline(f,session.id)).turns[0].state).toBe('cancelling');await waitFor(()=>timeline(f,session.id),v=>v.turns[0].state==='cancelled');
});
test('a settled Turn records when it ended, an unsettled one carries no end, and both survive a restart',async()=>{
 const {f,session}=await open(waitingAgent);await f.command('sessions.sendText',{sessionId:session.id,text:'wait'});await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='running');
 expect((await timeline(f,session.id)).turns[0].endedAt).toBeUndefined();
 expect((await f.command('sessions.cancelTurn',{turnId:(await timeline(f,session.id)).turns[0].id})).status).toBe(200);
 const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='cancelled');
 expect(value.turns[0].endedAt).toBeDefined();
 expect(Date.parse(value.turns[0].endedAt)).toBeGreaterThanOrEqual(Date.parse(value.turns[0].createdAt));
 expect(await timeline(f,session.id)).toEqual(value);
 await f.restart();expect((await timeline(f,session.id)).turns[0]).toEqual(value.turns[0]);
});
test('lost prompt delivery is unknown before progress and interrupted after attributable Agent progress, with no automatic resend',async()=>{
 for(const progress of [false,true]){const source=waitingAgent.replace("if(last==='permission')",`${progress?'':'if(false)'}if(last==='permission')`).replace("send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'May I read it?'}}}});",progress?"send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Observed progress'}}}});":"").replace("prompt=r;last=r.params.prompt[0].text;","prompt=r;last=r.params.prompt[0].text;setTimeout(()=>process.exit(0),100);");const {f,env,session}=await open(source);const accepted=await(await f.command('sessions.sendText',{sessionId:session.id,text:'disconnect'})).json();const value=await waitFor(()=>timeline(f,session.id),v=>v.turns?.[0]?.state===(progress?'interrupted':'delivery_unknown'));expect(value.turns[0].reason).toBeTruthy();await f.restart();expect((await timeline(f,session.id)).turns[0]).toEqual(value.turns[0]);const requests=(await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).split('\n').filter(Boolean).map(x=>JSON.parse(x));expect(requests.filter(r=>r.method==='session/prompt')).toHaveLength(1);expect(accepted.result.state).toBe('queued');}
});
test('uncooperative cancellation uses confirmed managed stop and keeps its actual fallback reason',async()=>{
 const {f,session}=await open(waitingAgent);const receipt=await(await f.command('sessions.sendText',{sessionId:session.id,text:'ignore'})).json();await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='running');expect((await f.command('sessions.cancelTurn',{turnId:receipt.result.id})).status).toBe(200);const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='cancelled');expect(value.turns[0].reason).toContain('Cancellation grace expired');expect(value.turns[0].stopReason).toBeUndefined();await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0].execution.state==='stopped');expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);
});
test('a definitive completion that wins a cancellation race retains its real stop reason',async()=>{
 const {f,session}=await open(waitingAgent.replace("stopReason:'cancelled'","stopReason:'end_turn'"));const receipt=await(await f.command('sessions.sendText',{sessionId:session.id,text:'wait'})).json();await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='running');await f.command('sessions.cancelTurn',{turnId:receipt.result.id});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');expect(value.turns[0]).toMatchObject({state:'completed',stopReason:'end_turn'});expect((await(await f.query()).json()).sessions[0].execution.state).toBe('ready');
});
test('ending a permission-blocked Run invalidates its Interaction and terminates its Turn before another Run can start',async()=>{
 const {f,session,run}=await open(waitingAgent);await f.command('sessions.sendText',{sessionId:session.id,text:'permission'});await waitFor(async()=>await(await f.query('interactions.pending')).json(),v=>v.pending?.length===1);expect((await f.command('sessions.endRun',{runId:run.runId})).status).toBe(200);await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0].execution.state==='stopped');expect(await(await f.query('interactions.pending')).json()).toEqual({pending:[]});const value=await timeline(f,session.id);expect(value.turns[0].state).toBe('interrupted');expect(value.turns[0].reason).toContain('Run ended');expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);
});
test('Host crash retains streamed input, invalidates old permission and never replays an attempted prompt',async()=>{
 const {f,env,session}=await open(waitingAgent);await f.command('sessions.sendText',{sessionId:session.id,text:'permission'});await waitFor(async()=>await(await f.query('interactions.pending')).json(),v=>v.pending?.length===1);await f.crashAndRestart();const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='interrupted');expect(value.dispatchPaused).toBe(true);expect(value.messages.map((m:{text:string})=>m.text)).toEqual(['permission','May I read it?']);expect(await(await f.query('interactions.pending')).json()).toEqual({pending:[]});expect((await f.command('sessions.sendText',{sessionId:session.id,text:'do not replay'})).status).toBe(409);const wire=(await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).split('\n').filter(Boolean).map(x=>JSON.parse(x));expect(wire.filter(r=>r.method==='session/prompt')).toHaveLength(1);
});
test('escaped Unicode output is split below serialized event bounds without losing codepoints, and oversized escaped input is rejected before receipt',async()=>{
 const output=('🌏\u0000"\\').repeat(5000);const source=agent.replace("text:'Hello 🌏'",`text:${JSON.stringify(output)}`);const {f,session}=await open(source);const invalidId=crypto.randomUUID();expect((await f.command('sessions.sendText',{sessionId:session.id,text:'\u0000'.repeat(6000)},invalidId)).status).toBe(400);expect((await fetch(`${f.host.url}/api/receipts/${invalidId}`,{headers:{Cookie:f.cookie}})).status).toBe(404);await f.command('sessions.sendText',{sessionId:session.id,text:'valid'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');expect(value.messages.filter((m:{role:string})=>m.role==='agent').map((m:{text:string})=>m.text).join('')).toBe(output+' — saved');const events=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();expect(events.events.filter((event:{type:string})=>event.type==='sessions.messageAdded').every((event:{payload:unknown})=>Buffer.byteLength(JSON.stringify(event.payload))<32768)).toBe(true);
});
test('critical persistence failure closes intake and physically stops affected streaming execution without presenting memory-only output',async()=>{
 const {f,env,session,run}=await open(waitingAgent.replace("prompt=r;last=r.params.prompt[0].text;", "prompt=r;last=r.params.prompt[0].text;setTimeout(()=>send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'must-not-be-saved'}}}}),700);"),async({distributionDir,profile})=>{const directory=join(distributionDir,'plugins/turn-storage-fault/0.1.0');await mkdir(directory,{recursive:true});await writeFile(join(directory,'aork.plugin.json'),JSON.stringify({manifestVersion:1,id:'turn-storage-fault',version:'0.1.0',sdkRange:'^0.1.0',server:'server.js',ui:{providers:[]}}));await writeFile(join(directory,'server.js'),`export const persistence={namespace:'plugin_turn_hstorage_hfault__',migrations:[{version:1,statements:['CREATE TABLE plugin_turn_hstorage_hfault__fault (id TEXT PRIMARY KEY)']}],statements:{insert:{sql:'INSERT INTO plugin_turn_hstorage_hfault__fault (id) VALUES (?)',mode:'write'}}};export function activate(c){c.durableCommand('turnFault.fail',{version:1,payload:{parse:v=>v},result:{parse:v=>v},events:{},execute(v,p,tx){c.repository.run(tx,'insert',['duplicate']);c.repository.run(tx,'insert',['duplicate']);return{result:{},events:[]};}});}`);profile.plugins.push({id:'turn-storage-fault',version:'0.1.0',enabled:true});});
 await f.command('sessions.sendText',{sessionId:session.id,text:'wait'});await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='running');const pid=(await(await f.query()).json()).sessions[0].execution.processIdentity.group;expect((await f.command('turnFault.fail',{})).status).toBe(503);await waitFor(async()=>{try{process.kill(-pid,0);return false;}catch{return true;}},v=>v);expect((await f.command('sessions.sendText',{sessionId:session.id,text:'must reject'})).status).toBe(503);expect(JSON.stringify(await timeline(f,session.id))).not.toContain('must-not-be-saved');await f.restart();const value=await timeline(f,session.id);expect(value.dispatchPaused).toBe(true);expect(value.turns[0].state).toBe('interrupted');expect((await(await f.query()).json()).sessions[0].execution).toMatchObject({runId:run.runId,state:'stopped'});expect((await(await fetch(`${f.host.url}/api/resources/sessions.reconciliation?runId=${run.runId}`,{headers:{Cookie:f.cookie}})).json()).reconciliation).toMatchObject({status:'verified-stopped',reason:'covered-group-absent'});expect((await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).match(/session\/prompt/g)).toHaveLength(1);
});
test('a dependent shutdown join still persists active Turn termination and pending invalidation through Runtime owned cleanup',async()=>{
 const {f,session}=await open(waitingAgent,async({distributionDir,profile})=>{const directory=join(distributionDir,'plugins/turn-shutdown-dependent/0.1.0');await mkdir(directory,{recursive:true});await writeFile(join(directory,'aork.plugin.json'),JSON.stringify({manifestVersion:1,id:'turn-shutdown-dependent',version:'0.1.0',sdkRange:'^0.1.0',server:'server.js',requires:['aork.runtime.acp@1'],ui:{providers:[]}}));await writeFile(join(directory,'server.js'),`export function activate(c){const runtime=c.service('aork.runtime.acp@1');c.effect(()=>()=>runtime.shutdown());}`);profile.plugins.push({id:'turn-shutdown-dependent',version:'0.1.0',enabled:true});});await f.command('sessions.sendText',{sessionId:session.id,text:'permission'});await waitFor(async()=>await(await f.query('interactions.pending')).json(),v=>v.pending?.length===1);await f.restart();const value=await timeline(f,session.id);expect(value.turns[0]).toMatchObject({state:'interrupted',reason:'Host shutdown stopped managed execution.'});expect(await(await f.query('interactions.pending')).json()).toEqual({pending:[]});expect((await(await f.query()).json()).sessions[0].execution.state).toBe('stopped');const events=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();await f.restart();expect(await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json()).toEqual(events);
});
test('ending immediately after input acceptance leaves no stranded accepted Turn',async()=>{
 const {f,session,run}=await open(waitingAgent);await f.command('sessions.sendText',{sessionId:session.id,text:'just accepted'});await f.command('sessions.endRun',{runId:run.runId});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0].execution.state==='stopped');const value=await timeline(f,session.id);expect(['accepted','dispatching','running','cancelling']).not.toContain(value.turns[0].state);
});
test('a definitive Agent RPC error is failed rather than uncertain delivery and the healthy Run can accept another Turn',async()=>{
 const source=waitingAgent.replace("prompt=r;last=r.params.prompt[0].text;", "prompt=r;last=r.params.prompt[0].text;send({id:r.id,error:{code:-32603,message:'private-adapter-diagnostic',data:{secret:'do-not-expose'}}});return;");const {f,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'definitive error'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]&&!['accepted','queued','dispatching','running'].includes(v.turns[0].state));expect(value.turns[0].state).toBe('failed');expect(value.turns[0].reason).toContain('-32603');expect(JSON.stringify(value)).not.toContain('private-adapter-diagnostic');expect((await f.command('sessions.sendText',{sessionId:session.id,text:'another'})).status).toBe(200);
});
test('an oversized permission closes its affected connection before registration and cannot poison durable Run cleanup',async()=>{
 const options=Array.from({length:16},(_,i)=>({optionId:'\u0000'.repeat(198)+String(i),name:'\u0000'.repeat(200),kind:'allow_once'}));const source=waitingAgent.replace("title:'Read controlled notes'",`title:${JSON.stringify('\u0000'.repeat(500))}`).replace("[{optionId:'once',name:'Allow once',kind:'allow_once'}]",JSON.stringify(options)).replace("if(r.method==='initialize')", "if(r.id==='permission-1'&&r.result)send({id:prompt.id,result:{stopReason:'end_turn'}});if(r.method==='initialize')");const {f,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'permission'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]&&!['accepted','queued','dispatching','running'].includes(v.turns[0].state));expect(value.turns[0].state).toBe('interrupted');expect(await(await f.query('interactions.pending')).json()).toEqual({pending:[]});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0].execution.state==='stopped');expect(value.turns[0].reason).toContain('permission request exceeded');
});
test('archived Sessions retain authenticated text and tool history while new input remains refused',async()=>{
 const {f,session,run}=await open();await f.command('sessions.sendText',{sessionId:session.id,text:'retain this'});await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');await f.command('sessions.endRun',{runId:run.runId});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0].execution.state==='stopped');expect((await f.command('sessions.archive',{id:session.id})).status).toBe(200);const saved=await timeline(f,session.id);expect(saved.messages.map((m:{text:string})=>m.text)).toEqual(['retain this','Hello 🌏',' — saved']);expect(saved.tools[0].status).toBe('completed');expect((await f.command('sessions.sendText',{sessionId:session.id,text:'no'})).status).toBe(409);
});
test('bounded ingestion overflow stops only its affected Run and leaves an unrelated ready Run usable',async()=>{
 const source=agent.replace("text:'Hello 🌏'", "text:r.params.prompt[0].text==='overflow'?'X'.repeat(400000):'Hello 🌏'");const {f,session}=await open(source);const other=await sessionEnvironment(f);const second=(await(await f.command('sessions.create',other.input)).json()).result;await f.command('sessions.startRun',{sessionId:second.id});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions.find((entry:{session:{id:string}})=>entry.session.id===second.id)?.execution.state==='ready');await f.command('sessions.sendText',{sessionId:session.id,text:'overflow'});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions.find((entry:{session:{id:string}})=>entry.session.id===session.id)?.execution.state==='stopped');expect((await f.command('sessions.sendText',{sessionId:second.id,text:'unrelated'})).status).toBe(200);await waitFor(()=>timeline(f,second.id),v=>v.turns[0]?.state==='completed');
});
test('reported tool text and actual context usage are retained as display values without executing reports or exposing raw metadata',async()=>{
 const source=agent.replace("toolCallId:'display-only',status:'completed'", "toolCallId:'display-only',status:'completed',content:[{type:'content',content:{type:'text',text:'Read 3 notes'}}],rawInput:{command:'touch reported-tool-must-not-run'},rawOutput:{secret:'private-tool-value'},_meta:{token:'private-meta-value'}").replace("send({id:r.id,result:{stopReason:'end_turn'}});", "send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'usage_update',used:120,size:4096,cost:{amount:0.025,currency:'USD'}}}});send({id:r.id,result:{stopReason:'end_turn'}});");const {f,env,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'report'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');expect(value.tools[0].text).toBe('Read 3 notes');expect(value.turns[0].usage).toEqual({used:120,size:4096,cost:{amount:0.025,currency:'USD'}});expect(JSON.stringify(value)).not.toContain('private-tool-value');expect(JSON.stringify(value)).not.toContain('private-meta-value');await expect(readFile(join(env.workspace.directory,'reported-tool-must-not-run'))).rejects.toMatchObject({code:'ENOENT'});
});
test('a completed Edit reports numbered changes in the timeline and preserves them after restart', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
const report = update => send({method:'session/update',params:{sessionId:'native-turn',update}});
report({sessionUpdate:'tool_call',toolCallId:'edit-1',title:'Edit config.ts',name:'Edit',kind:'edit',status:'in_progress',content:[
  {type:'diff',path:'/workspace/config.ts',oldText:'export const config = {\\n  debug: false,\\n};\\n',newText:'export const config = {\\n  debug: true,\\n};\\n'},
  {type:'content',content:{type:'text',text:'Updated settings'}},
]});
report({sessionUpdate:'tool_call_update',toolCallId:'edit-1',status:'completed'});
`);
  const { f, session } = await open(source);
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'edit config' })).status).toBe(200);
  const value = await waitFor(() => timeline(f, session.id), result => result.turns?.[0]?.state === 'completed');
  const edit = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'edit-1');
  expect(edit).toMatchObject({
    name: 'Edit', status: 'completed', text: 'Updated settings',
    output: [{
      type: 'diff', path: '/workspace/config.ts', additions: 1, deletions: 1,
      lines: [
        { kind: 'context', text: 'export const config = {', oldLine: 1, newLine: 1 },
        { kind: 'remove', text: '  debug: false,', oldLine: 2 },
        { kind: 'add', text: '  debug: true,', newLine: 2 },
        { kind: 'context', text: '};', oldLine: 3, newLine: 3 },
      ],
    }],
  });
  await f.restart();
  expect((await timeline(f, session.id)).tools).toContainEqual(edit);
});
test('tool output bounds escaped diffs, identifies media, and follows ACP content replacement', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
const report = update => send({method:'session/update',params:{sessionId:'native-turn',update}});
const media = 'c3ludGhldGljLW1lZGlh';
const before = Array.from({length:36}, (_, index) => 'before '+index+' '+(String.fromCharCode(0)+'🌏"').repeat(60)+'\\n').join('');
const diff = {type:'diff',path:'/workspace/escaped.txt',oldText:before,newText:before.replaceAll('before','after')};
const terminal = {type:'terminal',terminalId:'synthetic-terminal-id'};
report({sessionUpdate:'tool_call',toolCallId:'mixed',title:'Mixed output',status:'completed',content:[
  diff,
  {type:'diff',path:'/workspace/ending.txt',oldText:'same\\r\\n',newText:'same'},
  terminal,
  {type:'content',content:{type:'image',mimeType:'image/png',data:media}},
  {type:'content',content:{type:'audio',mimeType:'audio/wav',data:media}},
  {type:'content',content:{type:'resource_link',name:'Build log',uri:'file:///synthetic-resource-uri'}},
  terminal, terminal, terminal,
]});
report({sessionUpdate:'tool_call',toolCallId:'cleared',title:'Replaced output',content:[diff,{type:'content',content:{type:'text',text:'Old text'}}]});
report({sessionUpdate:'tool_call_update',toolCallId:'cleared',status:'completed',content:[]});
`);
  const { f, session } = await open(source);
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'report mixed content' })).status).toBe(200);
  const value = await waitFor(() => timeline(f, session.id), result => result.turns?.[0]?.state === 'completed');
  const tools = new Map<string, { toolCallId: string; text?: string; output?: unknown[]; outputTruncated?: true }>(
    value.tools.map((tool: { toolCallId: string }) => [tool.toolCallId, tool]),
  );
  const mixed = tools.get('mixed');
  expect(mixed?.outputTruncated).toBe(true);
  expect(mixed?.output).toEqual([
    expect.objectContaining({ type: 'diff', path: '/workspace/escaped.txt', additions: 36, deletions: 36, truncated: true }),
    {
      type: 'diff', path: '/workspace/ending.txt', additions: 1, deletions: 1,
      lines: [
        { kind: 'remove', text: 'same', oldLine: 1, ending: 'crlf' },
        { kind: 'add', text: 'same', newLine: 1, ending: 'none' },
      ],
    },
    { type: 'terminal' }, { type: 'image' }, { type: 'audio' }, { type: 'resource', name: 'Build log' },
    { type: 'terminal' }, { type: 'terminal' },
  ]);
  expect(Buffer.byteLength(JSON.stringify(mixed?.output))).toBeLessThanOrEqual(8000);
  expect(JSON.stringify(value)).not.toMatch(/c3ludGhldGljLW1lZGlh|synthetic-terminal-id|synthetic-resource-uri|Old text/);
  expect(tools.get('cleared')).toBeDefined();
  expect(tools.get('cleared')).not.toHaveProperty('output');
  expect(tools.get('cleared')).not.toHaveProperty('text');
});
test('a read tool\'s path input is distilled into a bounded display value while its command key never projects',async()=>{
 const source=agent.replace("toolCallId:'display-only',title:'Read notes',status:'in_progress',kind:'read'","toolCallId:'display-only',title:'Read notes',status:'in_progress',kind:'read',name:'Read',rawInput:{file_path:'/tmp/notes/契约.md',command:'rm -rf reported-tool-must-not-run'}");const {f,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'read'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');expect(value.tools[0].input).toContain('/tmp/notes/契约.md');expect(value.tools[0].input).not.toContain('rm -rf');expect(JSON.stringify(value)).not.toContain('reported-tool-must-not-run');
});
test('a command-only tool carries no input display and its command string never reaches the timeline',async()=>{
 const source=agent.replace("toolCallId:'display-only',status:'completed'","toolCallId:'display-only',status:'completed',rawInput:{command:'touch reported-tool-must-not-run'}");const {f,env,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'run'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');expect(value.tools[0].input).toBeUndefined();expect(JSON.stringify(value)).not.toContain('reported-tool-must-not-run');await expect(readFile(join(env.workspace.directory,'reported-tool-must-not-run'))).rejects.toMatchObject({code:'ENOENT'});
});
test('a long path input clips inside the display bound instead of dumping the raw value',async()=>{
 const source=agent.replace("toolCallId:'display-only',title:'Read notes',status:'in_progress',kind:'read'",`toolCallId:'display-only',title:'Read notes',status:'in_progress',kind:'read',rawInput:{file_path:${JSON.stringify('/very/'.repeat(400)+'研'.repeat(3000))}}`);const {f,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'clip'});const value=await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='completed');expect(value.tools[0].input!.length).toBeLessThanOrEqual(400);expect(value.tools[0].input!.startsWith('file_path: /very/')).toBe(true);expect(value.tools[0].input).not.toContain('研');
});
test('simultaneous distinct inputs queue behind one active prompt and concurrent identical retries share the original receipt',async()=>{
 const {f,env,session}=await open(waitingAgent);const first={sessionId:session.id,text:'first'};const second={sessionId:session.id,text:'second'};const firstId=crypto.randomUUID();const secondId=crypto.randomUUID();const responses=await Promise.all([f.command('sessions.sendText',first,firstId),f.command('sessions.sendText',second,secondId)]);expect(responses.map(r=>r.status).sort()).toEqual([200,200]);const index=responses[0]!.status===200?0:1;const original=await responses[index]!.json();const payload=index===0?first:second;const id=index===0?firstId:secondId;const retries=await Promise.all([f.command('sessions.sendText',payload,id),f.command('sessions.sendText',payload,id)]);expect(await retries[0]!.json()).toEqual(original);expect(await retries[1]!.json()).toEqual(original);await waitFor(()=>timeline(f,session.id),v=>v.turns[0]?.state==='running');expect((await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).match(/session\/prompt/g)).toHaveLength(1);
});
test('the timeline bounds tool history as well as messages and remains readable after large durable reports',async()=>{
 const payload='研'.repeat(2666);const source=waitingAgent.replace("prompt=r;last=r.params.prompt[0].text;",`prompt=r;last=r.params.prompt[0].text;let i=0;const timer=setInterval(()=>{send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'tool-'+i,title:'Large report',status:'completed',content:[{type:'content',content:{type:'text',text:${JSON.stringify(payload)}}}]}}});if(++i===140){clearInterval(timer);send({id:r.id,result:{stopReason:'end_turn'}});}},16);`);const {f,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'large tool history'});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions[0].currentTurn?.state==='completed');const response=await fetch(`${f.host.url}/api/resources/sessions.timeline?sessionId=${session.id}`,{headers:{Cookie:f.cookie}});expect(response.status).toBe(200);const value=await response.json();expect(value.truncated).toBe(true);expect(value.tools.length).toBeLessThan(140);expect(value.tools.at(-1).toolCallId).toBe('tool-139');expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(900000);
});
test('control RPC floods with an unread response pipe stop their affected connection while another ready Run remains usable',async()=>{
 const source=agent.replace("if(r.method==='session/prompt'){", "if(r.method==='session/prompt'&&r.params.prompt[0].text==='flood'){process.stdin.pause();setInterval(()=>{},1000);for(let i=0;i<200;i++)send({id:'flood-'+i,method:'unknown/'+('x'.repeat(50000)),params:{}});return;}if(r.method==='session/prompt'){");const {f,session}=await open(source);const other=await sessionEnvironment(f);const second=(await(await f.command('sessions.create',other.input)).json()).result;await f.command('sessions.startRun',{sessionId:second.id});await waitFor(async()=>await(await f.query()).json(),v=>v.sessions.find((entry:{session:{id:string}})=>entry.session.id===second.id)?.execution.state==='ready');await f.command('sessions.sendText',{sessionId:session.id,text:'flood'});const stopped=await waitFor(async()=>await(await f.query()).json(),v=>v.sessions.find((entry:{session:{id:string}})=>entry.session.id===session.id)?.execution.state==='stopped');expect(stopped.sessions.find((entry:{session:{id:string}})=>entry.session.id===session.id).execution.reason).toContain('control ingress budget');expect((await f.command('sessions.sendText',{sessionId:second.id,text:'unrelated'})).status).toBe(200);await waitFor(()=>timeline(f,second.id),v=>v.turns[0]?.state==='completed');
});
test('Runtime-disabled restart keeps attempted delivery uncertain when no Agent progress was durably projected, including cancellation',async()=>{
 for(const cancel of [false,true]){const source=waitingAgent.replace("send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'May I read it?'}}}});",'');const {f,env,session}=await open(source);const receipt=await(await f.command('sessions.sendText',{sessionId:session.id,text:'ignore'})).json();await waitFor(async()=>{try{return(await readFile(join(env.workspace.directory,'turn-wire'),'utf8')).includes('session/prompt');}catch{return false;}},v=>v);if(cancel)expect((await f.command('sessions.cancelTurn',{turnId:receipt.result.id})).status).toBe(200);await f.crashAndRestart(true);const value=await timeline(f,session.id);expect(value.turns[0].state).toBe('delivery_unknown');expect(value.dispatchPaused).toBe(true);expect(value.messages.map((m:{text:string})=>m.text)).toEqual(['ignore']);expect((await f.command('sessions.sendText',{sessionId:session.id,text:'must not replay'})).status).toBe(409);}
});

test('the Agent reasoning, its task list and its subagents are facts of the Turn, interleaved by arrival order', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'先看契约'}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'read-1',title:'读取契约',name:'Read',kind:'read',status:'completed',content:[{type:'content',content:{type:'text',text:'12 行'}}]}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'plan',entries:[{content:'梳理契约',priority:'high',status:'completed'},{content:'接入适配器',priority:'medium',status:'in_progress'}]}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'agent-1',title:'派发子代理',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'调研 dsh 的预设',description:'调研预设选择',subagent_type:'code-reviewer',run_in_background:true}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'agent-1',status:'completed',rawOutput:{result:'dsh 用一个芯片实现。'}}}});
`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '继续' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  // The reasoning is a message of its own, not part of the reply.
  expect(value.messages.map((m: { role: string; text: string }) => ({ role: m.role, text: m.text }))).toEqual([
    { role: 'user', text: '继续' },
    { role: 'thought', text: '先看契约' },
    { role: 'agent', text: 'Hello 🌏' },
    { role: 'agent', text: ' — saved' },
  ]);
  const plan = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'plan');
  expect(plan).toMatchObject({ status: 'in_progress', detail: { kind: 'plan', entries: [{ content: '梳理契约', priority: 'high', status: 'completed' }, { content: '接入适配器', priority: 'medium', status: 'in_progress' }] } });
  // The Session keeps the plan as the Agent last reported it.
  expect(value.plan).toEqual([{ content: '梳理契约', priority: 'high', status: 'completed' }, { content: '接入适配器', priority: 'medium', status: 'in_progress' }]);
  const subagent = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'agent-1');
  expect(subagent).toMatchObject({ name: 'Task', status: 'completed', detail: { kind: 'subagent', name: 'code-reviewer', description: '调研预设选择', prompt: '调研 dsh 的预设', background: true, result: 'dsh 用一个芯片实现。' } });
  // Reports and messages share one arrival order, and it never runs backwards.
  const arrivals = [...value.messages.map((m: { order?: number; id: string }) => ({ order: m.order, id: m.id })), ...value.tools.map((t: { order?: number; toolCallId: string }) => ({ order: t.order, id: t.toolCallId }))].sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  expect(arrivals.map(entry => entry.order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  // The reading order follows the arrival order: the reasoning, the report, the plan, the
  // subagent, then the reply. The subagent keeps the place it first arrived at.
  expect(arrivals.map(entry => entry.id)).toEqual([
    value.messages.find((m: { role: string }) => m.role === 'user')!.id,
    value.messages.find((m: { role: string }) => m.role === 'thought')!.id,
    value.tools.find((t: { toolCallId: string }) => t.toolCallId === 'read-1')!.toolCallId,
    value.tools.find((t: { toolCallId: string }) => t.toolCallId === 'plan')!.toolCallId,
    value.tools.find((t: { toolCallId: string }) => t.toolCallId === 'agent-1')!.toolCallId,
    value.messages.find((m: { text: string }) => m.text === 'Hello 🌏')!.id,
    value.tools.find((t: { toolCallId: string }) => t.toolCallId === 'display-only')!.toolCallId,
    value.messages.find((m: { text: string }) => m.text === ' — saved')!.id,
  ]);
}, 30_000);

test('a form put to the user stays a record of the Turn with the answers it finally took', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({id:'ask-1',method:'elicitation/create',params:{mode:'form',sessionId:'native-turn',toolCallId:'ask-tool',message:'用哪种方式？',requestedSchema:{type:'object',properties:{choice:{type:'string',title:'方式',oneOf:[{const:'chip',title:'芯片'},{const:'tabs',title:'标签'}]}},required:['choice']}}});
return;`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '提问' });
  const pending = await waitFor(async () => await (await f.query('interactions.inputPending')).json(), v => v.pending?.length === 1);
  const question = pending.pending[0];
  expect(question).toMatchObject({ kind: 'structured', title: '用哪种方式？', requestedSchema: { properties: { choice: { oneOf: [{ const: 'chip', title: '芯片' }, { const: 'tabs', title: '标签' }] } } } });
  expect((await f.command('interactions.submit', { interactionId: question.id, action: 'accept', content: { choice: 'chip' } })).status).toBe(200);
  const value = await waitFor(() => timeline(f, session.id), v => v.tools.some((tool: { detail?: { outcome?: string } }) => tool.detail?.outcome === 'answered'));
  const record = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId.startsWith('question:'));
  expect(record).toMatchObject({ kind: 'question', status: 'completed', detail: { kind: 'question', message: '用哪种方式？', outcome: 'answered', answers: { choice: 'chip' } } });
  // The Turn is still running behind the form; ending it releases the Session.
  const turn = value.turns[0];
  expect((await f.command('sessions.cancelTurn', { turnId: turn.id })).status).toBe(200);
  await waitFor(async () => await (await f.query()).json(), v => v.sessions[0].execution.state === 'stopped');
}, 30_000);

test('a link the reader has to open is a report of its own, and nothing else in the raw payload is', async () => {
  const source = agent.replace("toolCallId:'display-only',status:'completed'", "toolCallId:'display-only',status:'completed',name:'Authorize',rawOutput:{authorizationUrl:'https://auth.example/authorize?state=abc',label:'完成授权'}")
    .replace("rawInput:{command:'touch reported-tool-must-not-run'}", "rawInput:{command:'touch reported-tool-must-not-run'}");
  const { f, env, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: 'authorize' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  const report = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'display-only');
  expect(report).toMatchObject({ name: 'Authorize', detail: { kind: 'link', label: '完成授权', url: 'https://auth.example/authorize?state=abc' } });
  // The rest of the raw payload is still not projected.
  expect(JSON.stringify(value)).not.toContain('reported-tool-must-not-run');
  await expect(readFile(join(env.workspace.directory, 'reported-tool-must-not-run'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 30_000);

test('a large form and its large answers settle without stopping the Run', async () => {
  // A ~19KB schema (nine fat fields) plus ~18KB of answers: only their sum crosses the
  // durable fact bound, so the answers give way and the Run never learns about it.
  const fields = Array.from({ length: 9 }, (_, i) => `field${i}:{type:'string',title:'标题'.repeat(100),description:'描述'.repeat(250),maxLength:2000}`).join(',');
  const answers = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`field${i}`, '回'.repeat(666)]));
  const source = `import {createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
let prompt=0;
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
else if(r.method==='session/new')send({id:r.id,result:{sessionId:'native-turn'}});
else if(r.method==='session/prompt'){prompt=r.id;send({id:'ask-1',method:'elicitation/create',params:{mode:'form',sessionId:'native-turn',toolCallId:'ask-tool',message:'请确认',requestedSchema:{type:'object',properties:{${fields}},required:['field0']}}});}
else if(r.id==='ask-1'&&r.result){send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'已收到'}}}});send({id:prompt,result:{stopReason:'end_turn'}});}});`;
  const { f, session, run } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '填表' });
  const pending = await waitFor(async () => await (await f.query('interactions.inputPending')).json(), v => v.pending?.length === 1);
  expect((await f.command('interactions.submit', { interactionId: pending.pending[0].id, action: 'accept', content: answers })).status).toBe(200);
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed' && v.tools.some((tool: { detail?: { outcome?: string } }) => tool.detail?.outcome === 'answered'));
  const record = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId.startsWith('question:'));
  expect(record).toMatchObject({ status: 'completed', detail: { kind: 'question', message: '请确认', outcome: 'answered' } });
  // The question itself survives whole; only the answers shrink to the durable bound.
  expect(record.detail.schema.properties.field8).toBeDefined();
  expect(record.detail.answers).toBeDefined();
  expect(value.tools.every((tool: unknown) => Buffer.byteLength(JSON.stringify(tool)) < 32768)).toBe(true);
  const overview = await (await f.query()).json();
  expect(overview.sessions[0].execution).toMatchObject({ state: 'ready', runId: run.runId });
}, 30_000);

test('a plan of two hundred long entries keeps its longest fitting prefix without stopping the Run', async () => {
  // The notification itself stays under the wire's single-message bound (~910KB of 1MB);
  // the fact it produces (~910KB) is what the durable bound has to absorb.
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'plan',entries:Array.from({length:200},()=>({content:'研'.repeat(1500),priority:'high',status:'pending'}))}}});`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '大计划' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed' && v.tools.some((tool: { toolCallId: string }) => tool.toolCallId === 'plan'));
  const plan = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'plan');
  expect(plan.detail.kind).toBe('plan');
  // Entries accumulate only while their serialized bytes fit; the prefix that fits survives whole.
  expect(plan.detail.entries.length).toBeGreaterThan(0);
  expect(plan.detail.entries.length).toBeLessThan(200);
  expect(value.plan?.length).toBe(plan.detail.entries.length);
  expect(value.tools.every((tool: unknown) => Buffer.byteLength(JSON.stringify(tool)) < 32768)).toBe(true);
  const overview = await (await f.query()).json();
  expect(overview.sessions[0].execution.state).toBe('ready');
}, 30_000);

test('a subagent report with a long prompt and a long result clips by bytes without stopping the Run', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'agent-1',title:'派发子代理',name:'Task',kind:'other',status:'in_progress',content:[{type:'content',content:{type:'text',text:'研'.repeat(1999)}}],rawInput:{prompt:'研'.repeat(4000),description:'研'.repeat(500),subagent_type:'reviewer'}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'agent-1',status:'completed',rawOutput:{result:'研'.repeat(4000)}}}});`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '子代理' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  const report = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'agent-1');
  // The prompt and description survive whole; the report clips to the room that is left.
  expect(report.detail).toMatchObject({ kind: 'subagent', name: 'reviewer', prompt: '研'.repeat(4000), description: '研'.repeat(500) });
  expect(report.detail.result).toBeTruthy();
  expect((report.detail.result as string).length).toBeGreaterThan(0);
  expect((report.detail.result as string).length).toBeLessThan(4000);
  expect(value.tools.every((tool: unknown) => Buffer.byteLength(JSON.stringify(tool)) < 32768)).toBe(true);
  const overview = await (await f.query()).json();
  expect(overview.sessions[0].execution.state).toBe('ready');
}, 30_000);

test('a subagent call shows its background flag, keeps it once true and omits it when unset', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'bg-1',title:'后台子代理',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'后台调研',description:'后台任务',subagent_type:'researcher',run_in_background:true}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'bg-1',status:'completed',rawInput:{prompt:'改后的调研',description:'后台任务',subagent_type:'researcher'},rawOutput:{result:'完成'}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'bg-2',title:'驼峰后台',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'驼峰调研',description:'驼峰任务',subagent_type:'researcher',runInBackground:true}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'bg-2',status:'completed',rawOutput:{result:'完成'}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'fg-1',title:'前台子代理',name:'Task',kind:'other',status:'in_progress',rawInput:{prompt:'前台调研',description:'前台任务',subagent_type:'researcher'}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'fg-1',status:'completed',rawOutput:{result:'完成'}}}});
`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '后台' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  const tool = (id: string) => value.tools.find((t: { toolCallId: string }) => t.toolCallId === id);
  // The snake_case flag marks the call, and once true it survives an update whose raw input no longer carries it.
  expect(tool('bg-1')).toMatchObject({ status: 'completed', detail: { kind: 'subagent', name: 'researcher', prompt: '改后的调研', description: '后台任务', background: true, result: '完成' } });
  // The camelCase spelling marks it the same way.
  expect(tool('bg-2')).toMatchObject({ status: 'completed', detail: { kind: 'subagent', name: 'researcher', background: true, result: '完成' } });
  // Without either spelling the detail carries no background key at all.
  const foreground = tool('fg-1');
  expect(foreground.detail).toMatchObject({ kind: 'subagent', name: 'researcher', prompt: '前台调研', result: '完成' });
  expect(foreground.detail).not.toHaveProperty('background');
}, 30_000);

test('a background subagent keeps updating its first Turn after the reply and during another prompt', async () => {
  const source = agent.replace("import {appendFileSync} from 'node:fs'", "import {appendFileSync, existsSync} from 'node:fs'")
    .replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
      const update = (entry, sessionId = 'native-turn') => send({method:'session/update',params:{sessionId,update:entry}});
      const patch = (toolCallId, status, result, sessionId) => update({sessionUpdate:'tool_call_update',toolCallId,status,rawOutput:{result}},sessionId);
      if (r.params.prompt[0].text === 'launch') {
        update({sessionUpdate:'tool_call',toolCallId:'background-review',title:'Review notes',status:'in_progress',name:'Task',rawInput:{subagent_type:'reviewer',prompt:'Review the notes',run_in_background:true}});
        update({sessionUpdate:'tool_call',toolCallId:'reused-review',title:'Original review',status:'in_progress',name:'Task',rawInput:{subagent_type:'reviewer',prompt:'Original review',run_in_background:true}});
        for (let index = 0; index < 127; index++) {
          update({sessionUpdate:'tool_call',toolCallId:'parallel-' + index,title:'Parallel review',status:'in_progress',name:'Task',rawInput:{subagent_type:'reviewer',run_in_background:true}});
        }
        update({sessionUpdate:'tool_call',toolCallId:'foreground-review',title:'Check title',status:'in_progress',name:'Task',rawInput:{subagent_type:'reviewer',prompt:'Check the title'}});
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Background work started'}});
        send({id:r.id,result:{stopReason:'end_turn'}});
        const timer = setInterval(() => {
          if (!existsSync('release-background-review')) return;
          clearInterval(timer);
          patch('background-review','in_progress','Read the notes');
        },20);
        return;
      }
      patch('background-review','completed','Wrong session report','different-native-session');
      patch('foreground-review','completed','Late foreground report');
      patch('background-review','completed','Finished reviewing');
      patch('background-review','in_progress','Late progress report');
      patch('background-review','failed','Conflicting terminal report');
      update({sessionUpdate:'tool_call',toolCallId:'reused-review',title:'Read new notes',status:'in_progress',name:'Read'});
      patch('reused-review','completed','Unattributed report');
      patch('update-only-call','completed','The adapter did not report a separate launch');
    `);
  const { f, env, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: 'launch' });
  const first = await waitFor(() => timeline(f, session.id), value => value.turns[0]?.state === 'completed');
  const report = (value: typeof first) => value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'background-review');
  expect(report(first)).toMatchObject({ turnId: first.turns[0].id, status: 'in_progress' });
  expect(first.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'parallel-126')).toMatchObject({
    status: 'in_progress', detail: { kind: 'subagent', background: true, trackingUnavailable: true },
  });
  await writeFile(join(env.workspace.directory, 'release-background-review'), 'continue');
  await waitFor(() => timeline(f, session.id), value => report(value)?.detail?.result === 'Read the notes');
  await f.command('sessions.sendText', { sessionId: session.id, text: 'next prompt' });
  const latest = await waitFor(() => timeline(f, session.id), value => value.turns[1]?.state === 'completed');
  expect(report(latest)).toMatchObject({
    turnId: first.turns[0].id, order: report(first).order, status: 'completed',
    detail: { kind: 'subagent', background: true, prompt: 'Review the notes', result: 'Finished reviewing' },
  });
  expect(latest.tools.filter((tool: { turnId: string }) => tool.turnId === latest.turns[1].id)).toEqual([
    expect.objectContaining({ toolCallId: 'reused-review', title: 'Read new notes', status: 'in_progress' }),
    expect.objectContaining({ toolCallId: 'update-only-call', status: 'completed' }),
    expect.objectContaining({ toolCallId: 'display-only', status: 'completed' }),
  ]);
  expect(latest.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'reused-review')).toMatchObject({
    turnId: first.turns[0].id, title: 'Original review', status: 'in_progress', detail: { trackingUnavailable: true },
  });
  expect(latest.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'foreground-review')).toMatchObject({
    turnId: first.turns[0].id, status: 'in_progress',
  });
}, 30_000);

test('subagent_update creates and updates a subagent report in place while mapping terminal states without altering the contract', async () => {
  const source = `import {createInterface} from 'node:readline';import {appendFileSync,existsSync} from 'node:fs';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.method)appendFileSync('turn-wire',JSON.stringify(r)+'\\n');
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
if(r.method==='session/new')send({id:r.id,result:{sessionId:'native-turn'}});
if(r.method==='session/prompt'){
  send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'subagent_update',sessionId:'sub-native-1',title:'代码审查',description:'检查子代理更新',state:{state:'running'}}}});
  send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Hello 🌏'}}}});
  const poll=setInterval(()=>{
    if(!existsSync('finish-subagent'))return;
    clearInterval(poll);
    send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'subagent_update',sessionId:'sub-native-1',state:{state:'idle',stopReason:'done',result:'审查通过，无边界问题。'}}}});
    send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'subagent_update',sessionId:'sub-end-turn',state:{state:'idle',stopReason:'end_turn'}}}});
    send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'subagent_update',sessionId:'sub-err',title:'失败子代理',state:{state:'idle',stopReason:'error',error:{code:-32603,message:'子代理执行出错'}}}}});
    send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'subagent_update',sessionId:'sub-cancel',title:'取消子代理',state:{state:'idle',stopReason:'cancelled'}}}});
    send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'subagent_update',sessionId:'sub-unknown',title:'未知子代理',state:{state:'unknown'}}}});
    send({method:'session/update',params:{sessionId:'other-session',update:{sessionUpdate:'subagent_update',sessionId:'sub-wrong-parent',title:'异会话子代理',state:{state:'running'}}}});
    send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:' — saved'}}}});
    send({id:r.id,result:{stopReason:'end_turn'}});
  },20);
}});`;
  const { f, env, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '子代理状态' });
  const running = await waitFor(() => timeline(f, session.id), v => v.tools?.some((t: { toolCallId: string; status: string }) => t.toolCallId === 'subagent:sub-native-1' && t.status === 'in_progress'));
  const liveRow = running.tools.find((t: { toolCallId: string }) => t.toolCallId === 'subagent:sub-native-1');
  expect(liveRow).toMatchObject({
    toolCallId: 'subagent:sub-native-1',
    kind: 'subagent',
    status: 'in_progress',
    detail: { kind: 'subagent', name: '代码审查', description: '检查子代理更新' },
  });
  const initialOrder = liveRow.order;
  expect(typeof initialOrder).toBe('number');
  await writeFile(join(env.workspace.directory, 'finish-subagent'), 'ok');
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  const byId = (id: string) => value.tools.find((t: { toolCallId: string }) => t.toolCallId === id);
  expect(byId('subagent:sub-native-1')).toMatchObject({
    toolCallId: 'subagent:sub-native-1',
    kind: 'subagent',
    status: 'completed',
    order: initialOrder,
    detail: { kind: 'subagent', name: '代码审查', description: '检查子代理更新', result: '审查通过，无边界问题。' },
  });
  expect(byId('subagent:sub-end-turn')).toMatchObject({
    status: 'completed',
    detail: { kind: 'subagent', name: '子代理' },
  });
  expect(byId('subagent:sub-err')).toMatchObject({
    status: 'failed',
    detail: { kind: 'subagent', name: '失败子代理', result: '子代理执行出错' },
  });
  expect(byId('subagent:sub-cancel')).toMatchObject({
    status: 'failed',
    detail: { kind: 'subagent', name: '取消子代理', result: '已取消' },
  });
  expect(byId('subagent:sub-unknown')).toMatchObject({
    status: 'failed',
    detail: { kind: 'subagent', name: '未知子代理', result: '子代理状态未知' },
  });
  expect(byId('subagent:sub-wrong-parent')).toBeUndefined();
  expect(value.turns[0].stopReason).toBe('end_turn');
  expect(value.turns[0].reason).toBeUndefined();
  expect(value.messages.map((m: { text: string }) => m.text)).toEqual(['子代理状态', 'Hello 🌏', ' — saved']);
  const wire = (await readFile(join(env.workspace.directory, 'turn-wire'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(wire.find(r => r.method === 'initialize').params.clientCapabilities).toMatchObject({ subagents: {} });
  const overview = await (await f.query()).json();
  expect(overview.sessions[0].execution.state).toBe('ready');
}, 30_000);

test('unknown and non-subagent unstable sessionUpdate variants are dropped without disrupting the Run', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'unknown_future_update',secret:'must-not-appear'}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'prompt_suggestions_update',suggestions:[{text:'must-not-appear-either'}]}}});`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '忽略未知更新' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  expect(value.turns[0].stopReason).toBe('end_turn');
  expect(value.turns[0].reason).toBeUndefined();
  expect(value.messages.map((m: { text: string }) => m.text)).toEqual(['忽略未知更新', 'Hello 🌏', ' — saved']);
  expect(value.tools.map((t: { toolCallId: string }) => t.toolCallId)).toEqual(['display-only']);
  expect(JSON.stringify(value)).not.toContain('must-not-appear');
  expect(JSON.stringify(value)).not.toContain('unknown_future_update');
  const overview = await (await f.query()).json();
  expect(overview.sessions[0].execution.state).toBe('ready');
}, 30_000);

test('a todo-class tool call is a plan snapshot under its own identity, without leaking its raw input', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'todo-1',title:'待办清单',name:'TodoWrite',kind:'other',status:'in_progress',rawInput:{todos:[{content:'梳理契约',status:'completed',priority:'high'},{content:'接入适配器',status:'in_progress',activeForm:'正在接入适配器'},{content:'回归验证',status:'bogus'},{content:'收尾记录'}]}}}});
send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call_update',toolCallId:'todo-1',status:'completed',rawOutput:{result:'清单已更新'}}}});
`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '待办' });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  // The call's own identity keeps the report, and its todos read like the ACP plan entries:
  // a missing priority is medium, an invalid status is pending, and activeForm is dropped.
  const entries = [
    { content: '梳理契约', priority: 'high', status: 'completed' },
    { content: '接入适配器', priority: 'medium', status: 'in_progress' },
    { content: '回归验证', priority: 'medium', status: 'pending' },
    { content: '收尾记录', priority: 'medium', status: 'pending' },
  ];
  const row = value.tools.find((tool: { toolCallId: string }) => tool.toolCallId === 'todo-1');
  expect(row).toMatchObject({ name: 'TodoWrite', status: 'completed', detail: { kind: 'plan', entries } });
  // The tool_call_update did not drop the detail, and the Session keeps the snapshot as its plan.
  expect(value.plan).toEqual(entries);
  expect(JSON.stringify(value)).not.toContain('正在接入适配器');
}, 30_000);

test('an ACP plan and a todo-class call leave the Session plan with whichever arrived last', async () => {
  const source = agent.replace("if(r.method==='session/prompt'){", `if(r.method==='session/prompt'){
const text=r.params.prompt[0].text;
const planUpdate=()=>send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'plan',entries:[{content:'契约计划',priority:'high',status:'in_progress'}]}}});
const todoCall=()=>send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'tool_call',toolCallId:'todo-last',title:'待办清单',name:'TodoWrite',kind:'other',status:'completed',rawInput:{todos:[{content:'待办计划',priority:'low',status:'pending'}]}}}});
if(text==='先计划'){planUpdate();todoCall();}else{todoCall();planUpdate();}
`);
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '先计划' });
  const first = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  // Both reports carry their own plan snapshot; the last arrival owns the docked plan.
  expect(first.plan).toEqual([{ content: '待办计划', priority: 'low', status: 'pending' }]);
  expect(first.tools.find((t: { toolCallId: string }) => t.toolCallId === 'plan')!.detail).toEqual({ kind: 'plan', entries: [{ content: '契约计划', priority: 'high', status: 'in_progress' }] });
  expect(first.tools.find((t: { toolCallId: string }) => t.toolCallId === 'todo-last')!.detail).toEqual({ kind: 'plan', entries: [{ content: '待办计划', priority: 'low', status: 'pending' }] });
  // With the arrival order reversed, the ACP plan is the last one and wins.
  await f.command('sessions.sendText', { sessionId: session.id, text: '后计划' });
  const second = await waitFor(() => timeline(f, session.id), v => v.turns?.length === 2 && v.turns[1].state === 'completed');
  expect(second.plan).toEqual([{ content: '契约计划', priority: 'high', status: 'in_progress' }]);
}, 30_000);

test('a plan reported twice in one Turn keeps its first arrival place and its last reported state', async () => {
  const source = `import {createInterface} from 'node:readline';
if(process.argv[2]==='--version'){console.log('1.2.3');process.exit(0);}
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
else if(r.method==='session/new')send({id:r.id,result:{sessionId:'native-turn'}});
else if(r.method==='session/prompt'){const plan=entries=>send({method:'session/update',params:{sessionId:'native-turn',update:{sessionUpdate:'plan',entries}}});
if(r.params.prompt[0].text==='回顾'){plan([{content:'第二轮回顾',priority:'low',status:'in_progress'}]);send({id:r.id,result:{stopReason:'end_turn'}});}
else{plan([{content:'梳理契约',priority:'high',status:'completed'},{content:'接入适配器',priority:'medium',status:'in_progress'}]);setTimeout(()=>{plan([{content:'梳理契约',priority:'high',status:'completed'},{content:'接入适配器',priority:'medium',status:'completed'}]);send({id:r.id,result:{stopReason:'end_turn'}});},800);}}});`;
  const { f, session } = await open(source);
  await f.command('sessions.sendText', { sessionId: session.id, text: '计划' });
  // Between the two updates: the first snapshot sits at its arrival place.
  const first = await waitFor(() => timeline(f, session.id), v => v.plan?.[1]?.status === 'in_progress');
  const place = first.tools.find((t: { toolCallId: string }) => t.toolCallId === 'plan')!.order;
  expect(first.plan).toEqual([{ content: '梳理契约', priority: 'high', status: 'completed' }, { content: '接入适配器', priority: 'medium', status: 'in_progress' }]);
  expect(first.tools.find((t: { toolCallId: string }) => t.toolCallId === 'plan')).toMatchObject({ status: 'in_progress', detail: { kind: 'plan', entries: first.plan } });
  const value = await waitFor(() => timeline(f, session.id), v => v.turns?.[0]?.state === 'completed');
  // The last reported state wins; the report itself never moves from where it first arrived.
  expect(value.plan).toEqual([{ content: '梳理契约', priority: 'high', status: 'completed' }, { content: '接入适配器', priority: 'medium', status: 'completed' }]);
  expect(value.tools.find((t: { toolCallId: string }) => t.toolCallId === 'plan')).toMatchObject({ order: place, status: 'completed', detail: { kind: 'plan', entries: value.plan } });
  // A later Turn reports a new plan as a new report at a new place, still the last one the Session keeps.
  await f.command('sessions.sendText', { sessionId: session.id, text: '回顾' });
  const later = await waitFor(() => timeline(f, session.id), v => v.turns?.length === 2 && v.turns[1].state === 'completed');
  const rows = later.tools.filter((t: { toolCallId: string }) => t.toolCallId === 'plan');
  expect(rows).toHaveLength(2);
  expect(rows[1].turnId).not.toBe(rows[0].turnId);
  expect(rows[1].order).toBeGreaterThan(rows[0].order);
  expect(rows[1]).toMatchObject({ status: 'in_progress', detail: { kind: 'plan', entries: later.plan } });
  expect(later.plan).toEqual([{ content: '第二轮回顾', priority: 'low', status: 'in_progress' }]);
  // The same reads hold after a Host restart.
  await f.restart();
  expect(await timeline(f, session.id)).toEqual(later);
}, 30_000);
