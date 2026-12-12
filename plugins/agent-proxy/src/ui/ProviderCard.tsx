/**
 * 供应商卡片（源：/home/isatis/gh/cc-switch/src/components/providers/ProviderCard.tsx 裁剪移植）。
 * 裁掉额度查询 / OAuth 账号行 / 用量脚本段与右侧额度列（aork 的 overview 没有按 provider
 * 的用量/延迟投影，右侧信息列只留卡片动作）。模式色边框与淡底、官方 / 需要路由 / P 序号 /
 * HealthChip（overview 的 provider_health 经 runtimeOf 投影，队列 + 服务运行时显示）、
 * 拖拽把手、定宽主操作位、⋯菜单照搬。
 */
import { useMemo } from 'react';
import type { DraggableAttributes, DraggableSyntheticListeners } from '@dnd-kit/core';
import type { AgentId } from '../contracts.js';
import type { Provider } from '../shared/types.js';
import { extractProviderBaseUrl } from '../shared/codex/toml.js';
import { supportsConnectivityCheck, resolveCodexOfficialIdentity } from '../shared/providerCapabilities.js';
import { ChipBadge, joinClasses, PROXY_UI_TEXT, type CardChip, type CardPresentation } from './shared.js';
import styles from './proxy.module.css';
import { BrandIcon, brandIconNeedsLightBacking } from './brandIcons.js';
import { ProviderCardActions } from './ProviderCardActions.js';

export interface DragHandleProps {
  attributes: DraggableAttributes;
  listeners: DraggableSyntheticListeners;
  isDragging: boolean;
}

/** 队列健康芯片（HealthChip）：0 失败=正常；仍在半开=降级；熔断打开=熔断
 * （cc-switch zh.json health.operational/degraded/circuitOpen）。 */
function HealthChip({ consecutiveFailures, isHealthy }: { consecutiveFailures: number; isHealthy?: boolean }): ReturnType<typeof ChipBadge> {
  const chip: CardChip =
    consecutiveFailures === 0
      ? { key: 'health', label: PROXY_UI_TEXT.health.operational, tone: 'success' }
      : isHealthy !== false
        ? { key: 'health', label: PROXY_UI_TEXT.health.degraded, tone: 'warning' }
        : { key: 'health', label: PROXY_UI_TEXT.health.circuitOpen, tone: 'danger', title: '连续失败次数达到阈值，熔断器已打开；恢复后自动放行' };
  return <ChipBadge chip={chip} />;
}

/** 卡片副标题：备注 > 官网 > 从配置解析出的请求地址 > 兜底文案（extractApiUrl 移植）。 */
function resolveDisplayUrl(provider: Provider, fallbackText: string): string {
  if (provider.notes?.trim()) return provider.notes.trim();
  if (provider.websiteUrl) return provider.websiteUrl;
  return extractProviderBaseUrl(provider.settingsConfig) ?? fallbackText;
}

export interface ProviderCardProps {
  provider: Provider;
  agent: AgentId | 'codebuddy';
  subtitle?: string | undefined;
  /** 卡片怎么画：模式色、状态 / 按钮、徽标（由列表按模式算好）。 */
  presentation: CardPresentation;
  onEdit: (provider: Provider) => void;
  onDelete?: (provider: Provider) => void;
  onDuplicate?: (provider: Provider) => void;
  onTest?: (provider: Provider) => void;
  isTesting?: boolean;
  dragHandleProps?: DragHandleProps;
}

export function ProviderCard({ provider, agent, subtitle, presentation, onEdit, onDelete, onDuplicate, onTest, isTesting, dragHandleProps }: ProviderCardProps) {
  const fallbackUrlText = '未配置接口地址';
  const displayUrl = useMemo(() => subtitle ?? resolveDisplayUrl(provider, fallbackUrlText), [provider, subtitle]);
  const codexIdentity = agent === 'codebuddy' ? null : resolveCodexOfficialIdentity(agent, provider);
  // Codex 官方账号卡（无 category、按身份认）：副标题写「随 Codex CLI 当前登录变化」。
  const isCodexNativeLogin = codexIdentity === 'native_login';

  const health = presentation.showHealth ? presentation.runtime?.health : undefined;
  // 图标适配后仍带近黑笔画的（多色图标里的深色细节），深色主题下垫白底免得看不见
  // （cc-switch ProviderIconBox needsLightBacking 同语义）。
  const iconNeedsBacking = brandIconNeedsLightBacking(provider.icon);

  return (
    <div
      className={joinClasses(
        styles.card,
        presentation.tone === 'direct' && styles.cardDirect,
        presentation.tone === 'route' && styles.cardRoute,
        presentation.dim && styles.cardDim,
        dragHandleProps?.isDragging && styles.cardDragging,
      )}
    >
      <div className={styles.cardRow}>
        {dragHandleProps ? (
          <button
            type="button"
            className={joinClasses(styles.dragHandle, dragHandleProps.isDragging && styles.dragHandleActive)}
            aria-label="拖拽排序"
            {...dragHandleProps.attributes}
            {...dragHandleProps.listeners}
          >
            <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true" fill="currentColor">
              <circle cx="3" cy="3" r="1.4" />
              <circle cx="9" cy="3" r="1.4" />
              <circle cx="3" cy="8" r="1.4" />
              <circle cx="9" cy="8" r="1.4" />
              <circle cx="3" cy="13" r="1.4" />
              <circle cx="9" cy="13" r="1.4" />
            </svg>
          </button>
        ) : (
          <span className={styles.dragPlaceholder} />
        )}

        <span
          className={joinClasses(styles.providerIcon, presentation.dim && styles.providerIconDim, iconNeedsBacking && styles.providerIconBacking)}
          style={provider.iconColor ? { color: provider.iconColor } : undefined}
          aria-hidden="true"
        >
          <BrandIcon name={provider.icon} fallbackName={provider.name} size={16} />
        </span>

        <div className={styles.cardMain}>
          <div className={styles.cardTitleRow}>
            <h3 className={joinClasses(styles.cardTitle, presentation.dim && styles.cardTitleDim)} title={provider.name}>
              {provider.name}
            </h3>
            {presentation.chips.map(chip => (
              <ChipBadge key={chip.key} chip={chip} />
            ))}
            {presentation.showHealth && health && <HealthChip consecutiveFailures={health.consecutiveFailures} isHealthy={health.isHealthy} />}
          </div>

          {isCodexNativeLogin ? (
            <div className={styles.cardSubtitle} title={provider.notes}>
              {provider.notes?.trim() || '账号会随 Codex CLI 当前登录变化'}
            </div>
          ) : (
            displayUrl && (
              <div className={styles.cardSubtitle} title={displayUrl}>
                <span className={styles.cardSubtitleText}>{displayUrl}</span>
              </div>
            )
          )}
        </div>

        <div className={styles.cardSide}>
          <ProviderCardActions
            providerName={provider.name}
            presentation={presentation}
            onEdit={() => onEdit(provider)}
            onDelete={onDelete ? () => onDelete(provider) : undefined}
            onDuplicate={onDuplicate ? () => onDuplicate(provider) : undefined}
            onTest={onTest && agent !== 'codebuddy' && supportsConnectivityCheck(agent, provider) ? () => onTest(provider) : undefined}
            isTesting={Boolean(isTesting)}
          />
        </div>
      </div>
    </div>
  );
}
