/**
 * 图标选择器（源：/home/isatis/gh/cc-switch/src/components/IconPicker.tsx 裁剪移植）：
 * 搜索 + 内置图标网格 + 清除选中；网格与瓷贴外观照搬（GRID_CLASS / tileClass 的原生等价）。
 *
 * 裁剪说明（icon-picker 条目 target 授权）：cc-switch 的「我的图标」库（上传 / 起名 /
 * 改名 / 删除 / 保存当前图标）依赖宿主的文件通道与服务端持久化存储；aork 插件服务端
 * 的命令面没有图标存储契约（contracts.ts AGENT_PROXY 命令清单、terminal 插件也不外借），
 * 按 target「无文件通道时先裁上传」整段裁掉——内置 SVG 映射经 brandIcons.tsx 随包打包，
 * 已覆盖常用厂商；图标名（provider.icon）之外的自定义图片通道等有服务端存储后再补。
 */
import { useMemo, useState, type ReactNode } from 'react';
import { BRAND_ICON_NAMES, BrandIcon } from './brandIcons.js';
import { joinClasses, PROXY_UI_TEXT } from './shared.js';
import styles from './proxy.module.css';

export interface IconPickerProps {
  /** 当前选中的图标名（空 = 未选，卡片画名称首字母兜底）。 */
  value: string;
  onValueChange: (icon: string) => void;
}

export function IconPicker({ value, onValueChange }: IconPickerProps): ReactNode {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const icons = useMemo(
    () => (needle ? BRAND_ICON_NAMES.filter(name => name.toLowerCase().includes(needle)) : BRAND_ICON_NAMES),
    [needle],
  );

  return (
    <div className={styles.iconPicker}>
      <div className={styles.field}>
        <label htmlFor="agent-proxy-icon-search" className={styles.fieldLabel}>
          {PROXY_UI_TEXT.iconPicker.search}
        </label>
        <div className={styles.iconPickerBar}>
          {/* 搜索不是表单改动：不登记未保存（cc data-unsaved-ignore 同语义） */}
          <input
            id="agent-proxy-icon-search"
            type="text"
            data-unsaved-ignore
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={PROXY_UI_TEXT.iconPicker.searchPlaceholder}
            aria-label={PROXY_UI_TEXT.iconPicker.search}
            className={styles.textInput}
          />
          {value && (
            <button type="button" data-unsaved-edit className={joinClasses(styles.buttonPrimary, styles.buttonNeutral, styles.buttonCompact)} onClick={() => onValueChange('')}>
              {PROXY_UI_TEXT.iconPicker.clear}
            </button>
          )}
        </div>
      </div>

      <section>
        <h3 className={styles.iconPickerHeading}>{PROXY_UI_TEXT.iconPicker.builtinIcons}</h3>
        {icons.length === 0 ? (
          <p className={styles.iconPickerEmpty}>{PROXY_UI_TEXT.iconPicker.noResults}</p>
        ) : (
          <div className={styles.iconGrid}>
            {icons.map(name => {
              const selected = value === name;
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={selected}
                  title={name}
                  className={joinClasses(styles.iconTile, selected && styles.iconTileSelected)}
                  onClick={() => onValueChange(name)}
                >
                  <span className={styles.iconTileBox} aria-hidden="true">
                    <BrandIcon name={name} fallbackName={name} size={26} />
                  </span>
                  <span className={styles.iconTileName}>{name}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
