/**
 * 供应商拖拽排序（源：/home/isatis/gh/cc-switch/src/hooks/useDragSort.ts 裁剪移植）。
 * - TanStack mutation / invalidateQueries → runtime.command('agentProxy.reorderProviders')
 *   + runtime.query(overview) 刷新；托盘菜单 / 故障转移失效段随宿主能力裁掉
 *   （aork 侧故障转移顺序本就派生自 sort_index，引擎读最新快照即可）。
 * - 排序口径不变：sortIndex → createdAt → 名称 localeCompare（中文 locale）。
 */
import { useCallback, useMemo } from 'react';
import { KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentId } from '../contracts.js';
import { AGENT_PROXY } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { toast } from './shared.js';

const zhCollator = new Intl.Collator(['zh-Hans-u-co-pinyin', 'en'], { sensitivity: 'base', numeric: true });

export function useDragSort(providers: Record<string, Provider>, agent: AgentId, runtime: UiRuntime) {
  const sortedProviders = useMemo(() => {
    return Object.values(providers).sort((a, b) => {
      if (a.sortIndex !== undefined && b.sortIndex !== undefined) return a.sortIndex - b.sortIndex;
      if (a.sortIndex !== undefined) return -1;
      if (b.sortIndex !== undefined) return 1;
      const timeA = a.createdAt ?? 0;
      const timeB = b.createdAt ?? 0;
      if (timeA && timeB && timeA !== timeB) return timeA - timeB;
      return zhCollator.compare(a.name, b.name);
    });
  }, [providers]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = useCallback(
    async (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;

      const oldIndex = sortedProviders.findIndex(provider => provider.id === active.id);
      const newIndex = sortedProviders.findIndex(provider => provider.id === over.id);
      if (oldIndex === -1 || newIndex === -1) return;

      const reordered = arrayMove(sortedProviders, oldIndex, newIndex);
      const updates = reordered.map((provider, index) => ({ id: provider.id, sortIndex: index }));
      const payload = { agent, updates };
      const commandId = `agentProxy.reorderProviders:${agent}:${updates.map(update => `${update.id}@${update.sortIndex}`).join(',')}`;

      try {
        await runtime.command(AGENT_PROXY.durableCommands.reorderProviders, payload, commandId);
        // 排序已落库；overview 快照由事件流刷新，这里做一次保底拉取。
        await runtime.query(AGENT_PROXY.queries.overview, { cache: 'reload' }).catch(() => undefined);
        toast.success('排序已更新');
      } catch (error) {
        console.error('Failed to update provider sort order', error);
        // 排序可能已经存下、只是聚合名单没发布成：按库里的顺序重画，再拖一次会重试发布。
        await runtime.query(AGENT_PROXY.queries.overview, { cache: 'reload' }).catch(() => undefined);
        toast.error('排序更新失败');
      }
    },
    [sortedProviders, agent, runtime],
  );

  return { sortedProviders, sensors, handleDragEnd };
}
