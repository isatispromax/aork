/**
 * 模型输入 + 拉取下拉（源：/home/isatis/gh/cc-switch/src/components/providers/forms/shared/
 * ModelInputWithFetch.tsx + shared/ModelDropdown.tsx 合并裁剪）：有数据时显示可搜索
 * 分组下拉、拉取中显示旋转态、其余显示获取按钮。服务端 fetchModels 命令提供数据。
 * 下拉照 cc ModelDropdown：按 ownedBy 分组（缺省 Other，组名排序），搜索同时匹配
 * 模型 ID 与厂商名，项只显示模型 ID，弹层宽 288px、列表最高 256px、右对齐锚点。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

/** 服务端 fetchModels 命令的单行结果（lib/api/model-fetch FetchedModel 裁剪形：
 * 服务端只返回 id/ownedBy，name/contextWindow 并无数据源，不显示附注列）。 */
export interface FetchedModel {
  id: string;
  ownedBy?: string | null;
}

export interface ModelInputWithFetchProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  fetchedModels: FetchedModel[];
  isLoading: boolean;
  /** 传入时显示获取按钮；不传时只在有数据后显示下拉。 */
  onFetch?: (() => void) | undefined;
  /** 从下拉选中模型时回调（与 onChange 同时触发；模型参数自动补全的挂点）。 */
  onModelSelect?: ((modelId: string) => void) | undefined;
}

export function ModelInputWithFetch({ id, value, onChange, placeholder, fetchedModels, isLoading, onFetch, onModelSelect }: ModelInputWithFetchProps): ReactNode {
  // Models available: Input + searchable dropdown
  if (fetchedModels.length > 0) {
    return (
      <div className={styles.inlineGroup}>
        <input
          id={id}
          type="text"
          value={value}
          onChange={event => onChange(event.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          className={joinClasses(styles.textInput, styles.inlineGrow)}
        />
        <ModelDropdown
          models={fetchedModels}
          onSelect={modelId => {
            onChange(modelId);
            onModelSelect?.(modelId);
          }}
        />
      </div>
    );
  }

  // 加载中: Input + Spinner
  if (isLoading) {
    return (
      <div className={styles.inlineGroup}>
        <input
          id={id}
          type="text"
          value={value}
          onChange={event => onChange(event.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          className={joinClasses(styles.textInput, styles.inlineGrow)}
        />
        <button type="button" className={joinClasses(styles.buttonNeutral, styles.iconBox)} disabled aria-label="正在获取模型列表">
          <Spinner />
        </button>
      </div>
    );
  }

  // 有 onFetch: Input + 获取按钮
  if (onFetch) {
    return (
      <div className={styles.inlineGroup}>
        <input
          id={id}
          type="text"
          value={value}
          onChange={event => onChange(event.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          className={joinClasses(styles.textInput, styles.inlineGrow)}
        />
        <button type="button" className={joinClasses(styles.buttonNeutral, styles.iconBox)} onClick={onFetch} aria-label="获取模型列表" title="获取模型列表">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3v12m0 0 4-4m-4 4-4-4M4 21h16" />
          </svg>
        </button>
      </div>
    );
  }

  // 无 onFetch: 纯 Input
  return (
    <input
      id={id}
      type="text"
      value={value}
      onChange={event => onChange(event.target.value)}
      placeholder={placeholder}
      autoComplete="off"
      className={styles.textInput}
    />
  );
}

function Spinner(): ReactNode {
  return (
    <svg className={styles.spin} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M12 3a9 9 0 1 0 9 9" strokeLinecap="round" />
    </svg>
  );
}

/**
 * 可搜索模型下拉（cc shared/ModelDropdown.tsx 移植）：原生触发按钮 + portal 浮层 +
 * 过滤输入，Esc 关闭、点击外部关闭、选中回填输入框。按 ownedBy 分组（缺省 Other），
 * 组名排序；搜索同时匹配模型 ID 与厂商名（厂商名作为关键字）；弹层 w-288、列表
 * max-h-256、右对齐锚点（对齐 cc 的 w-72 max-h-64 align=end）。
 */
export function ModelDropdown({ models, onSelect }: { models: FetchedModel[]; onSelect: (modelId: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState<CSSProperties>();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 按 ownedBy 分组；缺省 Other；组名排序（cc ModelDropdown:31-37 同规则）
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const grouped = new Map<string, FetchedModel[]>();
    for (const model of models) {
      const vendor = model.ownedBy || 'Other';
      if (
        needle &&
        !model.id.toLowerCase().includes(needle) &&
        !vendor.toLowerCase().includes(needle)
      ) {
        continue;
      }
      grouped.set(vendor, [...(grouped.get(vendor) ?? []), model]);
    }
    return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [models, query]);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const box = anchor.getBoundingClientRect();
      const width = Math.min(288, window.innerWidth - 16);
      const below = window.innerHeight - box.bottom - 12;
      const above = box.top - 12;
      const showAbove = below < 320 && above > below;
      setPosition({
        ...(showAbove ? { bottom: window.innerHeight - box.top + 4 } : { top: box.bottom + 4 }),
        left: Math.min(Math.max(8, box.right - width), window.innerWidth - width - 8),
        width,
        maxHeight: Math.max(0, Math.min(320, showAbove ? above : below)),
      });
    };
    updatePosition();
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      updatePosition();
    };
    const onDocClick = (event: MouseEvent) => {
      if (panelRef.current && event.target instanceof Node && !panelRef.current.contains(event.target) && anchorRef.current && !anchorRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  const select = (modelId: string): void => {
    onSelect(modelId);
    setOpen(false);
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={joinClasses(styles.buttonNeutral, styles.iconBox)}
        onClick={() => setOpen(previous => !previous)}
        aria-label="从已获取的列表中选择模型"
        aria-expanded={open}
        title="从已获取的列表中选择"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open &&
        position &&
        createPortal(
          <div ref={panelRef} role="listbox" aria-label="模型列表" className={joinClasses(styles.modelDropdown, styles.apScope)} style={position}>
            <div className={styles.modelDropdownSearch}>
              <input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索模型…" className={joinClasses(styles.textInput, styles.modelDropdownInput)} aria-label="搜索模型" />
            </div>
            <div className={styles.modelDropdownList}>
              {groups.map(([vendor, vendorModels]) => (
                <div key={vendor} role="group" aria-label={vendor} className={styles.modelDropdownGroup}>
                  <div className={styles.modelDropdownGroupHeading}>{vendor}</div>
                  {vendorModels.map(model => (
                    <button
                      key={model.id}
                      type="button"
                      role="option"
                      aria-selected={false}
                      className={styles.modelDropdownItem}
                      onClick={() => select(model.id)}
                    >
                      <span className={styles.modelDropdownId}>{model.id}</span>
                    </button>
                  ))}
                </div>
              ))}
              {groups.length === 0 && <div className={styles.modelDropdownEmpty}>没有匹配的模型</div>}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
