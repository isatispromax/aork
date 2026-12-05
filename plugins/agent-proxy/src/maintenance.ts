/**
 * agent-proxy 维护入口（LocalMaintenancePlugin 形态，先例 auth-single-user/src/maintenance.ts:5；
 * 经 kernel maintainPlugin（kernel/index.ts:403-411）在不激活服务端的前提下加载，与宿主
 * 共享同一份数据锁）。
 *
 * action='recoverLive'：按 <插件状态目录>/live-state.json 的 pending 记录回滚用户全局
 * live 文件——只有二期「接管外部终端」（server/takeover.ts 的写入入口）会产生
 * live-state.json。MVP 环境注入从不触碰用户 live 文件：activate 期未登记状态目录
 * （TAKEOVER_STATE_KEY 缺席）或文件不存在时是显式 no-op（返回动作回执）；若发现确有
 * 未完成的接管操作（例如来自二期开发构建），在回执里如实列出 pending 供维护者处理，
 * recovered 保持 0（前滚恢复由 takeover.recoverPendingLiveWrites 在二期落地）。
 */
import { AorkError } from '@aork/sdk';
import type { LocalMaintenancePlugin } from '@aork/sdk/server';
import { inspectPendingLiveWrites, TAKEOVER_STATE_KEY } from './server/takeover.js';

export const maintain: LocalMaintenancePlugin['maintain'] = (context, action) => {
  if (action !== 'recoverLive') throw new AorkError('MAINTENANCE_ACTION_INVALID', `不支持的 agent-proxy 维护动作：${action}`);
  // 维护上下文没有 directories（kernel:403-411 只传 {pluginId, state}）；插件状态目录
  // 由 activate 期经 takeover.noteTakeoverStateDirectory 登记。MVP 从未登记 → 无从恢复。
  const stateDirectory = context.state.get<string>(TAKEOVER_STATE_KEY);
  if (typeof stateDirectory !== 'string' || stateDirectory === '') return { action, recovered: 0 };
  const pending = inspectPendingLiveWrites(stateDirectory);
  return pending.length > 0 ? { action, recovered: 0, pending } : { action, recovered: 0 };
};
