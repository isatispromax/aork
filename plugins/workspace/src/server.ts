import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rmdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, isAbsolute, join, parse as parsePath } from 'node:path';
import { AorkError } from '@aork/sdk';
import type { ServerPluginContext } from '@aork/sdk/server';
import { WORKSPACE_SERVICE, browseDirectoryInputSchema, workspaceOverviewSchema, workspaceSchema, createWorkspaceSchema, deleteWorkspaceSchema, entityIdSchema, renameWorkspaceSchema, reorderWorkspacesSchema, workspaceInputSchema } from '@aork/contracts/workspace';
import { z } from 'zod';
import { createFileService, createWriteCoordinator, directoriesOverlap, inspectWorkspaceDirectory } from './files.js';
import { managedStorage, requireOrdinary } from './managed.js';
import { browseDirectory } from './browse.js';
import type { WorkspaceRunAuthority, WorkspaceRunFiles, Workspace, WorkspaceService, WorkspaceWriterState } from '@aork/contracts/workspace';
import { workspaceRepository } from './persistence/repository.js';
export { persistence } from './persistence/repository.js';

export function activate(context: ServerPluginContext) {
  const repository = workspaceRepository(context.repository);
  const managed = managedStorage(context.directories.managedWorkspaces);
  const permits=new WeakMap<object,{runId:string;workspaceId:string;owner:import('@aork/sdk/server').OwnerDescriptor;transaction:import('@aork/sdk/server').SyncTransaction}>();
  // Deleting the registration is the only way a Workspace becomes unavailable; there is no archived state.
  function requireWorkspace(id: string, transaction?: import('@aork/sdk/server').SyncTransaction) {
    const workspace = repository.workspace(id, transaction);
    if (!workspace) throw new AorkError('WORKSPACE_UNAVAILABLE', 'Workspace is unavailable', 409);
    return workspace;
  }
  const inspectClaims = (workspace: Workspace, includeHeld: boolean, tx?: import('@aork/sdk/server').SyncTransaction): WorkspaceWriterState => {
    const claim = repository.claims(tx).find(claim =>
      (claim.state === 'blocked' || (includeHeld && claim.state === 'held')) &&
      ((claim.device === workspace.directoryIdentity.device && claim.inode === workspace.directoryIdentity.inode) || directoriesOverlap(claim.root, workspace.directory)));
    return claim?{state:claim.state==='blocked'?'unknown':'blocked',reason:claim.reason||'This directory is held by an active Run'}:{state:'unclaimed'};
  };
  context.transactions.run(tx=>{for(const claim of repository.claims(tx))if(claim.state!=='released'&&claim.hostEpoch!==context.owner.hostEpoch)repository.updateClaim(tx,{...claim,state:'blocked',reason:'Previous Host execution cannot be verified; local maintenance is required. No old PID will be signalled.'});});
  context.lifecycleGuard({acquireChange(affected){const claims=repository.claims().filter(c=>c.state!=='released'&&c.usedPluginIds.some(id=>affected.includes(id)));return {state:claims.some(c=>c.state==='blocked')?'unknown':claims.length?'busy':'idle',release(){}};}});
  const coordinator = createWriteCoordinator(id => requireWorkspace(id), inspectClaims);
  const { assertRunAdmission, assertIdle, hasPendingRunWrite, withRunWrite, ...writeService } = coordinator;
  const service: WorkspaceService = {
    reserveClaim(tx, owner, runId, workspaceId, usedPluginIds) {
      context.verifyOwner(owner);
      const workspace = requireWorkspace(workspaceId, tx);
      assertRunAdmission(workspace);
      const writer = inspectClaims(workspace, false, tx);
      if (writer.state !== 'unclaimed') throw new AorkError('WORKSPACE_WRITER_UNKNOWN', writer.reason, 409);
      repository.insertClaim(tx,{runId,workspaceId,owner:owner.pluginId,hostEpoch:owner.hostEpoch,root:workspace.directory,device:workspace.directoryIdentity.device,inode:workspace.directoryIdentity.inode,usedPluginIds:[...usedPluginIds],state:'held',reason:'Active Run holds this directory'});
      const permit=Object.freeze({}) as import('@aork/contracts/workspace').WorkspaceClaimPermit;permits.set(permit,{runId,workspaceId,owner,transaction:tx});return permit;
    },
    verifyClaim(tx,permit,owner,runId,workspaceId){context.verifyOwner(owner);const binding=permits.get(permit);const claim=repository.claims(tx).find(c=>c.runId===runId);if(!binding||binding.transaction!==tx||binding.owner!==owner||binding.runId!==runId||binding.workspaceId!==workspaceId||!claim||claim.owner!==owner.pluginId||claim.workspaceId!==workspaceId||claim.hostEpoch!==context.owner.hostEpoch||claim.state!=='held')throw new AorkError('CLAIM_ADMISSION_INVALID','Run needs its own current booked Workspace admission',409);assertRunAdmission(requireWorkspace(workspaceId,tx));},
    releaseClaim(tx, owner, runId) {
      context.verifyOwner(owner);
      const claim = repository.claims(tx).find(claim => claim.runId === runId);
      if (!claim || claim.owner !== owner.pluginId) throw new AorkError('CLAIM_OWNER_INVALID', 'Claim belongs to a different execution authority', 409);
      if (hasPendingRunWrite(runId)) throw new AorkError('WORKSPACE_WRITER_PENDING', 'Actual Workspace IO must finish before Claim release', 409);
      repository.updateClaim(tx, { ...claim, state: 'released', reason: '' });
    },
    blockClaim(tx,owner,runId,reason){context.verifyOwner(owner);const claim=repository.claims(tx).find(c=>c.runId===runId);if(!claim||claim.owner!==owner.pluginId)throw new AorkError('CLAIM_OWNER_INVALID','Claim belongs to a different execution authority',409);repository.updateClaim(tx,{...claim,state:'blocked',reason});}, getWorkspace: repository.workspace, requireWorkspace, ...writeService, get files() { return files; },
    async inspectDirectory(id) { const workspace = repository.workspace(id); return workspace ? inspectWorkspaceDirectory(workspace) : { status: 'unavailable', reason: 'registration-missing' }; },
    async prepareBotHome(id) {
      const reservation = await managed.reserveHome(id);
      const facts = await prepareWorkspace({ directory: reservation.directory });
      return {
        directory: reservation.directory,
        register(tx, principal, name) {
          reservation.verify();
          if (repository.workspace(id, tx) || facts.directory !== reservation.directory)
            throw new AorkError('BOT_HOME_CHANGED', '此 Bot 目录或登记已变更。', 409);
          const { result, events } = registerWorkspace(tx, facts, name, id);
          if (!events.length) throw new AorkError('BOT_HOME_REGISTERED', '此目录已登记。', 409);
          context.publishEvents(tx, principal, events, createdEvents);
          return result;
        },
      };
    },
    releaseManaged(tx, principal, id) {
      const workspace = requireWorkspace(id, tx);
      if (workspace.managedBy !== 'bots' && !managed.isWorker(workspace))
        throw new AorkError('WORKSPACE_NOT_MANAGED', '只能解除 Bot 主目录或受管工作树的登记。', 409);
      if (managed.isWorker(workspace) && repository.workspaces(tx).some(other =>
          other.id !== id && directoriesOverlap(workspace.directory, other.directory)))
        throw new AorkError('WORKSPACE_WRITE_BUSY', '此工作树与其他工作区登记重叠。', 409);
      const claim = inspectClaims(workspace, true, tx);
      if (claim.state !== 'unclaimed') throw new AorkError('WORKSPACE_WRITE_BUSY', claim.reason, 409);
      assertIdle(workspace);
      repository.deleteWorkspace(tx, id);
      context.publishEvents(tx, principal, [{ type: 'workspace.deleted', version: 1, entityId: id, payload: workspace }], deletedEvents);
    },
    prepareWorktree(sourceId, populate) {
      // The source checkout stays read-only. Independent worktrees may start while its Agent is running.
      return writeService.withRunAdmission(sourceId, async source => {
        requireOrdinary(source);
        const { root } = managed;
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (await realpath(root) !== root)
          throw new AorkError('WORKTREE_ROOT_CHANGED', 'Host 工作树目录不能是符号链接。', 409);
        const directory = await mkdtemp(join(root, 'worker-'));
        try {
          const before = await stat(directory, { bigint: true });
          const value = await populate(source, directory);
          const facts = await prepareWorkspace({ directory });
          if (facts.directory !== directory || facts.device !== String(before.dev) || facts.inode !== String(before.ino))
            throw new AorkError('WORKTREE_CHANGED', '新工作树目录已变更，未启动任务。', 409);
          return {
            value,
            register(tx: import('@aork/sdk/server').SyncTransaction, principal: string, name: string) {
              requireWorkspace(sourceId, tx);
              const { result, events } = registerWorkspace(tx, facts, name);
              if (!events.length) throw new AorkError('WORKTREE_REGISTERED', '此工作树已被其他操作登记。', 409);
              context.publishEvents(tx, principal, events, createdEvents);
              return result;
            },
          };
        } catch (error) {
          // Remove only an empty reservation. Never force-remove a partial or user-edited checkout.
          await rmdir(directory).catch(() => undefined);
          throw error;
        }
      });
    },
  };
  type Authority={run:{runId:string;generation:number;hostEpoch:string};workspaceId:string;runtime:import('@aork/sdk/server').OwnerDescriptor;root:string;device:string;inode:string;closed:boolean};
  const authorities=new WeakMap<object,Authority>();
  const role=(owner:import('@aork/sdk/server').OwnerDescriptor,id:string)=>{context.verifyOwner(owner);const selected=context.owner.serviceOwners[id];if(!selected||selected.pluginId!==owner.pluginId||selected.version!==owner.version)throw new AorkError('WORKSPACE_CALLER_INVALID','Only the actual selected lifecycle owner may use Run file authority',403);};
  function current(authority:WorkspaceRunAuthority){const binding=authorities.get(authority);if(!binding||binding.closed)throw new AorkError('WORKSPACE_AUTHORITY_INVALID','Run file authority is unavailable',403);role(binding.runtime,'aork.runtime.acp@1');const claim=repository.claims().find(claim=>claim.runId===binding.run.runId);const workspace=requireWorkspace(binding.workspaceId);if(binding.run.hostEpoch!==context.owner.hostEpoch||!claim||claim.state!=='held'||claim.hostEpoch!==binding.run.hostEpoch||claim.workspaceId!==binding.workspaceId||claim.root!==binding.root||claim.device!==binding.device||claim.inode!==binding.inode||workspace.directory!==binding.root||workspace.directoryIdentity.device!==binding.device||workspace.directoryIdentity.inode!==binding.inode)throw new AorkError('WORKSPACE_AUTHORITY_INVALID','The exact current Workspace Claim is required',409);return binding;}
  context.provideScoped<WorkspaceRunFiles>('aork.workspace.run-files@1',consumer=>({
    bindRunAuthority(tx,permit,claimOwner,run,workspaceId){role(consumer,'aork.runtime.acp@1');service.verifyClaim(tx,permit,claimOwner,run.runId,workspaceId);if(run.hostEpoch!==context.owner.hostEpoch)throw new AorkError('WORKSPACE_AUTHORITY_INVALID','A current Run is required',409);const workspace=requireWorkspace(workspaceId,tx);const authority=Object.freeze({}) as WorkspaceRunAuthority;authorities.set(authority,{run:{...run},workspaceId,runtime:consumer,root:workspace.directory,device:workspace.directoryIdentity.device,inode:workspace.directoryIdentity.inode,closed:false});return authority;},
    close(authority){const binding=authorities.get(authority);if(!binding||binding.runtime!==consumer)throw new AorkError('WORKSPACE_AUTHORITY_INVALID','Only the issuing Runtime may close authority',403);binding.closed=true;},
    files(authority,signal){role(consumer,'aork.tools@1');const binding=current(authority);const check=()=>{role(consumer,'aork.tools@1');current(authority);if(signal.aborted)throw new AorkError('TOOL_CANCELLED','Tool file access was cancelled',409);};check();const runFiles=createFileService(service,{check,write:(id,operation)=>withRunWrite(id,operation,binding.run.runId,check)},managed.bots);return{preview:async(path,startLine,lines)=>{check();const result=await runFiles.preview(binding.workspaceId,path,startLine,lines);check();return result;},writeText:(path,text,expectedRevision)=>{check();return runFiles.writeText(binding.workspaceId,path,text,expectedRevision);}};
    },
  }));
  const files = createFileService(service, undefined, managed.bots);
  const filesChangedEvents = { 'workspace.filesChanged': { version: 1, payload: z.strictObject({ workspaceId: z.uuid() }) } };
  function filesChanged(workspaceId: string, principal: string) {
    if (repository.workspace(workspaceId)?.managedBy !== 'bots') return;
    context.transactions.run(tx => context.publishEvents(tx, principal, [
      { type: 'workspace.filesChanged', version: 1, entityId: workspaceId, payload: { workspaceId } },
    ], filesChangedEvents));
  }
  const json = (value: unknown) => ({ bytes: Buffer.from(JSON.stringify(value)), mediaType: 'application/json' as const });
  function parse<T>(schema: z.ZodType<T>, input: unknown): T { const result = schema.safeParse(input); if (!result.success) throw new AorkError('WORKSPACE_FILE_INPUT_INVALID', 'File parameters are invalid'); return result.data; }
  const fileInput = z.object({ workspaceId: z.uuid(), path: z.string().max(4096) }).strict();
  const previewInput = fileInput.extend({ startLine: z.coerce.number().int().positive().default(1), lines: z.coerce.number().int().min(1).max(500).default(200) });
  context.resource('workspace.files', { maxBytes: 1024 * 1024, async read(parameters) { const input = parse(fileInput, parameters); return json(await files.list(input.workspaceId, input.path)); } });
  context.resource('workspace.search', { maxBytes: 1024 * 1024, async read(parameters) { const input = parse(z.object({ workspaceId: z.uuid(), query: z.string().min(1).max(120), includeHidden: z.enum(['1', '0']).optional() }).strict(), parameters); return json(await files.search(input.workspaceId, input.query, input.includeHidden === undefined ? {} : { includeHidden: input.includeHidden === '1' })); } });
  context.resource('workspace.preview', { maxBytes: 2 * 1024 * 1024, async read(parameters) { const input = parse(previewInput, parameters); return json(await files.preview(input.workspaceId, input.path, input.startLine, input.lines)); } });
  context.resource('workspace.file', { maxBytes: 8 * 1024 * 1024,
    async read(parameters) { const input = parse(fileInput, parameters); return { bytes: await files.download(input.workspaceId, input.path), mediaType: 'application/octet-stream', filename: basename(input.path) }; },
    async write(parameters, bytes, request) {
      const input = parse(fileInput, parameters);
      const saved = await files.upload(input.workspaceId, input.path, bytes);
      filesChanged(input.workspaceId, request.identity!);
      return json(saved);
    },
  });
  context.resource('workspace.text', { maxBytes: 256 * 1024,
    async write(parameters, bytes, request) {
      const input = parse(fileInput.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }), parameters);
      let text: string; try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new AorkError('WORKSPACE_BINARY_FILE', 'Text editing requires UTF-8 text', 415); }
      const saved = await files.writeText(input.workspaceId, input.path, text, input.expectedRevision);
      filesChanged(input.workspaceId, request.identity!);
      return json(saved);
    },
  });
  const entryInput = z.discriminatedUnion('action', [
    fileInput.extend({ action: z.literal('mkdir') }),
    fileInput.extend({ action: z.literal('delete'), recursive: z.literal('1').optional() }),
    fileInput.extend({ action: z.enum(['rename', 'copy']), destination: z.string().min(1).max(4096) }),
  ]);
  context.resource('workspace.entry', { maxBytes: 32 * 1024,
    async write(parameters, _bytes, request) {
      const input = parse(entryInput, parameters);
      const result = await files.changeEntry(input);
      filesChanged(input.workspaceId, request.identity!);
      return json(result);
    },
  });
  context.provide(WORKSPACE_SERVICE, service);
  context.query('workspace.overview', { access: 'authenticated', execute: () => workspaceOverviewSchema.parse({ workspaces: repository.workspaces() }) });
  context.resource('workspace.browseDirectory', { maxBytes: 1024 * 1024, async read(parameters) { const input = parse(browseDirectoryInputSchema, parameters); return json(await browseDirectory(input.path, managed.reserved)); } });
  /** The directory facts a registration records. The name is settled inside the transaction, where
   * an existing registration decides whether this is a new Workspace at all. */
  async function prepareWorkspace(input: z.infer<typeof workspaceInputSchema>) {
    try {
      const requestedDirectory = input.directory;
      if (!isAbsolute(requestedDirectory)) throw new Error('Directory must be absolute');
      const directory = await realpath(requestedDirectory); const facts = await stat(directory, { bigint: true });
      if (!facts.isDirectory()) throw new Error('Not a directory');
      await access(directory, constants.R_OK | constants.X_OK | constants.W_OK);
      return { requestedDirectory, directory, device: facts.dev.toString(), inode: facts.ino.toString() };
    } catch { throw new AorkError('WORKSPACE_DIRECTORY_INVALID', 'Choose an existing absolute server directory readable and writable by the server'); }
  }
  /** A new Workspace's default name: its requested directory's last segment (a symlink on the way
   * keeps its own spelling) or a filesystem root's own spelling, within the public name limit. */
  function workspaceName(requestedDirectory: string): string {
    const label = basename(requestedDirectory).trim() || parsePath(requestedDirectory).root;
    return Array.from(label).slice(0, 120).join('').trim() || label;
  }
  const deletedEvents = { 'workspace.deleted': { version: 1, payload: workspaceSchema } };
  const createdEvents = { 'workspace.created': { version: 1, payload: workspaceSchema } };
  function registerWorkspace(transaction: import('@aork/sdk/server').SyncTransaction, prepared: Awaited<ReturnType<typeof prepareWorkspace>>, name?: string, botId?: string) {
    // One registration per canonical directory.
    const existing = repository.workspaces(transaction).find(item => item.directory === prepared.directory);
    if (existing) return { result: existing, events: [] };
    const workspace = workspaceSchema.parse({
      id: botId ?? randomUUID(), ...(botId ? { managedBy: 'bots' } : {}), name: name ?? workspaceName(prepared.requestedDirectory),
      requestedDirectory: prepared.requestedDirectory, directory: prepared.directory,
      scope: { root: prepared.directory, recursive: true },
      directoryIdentity: { device: prepared.device, inode: prepared.inode },
      createdAt: new Date().toISOString(),
    });
    repository.insertWorkspace(transaction, workspace);
    return { result: workspace, events: [{ type: 'workspace.created', version: 1, entityId: workspace.id, payload: workspace }] };
  }
  context.durableCommand('workspace.create', {
    version: 1, payload: createWorkspaceSchema, result: workspaceSchema,
    events: createdEvents,
    prepare: payload => prepareWorkspace(payload.workspace),
    execute(payload, prepared, transaction) {
      managed.assertSelectable(prepared.directory);
      return registerWorkspace(transaction, prepared, payload.workspace.name);
    },
  });
  // A name no other Workspace holds. An unchanged name writes nothing; the directory plays no part.
  context.durableCommand('workspace.rename', {
    version: 1, payload: renameWorkspaceSchema, result: workspaceSchema,
    events: { 'workspace.renamed': { version: 1, payload: workspaceSchema } },
    execute(payload, _prepared, transaction) {
      const workspace = requireWorkspace(payload.id, transaction);
      requireOrdinary(workspace);
      if (payload.name === workspace.name) return { result: workspace, events: [] };
      if (repository.workspaces(transaction).some(item => !item.managedBy && item.id !== workspace.id && item.name === payload.name)) throw new AorkError('WORKSPACE_NAME_CONFLICT', 'Another Workspace already uses this name', 409);
      const renamed = { ...workspace, name: payload.name }; repository.updateWorkspace(transaction, renamed);
      return { result: renamed, events: [{ type: 'workspace.renamed', version: 1, entityId: renamed.id, payload: renamed }] };
    },
  });
  // Removing the registration only: the directory and every Session record (which embeds
  // its own Workspace snapshot) stay. Refuse while a Run Claim still holds the directory.
  context.durableCommand('workspace.delete', {
    version: 1, payload: deleteWorkspaceSchema, result: workspaceSchema,
    events: deletedEvents,
    execute(payload, _prepared, transaction) {
      const existing = repository.workspace(payload.id, transaction);
      if (!existing) throw new AorkError('WORKSPACE_UNAVAILABLE', 'Workspace is unavailable', 404);
      requireOrdinary(existing);
      const claim = inspectClaims(existing, true, transaction);
      if (claim.state !== 'unclaimed') throw new AorkError('WORKSPACE_WRITE_BUSY', claim.reason || 'An active Run holds this directory; end it before removing the registration', 409);
      repository.deleteWorkspace(transaction, payload.id);
      return { result: existing, events: [{ type: 'workspace.deleted', version: 1, entityId: existing.id, payload: existing }] };
    },
  });
  // One manual-order write: every listed Workspace takes order=index; unlisted records keep
  // their record untouched and sort after the ordered ones by insertion order.
  context.durableCommand('workspace.reorder', {
    version: 1, payload: reorderWorkspacesSchema, result: z.object({ orderedIds: z.array(z.uuid()).max(500) }).strict(),
    events: { 'workspace.reordered': { version: 1, payload: workspaceSchema } },
    prepare(payload) {
      const seen = new Set<string>();
      for (const id of payload.orderedIds) {
        if (seen.has(id)) throw new AorkError('WORKSPACE_QUERY_INVALID', 'Reordered Workspaces must be unique', 400);
        seen.add(id);
        if (!repository.workspace(id)) throw new AorkError('WORKSPACE_UNAVAILABLE', 'Reordered Workspace is unavailable', 404);
      }
      return payload;
    },
    execute(payload, _prepared, transaction) {
      const updates: Workspace[] = [];
      payload.orderedIds.forEach((id, index) => {
        const workspace = repository.workspace(id, transaction);
        if (!workspace) throw new AorkError('WORKSPACE_UNAVAILABLE', 'Reordered Workspace is unavailable', 404);
        requireOrdinary(workspace);
        updates.push(workspaceSchema.parse({ ...workspace, order: index }));
      });
      for (const workspace of updates) repository.updateWorkspace(transaction, workspace);
      return { result: { orderedIds: payload.orderedIds }, events: updates.map(workspace => ({ type: 'workspace.reordered' as const, version: 1 as const, entityId: workspace.id, payload: workspace })) };
    },
  });
}
