/**
 * 模型输入 + 拉取下拉（源：/home/isatis/gh/cc-switch/src/components/providers/forms/shared/
 * ModelInputWithFetch.tsx + FetchedModelPicker.tsx 合并裁剪）：有数据时显示可搜索下拉、
 * 拉取中显示旋转态、其余显示获取按钮。服务端 fetchModels 命令提供数据。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { joinClasses } from '../shared.js';
import styles from '../proxy.module.css';

/** 服务端 fetchModels 命令的单行结果（lib/api/model-fetch FetchedModel 裁剪形）。 */
export interface FetchedModel {
  id: string;
  name?: string;
  contextWindow?: number | null;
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
}

export function ModelInputWithFetch({ id, value, onChange, placeholder, fetchedModels, isLoading, onFetch }: ModelInputWithFetchProps): ReactNode {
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
        <ModelDropdown models={fetchedModels} onSelect={onChange} />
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
 * 可搜索模型下拉（FetchedModelPicker 裁剪）：原生触发按钮 + portal 浮层 + 过滤输入，
 * Esc 关闭、点击外部关闭、选中回填输入框。
 */
export function ModelDropdown({ models, onSelect }: { models: FetchedModel[]; onSelect: (modelId: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return models.slice(0, 200);
    return models.filter(model => `${model.id} ${model.name ?? ''}`.toLowerCase().includes(needle)).slice(0, 200);
  }, [models, query]);

  useEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    if (anchor) {
      const box = anchor.getBoundingClientRect();
      setRect({ top: box.bottom + 4, left: Math.max(8, box.right - 320), width: Math.min(320, box.width + 160) });
    }
    const onDocClick = (event: MouseEvent) => {
      if (panelRef.current && event.target instanceof Node && !panelRef.current.contains(event.target) && anchorRef.current && !anchorRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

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
        rect &&
        createPortal(
          <div ref={panelRef} role="listbox" aria-label="模型列表" className={styles.modelDropdown} style={{ top: rect.top, left: rect.left, width: rect.width }}>
            <div className={styles.modelDropdownSearch}>
              <input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索模型…" className={joinClasses(styles.textInput, styles.modelDropdownInput)} aria-label="搜索模型" />
            </div>
            <div className={styles.modelDropdownList}>
              {filtered.map(model => {
                const detail = model.name && model.name !== model.id ? model.name : model.contextWindow ? `上下文 ${model.contextWindow}` : undefined;
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className={styles.modelDropdownItem}
                    onClick={() => {
                      onSelect(model.id);
                      setOpen(false);
                    }}
                  >
                    <span className={styles.modelDropdownId}>{model.id}</span>
                    {detail && <span className={styles.modelDropdownDetail}>{detail}</span>}
                  </button>
                );
              })}
              {filtered.length === 0 && <div className={styles.modelDropdownEmpty}>没有匹配的模型</div>}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
