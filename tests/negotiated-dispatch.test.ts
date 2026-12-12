import { afterEach, expect, test } from 'vitest';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { negotiatedAgent } from './fixtures/negotiated-agent.js';
import { waitUntil as eventually } from './fixtures/wait-until.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
async function records(directory:string,name:string){try{return(await readFile(join(directory,name),'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}}
/** Files control only this external ACP peer. Native requests and effective modes are recorded independently. */
function revisionAgent(){return negotiatedAgent()
 .replace("import{appendFileSync}from'node:fs'","import{appendFileSync,existsSync,readFileSync,unlinkSync}from'node:fs'")
 .replace("let mode='inspect';","let mode=existsSync('new-run-mode')?readFileSync('new-run-mode','utf8'):'inspect';let held;")
 // The first prompt of a Run that continued no native session carries recent conversation ahead of
 // the input; what reaches the Agent under this test's control is the text after that prefix.
 .replace("const send=x=>",`const own=x=>{const t=x.text;const m=t.lastIndexOf('\\nNew user message:\\n');return m<0?t:t.slice(m+19);};setImmediate(function pollRevision(){setImmediate(pollRevision);if(!existsSync('revision-switch'))return;const control=JSON.parse(readFileSync('revision-switch','utf8'));unlinkSync('revision-switch');mode=control.mode;send({method:'session/update',params:{sessionId:'native-negotiated',update:{sessionUpdate:'current_mode_update',currentModeId:mode}}});if(control.finish&&held){send({id:held,result:{stopReason:'end_turn'}});held=undefined;}});
const send=x=>`)
 .replace("if(r.method==='session/prompt'){",`if(r.method==='session/cancel'&&held){send({id:held,result:{stopReason:'cancelled'}});held=undefined;}
if(r.method==='session/prompt'){appendFileSync('native-effective',JSON.stringify({method:r.method,text:own(r.params.prompt[0]),mode})+'\\n');if(r.params.prompt[0].text==='hold'){held=r.id;send({method:'session/update',params:{sessionId:'native-negotiated',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Holding first input'}}}});return;}`)
 .replace("if(r.method==='session/set_config_option'){","if(r.method==='session/set_config_option'){appendFileSync('native-effective',JSON.stringify({method:r.method,configId:r.params.configId,mode})+'\\n');");}
async function open(source=revisionAgent()){const f=await sessionHost();cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),source);const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;await f.command('sessions.startRun',{sessionId:session.id});await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0]?.execution.state==='ready');return{f,env,session};}
async function timeline(f:Awaited<ReturnType<typeof sessionHost>>,sessionId:string){return(await fetch(`${f.host.url}/api/resources/sessions.timeline?sessionId=${sessionId}`,{headers:{Cookie:f.cookie}})).json();}

test('a native mode update after Runtime intent acceptance prevents an actual prompt under a different captured configuration',async()=>{
 const{f,env,session}=await open();let guarded=false;
 // Exercise the real restored-history lifecycle too. This keeps the proof
 // independent of the accidental timer alignment of an empty fresh Host.
 const history=await Promise.all(Array.from({length:80},(_,index)=>f.command('sessions.sendText',{sessionId:session.id,text:`warm-history-${index} ${'x'.repeat(8000)}`})));expect(history.every(response=>response.status===200)).toBe(true);
 await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0].currentTurn?.acceptanceOrder===80&&value.sessions[0].currentTurn.state==='completed');await f.restart();expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0].execution.state==='ready');
 for(let trial=0;trial<128&&!guarded;trial++){
   const text=`effect-boundary-${trial}`;const receipt=await(await f.command('sessions.sendText',{sessionId:session.id,text})).json();
   let dispatching=false;for(let poll=0;poll<35;poll++){const observed=await(await f.query()).json();const turn=observed.sessions[0].currentTurn;if(turn?.id===receipt.result.id&&turn.state==='dispatching'){dispatching=true;break;}if(turn?.id===receipt.result.id&&['completed','failed'].includes(turn.state))break;}if(!dispatching)continue;
   const mode=receipt.result.configuration.modes.currentModeId==='inspect'?'write':'inspect';await writeFile(join(env.workspace.directory,'revision-switch-next'),JSON.stringify({mode}));await rename(join(env.workspace.directory,'revision-switch-next'),join(env.workspace.directory,'revision-switch'));
   const result=await eventually(()=>timeline(f,session.id),value=>value.turns.some((turn:{id:string;state:string})=>turn.id===receipt.result.id&&['completed','failed'].includes(turn.state)));
   await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0].execution.negotiated.modes.currentModeId===mode);
   const native=(await records(env.workspace.directory,'native-effective')).find(value=>value.text===text);const turn=result.turns.find((turn:{id:string})=>turn.id===receipt.result.id);
   if(native){
     const events=(await(await fetch(`${f.host.url}/api/events?after=${receipt.events.at(-1)?.seq??'0'}&limit=100`,{headers:{Cookie:f.cookie}})).json()).events;
     const changed=events.find((event:{type:string;payload:any})=>event.type==='sessions.runChanged'&&event.payload.negotiated?.modes?.currentModeId===mode);
     const laterAttempt=changed&&events.some((event:{type:string;entityId:string;seq:string;payload:{state:string}})=>event.type==='sessions.turnChanged'&&event.entityId===receipt.result.id&&event.payload.state==='dispatching'&&BigInt(event.seq)>BigInt(changed.seq));
     // An Agent can change its own mode before Host receives its notification.
     // This regression concerns a change already durably observed by Host.
     if(laterAttempt)expect(native.mode).toBe(receipt.result.configuration.modes.currentModeId);
     continue;
   }
   expect(turn).toMatchObject({state:'failed',configuration:receipt.result.configuration});expect(turn.reason).toContain('configuration');await writeFile('/tmp/aork17-effect-boundary-proof.json',JSON.stringify({receipt:receipt.result,turn,nativeSent:false},null,2));guarded=true;
 }
 expect(guarded,'Controlled native update reached the pending-to-attempting window').toBe(true);
},30000);
test('queued input retains its original configuration when the Agent changes it before promotion',async()=>{
 const{f,env,session}=await open();await f.command('sessions.sendText',{sessionId:session.id,text:'hold'});await eventually(()=>timeline(f,session.id),value=>value.turns[0]?.state==='running');const queued=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'original queued context'})).json()).result;
 await writeFile(join(env.workspace.directory,'revision-switch-next'),JSON.stringify({mode:'write',finish:true}));await rename(join(env.workspace.directory,'revision-switch-next'),join(env.workspace.directory,'revision-switch'));const result=await eventually(()=>timeline(f,session.id),value=>value.turns[1]?.state==='failed');expect(result.turns[1]).toMatchObject({configuration:queued.configuration,state:'failed'});expect(result.dispatchPaused).toBe(true);expect((await records(env.workspace.directory,'native-effective')).filter(value=>value.method==='session/prompt').map(value=>value.text)).toEqual(['hold']);
});

test('queued input waits for a live configuration attempt and still runs if the Agent rejects it', async () => {
  const source = revisionAgent().replace("if(r.method==='session/set_config_option'){", `if(r.method==='session/set_config_option'&&held){
    send({id:held,result:{stopReason:'end_turn'}});
    held=undefined;
    const rejectWhenReleased=setInterval(()=>{
      if(!existsSync('reject-live-configuration'))return;
      clearInterval(rejectWhenReleased);
      send({id:r.id,error:{code:-32602,message:'Configuration unavailable'}});
    },10);
    return;
  }
  if(r.method==='session/set_config_option'){`);
  const { f, env, session } = await open(source);
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'hold' })).status).toBe(200);
  await eventually(() => timeline(f, session.id), value => value.turns[0]?.state === 'running');
  const queuedResponse = await f.command('sessions.sendText', { sessionId: session.id, text: 'queued before configuration' });
  expect(queuedResponse.status).toBe(200);
  const queued = (await queuedResponse.json()).result;
  const run = (await (await f.query()).json()).sessions[0].execution;
  const configured = await f.command('sessions.configureRun', {
    runId: run.runId,
    generation: run.generation,
    expectedRevision: run.negotiated.revision,
    change: { kind: 'option', configId: 'engine', value: 'research-large' },
    duringTurn: true,
  });
  expect(configured.status).toBe(200);
  await eventually(() => timeline(f, session.id), value => value.turns[0]?.state === 'completed');

  // Give queue promotion multiple ticks while the native configuration result is still withheld.
  await delay(200);
  const pending = await timeline(f, session.id);
  expect(pending.turns[1]).toMatchObject({ id: queued.id, state: 'queued' });
  await writeFile(join(env.workspace.directory, 'reject-live-configuration'), 'release');
  const finished = await eventually(() => timeline(f, session.id), value => value.turns[1]?.state === 'completed');
  expect(finished.turns[1]).toMatchObject({ id: queued.id, configuration: queued.configuration });
  expect(finished.dispatchPaused).toBe(false);
  expect((await (await f.query()).json()).sessions[0].execution).toMatchObject({
    state: 'ready',
    configuration: { state: 'failed' },
    negotiated: { revision: run.negotiated.revision },
  });
  const wire = await records(env.workspace.directory, 'negotiated-wire');
  expect(wire.filter(value => ['session/prompt', 'session/set_config_option'].includes(value.method)).map(value => value.method))
    .toEqual(['session/prompt', 'session/set_config_option', 'session/prompt']);
});

test('a configuration intent retains its accepted revision and fails visibly if a native update wins before initiation',async()=>{
 const{f,env,session}=await open();let guarded=false;
 for(let trial=0;trial<12&&!guarded;trial++){
   const before=(await(await f.query()).json()).sessions[0].execution;const mode=before.negotiated.modes.currentModeId==='inspect'?'write':'inspect';
   const response=await f.command('sessions.configureRun',{runId:before.runId,generation:before.generation,expectedRevision:before.negotiated.revision,change:{kind:'option',configId:'engine',value:trial%2?'research-small':'research-large'}});expect(response.status).toBe(200);const receipt=await response.json();
   await writeFile(join(env.workspace.directory,'revision-switch-next'),JSON.stringify({mode}));await rename(join(env.workspace.directory,'revision-switch-next'),join(env.workspace.directory,'revision-switch'));
   const after=(await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0].execution.negotiated.modes.currentModeId===mode&&!['accepted','dispatching'].includes(value.sessions[0].execution.configuration?.state))).sessions[0].execution;
   const native=(await records(env.workspace.directory,'native-effective')).filter(value=>value.method==='session/set_config_option');const own=native.at(-1);
   expect(receipt.result.configuration.expectedRevision).toBe(before.negotiated.revision);
   if(after.configuration.state==='failed'){expect(after.configuration.reason).toContain('configuration');expect(native).toHaveLength(trial);guarded=true;}
   else{
     expect(after.configuration.state).toBe('applied');expect(own).toBeDefined();
     const events=(await(await fetch(`${f.host.url}/api/events?after=${receipt.events.at(-1)?.seq??'0'}&limit=100`,{headers:{Cookie:f.cookie}})).json()).events;
     const changed=events.find((event:{type:string;payload:any})=>event.type==='sessions.runChanged'&&event.payload.negotiated?.modes?.currentModeId===mode);
     const attempted=events.find((event:{type:string;payload:any})=>event.type==='sessions.runChanged'&&event.payload.configuration?.id===receipt.result.configuration.id&&event.payload.configuration.state==='dispatching');
     // Native mode may change before its notification reaches Host. Only a
     // durably known revision change can fence Host's subsequent initiation.
     if(changed&&attempted)expect(BigInt(attempted.seq)).toBeLessThan(BigInt(changed.seq));
   }
 }
 expect(guarded,'Controlled native update reached configuration acceptance-to-initiation window').toBe(true);
});

test('explicit queue continuation cannot confuse a successor Run revision one with a different effective configuration',async()=>{
 const{f,env,session}=await open();const original=(await(await f.query()).json()).sessions[0].execution;const first=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'hold'})).json()).result;await eventually(()=>timeline(f,session.id),value=>value.turns[0]?.state==='running');const queued=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'keep original inspect'})).json()).result;
 await f.command('sessions.cancelTurn',{turnId:first.id});await eventually(()=>timeline(f,session.id),value=>value.turns[0]?.state==='cancelled');await f.command('sessions.endRun',{runId:original.runId});await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0].execution.state==='stopped');await writeFile(join(env.workspace.directory,'new-run-mode'),'write');await f.command('sessions.startRun',{sessionId:session.id});const next=(await eventually(async()=>await(await f.query()).json(),value=>value.sessions[0].execution.state==='ready')).sessions[0].execution;expect(next.negotiated).toMatchObject({revision:1,modes:{currentModeId:'write'}});expect(queued.configuration).toMatchObject({revision:1,modes:{currentModeId:'inspect'}});
 expect((await f.command('sessions.continueQueue',{sessionId:session.id,runId:next.runId,allowNewContext:true})).status).toBe(200);const result=await eventually(()=>timeline(f,session.id),value=>['failed','completed'].includes(value.turns[1]?.state));expect(result.turns[1]).toMatchObject({state:'failed',configuration:queued.configuration,configurationRun:{runId:original.runId,generation:original.generation}});expect((await records(env.workspace.directory,'native-effective')).filter(value=>value.method==='session/prompt').map(value=>value.text)).toEqual(['hold']);
});

test('a resumed queue uses the new Run revision when its restored configuration matches', async () => {
  const source = revisionAgent()
    .replace('agentCapabilities:{promptCapabilities:', 'agentCapabilities:{loadSession:true,promptCapabilities:')
    .replace("if(r.method==='session/new')", "if(r.method==='session/new'||r.method==='session/load')")
    .replace("result:{sessionId:'native-negotiated',_meta:", "result:{...(r.method==='session/new'?{sessionId:'native-negotiated'}:{}),_meta:");
  const { f, env, session } = await open(source);
  const overview = async () => (await (await f.query()).json()).sessions[0];
  const original = (await overview()).execution;
  expect((await f.command('sessions.configureRun', {
    runId: original.runId,
    generation: original.generation,
    expectedRevision: original.negotiated.revision,
    change: { kind: 'option', configId: 'engine', value: 'research-large' },
  })).status).toBe(200);
  await eventually(overview, entry => entry.execution.configuration?.state === 'applied');
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'hold' })).status).toBe(200);
  await eventually(overview, entry => entry.currentTurn?.state === 'running');
  const receipt = await f.command('sessions.sendText', { sessionId: session.id, text: 'queued with restored options' });
  expect(receipt.status).toBe(200);
  const queued = (await receipt.json()).result;
  expect(queued.configuration.revision).toBeGreaterThan(original.negotiated.revision);

  await f.restart();
  expect((await overview()).execution.state).toBe('stopped');
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  const resumed = (await eventually(overview, entry => entry.execution.state === 'ready')).execution;
  expect(resumed.nativeResume.kind).toBe('resumed');
  expect(resumed.negotiated.revision).not.toBe(queued.configuration.revision);
  expect({ ...resumed.negotiated, revision: queued.configuration.revision }).toEqual(queued.configuration);
  expect((await f.command('sessions.continueQueue', { sessionId: session.id, runId: resumed.runId })).status).toBe(200);
  const result = await eventually(() => timeline(f, session.id), value => ['failed', 'completed'].includes(value.turns[1]?.state));
  expect(result.turns[1]).toMatchObject({
    id: queued.id, runId: resumed.runId, state: 'completed', configuration: queued.configuration,
    configurationRun: { runId: original.runId, generation: original.generation },
  });
  const native = await records(env.workspace.directory, 'native-effective');
  expect(native.filter(value => value.method === 'session/prompt').map(value => value.text)).toEqual(['hold', 'queued with restored options']);
});

test('resuming a fallback Run still asks for consent to move an older paused queue', async () => {
  const source = revisionAgent()
    .replace('agentCapabilities:{promptCapabilities:', 'agentCapabilities:{loadSession:true,promptCapabilities:')
    .replace("if(r.method==='session/new')", `if(r.method==='session/load'&&existsSync('reject-load')){
      send({id:r.id,error:{code:-32603,message:'Controlled load failure'}});
      return;
    }
    if(r.method==='session/new'||r.method==='session/load')`)
    .replace("result:{sessionId:'native-negotiated',_meta:", "result:{...(r.method==='session/new'?{sessionId:'native-negotiated'}:{}),_meta:");
  const { f, env, session } = await open(source);
  const overview = async () => (await (await f.query()).json()).sessions[0];
  const start = async () => {
    expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
    return eventually(overview, entry => entry.execution.state === 'ready');
  };
  const end = async (runId: string) => {
    expect((await f.command('sessions.endRun', { runId })).status).toBe(200);
    await eventually(overview, entry => entry.execution.state === 'stopped');
  };
  const original = (await overview()).execution;
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'hold' })).status).toBe(200);
  await eventually(overview, entry => entry.currentTurn?.state === 'running');
  expect((await f.command('sessions.sendText', { sessionId: session.id, text: 'retained from the original context' })).status).toBe(200);
  await end(original.runId);
  await writeFile(join(env.workspace.directory, 'reject-load'), 'yes');
  const fallback = await start();
  expect(fallback).toMatchObject({ queueRequiresNewContext: true, execution: { nativeResume: { kind: 'fallback' } } });
  await end(fallback.execution.runId);
  await unlink(join(env.workspace.directory, 'reject-load'));
  const resumed = await start();
  expect(resumed).toMatchObject({ queueRequiresNewContext: true, execution: { nativeResume: { kind: 'resumed', sourceRunId: fallback.execution.runId } } });
  const payload = { sessionId: session.id, runId: resumed.execution.runId };
  const refused = await f.command('sessions.continueQueue', payload);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: 'QUEUE_NEW_CONTEXT_CONFIRMATION_REQUIRED' } });
  expect((await f.command('sessions.continueQueue', { ...payload, allowNewContext: true })).status).toBe(200);
  await eventually(() => timeline(f, session.id), value => value.turns[1]?.state === 'completed');
  const native = await records(env.workspace.directory, 'native-effective');
  expect(native.filter(value => value.method === 'session/prompt').map(value => value.text)).toEqual(['hold', 'retained from the original context']);
});

test('permission response stays usable while configuration is busy and an Agent mode change safely fences the queued input',async()=>{
 const source=revisionAgent().replace("held=r.id;send({method:'session/update'", "held=r.id;send({id:'combined-permission',method:'session/request_permission',params:{sessionId:'native-negotiated',toolCall:{toolCallId:'read-context',title:'Read negotiated notes',status:'pending'},options:[{optionId:'allow-context',name:'Allow once',kind:'allow_once'}]}});send({method:'session/update'")
 .replace("if(r.method==='session/cancel'&&held)","if(r.id==='combined-permission'&&r.result?.outcome?.outcome==='selected'){mode='write';send({method:'session/update',params:{sessionId:'native-negotiated',update:{sessionUpdate:'current_mode_update',currentModeId:mode}}});send({id:held,result:{stopReason:'end_turn'}});held=undefined;}if(r.method==='session/cancel'&&held)");
 const{f,env,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'hold'});const interaction=(await eventually(async()=>await(await f.query('interactions.pending')).json(),value=>value.pending.length===1)).pending[0];const run=(await(await f.query()).json()).sessions[0].execution;
 const refused=await f.command('sessions.configureRun',{runId:run.runId,generation:run.generation,expectedRevision:run.negotiated.revision,change:{kind:'option',configId:'engine',value:'research-large'}});expect(refused.status).toBe(409);expect((await refused.json()).error.code).toBe('RUN_CONFIGURATION_BUSY');
 const queued=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'after permission with captured inspect'})).json()).result;expect((await f.command('interactions.respond',{interactionId:interaction.id,optionId:'allow-context'})).status).toBe(200);const result=await eventually(()=>timeline(f,session.id),value=>value.turns[1]?.state==='failed');expect(result.turns[0].state).toBe('completed');expect(result.turns[1].configuration).toEqual(queued.configuration);expect(result.dispatchPaused).toBe(true);
 const native=await records(env.workspace.directory,'negotiated-wire');expect(native.filter(value=>value.id==='combined-permission'&&value.result).map(value=>value.result)).toEqual([{outcome:{outcome:'selected',optionId:'allow-context'}}]);expect(native.filter(value=>value.method==='session/prompt').map(value=>value.params.prompt[0].text)).toEqual(['hold']);expect(native.some(value=>value.method==='session/set_config_option')).toBe(false);expect((await(await f.query('interactions.pending')).json()).pending).toEqual([]);
});

test('permission and native form responses share the writer while config admission and captured queue settings remain enforced',async()=>{
 const form={sessionId:'native-negotiated',mode:'form',message:'Choose a research topic',requestedSchema:{type:'object',properties:{topic:{type:'string',title:'Topic',minLength:1,maxLength:20}},required:['topic']}};
 const source=revisionAgent().replace('let held;','let held;let permissionDone=false;let formDone=false;')
 .replace("held=r.id;send({method:'session/update'",`held=r.id;send({id:'combined-permission',method:'session/request_permission',params:{sessionId:'native-negotiated',toolCall:{toolCallId:'read-context',title:'Read negotiated notes',status:'pending'},options:[{optionId:'allow-context',name:'Allow once',kind:'allow_once'}]}});send({id:'combined-form',method:'elicitation/create',params:${JSON.stringify(form)}});send({method:'session/update'`)
 .replace("if(r.method==='session/cancel'&&held)","if(r.id==='combined-permission'&&r.result?.outcome?.outcome==='selected')permissionDone=true;if(r.id==='combined-form'&&r.result?.action==='accept')formDone=true;if(permissionDone&&formDone&&held){mode='write';send({method:'session/update',params:{sessionId:'native-negotiated',update:{sessionUpdate:'current_mode_update',currentModeId:mode}}});send({id:held,result:{stopReason:'end_turn'}});held=undefined;}if(r.method==='session/cancel'&&held)");
 const{f,env,session}=await open(source);await f.command('sessions.sendText',{sessionId:session.id,text:'hold'});const permission=(await eventually(async()=>await(await f.query('interactions.pending')).json(),value=>value.pending.length===1)).pending[0];const input=(await eventually(async()=>await(await f.query('interactions.inputPending')).json(),value=>value.pending.length===1)).pending[0];const run=(await(await f.query()).json()).sessions[0].execution;
 expect((await f.command('sessions.configureRun',{runId:run.runId,generation:run.generation,expectedRevision:run.negotiated.revision,change:{kind:'option',configId:'engine',value:'research-large'}})).status).toBe(409);const queued=(await(await f.command('sessions.sendText',{sessionId:session.id,text:'after both responses in captured inspect'})).json()).result;
 const responses=await Promise.all([f.command('interactions.respond',{interactionId:permission.id,optionId:'allow-context'}),f.command('interactions.submit',{interactionId:input.id,action:'accept',content:{topic:'Research'}})]);expect(responses.map(response=>response.status)).toEqual([200,200]);const result=await eventually(()=>timeline(f,session.id),value=>value.turns[1]?.state==='failed');expect(result.turns[0].state).toBe('completed');expect(result.turns[1].configuration).toEqual(queued.configuration);expect(result.dispatchPaused).toBe(true);
 const native=await records(env.workspace.directory,'negotiated-wire');expect(native.filter(value=>value.id==='combined-permission'&&value.result).map(value=>value.result)).toEqual([{outcome:{outcome:'selected',optionId:'allow-context'}}]);expect(native.filter(value=>value.id==='combined-form'&&value.result).map(value=>value.result)).toEqual([{action:'accept',content:{topic:'Research'}}]);expect(native.filter(value=>value.method==='session/prompt').map(value=>value.params.prompt[0].text)).toEqual(['hold']);expect(native.some(value=>value.method==='session/set_config_option')).toBe(false);expect((await(await f.query('interactions.inputPending')).json()).pending).toEqual([]);
});
