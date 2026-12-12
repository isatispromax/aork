/**
 * 供应商卡片列表（源：/home/isatis/gh/cc-switch/src/components/providers/ProviderList.tsx
 * 裁剪移植）：⌘F 搜索（名称/备注/官网/请求地址）+ 分区渲染 + @dnd-kit 拖拽排序 + 空状态。
 * TanStack → useDragSort 内的 runtime.command；搜索框经 searchSlot portal 到页面层模式行的
 * 槽位（cc searchSlot 同缝），开关由页头按钮与 ⌘F 共用（页面层 searchOpen 下发）。
 */
import { useCallback, useMemo, type CSSProperties, type ReactNode } from 'react';
import { DndContext, closestCenter, type Modifier } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import type { UiRuntime } from '@aork/sdk/client';
import type { AgentId } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { extractProviderBaseUrl } from '../shared/codex/toml.js';
import {
  buildSwitchSections,
  HelpTip,
  type CardPresentation,
  type ProviderSection,
  type SwitchModeInput,
} from './shared.js';
import { useDragSort } from './useDragSort.js';
import { useStreamCheck } from './useStreamCheck.js';
import { ProviderCard, type DragHandleProps } from './ProviderCard.js';
import { ProviderEmptyState } from './ProviderEmptyState.js';
import { useProviderSearch } from './ProviderSearch.js';
import styles from './proxy.module.css';

export type SwitchModeProps = Omit<SwitchModeInput, 'agent' | 'providers'>;

const verticalDragModifiers: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];

export interface ProviderListProps {
  agent: AgentId;
  providers: Provider[];
  runtime: UiRuntime;
  onEdit: (provider: Provider) => void;
  onDelete: (provider: Provider) => void;
  onDuplicate: (provider: Provider) => void;
  onCreate?: (() => void) | undefined;
  /** 切换式应用的分区输入：按查看的模式算卡片（含 runtimeOf 卡片脚注投影）。 */
  switchMode?: SwitchModeProps | undefined;
  isLoading?: boolean | undefined;
  /** 搜索面板开关由页头按钮控制时传入；不传则列表自己管（只能 ⌘F 打开）。 */
  searchOpen?: boolean | undefined;
  onSearchOpenChange?: ((open: boolean) => void) | undefined;
  /** 模式行右端的搜索槽挂载点（页面层下发）：搜索框 portal 到那里（cc searchSlot 同缝）。
   * 不传时搜索框不渲染（只能 ⌘F 聚焦已打开的输入框）。 */
  searchSlot?: HTMLDivElement | null | undefined;
}

export function ProviderList({ agent, providers, runtime, onEdit, onDelete, onDuplicate, onCreate, switchMode, isLoading = false, searchOpen, onSearchOpenChange, searchSlot }: ProviderListProps): ReactNode {
  const { checkProvider, isChecking } = useStreamCheck(agent, runtime);
  const providersById = useMemo(() => Object.fromEntries(providers.map(provider => [provider.id, provider])), [providers]);
  const { sortedProviders, sensors, handleDragEnd } = useDragSort(providersById, agent, runtime);

  const { searchKeyword, searchField } = useProviderSearch({ searchOpen, onSearchOpenChange, searchSlot });

  // 每家可被搜到的文字：名称、备注、官网、请求地址（请求地址要解析配置，只随列表变化重算）
  const searchIndex = useMemo(
    () =>
      sortedProviders.map(provider => ({
        provider,
        text: [provider.name, provider.notes, provider.websiteUrl, extractProviderBaseUrl(provider.settingsConfig)].filter(Boolean).join('\n').toLowerCase(),
      })),
    [sortedProviders],
  );

  const filteredProviders = useMemo(() => {
    const keyword = searchKeyword;
    if (!keyword) return sortedProviders;
    return searchIndex.filter(entry => entry.text.includes(keyword)).map(entry => entry.provider);
  }, [searchKeyword, searchIndex, sortedProviders]);

  const sections = useMemo<ProviderSection[]>(() => {
    if (!switchMode) {
      return [
        {
          key: 'all',
          items: filteredProviders.map(provider => ({
            provider,
            presentation: {
              chips: [],
              buttons: [],
            } satisfies CardPresentation,
          })),
        },
      ];
    }
    // 队列按没过滤的全部供应商剔掉已不存在的 id：序号和上下移要按完整队列算，搜索只决定画哪些卡
    const known = new Set(sortedProviders.map(provider => provider.id));
    return buildSwitchSections({
      ...switchMode,
      agent,
      providers: filteredProviders,
      queue: switchMode.queue.filter(id => known.has(id)),
    });
  }, [switchMode, agent, filteredProviders, sortedProviders]);

  const handleTest = useCallback(
    (provider: Provider) => {
      void checkProvider(provider.id, provider.name);
    },
    [checkProvider],
  );

  if (isLoading) {
    return (
      <div className={styles.skeletonList}>
        {[0, 1, 2].map(index => (
          <div key={index} className={styles.skeletonCard} aria-hidden="true" />
        ))}
      </div>
    );
  }

  if (sortedProviders.length === 0) {
    return <ProviderEmptyState onCreate={onCreate} />;
  }

  const renderCard = (provider: Provider, presentation: CardPresentation) => (
    <SortableProviderCard
      key={`${agent}:${provider.id}`}
      provider={provider}
      agent={agent}
      presentation={presentation}
      onEdit={onEdit}
      onDelete={onDelete}
      onDuplicate={onDuplicate}
      onTest={handleTest}
      isTesting={isChecking(provider.id)}
    />
  );

  // 关闭反向动画：isSearchOpen=false 后先播 150ms 退场再卸载（减弱动效时 CSS 直接关）。
  return (
    <div className={styles.listRoot}>
      {searchField}

      {filteredProviders.length === 0 ? (
        <div className={styles.noSearchResults}>没有符合搜索条件的供应商。</div>
      ) : (
        <DndContext sensors={sensors} modifiers={verticalDragModifiers} collisionDetection={closestCenter} onDragEnd={event => void handleDragEnd(event)}>
          {sections.map((section, index) => (
            <section key={section.key} className={styles.listSection}>
              {section.title && (
                <div className={styles.sectionHeader}>
                  <h2 className={styles.listSectionTitle}>{section.title}</h2>
                  {section.help && (
                    <HelpTip title={section.help.title}>{section.help.body}</HelpTip>
                  )}
                </div>
              )}
              {section.items.length === 0 && section.emptyText ? (
                <div className={styles.sectionEmpty}>{section.emptyText}</div>
              ) : (
                <SortableContext items={section.items.map(item => item.provider.id)} strategy={verticalListSortingStrategy}>
                  <div className={styles.listItems}>
                    {section.items.map(item => renderCard(item.provider, item.presentation))}
                  </div>
                </SortableContext>
              )}
              {index < sections.length - 1 && <div className={styles.sectionGap} />}
            </section>
          ))}
        </DndContext>
      )}
    </div>
  );
}

interface SortableProviderCardProps {
  provider: Provider;
  agent: AgentId;
  presentation: CardPresentation;
  onEdit: (provider: Provider) => void;
  onDelete: (provider: Provider) => void;
  onDuplicate: (provider: Provider) => void;
  onTest?: (provider: Provider) => void;
  isTesting: boolean;
}

function SortableProviderCard(props: SortableProviderCardProps): ReactNode {
  const { setNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({ id: props.provider.id });

  // @dnd-kit/utilities 的 CSS.Translate 不在插件依赖里：等价手写平移（dnd-kit 排序
  // 只用 x/y，scale 恒为 1）。
  const translate = transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined;
  const style: CSSProperties = {
    transform: translate,
    transition,
    position: 'relative',
    zIndex: isDragging ? 10 : undefined,
  };

  return (
    <div ref={setNodeRef} style={style}>
      <ProviderCard
        {...props}
        dragHandleProps={{ attributes, listeners, isDragging }}
      />
    </div>
  );
}
