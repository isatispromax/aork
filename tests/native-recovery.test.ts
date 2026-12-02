import { afterEach, expect, test } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {nativeRecoveryFixture,waitEntry,resource} from './fixtures/native-recovery.js';
import { sessionHost } from './fixtures/session-host.js';
import { waitUntil } from './fixtures/wait-until.js';
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
export async function history(f:Awaited<ReturnType<typeof sessionHost>>,sessionId:string){const response=await resource(f,'sessions.nativeHistory',`sessionId=${sessionId}`);expect(response.status).toBe(200);return response.json();}
async function wireMethods(path:string){const wire=(await readFile(path,'utf8')).trim().split('\n').map(line=>JSON.parse(line) as{method?:string});return wire.slice(wire.map(value=>value.method).lastIndexOf('initialize')).map(value=>value.method).filter((method):method is string=>typeof method==='string');}
async function fixture(){const value=await nativeRecoveryFixture();cleanup.push(()=>value.f.close());return value;}
test('explicit native recovery uses a fresh process and Claim, preserves Session and original input, and never resends',async()=>{
 const{f,env,session,initial,wirePath}=await fixture();await f.restart();
 const id=crypto.randomUUID();const response=await f.command('sessions.recoverNative',{sessionId:session.id},id);expect(response.status).toBe(200);
 const receipt=await response.json();const recovered=await waitEntry(f,'ready');expect(recovered.session.id).toBe(session.id);expect(recovered.execution.runId).not.toBe(initial.execution.runId);expect(recovered.execution.generation).toBe(2);expect(recovered.execution.processIdentity.pid).not.toBe(initial.execution.processIdentity.pid);expect(recovered.dispatchPaused).toBe(true);
 expect(recovered.execution).not.toHaveProperty('nativeSessionId');expect(recovered.execution).not.toHaveProperty('stateReference');const publicEvents=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();expect(JSON.stringify(publicEvents)).not.toContain('stateReference');expect(JSON.stringify(publicEvents)).not.toContain('native-persisted');
 const page=await history(f,session.id);expect(page.entries.map((entry:any)=>entry.text)).toEqual(['Retain original input','Saved answer']);expect(page.generation).toBe(recovered.execution.runId);
 const timeline=await(await resource(f,'sessions.timeline',`sessionId=${session.id}`)).json();expect(timeline.messages.filter((message:any)=>message.role==='user').map((message:any)=>message.text)).toEqual(['Retain original input']);expect(timeline.turns).toHaveLength(1);
 const wire=(await readFile(wirePath,'utf8')).trim().split('\n').map(line=>JSON.parse(line));expect(wire.filter(value=>value.method==='session/new')).toHaveLength(1);expect(wire.filter(value=>value.method==='session/prompt')).toHaveLength(1);expect(wire.filter(value=>value.method==='session/load').map(value=>value.params)).toEqual([{sessionId:'native-persisted',cwd:env.workspace.directory,mcpServers:[]}]);
 expect(await(await f.command('sessions.recoverNative',{sessionId:session.id},id)).json()).toEqual(receipt);await f.restart();expect((await history(f,session.id)).entries).toEqual(page.entries);
});
test('partial failed replay keeps the previous generation, all own records and paused queue, and retry switches only complete history',async()=>{
 const{f,session,nativePath}=await fixture();expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const first=await waitEntry(f,'ready');const prior=await history(f,session.id);
 expect((await f.command('sessions.endRun',{runId:first.execution.runId})).status).toBe(200);await waitEntry(f,'stopped');
 const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');await writeFile(executable,source.replace("else if(request.method==='session/load'){", "else if(request.method==='session/load'){send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'INCOMPLETE SHOULD STAY HIDDEN'}}}});send({id:request.id,error:{code:-32603,message:'controlled load failure'}});continue;"));
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const failed=await waitEntry(f,'stopped');expect(failed.execution.reason).toContain('native Session recovery failed');expect(await history(f,session.id)).toEqual(prior);
 await writeFile(nativePath,JSON.stringify([{role:'agent',text:'Same text',messageId:'first'},{role:'agent',text:'Same text',messageId:'second'},{role:'agent',text:'Without ID'},{role:'agent',text:'Without ID'}]));await writeFile(executable,source);
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);await waitEntry(f,'ready');expect((await history(f,session.id)).entries.map((entry:any)=>entry.text)).toEqual(['Same text','Same text','Without ID','Without ID']);
 const timeline=await(await resource(f,'sessions.timeline',`sessionId=${session.id}`)).json();expect(timeline.turns).toHaveLength(1);expect(timeline.messages.some((message:any)=>message.text==='Retain original input')).toBe(true);expect(timeline.dispatchPaused).toBe(true);
});
test('recovery rechecks negotiated load capability and state/version before using the private native identity, with no new-context fallback',async()=>{
 const{f,session,nativePath,wirePath}=await fixture();const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');
 await writeFile(executable,source.replace('loadSession:true','loadSession:false'));expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);expect((await waitEntry(f,'stopped')).execution.reason).toContain('New Agent does not support native Session loading');
 let wire=(await readFile(wirePath,'utf8')).trim().split('\n').map(line=>JSON.parse(line));expect(wire.filter(value=>value.method==='session/load')).toHaveLength(0);expect(wire.filter(value=>value.method==='session/new')).toHaveLength(1);
 await writeFile(executable,source.replace("console.log('1.2.3')","console.log('1.2.4')"));const mismatch=await f.command('sessions.recoverNative',{sessionId:session.id});expect(mismatch.status).toBe(409);expect(await mismatch.json()).toMatchObject({error:{code:'NATIVE_RECOVERY_VERSION_MISMATCH'}});
 await writeFile(executable,source);const saved=await readFile(nativePath,'utf8');const {unlink}=await import('node:fs/promises');await unlink(nativePath);const missing=await f.command('sessions.recoverNative',{sessionId:session.id});expect(missing.status).toBe(409);expect(await missing.json()).toMatchObject({error:{code:'NATIVE_RECOVERY_STATE_UNAVAILABLE'}});await writeFile(nativePath,saved);
 for(const fields of[{nativeSessionId:'borrowed'},{stateDirectory:'/tmp/borrowed'},{owner:{pluginId:'sessions'}},{sourceRunId:crypto.randomUUID()}])expect((await f.command('sessions.recoverNative',{sessionId:session.id,...fields})).status).toBe(400);
 const anonymous=await fetch(`${f.host.url}/api/resources/sessions.nativeHistory?sessionId=${session.id}`);expect(anonymous.status).toBe(401);expect((await resource(f,'sessions.nativeHistory',`sessionId=${crypto.randomUUID()}`)).status).toBe(404);
});
test('recovery preserves old queued input and needs explicit new-generation consent before actual dispatch',async()=>{
 const{f,session,wirePath}=await fixture();await f.command('sessions.recoverNative',{sessionId:session.id});const first=await waitEntry(f,'ready');const queued=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'Queued input survives recovery'})).json()).result;
 await f.command('sessions.endRun',{runId:first.execution.runId});await waitEntry(f,'stopped');await f.command('sessions.recoverNative',{sessionId:session.id});const next=await waitEntry(f,'ready');
 const before=await(await resource(f,'sessions.timeline',`sessionId=${session.id}`)).json();expect(before.dispatchPaused).toBe(true);expect(before.turns.find((turn:any)=>turn.id===queued.id)).toMatchObject({state:'queued',runId:first.execution.runId});
 expect((await f.command('sessions.continueQueue',{sessionId:session.id,runId:next.execution.runId})).status).toBe(409);expect((await f.command('sessions.continueQueue',{sessionId:session.id,runId:next.execution.runId,allowNewContext:true})).status).toBe(200);
 await waitUntil(async () => await (await resource(f,'sessions.timeline',`sessionId=${session.id}`)).json(), value => value.turns.find((turn:any)=>turn.id===queued.id)?.state==='completed');
 const prompts=(await readFile(wirePath,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(value=>value.method==='session/prompt');expect(prompts.map(value=>value.params.prompt[0].text)).toEqual(['Retain original input','Queued input survives recovery']);
});
test('native history pages obey serialized budgets and retain identical distinct messages without enlarging the live timeline',async()=>{
 const{f,session,nativePath}=await fixture();await writeFile(nativePath,JSON.stringify(Array.from({length:60},(_,n)=>({role:'agent',text:'\u0001'.repeat(4000),messageId:`message-${n}`}))));await f.command('sessions.recoverNative',{sessionId:session.id});await waitEntry(f,'ready');let after=0,count=0,generation:string|undefined;
 for(let n=0;n<80;n++){const response=await resource(f,'sessions.nativeHistory',`sessionId=${session.id}&after=${after}${generation?`&generation=${generation}`:''}`);expect(response.status).toBe(200);const text=await response.text();expect(Buffer.byteLength(text)).toBeLessThan(64*1024);const page=JSON.parse(text);generation=page.generation;count+=page.entries.length;if(page.next===null)break;after=page.next;}expect(count).toBe(60);
 const timeline=await(await resource(f,'sessions.timeline',`sessionId=${session.id}`)).text();expect(Buffer.byteLength(timeline)).toBeLessThan(900000);expect(timeline).not.toContain('message-59');
});
test('load-time permissions, forms, raw metadata and late chunks create no live work or duplicate owner effects',async()=>{
 const{f,session,wirePath}=await fixture();const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');
 await writeFile(executable,source.replace("else if(request.method==='session/load'){",`else if(request.method==='session/load'){send({id:'old-permission',method:'session/request_permission',params:{sessionId:request.params.sessionId,toolCall:{toolCallId:'old-tool',title:'old secret tool'},options:[{optionId:'yes',name:'Allow',kind:'allow_once'}]}});send({id:'old-form',method:'elicitation/create',params:{message:'Old authentication SECRET_AUTH',requestedSchema:{type:'object',properties:{answer:{type:'string'}},required:['answer']}}});send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'SECRET_THOUGHT'}}}});send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'tool_call',toolCallId:'old-tool',title:'SECRET_TITLE',status:'completed',rawInput:{secret:'SECRET_INPUT'},rawOutput:{secret:'SECRET_OUTPUT'},locations:[{path:'/private/native/SECRET_PATH'}]}}});send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'user_message_chunk',content:{type:'resource_link',uri:'file:///private/native/SECRET_URI',name:'SECRET_NAME'}}}});setTimeout(()=>send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'LATE_REPLAY'}}}}),40);`));
 const eventResponse=await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}});const before=await eventResponse.json();const turnCount=before.events.filter((event:any)=>event.type==='sessions.turnChanged').length;
 await f.command('sessions.recoverNative',{sessionId:session.id});await waitEntry(f,'ready');await new Promise(resolve=>setTimeout(resolve,100));
 const page=await history(f,session.id);expect(page.entries.some((entry:any)=>entry.role==='tool'&&entry.text==='Agent tool report: completed')).toBe(true);expect(page.entries.some((entry:any)=>entry.role==='user'&&entry.text==='[Native resource reference]')).toBe(true);expect(JSON.stringify(page)).not.toMatch(/SECRET_|LATE_REPLAY/);
 expect(await(await f.query('interactions.pending')).json()).toEqual({pending:[]});const timeline=await(await resource(f,'sessions.timeline',`sessionId=${session.id}`)).json();expect(timeline.turns).toHaveLength(1);expect(timeline.tools).toHaveLength(0);expect(JSON.stringify(timeline)).not.toMatch(/SECRET_|LATE_REPLAY/);
 const events=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();expect(events.events.filter((event:any)=>event.type==='sessions.turnChanged')).toHaveLength(turnCount);expect(JSON.stringify(events)).not.toMatch(/SECRET_|LATE_REPLAY/);
 const responses=(await readFile(wirePath,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(value=>['old-permission','old-form'].includes(value.id));expect(responses).toEqual(expect.arrayContaining([expect.objectContaining({id:'old-permission',result:{outcome:{outcome:'cancelled'}}}),expect.objectContaining({id:'old-form',result:{action:'cancel'}})]));
});
test('partial staged history stays invisible until the load RPC and its final ordered chunks complete',async()=>{
 const{f,session,nativePath}=await fixture();await f.command('sessions.recoverNative',{sessionId:session.id});const priorRun=await waitEntry(f,'ready');const prior=await history(f,session.id);await f.command('sessions.endRun',{runId:priorRun.execution.runId});await waitEntry(f,'stopped');
 const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');const entered=join(f.directory,'load-entered'),release=join(f.directory,'load-release');
 await writeFile(executable,source.replace("else if(request.method==='session/load'){",`else if(request.method==='session/load'){send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'first-staged',content:{type:'text',text:'Staged first'}}}});writeFileSync(${JSON.stringify(entered)},'yes');await new Promise(resolve=>{const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);resolve();}},10);});`));
 await writeFile(nativePath,JSON.stringify(Array.from({length:100},(_,n)=>({role:'agent',text:`Ordered ${n}`,messageId:`ordered-${n}`}))));await f.command('sessions.recoverNative',{sessionId:session.id});await waitUntil(() => readFile(entered).catch(() => undefined), entered => entered !== undefined);
 expect(await history(f,session.id)).toEqual(prior);await writeFile(release,'yes');const ready=await waitEntry(f,'ready');const first=await history(f,session.id);expect(first.generation).toBe(ready.execution.runId);expect(first.entries[0].text).toBe('Staged first');let after=first.next;const texts=first.entries.map((entry:any)=>entry.text);while(after!==null){const page=await(await resource(f,'sessions.nativeHistory',`sessionId=${session.id}&after=${after}&generation=${first.generation}`)).json();texts.push(...page.entries.map((entry:any)=>entry.text));after=page.next;}expect(texts).toEqual(['Staged first',...Array.from({length:100},(_,n)=>`Ordered ${n}`)]);
});
test('unknown old managed writers protect their Claim and cannot be bypassed by native load',async()=>{
 const{f,session,wirePath}=await fixture();const executable=join(f.directory,'controlled-agent.mjs');const exit=join(f.directory,'peer-self-exit');const source=await readFile(executable,'utf8');await writeFile(executable,source.replace('const nativePath=',`setInterval(()=>{if(existsSync(${JSON.stringify(exit)}))process.exit(0);},20);const nativePath=`));
 try{await f.command('sessions.recoverNative',{sessionId:session.id});const old=await waitEntry(f,'ready');await f.crashAndRestart();await waitEntry(f,'unknown');const before=await readFile(wirePath,'utf8');const response=await f.command('sessions.recoverNative',{sessionId:session.id});expect(response.status).toBe(409);expect(await response.json()).toMatchObject({error:{code:'WORKSPACE_WRITER_UNKNOWN'}});expect(await readFile(wirePath,'utf8')).toBe(before);await writeFile(exit,'exit');await waitUntil(async () => await (await f.command('sessions.recheckRun',{runId:old.execution.runId})).json(), diagnostic => diagnostic.result?.status==='verified-stopped');await waitEntry(f,'stopped');}finally{await writeFile(exit,'exit');}
});
test('a large visible native message is paged without lost codepoints or truncating the original content',async()=>{
 const{f,session,nativePath}=await fixture();const text='🧪 native history\n'.repeat(1200);await writeFile(nativePath,JSON.stringify([{role:'agent',text,messageId:'large-native'}]));await f.command('sessions.recoverNative',{sessionId:session.id});await waitEntry(f,'ready');const first=await history(f,session.id);let combined=first.entries.map((entry:any)=>entry.text).join(''),after=first.next;while(after!==null){const page=await(await resource(f,'sessions.nativeHistory',`sessionId=${session.id}&after=${after}&generation=${first.generation}`)).json();combined+=page.entries.map((entry:any)=>entry.text).join('');after=page.next;}expect(combined).toBe(text);expect(combined).not.toContain('\uFFFD');
});
test('a successful load response with unusable negotiated state cannot replace the previous native projection',async()=>{
 const{f,session,nativePath}=await fixture();await f.command('sessions.recoverNative',{sessionId:session.id});const ready=await waitEntry(f,'ready');const prior=await history(f,session.id);await f.command('sessions.endRun',{runId:ready.execution.runId});await waitEntry(f,'stopped');
 await writeFile(nativePath,JSON.stringify([{role:'agent',text:'Must not replace the saved generation',messageId:'changed'}]));const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');const invalid={configOptions:Array.from({length:40},(_,n)=>({id:`option-${n}`,name:'Option',type:'boolean',currentValue:false}))};await writeFile(executable,source.replace("else if(request.method==='session/load'){",`else if(request.method==='session/load'){result=${JSON.stringify(invalid)};`));await f.command('sessions.recoverNative',{sessionId:session.id});await waitEntry(f,'stopped');expect(await history(f,session.id)).toEqual(prior);
});
test('accepted Workbench unread identities change only for a new live completion, never for successful, failed or repeated native replay',async()=>{
 const{f,session,nativePath,wirePath}=await fixture();
 async function unread(count?:number){return count===undefined?await(await f.query('workbench.unread')).json():await waitUntil(async () => await (await f.query('workbench.unread')).json(), value => value.count===count);}
 async function reply(turnId:string){const response=await fetch(`${f.host.url}/api/snapshots/sessions.reply?turnId=${turnId}`,{headers:{Cookie:f.cookie,'X-Aork-Graph':f.bootstrap.pluginGraphHash}});expect(response.status).toBe(200);return(await response.json()).snapshot;}
 const before=await unread(1);const activityId=before.items[0].activityId;const originalReply=await reply(activityId);expect(originalReply.messages.map((message:any)=>message.text).join('')).toBe('Saved answer');
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const first=await waitEntry(f,'ready');const firstHistory=await history(f,session.id);expect(firstHistory.generation).toBe(first.execution.runId);expect(first.dispatchPaused).toBe(true);expect(await unread()).toEqual(before);expect(await reply(activityId)).toEqual(originalReply);
 await f.restart();expect(await unread()).toEqual(before);const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');await writeFile(executable,source.replace("else if(request.method==='session/load'){", "else if(request.method==='session/load'){send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'partial-native',content:{type:'text',text:'Partial replay creates no activity'}}}});send({id:request.id,error:{code:-32603,message:'controlled replay failure'}});continue;"));
 await f.command('sessions.recoverNative',{sessionId:session.id});await waitEntry(f,'stopped');expect(await history(f,session.id)).toEqual(firstHistory);expect(await unread()).toEqual(before);expect(await reply(activityId)).toEqual(originalReply);
 await writeFile(executable,source);const entries=JSON.parse(await readFile(nativePath,'utf8'));entries.push({role:'agent',text:'Native-only answer without live completion',messageId:'native-only'});await writeFile(nativePath,JSON.stringify(entries));await f.command('sessions.recoverNative',{sessionId:session.id});const recovered=await waitEntry(f,'ready');expect((await history(f,session.id)).entries.some((entry:any)=>entry.text==='Native-only answer without live completion')).toBe(true);expect(await unread()).toEqual(before);
 expect((await f.command('workbench.markRead',{sessionId:session.id,activityIds:[activityId]})).status).toBe(200);expect((await unread(0)).items).toEqual([]);
 const queued=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'Explicit live continuation after recovery'})).json()).result;expect(queued.state).toBe('queued');await f.command('sessions.endRun',{runId:recovered.execution.runId});await waitEntry(f,'stopped');await f.command('sessions.recoverNative',{sessionId:session.id});const next=await waitEntry(f,'ready');expect(next.session.id).toBe(session.id);expect(next.execution.runId).not.toBe(recovered.execution.runId);expect(next.dispatchPaused).toBe(true);expect((await unread()).count).toBe(0);
 const retained=await(await resource(f,'sessions.timeline',`sessionId=${session.id}`)).json();expect(retained.turns.find((turn:any)=>turn.id===queued.id)).toMatchObject({state:'queued',runId:recovered.execution.runId});expect(retained.turns.find((turn:any)=>turn.id===activityId).state).toBe('completed');expect(retained.tools).toHaveLength(0);expect(await reply(activityId)).toEqual(originalReply);
 expect((await f.command('sessions.continueQueue',{sessionId:session.id,runId:next.execution.runId})).status).toBe(409);expect((await unread()).count).toBe(0);expect((await f.command('sessions.continueQueue',{sessionId:session.id,runId:next.execution.runId,allowNewContext:true})).status).toBe(200);const live=await unread(1);expect(live.items.map((item:any)=>item.activityId)).toEqual([queued.id]);expect(live.items[0].sessionId).toBe(session.id);
 const prompts=(await readFile(wirePath,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(value=>value.method==='session/prompt');expect(prompts.map(value=>value.params.prompt[0].text)).toEqual(['Retain original input','Explicit live continuation after recovery']);
});
test('a -32000 load authenticates once and the retried load commits only its own round of replay',async()=>{
 const{f,session,initial,nativePath,wirePath}=await fixture();
 const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');
 // The first load replays one chunk, answers -32000 and only authenticate unlocks the full retry.
 await writeFile(executable,source
  .replace('for await(const line of createInterface({input:process.stdin})){','let signedIn=false;for await(const line of createInterface({input:process.stdin})){')
  .replace("agentInfo:{name:'persistent-peer',version:'1.2.3'}}","agentInfo:{name:'persistent-peer',version:'1.2.3'},authMethods:[{id:'agent-signin',name:'Sign in'}]}")
  .replace('else continue;',"else if(request.method==='authenticate'){signedIn=true;result={};}else continue;")
  .replace("else if(request.method==='session/load'){","else if(request.method==='session/load'){if(!signedIn){send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'round-one-only',content:{type:'text',text:'FIRST ROUND PARTIAL MUST NOT COMMIT'}}}});send({id:request.id,error:{code:-32000,message:'controlled sign-in required'}});continue;}"));
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const recovered=await waitEntry(f,'ready');
 const methods=await wireMethods(wirePath);
 expect(methods).toEqual(['initialize','session/load','authenticate','session/load']);
 expect(methods.filter(method=>method==='authenticate')).toHaveLength(1);expect(methods.filter(method=>method==='session/load')).toHaveLength(2);
 const page=await history(f,session.id);const saved=JSON.parse(await readFile(nativePath,'utf8')) as Array<{role:string;text:string;messageId:string}>;
 expect(page.entries.map((entry:any)=>({role:entry.role,text:entry.text,messageId:entry.messageId}))).toEqual(saved);
 expect(JSON.stringify(page)).not.toContain('FIRST ROUND PARTIAL');
 expect(page.generation).toBe(recovered.execution.runId);expect(recovered.execution.runId).not.toBe(initial.execution.runId);
});
test('a -32000 that persists after authentication stops the Run without a third load or a leaked adapter message',async()=>{
 const{f,session,wirePath}=await fixture();
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const first=await waitEntry(f,'ready');const prior=await history(f,session.id);
 expect((await f.command('sessions.endRun',{runId:first.execution.runId})).status).toBe(200);await waitEntry(f,'stopped');
 const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');
 // authenticate succeeds, yet every load keeps demanding sign-in: stop after the single retry.
 await writeFile(executable,source
  .replace('for await(const line of createInterface({input:process.stdin})){','let signedIn=false;for await(const line of createInterface({input:process.stdin})){')
  .replace("agentInfo:{name:'persistent-peer',version:'1.2.3'}}","agentInfo:{name:'persistent-peer',version:'1.2.3'},authMethods:[{id:'agent-signin',name:'Sign in'}]}")
  .replace('else continue;',"else if(request.method==='authenticate'){signedIn=true;result={};}else continue;")
  .replace("else if(request.method==='session/load'){","else if(request.method==='session/load'){send({method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'denied-round',content:{type:'text',text:'DENIED ROUND REPLAY STAYS UNCOMMITTED'}}}});send({id:request.id,error:{code:-32000,message:'PRIVATE-ADAPTER-SIGNIN-DETAIL'}});continue;"));
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const failed=await waitEntry(f,'stopped');
 expect(failed.execution.reason).toContain('native Session recovery failed');expect(failed.execution.reason).not.toContain('PRIVATE-ADAPTER-SIGNIN-DETAIL');
 expect(await history(f,session.id)).toEqual(prior);
 const methods=await wireMethods(wirePath);
 expect(methods).toEqual(['initialize','session/load','authenticate','session/load']);
 expect(methods.filter(method=>method==='authenticate')).toHaveLength(1);expect(methods.filter(method=>method==='session/load')).toHaveLength(2);
 expect(JSON.stringify(await(await f.query()).json())).not.toContain('PRIVATE-ADAPTER-SIGNIN-DETAIL');
 const events=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();expect(JSON.stringify(events)).not.toContain('PRIVATE-ADAPTER-SIGNIN-DETAIL');
});
test('a -32000 load with only a terminal sign-in is reported to the maintainer without being authenticated',async()=>{
 const{f,session,wirePath}=await fixture();
 const executable=join(f.directory,'controlled-agent.mjs');const source=await readFile(executable,'utf8');
 await writeFile(executable,source
  .replace("agentInfo:{name:'persistent-peer',version:'1.2.3'}}","agentInfo:{name:'persistent-peer',version:'1.2.3'},authMethods:[{id:'terminal-login',name:'Run sign-in',type:'terminal',args:['signin']}]}")
  .replace("else if(request.method==='session/load'){","else if(request.method==='session/load'){send({id:request.id,error:{code:-32000,message:'PRIVATE-TERMINAL-ONLY-DETAIL'}});continue;"));
 expect((await f.command('sessions.recoverNative',{sessionId:session.id})).status).toBe(200);const failed=await waitEntry(f,'stopped');
 expect(failed.execution.reason).toContain('Agent 需要登录后才能开始');expect(failed.execution.reason).not.toContain('PRIVATE-TERMINAL-ONLY-DETAIL');
 const methods=await wireMethods(wirePath);
 expect(methods).toEqual(['initialize','session/load']);
 expect(methods.filter(method=>method==='authenticate')).toHaveLength(0);expect(methods.filter(method=>method==='session/load')).toHaveLength(1);
 expect(JSON.stringify(await(await f.query()).json())).not.toContain('PRIVATE-TERMINAL-ONLY-DETAIL');
});
