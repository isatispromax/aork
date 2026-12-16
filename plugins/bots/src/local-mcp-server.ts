import { randomUUID } from 'node:crypto';
import { AorkError } from '@aork/sdk';
import type { SyncTransaction } from '@aork/sdk/server';
import { ACP_RUNTIME, type AcpRuntime, type BotMcpSource } from '@aork/contracts/runtime';
import { WORKSPACE_SERVICE, type WorkspaceService } from '@aork/contracts/workspace';
import { z } from 'zod';
import { changed, events, requireBot } from './jobs.js';
import { envKey, localMcpInput, type LocalMcpList } from './local-mcp-config.js';
import type { BotServices } from './services.js';

const target = z.strictObject({ botId: z.uuid() });
const variable = z.strictObject({ name: envKey, value: z.string().min(1).max(4096).refine(text => !text.includes('\0')) });
const variables = z.array(variable.extend({ id: z.uuid() })).max(32);
const scoped = target.extend({ workspaceId: z.uuid() });
const request = z.discriminatedUnion('action', [
  target.extend({ action: z.literal('list') }),
  scoped.extend({ action: z.literal('setVariable'), variable }),
  scoped.extend({ action: z.literal('deleteVariable'), variableId: z.uuid() }),
  scoped.extend({ action: z.literal('grant'), id: z.uuid(), variableId: z.uuid(), allowed: z.boolean() }),
  target.extend({ action: z.literal('add'), servers: z.array(localMcpInput).min(1).max(8) }),
  target.extend({ action: z.literal('toggle'), id: z.uuid(), enabled: z.boolean() }),
  target.extend({ action: z.literal('delete'), id: z.uuid() }),
]);
const servers = z.array(localMcpInput.extend({
  id: z.uuid(), enabled: z.boolean(), grants: z.array(z.uuid()).max(32).default([]),
})).max(8);
const variableKey = (principal: string, workspaceId: string) => JSON.stringify(['workspace-variables', principal, workspaceId]);
const key = (principal: string, botId: string) => JSON.stringify(['local-mcp', principal, botId]);
const unavailable = () => new AorkError('BOT_MCP_UNAVAILABLE', '此 Bot 需要独立主目录和支持本机 MCP 的运行时。', 409);

export function registerLocalMcp({ context, store, jobs }: BotServices) {
  const workspaces = context.service<WorkspaceService>(WORKSPACE_SERVICE);
  function loadVariables(principal: string, workspaceId: string) {
    const saved = context.state.get<string | null>(variableKey(principal, workspaceId));
    if (!saved) return [];
    try { return variables.parse(JSON.parse(saved)); }
    catch { throw new AorkError('BOT_MCP_INVALID', '工作区变量无法读取。', 409); }
  }
  const runtime = context.owner.serviceOwners[ACP_RUNTIME] ? context.service<AcpRuntime>(ACP_RUNTIME) : undefined;
  const load = (principal: string, botId: string) => {
    const saved = context.state.get<string | null>(key(principal, botId));
    if (!saved) return [];
    try { return servers.parse(JSON.parse(saved)); }
    catch { throw new AorkError('BOT_MCP_INVALID', '保存的 MCP 配置无法读取。', 409); }
  };

  // Bind to the actual local chat. An inbox, Worker, group or ordinary Session
  // cannot obtain a descriptor just by sharing an Agent profile or a directory.
  const source: BotMcpSource = (principal, sessionId, workspaceId, runId) => context.transactions.run(tx => {
    const link = store.chat(principal, sessionId, tx);
    if (!link || link.external || link.workspaceId !== workspaceId ||
        (link.kind !== 'home' && link.kind !== 'chat')) return [];
    if (store.active(tx).some(row => row.principal === principal && row.job.sessionId === sessionId)) return [];
    const roster = store.load(principal, tx);
    const bot = roster.bots.find(item => item.id === link.botId);
    if (!roster.enabled || !bot?.homeDirectory || bot.homeError || bot.paused || bot.workspaceId !== workspaceId) return [];
    const target = bot.targetWorkspaceId && workspaces.getWorkspace(bot.targetWorkspaceId, tx);
    const available = target && !target.managedBy ? loadVariables(principal, target.id) : [];
    const descriptors = load(principal, bot.id).filter(item => item.enabled).map(({ name, command, args, env, grants }) => ({
      name, command, args, env: [
        ...Object.entries(env).map(([name, value]) => ({ name, value })),
        ...available.filter(v => grants.includes(v.id)).map(({ name, value }) => ({ name, value })),
      ],
    }));
    if (descriptors.length) jobs.protectLocalMcpRun(sessionId, runId);
    return descriptors;
  });
  if (runtime?.registerBotMcp) context.effect(() => runtime.registerBotMcp!(source));

  // Transient command, private plugin state. No configuration is copied into a
  // browser snapshot, command receipt, replayable event, or generated home file.
  context.command<LocalMcpList>('bots.localMcp', {
    access: 'authenticated',
    execute(input, { identity }) {
      const parsed = request.safeParse(input);
      if (!parsed.success) throw new AorkError('BOT_MCP_INVALID', '请检查本机 MCP 服务名称、命令、参数和环境变量。', 400);
      const data = parsed.data;
      const principal = identity!;
      return context.transactions.run(tx => {
        const bot = requireBot(store.load(principal, tx), data.botId);
        const available = !!runtime?.registerBotMcp && !!bot.homeDirectory;
        const list = load(principal, bot.id);
        const target = bot.targetWorkspaceId && workspaces.getWorkspace(bot.targetWorkspaceId, tx);
        const workspace = target && !target.managedBy ? target : undefined;
        const values = workspace ? loadVariables(principal, workspace.id) : [];
        if ('workspaceId' in data && (!workspace || data.workspaceId !== workspace.id || !bot.homeDirectory))
          throw new AorkError('BOT_MCP_CHANGED', '关联工作区已更改，请重新打开设置。', 409);
        if (data.action === 'setVariable' || data.action === 'deleteVariable') {
          if (data.action === 'setVariable') {
            if (values.length >= 32 || values.some(v => v.name.toLowerCase() === data.variable.name.toLowerCase()))
              throw new AorkError('BOT_MCP_VARIABLE', '名称已存在或达到 32 项上限。请先删除旧变量，重新添加后需再次授权。', 409);
            values.push({ ...data.variable, id: randomUUID() });
          } else {
            const index = values.findIndex(v => v.id === data.variableId);
            if (index < 0) throw new AorkError('BOT_MCP_CHANGED', '变量已删除，请刷新。', 409);
            values.splice(index, 1);
          }
          context.state.set(variableKey(principal, data.workspaceId), JSON.stringify(values));
        } else if (data.action === 'add') {
          if (!available) throw unavailable();
          if (list.length + data.servers.length > 8 || Buffer.byteLength(JSON.stringify([...list, ...data.servers])) > 65536)
            throw new AorkError('BOT_MCP_LIMIT', '最多保存 8 个本机服务，配置总量不超过 64 KiB。', 409);
          for (const server of data.servers) {
            if (list.some(item => item.name.toLowerCase() === server.name.toLowerCase()))
              throw new AorkError('BOT_MCP_EXISTS', '服务名称已存在，请更换名称。', 409);
            list.push({ ...server, id: randomUUID(), enabled: false, grants: [] });
          }
        } else if (data.action !== 'list') {
          const index = list.findIndex(item => item.id === data.id);
          if (index < 0) throw new AorkError('BOT_MCP_MISSING', '服务已移除，请刷新列表。', 404);
          if (data.action === 'delete') list.splice(index, 1);
          else if (data.action === 'grant') {
            const server = list[index]!;
            const variable = values.find(v => v.id === data.variableId);
            if (!variable) throw new AorkError('BOT_MCP_CHANGED', '变量已删除，请刷新。', 409);
            if (data.allowed && Object.keys(server.env).some(name => name.toLowerCase() === variable.name.toLowerCase()))
              throw new AorkError('BOT_MCP_CONFLICT', '服务中已配置同名环境变量，不能重复授权。', 409);
            const grants = server.grants.filter(id => id !== variable.id && values.some(v => v.id === id));
            server.grants = data.allowed ? [...grants, variable.id] : grants;
          } else {
            if (data.enabled && !available) throw unavailable();
            list[index]!.enabled = data.enabled;
          }
        }
        if (data.action !== 'list') {
          context.state.set(key(principal, bot.id), JSON.stringify(list));
          context.publishEvents(tx, principal, changed(bot.id), events);
        }
        return { available,
          ...(workspace && { workspace: { id: workspace.id, name: workspace.name, variables: values.map(({ id, name }) => ({ id, name })) } }),
          servers: list.map(({ id, name, args, env, enabled, grants }) => ({
            id, name, enabled, argCount: args.length, variables: Object.keys(env),
            grants: grants.filter(grant => values.some(v => v.id === grant)),
          })),
        };
      });
    },
  });
  return {
    resetGrants(_tx: SyncTransaction, principal: string, botId: string) {
      const records = load(principal, botId);
      if (records.some(server => server.grants.length))
        context.state.set(key(principal, botId), JSON.stringify(records.map(server => ({ ...server, grants: [] }))));
    },
    remove(_tx: SyncTransaction, principal: string, botId: string) {
      context.state.set(key(principal, botId), null);
    },
  };
}
