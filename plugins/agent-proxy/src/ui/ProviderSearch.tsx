/**
 * 供应商搜索（源：cc-switch ProviderList searchField）。继续使用现有页头槽位，供支持路由的
 * 供应商列表和 CodeBuddy 的直连供应商列表复用。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isTextEditableTarget, joinClasses } from './shared.js';
import styles from './proxy.module.css';

export function useProviderSearch({ searchOpen, onSearchOpenChange, searchSlot, placeholder = '按名称/备注/网址搜索供应商...', title = '根据名称、备注、官网和请求地址匹配结果。 按 Esc 关闭' }: {
  searchOpen?: boolean | undefined;
  onSearchOpenChange?: ((open: boolean) => void) | undefined;
  searchSlot?: HTMLDivElement | null | undefined;
  placeholder?: string | undefined;
  title?: string | undefined;
}) {
  const [searchTerm, setSearchTerm] = useState('');
  const [innerSearchOpen, setInnerSearchOpen] = useState(false);
  const isSearchOpen = searchOpen ?? innerSearchOpen;
  const setIsSearchOpen = onSearchOpenChange ?? setInnerSearchOpen;
  // 搜索框退场动画的渲染锁：关闭后先播 150ms 反向再卸载（hooks 保持在早退分支之前）。
  const [renderSearch, setRenderSearch] = useState(isSearchOpen);
  useEffect(() => {
    if (isSearchOpen) {
      setRenderSearch(true);
      return;
    }
    const timer = window.setTimeout(() => setRenderSearch(false), 160);
    return () => window.clearTimeout(timer);
  }, [isSearchOpen]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusSearch = useCallback(() => {
    const input = searchInputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
    input.scrollIntoView?.({ block: 'nearest' });
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === 'f') {
        // 正在输入框/可编辑区域中时不抢占 Ctrl+F（例如预设选择器的搜索框）。
        if (isTextEditableTarget(document.activeElement)) return;
        event.preventDefault();
        if (isSearchOpen) focusSearch();
        else setIsSearchOpen(true);
        return;
      }
      if (key === 'escape') setIsSearchOpen(false);
    };
    globalThis.addEventListener('keydown', handleKeyDown);
    return () => globalThis.removeEventListener('keydown', handleKeyDown);
  }, [setIsSearchOpen, isSearchOpen, focusSearch]);

  useEffect(() => {
    if (isSearchOpen) {
      const frame = requestAnimationFrame(focusSearch);
      return () => cancelAnimationFrame(frame);
    }
  }, [isSearchOpen, focusSearch]);

  // 搜索框（cc ProviderList searchField）：portal 到页面层模式行的槽位；打开 150ms 淡入
  // 右移 8px，关闭反向（减弱动效时关）；关闭后保留搜索词但不过滤。
  const searchField = (
    <div className={joinClasses(styles.searchField, !isSearchOpen && styles.searchFieldClosing)}>
      <svg className={styles.searchGlyph} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input
        ref={searchInputRef}
        value={searchTerm}
        onChange={event => setSearchTerm(event.target.value)}
        placeholder={placeholder}
        aria-label="搜索供应商"
        title={title}
        className={joinClasses(styles.textInput, styles.searchInput)}
      />
      {searchTerm && (
        <button type="button" className={styles.searchClear} onClick={() => setSearchTerm('')}>
          清除
        </button>
      )}
      <button type="button" className={styles.searchClose} onClick={() => setIsSearchOpen(false)} aria-label="关闭供应商搜索">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );

  return {
    searchKeyword: isSearchOpen ? searchTerm.trim().toLowerCase() : '',
    searchField: searchSlot && renderSearch ? createPortal(searchField, searchSlot) : null,
  };
}
