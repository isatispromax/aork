import { afterEach, expect, test } from 'vitest';
import { writeFile, readFile, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionEnvironment, sessionHost } from './fixtures/session-host.js';
import { agentRequests, controlledAgent } from './fixtures/acp-agent.js';
import { waitUntil } from './fixtures/wait-until.js';
import { HOST_LAUNCH_ENVIRONMENT_NAMES, PROVIDER_LAUNCH_ENVIRONMENT_NAMES } from '@aork/contracts/agent';
import type { SessionEntry } from '@aork/contracts/session';
/** The managed child gets the fixed host environment (the server account's PATH, home, proxies
 * and locale) and no Provider names: nothing else of the Host environment reaches it. */
const launchEnvironmentNames: readonly string[] = [...HOST_LAUNCH_ENVIRONMENT_NAMES, ...PROVIDER_LAUNCH_ENVIRONMENT_NAMES, '__CF_USER_TEXT_ENCODING'];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function ready(f: Awaited<ReturnType<typeof sessionHost>>, state: string, sessionId?:string) {
  const value = await waitUntil(async () => await (await f.query()).json(), value => value.sessions?.find((entry:{session:{id:string}})=>!sessionId||entry.session.id===sessionId)?.execution?.state===state);
  return value.sessions.find((entry:{session:{id:string}})=>!sessionId||entry.session.id===sessionId);
}
const agent = `import { writeFileSync, appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
if (process.argv[2] === '--version') { console.log('1.2.3'); process.exit(0); }
const lines = createInterface({ input: process.stdin });
for await (const line of lines) { const request = JSON.parse(line); appendFileSync('agent-requests',request.method+'\\n'); let result;
if (request.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: 'controlled-acp', version: '1.2.3' }, authMethods: [] };
else if (request.method === 'session/new') { writeFileSync('agent-evidence.json', JSON.stringify({cwd:process.cwd(),environment:Object.keys(process.env).sort(),method:request.method})); result = { sessionId: 'native-controlled' }; }
else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: {code:-32601,message:'unsupported'} })+'\\n'); continue; }
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result })+'\\n'); }
`;
test('accepted Run reaches ACP ready, retains Workspace ownership and ends before another file writer enters', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);
  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  const id = crypto.randomUUID();
  const starts=await Promise.all([f.command('sessions.startRun',{sessionId:session.id},id),f.command('sessions.startRun',{sessionId:session.id},id)]);
  expect(starts.map(response=>response.status)).toEqual([200,200]);const started=starts[0]!;
  const receipt = await started.json(); expect(receipt.result.state).toBe('starting');
  expect(await (await f.command('sessions.startRun', { sessionId: session.id }, id)).json()).toEqual(receipt);
  expect(await starts[1]!.json()).toEqual(receipt);
  const conflict=await f.command('sessions.startRun',{sessionId:crypto.randomUUID()},id);expect(conflict.status).toBe(409);expect(await conflict.json()).toMatchObject({error:{code:'COMMAND_ID_CONFLICT'}});
  const entry = await ready(f, 'ready');
  expect(JSON.parse(await readFile(join(env.workspace.directory,'agent-evidence.json'),'utf8'))).toMatchObject({cwd:env.workspace.directory,method:'session/new'});
  const launched=JSON.parse(await readFile(join(env.workspace.directory,'agent-evidence.json'),'utf8')).environment as string[];
  expect(launched).toEqual(expect.arrayContaining(process.platform==='darwin'?['LANG','PATH','__CF_USER_TEXT_ENCODING']:['LANG','PATH']));expect(launched.every(name=>launchEnvironmentNames.includes(name))).toBe(true);
  expect(entry.execution.runtime).toMatchObject({nodeVersion:'24.22.3',acpSdkVersion:'2.7.0',platform:process.platform});expect(entry.execution.processIdentity.pid).toBeGreaterThan(0);expect(entry.execution.processIdentity.group).toBe(entry.execution.processIdentity.pid);
  expect(entry.execution).toMatchObject({ runId: receipt.result.runId, nativeBound: true, protocolVersion: 1, agentVersion: '1.2.3', loadSession: false, directory: env.workspace.directory });expect(entry.execution).not.toHaveProperty('nativeSessionId');expect(entry.execution).not.toHaveProperty('stateReference');
  const write = () => fetch(`${f.host.url}/api/resources/workspace.text?workspaceId=${env.workspace.id}&path=output.txt`, {method:'POST',headers:{'Content-Type':'application/octet-stream',Cookie:f.cookie,Origin:f.host.url,'X-Aork-CSRF':f.bootstrap.access.csrfToken!,'X-Aork-Graph':f.bootstrap.pluginGraphHash},body:'accepted'});
  expect((await write()).status).toBe(409);
  expect((await f.command('sessions.endRun', { runId: receipt.result.runId })).status).toBe(200);
  await ready(f, 'stopped');
  const written=await write();expect(await written.json()).not.toHaveProperty('error');expect(written.status).toBe(200);
  await writeFile(join(f.directory,'controlled-agent.mjs'),agent.replace("agentInfo: { name: 'controlled-acp', version: '1.2.3' }, ",''));expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);const noReportedVersion=await ready(f,'ready');expect(noReportedVersion.execution.detectedVersion).toBe('1.2.3');expect(noReportedVersion.execution).not.toHaveProperty('agentVersion');expect(noReportedVersion.execution).not.toHaveProperty('agentName');expect((await f.command('sessions.endRun',{runId:noReportedVersion.execution.runId})).status).toBe(200);await ready(f,'stopped');
});

test('ready Run is stopped on Host close, durable facts project once after restart and no new Agent is dispatched', async()=>{
  const f=await sessionHost();cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
  expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);await ready(f,'ready');
  await f.restart();await ready(f,'stopped');
  const events=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();
  expect(events.events.filter((event:{type:string;payload:{state?:string}})=>event.type==='sessions.runChanged').map((event:{payload:{state:string}})=>event.payload.state)).toEqual(['starting','ready','stopped']);
  await f.restart();await ready(f,'stopped');
  const again=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).json();expect(again.events).toEqual(events.events);
});

test('Agent program maintenance excludes live runs and new starts of the same Agent', async () => {
  const f = await sessionHost(false, async ({ directory: fixtureDirectory, distributionDir, profile }) => {
    const directory = join(distributionDir, 'plugins/controlled-applications/0.1.0');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'aork.plugin.json'), JSON.stringify({
      manifestVersion: 1, id: 'controlled-applications', version: '0.1.0', sdkRange: '^0.1.0',
      server: 'server.js', requires: ['aork.agent.providers@1'], provides: ['aork.agent.apps@1'], ui: { providers: [] },
    }));
    await writeFile(join(directory, 'server.js'), `export function activate(context) {
      let finish;
      let finishAliasProbe;
      const path = ${JSON.stringify(join(fixtureDirectory, 'controlled-agent.mjs'))};
      const current = [{ id: 'session.test', installedVersion: '1.2.3', installations: [], canUpgrade: true }];
      const unregister = context.service('aork.agent.providers@1').register({
        id: 'alternate-agent', label: 'Alias Agent', version: '1.0.0', authentication: ['none'], parameters: [],
        launch: { executable: process.execPath, arguments: [path], protocol: 'acp-stdio' },
        parseParameters() { return {}; },
        async detect({ signal }) {
          await new Promise(resolve => {
            signal.addEventListener('abort', resolve, { once: true });
            finishAliasProbe = resolve;
          });
          finishAliasProbe = undefined;
          return { status: 'available', version: '1.2.3' };
        },
      });
      context.effect(() => unregister);
      context.provide('aork.agent.apps@1', {
        async list() { return current; },
        async execute(input, _signal, guard) {
          return guard(path, async () => {
            await new Promise(resolve => {
              const timeout = setTimeout(resolve, 3000);
              finish = () => { clearTimeout(timeout); resolve(); };
            });
            finish = undefined;
            return { ...current[0], installedVersion: input.targetVersion };
          });
        },
      });
      context.query('test.programMaintenance', { access: 'authenticated', execute: () => ({ pending: Boolean(finish), aliasProbing: Boolean(finishAliasProbe) }) });
      context.command('test.finishProgramMaintenance', { access: 'authenticated', execute() { finish?.(); return {}; } });
      context.command('test.finishAliasProbe', { access: 'authenticated', execute() { finishAliasProbe?.(); return {}; } });
    }`);
    profile.plugins.push({ id: 'controlled-applications', version: '0.1.0', enabled: true });
    profile.plugins.find(plugin => plugin.id === 'agent-applications')!.enabled = true;
  });
  cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), agent);

  expect((await fetch(`${f.host.url}/api/queries/agentApplications.overview`)).status).toBe(401);
  const first = await f.query('agentApplications.overview');
  expect(await first.json()).toMatchObject({ checkedAt: null, applications: [{ id: 'session.test' }] });
  const checked = await f.command('agentApplications.check', {});
  expect(checked.status).toBe(200);
  expect(Date.parse((await checked.json()).checkedAt)).toBeGreaterThan(0);

  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  const start = () => f.command('sessions.startRun', { sessionId: session.id });
  const current = (await (await start()).json()).result;
  await ready(f, 'ready');
  const action = { id: 'session.test', action: 'upgrade', targetVersion: '1.3.0', installationId: 'a'.repeat(64) };
  expect((await f.command('agentApplications.apply', { ...action, command: 'unauthorized' })).status).toBe(400);
  const blocked = await f.command('agentApplications.apply', action);
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ error: { code: 'AGENT_PROGRAM_IN_USE' } });
  const alias = await f.command('agentApplications.apply', { ...action, id: 'alternate-agent' });
  expect(alias.status).toBe(409);
  expect(await alias.json()).toMatchObject({ error: { code: 'AGENT_PROGRAM_IN_USE' } });
  expect((await f.command('sessions.endRun', { runId: current.runId })).status).toBe(200);
  await ready(f, 'stopped');

  const maintenance = f.command('agentApplications.apply', action);
  await waitUntil(async () => await (await f.query('test.programMaintenance')).json(), state => state.pending);
  const blockedStart = await start();
  expect(blockedStart.status).toBe(409);
  expect(await blockedStart.json()).toMatchObject({ error: { code: 'AGENT_PROGRAM_MAINTENANCE' } });

  const aliasProfile = (await (await f.command('agents.createProfile', {
    name: 'Alias', providerId: 'alternate-agent', authentication: 'none', versionRequirement: '*',
  })).json()).result;
  const aliasSession = (await (await f.command('sessions.create', { ...env.input, profileId: aliasProfile.id })).json()).result;
  const aliasStart = f.command('sessions.startRun', { sessionId: aliasSession.id });
  await waitUntil(async () => await (await f.query('test.programMaintenance')).json(), state => state.aliasProbing);
  await f.command('test.finishProgramMaintenance', {});
  expect(await (await maintenance).json()).toMatchObject({ installedVersion: '1.3.0' });
  await f.command('test.finishAliasProbe', {});
  const blockedAlias = await aliasStart;
  expect(blockedAlias.status).toBe(409);
  expect(await blockedAlias.json()).toMatchObject({ error: { code: 'AGENT_PROGRAM_MAINTENANCE' } });
  expect((await start()).status).toBe(200);
});

test('Host close aborts a hanging initialize and confirms process stop before releasing its Workspace after restart',async()=>{
  const f=await sessionHost();cleanup.push(()=>f.close());
  await writeFile(join(f.directory,'controlled-agent.mjs'),agent.replace("if (request.method === 'initialize') result", "if (request.method === 'initialize') {writeFileSync('initialize-attempted','yes');await new Promise(()=>{});} if (request.method === 'initialize') result"));
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
  expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);
  await waitUntil(() => readFile(join(env.workspace.directory,'initialize-attempted')).catch(() => undefined), marker => marker !== undefined);
  expect(await readFile(join(env.workspace.directory,'initialize-attempted'),'utf8')).toBe('yes');
  await f.restart();await ready(f,'stopped');
});

test('incompatible ACP protocol is rejected before native Session creation and its confirmed process stop releases the Claim',async()=>{
  const f=await sessionHost();cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent.replace('protocolVersion: 1','protocolVersion: 999'));
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
  expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);await ready(f,'stopped');
  await expect(readFile(join(env.workspace.directory,'agent-evidence.json'))).rejects.toHaveProperty('code','ENOENT');
});

test('distinct Sessions in one Workspace process prompts concurrently and stop independently', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  const gatedAgent = controlledAgent()
    .replace('import { appendFileSync }', 'import { appendFileSync, existsSync }')
    .replace("if (request.method === 'session/prompt') {", `if (request.method === 'session/prompt') {
      appendFileSync('prompt-inputs', request.params.prompt[0].text + '\\n');
      while (!existsSync('release-prompts')) await new Promise(resolve => setTimeout(resolve, 20));`);
  await writeFile(join(f.directory, 'controlled-agent.mjs'), gatedAgent);
  const env = await sessionEnvironment(f);
  const first = (await (await f.command('sessions.create', env.input)).json()).result;
  const second = (await (await f.command('sessions.create', { ...env.input, name: 'Concurrent' })).json()).result;
  const starts = await Promise.all([first, second].map(session => f.command('sessions.startRun', { sessionId: session.id })));
  expect(starts.map(response => response.status)).toEqual([200, 200]);
  const [firstReady, secondReady] = await Promise.all([ready(f, 'ready', first.id), ready(f, 'ready', second.id)]);
  expect(firstReady.execution.processIdentity.pid).not.toBe(secondReady.execution.processIdentity.pid);

  const duplicate = await f.command('sessions.startRun', { sessionId: second.id });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toMatchObject({ error: { code: 'SESSION_RUN_ACTIVE' } });

  const firstPrompt = 'first session prompt';
  const secondPrompt = 'second session prompt';
  const submissions = await Promise.all([
    f.command('sessions.sendText', { sessionId: first.id, text: firstPrompt }),
    f.command('sessions.sendText', { sessionId: second.id, text: secondPrompt }),
  ]);
  expect(submissions.map(response => response.status)).toEqual([200, 200]);
  const [firstTurn, secondTurn] = await Promise.all(submissions.map(async response => (await response.json()).result));
  const inputs = () => readFile(join(env.workspace.directory, 'prompt-inputs'), 'utf8').catch(() => '');
  await waitUntil(inputs, value => value.includes(firstPrompt) && value.includes(secondPrompt));
  await writeFile(join(env.workspace.directory, 'release-prompts'), 'go');

  const completed = (sessionId: string, turnId: string) => waitUntil(async () => {
    const { sessions }: { sessions: SessionEntry[] } = await (await f.query()).json();
    return sessions.find(entry => entry.session.id === sessionId)?.currentTurn;
  }, turn => turn?.id === turnId && turn.state === 'completed');
  await Promise.all([completed(first.id, firstTurn.id), completed(second.id, secondTurn.id)]);
  expect((await f.command('sessions.endRun', { runId: firstReady.execution.runId })).status).toBe(200);
  await ready(f, 'stopped', first.id);
  await ready(f, 'ready', second.id);

  const upload = () => fetch(`${f.host.url}/api/resources/workspace.file?workspaceId=${env.workspace.id}&path=upload.txt`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: f.cookie, Origin: f.host.url,
      'X-Aork-CSRF': f.bootstrap.access.csrfToken!, 'X-Aork-Graph': f.bootstrap.pluginGraphHash }, body: 'upload',
  });
  expect((await upload()).status).toBe(409);
  expect((await f.command('workspace.delete', { id: env.workspace.id })).status).toBe(409);
  const next = 'second session after first stopped';
  const nextSubmission = await f.command('sessions.sendText', { sessionId: second.id, text: next });
  expect(nextSubmission.status).toBe(200);
  await completed(second.id, (await nextSubmission.json()).result.id);
  expect(await inputs()).toContain(next);
  expect((await f.command('sessions.endRun', { runId: secondReady.execution.runId })).status).toBe(200);
  await ready(f, 'stopped', second.id);
  expect((await upload()).status).toBe(200);
});

test('physical aliases, ancestors and descendants can run Sessions concurrently', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent());
  const env = await sessionEnvironment(f);
  const rootSession = (await (await f.command('sessions.create', env.input)).json()).result;
  expect((await f.command('sessions.startRun', { sessionId: rootSession.id })).status).toBe(200);
  await ready(f, 'ready', rootSession.id);

  const alias = join(f.directory, 'root-alias');
  const nested = join(env.workspace.directory, 'nested');
  await symlink(env.workspace.directory, alias);
  await mkdir(nested);
  for (const directory of [alias, nested, f.directory]) {
    const workspace = (await (await f.command('workspace.create', { workspace: { directory } })).json()).result;
    if (directory === alias) expect(workspace.id).toBe(env.workspace.id);
    const session = (await (await f.command('sessions.create', { ...env.input, workspaceId: workspace.id })).json()).result;
    expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
    expect((await ready(f, 'ready', session.id)).execution.directory).toBe(workspace.directory);
  }
});

test('used Provider and lifecycle owners cannot change during a Run, pure UI composition preserves it and idle reactivation still works',async()=>{
  const f=await sessionHost();cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
  // Different manifest profile selection forces genuine idle server reactivation.
  expect((await f.command('plugins.configure',{pluginId:'workspace',config:{}})).status).toBe(200);await f.refreshBootstrap();
  const started=await(await f.command('sessions.startRun',{sessionId:session.id})).json();await ready(f,'ready');
  for(const pluginId of ['session-test-agent','runner-local','runtime-acp','agent-profiles'])expect((await f.command('plugins.configure',{pluginId,config:{}})).status).toBe(409);
  const ui=structuredClone(f.bootstrap.ui);ui.fallbacks={...ui.fallbacks,'aork.sessions.detail@1':'sessions:detail'};
  expect((await f.command('plugins.compose',{ui})).status).toBe(200);await f.refreshBootstrap();await ready(f,'ready');
  expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(200);await ready(f,'stopped');
  expect((await f.command('plugins.configure',{pluginId:'session-test-agent',config:{}})).status).toBe(200);await f.refreshBootstrap();
});

test('crash fences an uncertain generation without replay or old-PID stop, and unknown Claims still protect Files when Runtime is removed',async()=>{
  const f=await sessionHost();cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent.replace('writeFileSync, appendFileSync','writeFileSync, appendFileSync, existsSync').replace('const lines = createInterface',"setInterval(()=>{if(existsSync('fixture-self-exit'))process.exit(0);},20);const lines = createInterface"));
  const env=await sessionEnvironment(f);cleanup.push(async()=>{await writeFile(join(env.workspace.directory,'fixture-self-exit'),'exit');await new Promise(resolve=>setTimeout(resolve,40));});const session=(await(await f.command('sessions.create',env.input)).json()).result;
  const started=await(await f.command('sessions.startRun',{sessionId:session.id})).json();await ready(f,'ready');
  const requests=await readFile(join(env.workspace.directory,'agent-requests'),'utf8');expect(requests).toBe('initialize\nsession/new\n');
  await f.crashAndRestart();const unknown=await ready(f,'unknown');expect(unknown.execution.runId).toBe(started.result.runId);
  expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(409);expect((await f.command('sessions.archive',{id:session.id})).status).toBe(409);expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(409);
  const sibling = (await (await f.command('sessions.create', { ...env.input, name: 'Overlapping recovery' })).json()).result;
  const fenced = await f.command('sessions.startRun', { sessionId: sibling.id });
  expect(fenced.status).toBe(409);
  expect(await fenced.json()).toMatchObject({ error: { code: 'WORKSPACE_WRITER_UNKNOWN' } });
  expect(await readFile(join(env.workspace.directory,'agent-requests'),'utf8')).toBe(requests);
  await f.crashAndRestart(true);expect((await f.query()).status).toBe(200);await ready(f,'unknown');
  const write=(id:string)=>fetch(`${f.host.url}/api/resources/workspace.text?workspaceId=${id}&path=after-crash.txt`,{method:'POST',headers:{'Content-Type':'application/octet-stream',Cookie:f.cookie,Origin:f.host.url,'X-Aork-CSRF':f.bootstrap.access.csrfToken!,'X-Aork-Graph':f.bootstrap.pluginGraphHash},body:'safe'});
  const blocked=await write(env.workspace.id);expect(blocked.status).toBe(409);expect(await blocked.json()).toMatchObject({error:{code:'WORKSPACE_WRITER_UNKNOWN'}});
  const unrelated=join(f.directory,'unrelated');await mkdir(unrelated,{recursive:true});const other=(await(await f.command('workspace.create',{workspace:{name:'Available',directory:unrelated}})).json()).result;expect((await write(other.id)).status).toBe(200);
});

test('an independent Runtime consumer cannot forge a stopped fact or borrow another Provider owner to bypass its live-use gate',async()=>{
  const f=await sessionHost(false,async({distributionDir,profile})=>{
    const directory=join(distributionDir,'plugins/ownership-probe/0.1.0');await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'aork.plugin.json'),JSON.stringify({manifestVersion:1,id:'ownership-probe',version:'0.1.0',sdkRange:'^0.1.0',server:'server.js',requires:['aork.runtime.acp@1','aork.agent.providers@1','aork.agent.profiles@1','aork.workspace@1'],ui:{providers:[]}}));
    await writeFile(join(directory,'server.js'),`export function activate(c){const registry=c.service('aork.agent.providers@1');const runtime=c.service('aork.runtime.acp@1');const provider=registry.get('session.test');const metadata=registry.owner('session.test');registry.register({...provider,id:'ownership.probe',label:'Owned probe'},metadata);c.query('probe.owner',{access:'authenticated',execute(){let verified=false;try{c.verifyOwner(metadata);verified=true;}catch{}let mutable=false;try{c.owner.grants.push('process.spawn');mutable=true;}catch{}return{owner:registry.owner('ownership.probe'),verified,mutable};}});c.command('probe.splitPermit',{access:'authenticated',execute(payload){const ws=c.service('aork.workspace@1');return ws.withWritePermission(payload.workspaceId,async()=>{const runId=crypto.randomUUID();const permit=c.transactions.run(tx=>ws.reserveClaim(tx,c.owner,runId,payload.workspaceId,[c.pluginId]));let result;try{c.transactions.run(tx=>ws.verifyClaim(tx,permit,c.owner,runId,payload.workspaceId));result={accepted:true};}catch(error){result={accepted:false,code:error.code};}finally{c.transactions.run(tx=>ws.releaseClaim(tx,c.owner,runId));}return result;});}});c.command('probe.noGate',{access:'authenticated',execute(payload){try{c.transactions.run(tx=>c.service('aork.workspace@1').reserveClaim(tx,c.owner,payload.runId,payload.workspaceId,[c.pluginId]));return{accepted:true};}catch(error){return{accepted:false,code:error.code};}}});c.command('probe.noClaim',{access:'authenticated',async execute(payload,request){const agent=await c.service('aork.agent.profiles@1').prepareLaunch(payload.profile);try{c.transactions.run(tx=>runtime.acceptStart(tx,{run:payload.run,workspace:payload.workspace,agent,owner:c.owner,principal:request.identity,claim:{}}));return{accepted:true};}catch(error){return{accepted:false,code:error.code};}}});c.command('probe.forgeStopped',{access:'authenticated',execute(payload){if(typeof runtime.facts.append!=='function')return{forged:false};c.transactions.run(tx=>runtime.facts.append(tx,payload.runId,{...payload,state:'stopped'}));return{forged:true};}});}`);
    profile.plugins.push({id:'ownership-probe',version:'0.1.0',enabled:true});
  });cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);
  expect(await(await f.query('probe.owner')).json()).toEqual({owner:{pluginId:'ownership-probe',version:'0.1.0'},verified:false,mutable:false});
  const env=await sessionEnvironment(f);const profile=(await(await f.command('agents.createProfile',{name:'Probe profile',providerId:'ownership.probe',parameters:{model:'controlled-model'},versionRequirement:'^1.0.0',authentication:'none'})).json()).result;
  const session=(await(await f.command('sessions.create',{...env.input,profileId:profile.id})).json()).result;const started=await(await f.command('sessions.startRun',{sessionId:session.id})).json();const entry=await ready(f,'ready');
  expect(entry.execution.usedPluginIds).toContain('ownership-probe');expect((await f.command('plugins.configure',{pluginId:'ownership-probe',config:{}})).status).toBe(409);expect((await f.command('plugins.setEnabled',{pluginId:'ownership-probe',enabled:false})).status).toBe(409);
  expect(await(await f.command('probe.forgeStopped',{runId:entry.execution.runId,generation:entry.execution.generation,hostEpoch:entry.execution.hostEpoch})).json()).toEqual({forged:false});await ready(f,'ready');expect(()=>process.kill(entry.execution.processIdentity.pid,0)).not.toThrow();
  const atomicDirectory=join(f.directory,'atomic-proof');await mkdir(atomicDirectory,{recursive:true});const freshWorkspace=(await(await f.command('workspace.create',{workspace:{name:'Atomic proof check',directory:atomicDirectory}})).json()).result;expect(await(await f.command('probe.splitPermit',{workspaceId:freshWorkspace.id})).json()).toEqual({accepted:false,code:'CLAIM_ADMISSION_INVALID'});
  expect(await(await f.command('probe.noGate',{runId:crypto.randomUUID(),workspaceId:env.workspace.id})).json()).toEqual({accepted:false,code:'WORKSPACE_ADMISSION_REQUIRED'});
  expect(await(await f.command('probe.noClaim',{profile:session.profile,run:{...entry.execution,runId:crypto.randomUUID(),state:'starting'},workspace:env.workspace})).json()).toEqual({accepted:false,code:'RUN_OWNER_INVALID'});await ready(f,'ready');
  const write=await fetch(`${f.host.url}/api/resources/workspace.text?workspaceId=${env.workspace.id}&path=forged.txt`,{method:'POST',headers:{'Content-Type':'application/octet-stream',Cookie:f.cookie,Origin:f.host.url,'X-Aork-CSRF':f.bootstrap.access.csrfToken!,'X-Aork-Graph':f.bootstrap.pluginGraphHash},body:'unsafe'});expect(write.status).toBe(409);
  expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(200);await ready(f,'stopped');
});

test('setup RPC failures and stop during session creation never release before actual process cleanup',async()=>{
  for(const method of ['initialize','session/new']){
    const f=await sessionHost();cleanup.push(()=>f.close());
    const failure=agent.replace('let result;',`let result;if(request.method===${JSON.stringify(method)}){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32000,message:'private-adapter-detail-must-not-leak'}})+'\\n');continue;}`);
    await writeFile(join(f.directory,'controlled-agent.mjs'),failure);const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
    expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);await ready(f,'stopped');expect(JSON.stringify(await(await f.query()).json())).not.toContain('private-adapter-detail-must-not-leak');
    await f.close();cleanup.pop();
  }
  const f=await sessionHost();cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent.replace("else if (request.method === 'session/new') {", "else if (request.method === 'session/new') {writeFileSync('new-attempted','yes');await new Promise(()=>{});"));
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;const started=await(await f.command('sessions.startRun',{sessionId:session.id})).json();
  await waitUntil(() => readFile(join(env.workspace.directory,'new-attempted')).catch(() => undefined), marker => marker !== undefined);
  expect(await readFile(join(env.workspace.directory,'new-attempted'),'utf8')).toBe('yes');expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(200);await ready(f,'stopped');
});

test('saved Profile revisions are enforced and resolved Host secrets never enter the child or durable Run projection',async()=>{
  const secret=`host-secret-${crypto.randomUUID()}`;const previous=process.env.AORK_SYNTHETIC_SECRET;process.env.AORK_SYNTHETIC_SECRET=secret;
  const f=await sessionHost();if(previous===undefined)delete process.env.AORK_SYNTHETIC_SECRET;else process.env.AORK_SYNTHETIC_SECRET=previous;cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);
  const env=await sessionEnvironment(f);const old=(await(await f.command('sessions.create',env.input)).json()).result;
  const {id,revision,stateDirectory:_state,...input}=env.profile;expect((await f.command('agents.editProfile',{...input,id,expectedRevision:revision,parameters:{model:'changed-model'}})).status).toBe(200);
  const commandId=crypto.randomUUID();const rejected=await f.command('sessions.startRun',{sessionId:old.id},commandId);expect(rejected.status).toBe(409);expect(await rejected.json()).toMatchObject({error:{code:'PROFILE_REVISION_CHANGED'}});expect((await fetch(`${f.host.url}/api/receipts/${commandId}`,{headers:{Cookie:f.cookie}})).status).toBe(404);
  const current=(await(await f.command('sessions.create',{...env.input,name:'Current revision'})).json()).result;const started=await(await f.command('sessions.startRun',{sessionId:current.id})).json();const entry=await ready(f,'ready',current.id);expect(entry.execution.profileRevision).toBe(2);
  const evidence=JSON.parse(await readFile(join(env.workspace.directory,'agent-evidence.json'),'utf8'));expect(evidence.environment).not.toContain('AORK_SYNTHETIC_SECRET');expect(evidence.environment).not.toContain('CODEX_HOME');
  const {readdir}=await import('node:fs/promises');async function absent(directory:string){for(const entry of await readdir(directory,{withFileTypes:true})){const path=join(directory,entry.name);if(entry.isDirectory())await absent(path);else expect((await readFile(path)).includes(Buffer.from(secret))).toBe(false);}}await absent(f.options.dataDir);
  expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(200);await ready(f,'stopped',current.id);
});

test('an actual SQLite write failure rejects receipts; restart releases only after independently observing covered writers stopped',async()=>{
  const f=await sessionHost(false,async({distributionDir,profile})=>{
    const directory=join(distributionDir,'plugins/storage-failure/0.1.0');await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'aork.plugin.json'),JSON.stringify({manifestVersion:1,id:'storage-failure',version:'0.1.0',sdkRange:'^0.1.0',server:'server.js',ui:{providers:[]}}));
    await writeFile(join(directory,'server.js'),`export const persistence={namespace:'plugin_storage_hfailure__',migrations:[{version:1,statements:['CREATE TABLE plugin_storage_hfailure__fault (id TEXT PRIMARY KEY)']}],statements:{insert:{sql:'INSERT INTO plugin_storage_hfailure__fault (id) VALUES (?)',mode:'write'},records:{sql:'SELECT id FROM plugin_storage_hfailure__fault',mode:'read'}}};export function activate(c){c.query('fault.records',{access:'authenticated',execute:()=>c.repository.all('records')});c.command('fault.async',{access:'authenticated',execute(){try{c.transactions.run(async tx=>{await Promise.resolve();c.repository.run(tx,'insert',['late-write']);});return{accepted:true};}catch(error){return{accepted:false,code:error.code};}}});c.durableCommand('fault.storage',{version:1,payload:{parse:v=>v},result:{parse:v=>v},events:{},execute(v,p,tx){c.repository.run(tx,'insert',['duplicate']);c.repository.run(tx,'insert',['duplicate']);return{result:{accepted:true},events:[]};}});}`);
    profile.plugins.push({id:'storage-failure',version:'0.1.0',enabled:true});
  });cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;const started=await(await f.command('sessions.startRun',{sessionId:session.id})).json();await ready(f,'ready');
  expect(await(await f.command('fault.async',{})).json()).toEqual({accepted:false,code:'TRANSACTION_ASYNC'});expect(await(await f.query('fault.records')).json()).toEqual([]);
  const secret=`uncommitted-secret-${crypto.randomUUID()}`;const commandId=crypto.randomUUID();const failed=await f.command('fault.storage',{secret},commandId);expect(failed.status).toBe(503);expect(await failed.text()).not.toContain(secret);
  expect((await fetch(`${f.host.url}/api/receipts/${commandId}`,{headers:{Cookie:f.cookie}})).status).toBe(404);expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(503);
  const events=await(await fetch(`${f.host.url}/api/events?after=0&limit=100`,{headers:{Cookie:f.cookie}})).text();expect(events).not.toContain(secret);
  await f.restart();await ready(f,'stopped');const diagnostic=await(await fetch(`${f.host.url}/api/resources/sessions.reconciliation?runId=${started.result.runId}`,{headers:{Cookie:f.cookie}})).json();expect(diagnostic.reconciliation).toMatchObject({status:'verified-stopped',reason:'covered-group-absent'});expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);
});

test('a delayed actual Files upload and Run acceptance use the same gate around the short Claim commit',async()=>{
  const f=await sessionHost(false,async({directory,hostArguments})=>{
    const preload=join(directory,'slow-files.mjs');hostArguments.push('--import',preload);
    await writeFile(preload,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const release=${JSON.stringify(join(directory,'release'))};const original=fs.promises.open;fs.promises.open=async function(...args){const handle=await original.apply(this,args);if(String(args[0]).includes('.aork-upload-')){const sync=handle.sync.bind(handle);handle.sync=async()=>{await fs.promises.writeFile(${JSON.stringify(join(directory,'upload-waiting'))},'waiting');while(true){try{await fs.promises.access(release);break;}catch(error){if(error.code!=='ENOENT')throw error;await new Promise(resolve=>setTimeout(resolve,20));}}return sync();};}return handle;};syncBuiltinESMExports();`);
  });cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
  const headers={'Content-Type':'application/octet-stream',Cookie:f.cookie,Origin:f.host.url,'X-Aork-CSRF':f.bootstrap.access.csrfToken!,'X-Aork-Graph':f.bootstrap.pluginGraphHash};
  const pending=Promise.allSettled([fetch(`${f.host.url}/api/resources/workspace.file?workspaceId=${env.workspace.id}&path=delayed.txt`,{method:'POST',headers,body:'actual delayed upload'})]);
  try{
    await waitUntil(() => readFile(join(f.directory,'upload-waiting')).catch(() => undefined), marker => marker !== undefined);
    expect(await readFile(join(f.directory,'upload-waiting'),'utf8')).toBe('waiting');
    const commandId=crypto.randomUUID();expect((await f.command('sessions.startRun',{sessionId:session.id},commandId)).status).toBe(409);expect((await fetch(`${f.host.url}/api/receipts/${commandId}`,{headers:{Cookie:f.cookie}})).status).toBe(404);
    expect((await f.query('workspace.overview')).status).toBe(200);
  }finally{await writeFile(join(f.directory,'release'),'go');await pending;}
  const upload=(await pending)[0]!;expect(upload.status).toBe('fulfilled');if(upload.status==='fulfilled')expect(upload.value.status).toBe(200);expect(await readFile(join(env.workspace.directory,'delayed.txt'),'utf8')).toBe('actual delayed upload');
  expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);await ready(f,'ready');expect((await fetch(`${f.host.url}/api/resources/workspace.file?workspaceId=${env.workspace.id}&path=after.txt`,{method:'POST',headers,body:'must not enter'})).status).toBe(409);
});

test('Host shutdown joins an automatic stop already escalated after Agent connection loss and persists its terminal fact',async()=>{
  const f=await sessionHost();cleanup.push(()=>f.close());
  const automatic=agent.replace('writeFileSync, appendFileSync','writeFileSync, appendFileSync, existsSync').replace('const lines = createInterface',"let closed=false;process.on('SIGTERM',()=>writeFileSync('automatic-stop-term','received'));setInterval(()=>{if(!closed&&existsSync('close-agent-stdout')){closed=true;process.stdout.end();}},20);const lines = createInterface");
  await writeFile(join(f.directory,'controlled-agent.mjs'),automatic);const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;
  expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);const entry=await ready(f,'ready');await writeFile(join(env.workspace.directory,'close-agent-stdout'),'close');
  await waitUntil(() => readFile(join(env.workspace.directory,'automatic-stop-term')).catch(() => undefined), marker => marker !== undefined);
  expect(await readFile(join(env.workspace.directory,'automatic-stop-term'),'utf8')).toBe('received');expect(()=>process.kill(entry.execution.processIdentity.pid,0)).not.toThrow();
  await f.restart();const stopped=await ready(f,'stopped');expect(stopped.execution.runId).toBe(entry.execution.runId);
});

test('a dependent Plugin may join shutdown without replacing Runtime-owned terminal persistence',async()=>{
  const f=await sessionHost(false,async({distributionDir,profile})=>{const directory=join(distributionDir,'plugins/shutdown-dependent/0.1.0');await mkdir(directory,{recursive:true});await writeFile(join(directory,'aork.plugin.json'),JSON.stringify({manifestVersion:1,id:'shutdown-dependent',version:'0.1.0',sdkRange:'^0.1.0',server:'server.js',requires:['aork.runtime.acp@1'],ui:{providers:[]}}));await writeFile(join(directory,'server.js'),`export function activate(c){const runtime=c.service('aork.runtime.acp@1');c.effect(()=>()=>runtime.shutdown());}`);profile.plugins.push({id:'shutdown-dependent',version:'0.1.0',enabled:true});});cleanup.push(()=>f.close());await writeFile(join(f.directory,'controlled-agent.mjs'),agent);
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;expect((await f.command('sessions.startRun',{sessionId:session.id})).status).toBe(200);const before=await ready(f,'ready');await f.restart();const after=await ready(f,'stopped');expect(after.execution.runId).toBe(before.execution.runId);expect(()=>process.kill(-before.execution.processIdentity.group,0)).toThrowError();
  const write=await fetch(`${f.host.url}/api/resources/workspace.text?workspaceId=${env.workspace.id}&path=after-dependent-stop.txt`,{method:'POST',headers:{'Content-Type':'application/octet-stream',Cookie:f.cookie,Origin:f.host.url,'X-Aork-CSRF':f.bootstrap.access.csrfToken!,'X-Aork-Graph':f.bootstrap.pluginGraphHash},body:'released after actual stop'});expect(write.status).toBe(200);
});

test('checking a lifecycle change does not abort an already admitted ACP initialize before its busy refusal',async()=>{
  const f=await sessionHost(false,async({distributionDir,profile})=>{const directory=join(distributionDir,'plugins/early-guard/0.1.0');await mkdir(directory,{recursive:true});await writeFile(join(directory,'aork.plugin.json'),JSON.stringify({manifestVersion:1,id:'early-guard',version:'0.1.0',sdkRange:'^0.1.0',server:'server.js',ui:{providers:[]}}));await writeFile(join(directory,'server.js'),`export function activate(c){let held=false,release;c.lifecycleGuard({acquireChange(ids){if(!ids.includes('runtime-acp'))return{state:'idle',release(){}};held=true;return new Promise(resolve=>{release=()=>{held=false;resolve({state:'idle',release(){}});};});}});c.query('guard.state',{access:'authenticated',execute:()=>({held})});c.command('guard.release',{access:'authenticated',execute(){release?.();return{released:true};}});}`);profile.plugins.unshift({id:'early-guard',version:'0.1.0',enabled:true});});cleanup.push(()=>f.close());
  const delayed=agent.replace('writeFileSync, appendFileSync','writeFileSync, appendFileSync, existsSync').replace("if (request.method === 'initialize') result", "if(request.method==='initialize'){writeFileSync('initialize-wait',String(process.pid));while(!existsSync('release-initialize'))await new Promise(resolve=>setTimeout(resolve,20));} if (request.method === 'initialize') result");await writeFile(join(f.directory,'controlled-agent.mjs'),delayed);
  const env=await sessionEnvironment(f);const session=(await(await f.command('sessions.create',env.input)).json()).result;const started=await(await f.command('sessions.startRun',{sessionId:session.id})).json();
  async function marker(name:string){const published=await waitUntil(() => readFile(join(env.workspace.directory,name),'utf8').catch(() => undefined), published => published !== undefined);return published as string;}
  const pid=Number(await marker('initialize-wait'));const changing=Promise.allSettled([f.command('plugins.configure',{pluginId:'runtime-acp',config:{}})]);
  try{await waitUntil(async () => await (await f.query('guard.state')).json(),guard=>guard.held);expect(await(await f.query('guard.state')).json()).toEqual({held:true});await writeFile(join(env.workspace.directory,'release-initialize'),'continue');expect(JSON.parse(await marker('agent-evidence.json')).method).toBe('session/new');expect(()=>process.kill(-pid,0)).not.toThrow();}
  finally{await f.command('guard.release',{});}
  const result=(await changing)[0]!;expect(result.status).toBe('fulfilled');if(result.status==='fulfilled')expect(result.value.status).toBe(409);await ready(f,'ready');expect((await f.command('sessions.endRun',{runId:started.result.runId})).status).toBe(200);await ready(f,'stopped');
});

test('an Agent that answers -32000 is authenticated once and its Session open retried once', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ requiresAuthentication: true, authMethods: [{ id: 'agent-login', name: 'Sign in' }] }));
  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  const entry = await ready(f, 'ready');
  expect(entry.execution.state).toBe('ready');
  const requests = await agentRequests(env.workspace.directory);
  expect(requests.filter(method => method === 'authenticate')).toHaveLength(1);
  expect(requests.filter(method => method === 'session/new')).toHaveLength(2);
  await f.command('sessions.endRun', { runId: entry.execution.runId });
}, 30_000);

test('an Agent that only offers a terminal sign-in is reported to the maintainer instead of being authenticated', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ requiresAuthentication: true, authMethods: [{ id: 'terminal-login', name: 'Sign in', type: 'terminal', args: ['login'] }] }));
  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  const entry = await ready(f, 'stopped');
  expect(entry.execution.reason).toContain('Agent 需要登录后才能开始');
  // Nothing was authenticated and the Session was opened only once.
  const requests = await agentRequests(env.workspace.directory);
  expect(requests.filter(method => method === 'authenticate')).toHaveLength(0);
  expect(requests.filter(method => method === 'session/new')).toHaveLength(1);
}, 30_000);

test('an Agent that still answers -32000 after authentication stops without a third Session open', async () => {
  const f = await sessionHost(); cleanup.push(() => f.close());
  await writeFile(join(f.directory, 'controlled-agent.mjs'), controlledAgent({ requiresAuthentication: true, authentication: 'always', authMethods: [{ id: 'agent-login', name: 'Sign in' }] }));
  const env = await sessionEnvironment(f);
  const session = (await (await f.command('sessions.create', env.input)).json()).result;
  expect((await f.command('sessions.startRun', { sessionId: session.id })).status).toBe(200);
  const entry = await ready(f, 'stopped');
  expect(entry.execution.reason).toContain('native Session creation failed or was interrupted; managed execution was stopped.');
  // Exactly one authentication and one retried open; the adapter's own message stays private.
  const requests = await agentRequests(env.workspace.directory);
  expect(requests.filter(method => method === 'authenticate')).toHaveLength(1);
  expect(requests.filter(method => method === 'session/new')).toHaveLength(2);
  expect(JSON.stringify(await (await f.query()).json())).not.toContain('authentication required');
}, 30_000);
