import { Fragment, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {createPortal}from'react-dom';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent, ReactNode } from 'react';
import type { ClientPluginContext, UiExtension, UiRuntime, ViewProps } from '@aork/sdk/client';
import { AGENT_SETTINGS_SECTIONS } from '@aork/sdk/client';
import { conversationDisplaySchema, defaultConversationDisplay, defaultPreferences, defaultSettingsNav, openWorkbenchItem, preferencesSchema, readPreferences, WORKBENCH_INSPECTOR, WORKBENCH_INSPECTOR_TABS, WORKBENCH_OPEN_INSPECTOR, WORKBENCH_REOPEN_REPLY, WORKBENCH_REOPEN_SESSION, type ConversationDisplayMode, type WorkbenchPreferences, type SettingsNavPreferences, type ReadTrackerContext, type WorkbenchLayoutContext, type InspectorTabContext, type OpenInspectorRequest } from '@aork/contracts/workbench';
import { pendingIndexSchema, type PendingIndex } from '@aork/contracts/interaction';
import { SESSION_CREATE, sessionReferencesSchema } from '@aork/contracts/session';
import { readWorkbenchSelection, withWorkbenchSelection } from '@aork/contracts/workspace';
import { DockGlyph, DockIconButton, DockSurface, TAB_CONTENT_LIMIT, dockedPanes, emptyLayout, findTab, findTabByContent, findTabByKind, paneHasKind, useDockController, validateLayout } from '@aork/dock';
import type { DockController, DockOp, DockSettle, DockTabDescriptor, LayoutState, PaneId, TabId, TabRecord } from '@aork/dock';
import styles from './workbench.module.css';
import {observeReadableContent,type ReadableContentObserver}from'./read-visibility.js';
import { settingsGlyphs } from './settings-icons.js';
import { movedSettingsOrder, orderSettingsEntries, shiftedSettingsOrder } from './settings-nav.js';
import { MarkAllRepliesRead, NotificationCenter, useUnreadReplies } from './notification-center.js';
import { useSaved } from './saved-snapshot.js';
function useHash() { const [value, setValue] = useState(() => location.hash); useEffect(() => { const changed = () => setValue(location.hash); addEventListener('hashchange', changed); return () => removeEventListener('hashchange', changed); }, []); return value; }
function go(page: string) {
    const selection = withWorkbenchSelection(location.hash, {
        sessionId: null,
        creatingSession: false,
    });
    const values = new URLSearchParams(selection);
    values.set('page', page);
    location.hash = values.toString();
}
type LayoutContext = WorkbenchLayoutContext;
// Settings edits the saved defaults. Header controls on a phone only toggle a local drawer.
const SavedDefaults = createContext<Pick<LayoutContext, 'preferences' | 'save' | 'preferencesReady'> | undefined>(undefined);
function layoutContext(context: unknown): LayoutContext | undefined { return context && typeof context === 'object' && 'preferences' in context && preferencesSchema.safeParse(context.preferences).success && 'save' in context && typeof context.save === 'function' && 'narrow' in context && typeof context.narrow === 'boolean' ? context as LayoutContext : undefined; }
function useViewportWidth() {
    const [width, setWidth] = useState(() => window.innerWidth);
    useEffect(() => {
        const resize = () => setWidth(window.innerWidth);
        window.addEventListener('resize', resize);
        return () => window.removeEventListener('resize', resize);
    }, []);
    return width;
}
function InspectorResize({ width, min, max, resize }: { width: number; min: number; max: number; resize(width: number): void }) {
    const drag = useRef<{ x: number; width: number }>(null);
    function stop(event: PointerEvent<HTMLDivElement>) {
        drag.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    }
    return <div className={styles.resizeHandle} role="separator" tabIndex={0} aria-label="调整右侧栏宽度" aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
        onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0) return;
            drag.current = { x: event.clientX, width };
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.focus({ preventScroll: true });
        }}
        onPointerMove={event => {
            if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) resize(drag.current.width + drag.current.x - event.clientX);
        }}
        onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={event => {
            const next = { ArrowLeft: width + 24, ArrowRight: width - 24, Home: min, End: max }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            resize(next);
        }} />;
}
const overlaySelector = '[role="dialog"], [role="menu"], [role="listbox"]';

/** The Android shell gives the top layer first refusal of Back before navigating its WebView.
 * Route Escape to the layer itself, never to an underlying editor or terminal. */
function mobileBack(event: Event) {
    if (event.defaultPrevented) return;
    const modal = document.activeElement?.closest<HTMLDialogElement>('dialog[open]')
        ?? [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
    if (modal) {
        event.preventDefault();
        if (typeof modal.requestClose === 'function') modal.requestClose();
        else if (modal.dispatchEvent(new Event('cancel', { cancelable: true }))) modal.close();
        return;
    }
    const overlay = [...document.querySelectorAll<HTMLElement>(overlaySelector)]
        .filter(node => node.getClientRects().length && !node.closest('[inert]')).at(-1);
    if (!overlay) return;
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    if (!overlay.dispatchEvent(escape)) event.preventDefault();
}

/** Some WebViews resize only the visual viewport for the IME. Pinch zoom should still
 * magnify and pan the original layout, so do not reflow it while the page is zoomed. */
function useMobileViewport() {
    useLayoutEffect(() => {
        const viewport = window.visualViewport;
        const root = document.documentElement;
        const measure = () => {
            if (!viewport || viewport.scale !== 1) return;
            if (viewport.height < window.innerHeight - 1) root.style.setProperty('--aork-visible-height', viewport.height + 'px');
            else root.style.removeProperty('--aork-visible-height');
        };
        measure();
        window.addEventListener('aork:back', mobileBack);
        viewport?.addEventListener('resize', measure);
        window.addEventListener('resize', measure);
        return () => {
            window.removeEventListener('aork:back', mobileBack);
            viewport?.removeEventListener('resize', measure);
            window.removeEventListener('resize', measure);
            root.style.removeProperty('--aork-visible-height');
        };
    }, []);
}

function useDrawer(ref: React.RefObject<HTMLElement | null>, open: boolean, close: () => void) {
    const dismiss = useRef(close);
    dismiss.current = close;
    useEffect(() => {
        const node = ref.current;
        if (!open || !node) return;
        const before = document.activeElement as HTMLElement | null;
        const focusable = () => [...node.querySelectorAll<HTMLElement>('button,a,input,select,textarea,[tabindex="0"]')]
            .filter(item => !item.hasAttribute('disabled') && item.getClientRects().length);
        focusable()[0]?.focus({ preventScroll: true });
        const key = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing) return;
            if (event.key === 'Escape') {
                if (event.target instanceof Element && event.target.closest(overlaySelector + ',dialog') !== node) return;
                event.preventDefault();
                dismiss.current();
            }
            if (event.key !== 'Tab') return;
            const items = focusable();
            const first = items[0], last = items.at(-1);
            if (!items.length) event.preventDefault();
            else if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        };
        node.addEventListener('keydown', key);
        return () => {
            node.removeEventListener('keydown', key);
            if (before?.isConnected) before.focus({ preventScroll: true });
        };
    }, [open, ref]);
}
/** The semantic tokens the conversation uses (deepseek-harness's dsw aliases, renamed): text tiers, the
 * hover and selected fills, the business blue, state colours, menu and composer materials and the
 * radius scale. The first eight are the workbench's own; the rest are additive.
 *
 * Plugin-facing scales (values follow cc-switch's src/index.css so both UIs read alike): the
 * status families (success / warning / danger / info, each base + -text / -soft / -border), the
 * mode families (direct blue / route teal / stack purple, fill / text / soft / solid / on /
 * border), the action orange (solid controls), the inverse pill (tooltips), the focus ring,
 * motion durations, the type and control-height ladders and the shared shadows / overlay.
 * Status `-border` and dark `-soft` have no cc-switch counterpart in exactly that shape; they
 * follow that file's own derivations (mode borders = the fill, dark softs = translucent tints).
 * Everything here is a variable definition only — no global element rules. */
const light = {
  '--aork-background': '#f9fafb', '--aork-surface': '#ffffff', '--aork-text': '#0f1115', '--aork-muted': '#60646c', '--aork-border': '#e5e7eb', '--aork-accent': '#59759c', '--aork-user': '#edf3fe', '--aork-composer': '#ffffff',
  '--aork-text-secondary': '#4b5159', '--aork-text-tertiary': '#7b8088', '--aork-text-caption': '#a0a5ad', '--aork-border-strong': '#d5d8dd',
  '--aork-hover': 'color-mix(in srgb, #0f1115 6%, transparent)', '--aork-selected': 'color-mix(in srgb, #0f1115 10%, transparent)',
  '--aork-primary': '#2f6fed', '--aork-primary-fill': '#2f6fed', '--aork-primary-hover': '#245fd6', '--aork-on-primary': '#ffffff',
  '--aork-success': '#178a3a', '--aork-warning': '#a35a00', '--aork-error': '#c0392b', '--aork-code': '#f4f5f7',
  // 中性面：hover / 分段轨道 / 中性通知（cc-switch --bg-subtle；--aork-surface-muted 留给旧引用）
  '--aork-bg-subtle': '#efeff2',
  '--aork-surface-muted': '#efeff2',
  '--aork-menu': 'rgba(255, 255, 255, 0.97)', '--aork-menu-shadow': '0 12px 32px rgba(0, 0, 0, 0.16), 0 0 0 0.5px rgba(0, 0, 0, 0.08)',
  '--aork-shadow-composer': '0 1px 2px rgba(16, 24, 40, 0.06), 0 0 0 0.5px rgba(16, 24, 40, 0.1)', '--aork-shimmer': 'color-mix(in srgb, #0f1115 30%, transparent)',
  '--aork-radius-sm': '8px', '--aork-radius-md': '12px', '--aork-radius-lg': '16px', '--aork-radius-xl': '20px', '--aork-radius-panel': '28px',
  '--aork-font-code': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  // cc-switch 对齐：状态色四族（base 取 cc-switch success/warning/danger；info 由蓝族派生）
  // 玻璃面材质（cc-switch .glass；测速全屏面板内层）
  '--aork-glass-bg': 'rgba(255, 255, 255, 0.7)', '--aork-glass-border': 'rgba(0, 0, 0, 0.1)',
  '--aork-success-text': '#007634', '--aork-success-soft': '#e8f7ee', '--aork-success-border': 'color-mix(in srgb, #16a34a 40%, transparent)',
  '--aork-warning-text': '#a64a00', '--aork-warning-soft': '#fef3c7', '--aork-warning-border': 'color-mix(in srgb, #d97706 40%, transparent)',
  '--aork-danger': '#dc2626', '--aork-danger-text': '#b91c1c', '--aork-danger-soft': '#fee2e2', '--aork-danger-border': 'color-mix(in srgb, #dc2626 40%, transparent)',
  '--aork-info': '#3b82f6', '--aork-info-text': '#1d4ed8', '--aork-info-soft': '#e8f0fe', '--aork-info-border': 'color-mix(in srgb, #3b82f6 40%, transparent)',
  // 模式色：直连蓝、路由青绿（--*-border = 当前卡片边框，等于各自的 fill）、聚合紫六档
  '--aork-direct': '#0a84ff', '--aork-direct-text': '#0063c7', '--aork-direct-soft': '#eaf3ff', '--aork-direct-solid': '#0066cc', '--aork-direct-on': '#ffffff', '--aork-direct-border': '#0a84ff',
  '--aork-route': '#0d9488', '--aork-route-text': '#06726b', '--aork-route-soft': '#e7f6f4', '--aork-route-solid': '#0f766e', '--aork-route-on': '#ffffff', '--aork-route-border': '#0d9488',
  '--aork-stack': '#7c3aed', '--aork-stack-text': '#6d28d9', '--aork-stack-soft': '#f2ecfe', '--aork-stack-solid': '#6d28d9', '--aork-stack-on': '#ffffff', '--aork-stack-border': '#7c3aed',
  // 实心操作色（开关的开、勾选框、主按钮：bg / hover 档 / 实心上的白字 / 链接文字档 / soft 底）
  '--aork-action': '#f97316', '--aork-action-hover': '#ea620a', '--aork-action-on': '#ffffff', '--aork-action-text': '#c2410c', '--aork-action-soft': '#fff1e6',
  // 反色胶囊（悬停提示 / 深色小标签）
  '--aork-inverse-bg': '#18181b', '--aork-inverse-fg': '#ffffff', '--aork-inverse-hover': '#2e2e33',
  // 焦点环、控件关闭色、遮罩与阴影阶梯、动效时长
  '--aork-focus-ring': '#f97316', '--aork-control-off': '#888890', '--aork-overlay': 'rgba(9, 9, 11, 0.36)',
  '--aork-shadow-sm': '0 1px 2px rgba(16, 24, 40, 0.06)', '--aork-shadow-md': '0 4px 12px rgba(16, 24, 40, 0.08), 0 1px 3px rgba(16, 24, 40, 0.06)', '--aork-shadow-lg': '0 20px 40px rgba(16, 24, 40, 0.16), 0 4px 12px rgba(16, 24, 40, 0.08)',
  '--aork-duration-fast': '100ms', '--aork-duration-base': '150ms', '--aork-duration-slow': '200ms', '--aork-ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)',
  // 字号与行高阶梯、控件高度阶梯（紧凑档为默认；metric 为大数字仪表档，cc-switch 24/32·600）
  '--aork-fs-badge': '11px', '--aork-lh-badge': '16px', '--aork-fs-caption': '12px', '--aork-lh-caption': '18px', '--aork-fs-body': '13px', '--aork-lh-body': '20px',
  '--aork-fs-strong': '14px', '--aork-lh-strong': '20px', '--aork-fs-section': '15px', '--aork-lh-section': '22px', '--aork-fs-title': '16px', '--aork-lh-title': '24px', '--aork-fs-page': '18px', '--aork-lh-page': '26px',
  '--aork-fs-metric': '24px', '--aork-lh-metric': '32px',
  '--aork-height-control': '32px', '--aork-height-control-sm': '28px', '--aork-height-nav-row': '28px',
};
const dark = {
  '--aork-background': '#202020', '--aork-surface': '#181818', '--aork-text': '#e9e9e9', '--aork-muted': '#acacac', '--aork-border': '#343434', '--aork-accent': '#8cbaff', '--aork-user': '#1c467f', '--aork-composer': '#303030',
  '--aork-text-secondary': '#c9c9c9', '--aork-text-tertiary': '#9b9b9b', '--aork-text-caption': '#7c7c7c', '--aork-border-strong': '#4b4b4b',
  '--aork-hover': 'color-mix(in srgb, #e9e9e9 7%, transparent)', '--aork-selected': 'color-mix(in srgb, #e9e9e9 12%, transparent)',
  '--aork-primary': '#6ea8ff', '--aork-primary-fill': '#3d7dfc', '--aork-primary-hover': '#4f8dff', '--aork-on-primary': '#ffffff',
  '--aork-success': '#5ad383', '--aork-warning': '#f0b350', '--aork-error': '#f28b82', '--aork-code': '#262626',
  // 中性面：hover / 分段轨道 / 中性通知（cc-switch --bg-subtle；--aork-surface-muted 留给旧引用）
  '--aork-bg-subtle': '#26262a',
  '--aork-surface-muted': '#26262a',
  '--aork-menu': 'rgba(40, 40, 40, 0.97)', '--aork-menu-shadow': '0 12px 32px rgba(0, 0, 0, 0.55), 0 0 0 0.5px rgba(255, 255, 255, 0.1)',
  '--aork-shadow-composer': '0 1px 2px rgba(0, 0, 0, 0.4), 0 0 0 0.5px rgba(255, 255, 255, 0.1)', '--aork-shimmer': 'color-mix(in srgb, #ffffff 45%, transparent)',
  '--aork-radius-sm': '8px', '--aork-radius-md': '12px', '--aork-radius-lg': '16px', '--aork-radius-xl': '20px', '--aork-radius-panel': '28px',
  '--aork-font-code': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  // cc-switch 对齐：状态色四族（深色文字用亮档、soft 用半透明叠底、border 半透明）
  // 玻璃面材质（cc-switch .glass；测速全屏面板内层）
  '--aork-glass-bg': 'rgba(255, 255, 255, 0.05)', '--aork-glass-border': 'rgba(255, 255, 255, 0.1)',
  '--aork-success-text': '#5ad383', '--aork-success-soft': '#0f2b1a', '--aork-success-border': 'color-mix(in srgb, #4ade80 50%, transparent)',
  '--aork-warning-text': '#fcd34d', '--aork-warning-soft': '#33260a', '--aork-warning-border': 'color-mix(in srgb, #fbbf24 50%, transparent)',
  '--aork-danger': '#f87171', '--aork-danger-text': '#fca5a5', '--aork-danger-soft': '#3a1414', '--aork-danger-border': 'color-mix(in srgb, #f87171 50%, transparent)',
  '--aork-info': '#60a5fa', '--aork-info-text': '#93c5fd', '--aork-info-soft': 'rgba(96, 165, 250, 0.12)', '--aork-info-border': 'color-mix(in srgb, #60a5fa 50%, transparent)',
  // 模式色：深色压暗一档；--*-border = fill 半透明
  '--aork-direct': '#4a8fd9', '--aork-direct-text': '#8fb8e6', '--aork-direct-soft': 'rgba(74, 143, 217, 0.12)', '--aork-direct-solid': '#2f6db3', '--aork-direct-on': '#ffffff', '--aork-direct-border': 'color-mix(in srgb, #4a8fd9 50%, transparent)',
  '--aork-route': '#2a9d8f', '--aork-route-text': '#7cc4ba', '--aork-route-soft': 'rgba(42, 157, 143, 0.12)', '--aork-route-solid': '#1f7d72', '--aork-route-on': '#ffffff', '--aork-route-border': 'color-mix(in srgb, #2a9d8f 50%, transparent)',
  '--aork-stack': '#8b74d6', '--aork-stack-text': '#b5a6e3', '--aork-stack-soft': 'rgba(139, 116, 214, 0.12)', '--aork-stack-solid': '#6a52bf', '--aork-stack-on': '#ffffff', '--aork-stack-border': 'color-mix(in srgb, #8b74d6 50%, transparent)',
  // 实心操作色（深色实心块压暗一档，文字用亮档：bg / hover 档 / 白字 / 链接文字档 / soft 底）
  '--aork-action': '#ea580c', '--aork-action-hover': '#f06d1f', '--aork-action-on': '#ffffff', '--aork-action-text': '#fb923c', '--aork-action-soft': 'rgba(249, 115, 21, 0.12)',
  // 反色胶囊（深色反过来）
  '--aork-inverse-bg': '#f4f4f5', '--aork-inverse-fg': '#18181b', '--aork-inverse-hover': '#e4e4e7',
  // 焦点环（深色压低饱和度和亮度）、控件关闭色、遮罩与阴影阶梯、动效时长
  '--aork-focus-ring': '#d8783a', '--aork-control-off': '#6f6f77', '--aork-overlay': 'rgba(0, 0, 0, 0.55)',
  '--aork-shadow-sm': '0 0 0 1px rgba(255, 255, 255, 0.08), 0 1px 2px rgba(0, 0, 0, 0.4)', '--aork-shadow-md': '0 4px 12px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.4)', '--aork-shadow-lg': '0 20px 40px rgba(0, 0, 0, 0.5), 0 4px 12px rgba(0, 0, 0, 0.4)',
  '--aork-duration-fast': '100ms', '--aork-duration-base': '150ms', '--aork-duration-slow': '200ms', '--aork-ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)',
  // 字号与行高阶梯、控件高度阶梯（紧凑档为默认；metric 为大数字仪表档，cc-switch 24/32·600）
  '--aork-fs-badge': '11px', '--aork-lh-badge': '16px', '--aork-fs-caption': '12px', '--aork-lh-caption': '18px', '--aork-fs-body': '13px', '--aork-lh-body': '20px',
  '--aork-fs-strong': '14px', '--aork-lh-strong': '20px', '--aork-fs-section': '15px', '--aork-lh-section': '22px', '--aork-fs-title': '16px', '--aork-lh-title': '24px', '--aork-fs-page': '18px', '--aork-lh-page': '26px',
  '--aork-fs-metric': '24px', '--aork-lh-metric': '32px',
  '--aork-height-control': '32px', '--aork-height-control-sm': '28px', '--aork-height-nav-row': '28px',
};
/** The region's strip controls share the docking kit's stroke (16px frame, 15px drawn). */
function FullscreenGlyph() {
    return <DockGlyph><path d="M6 2.5H4A1.5 1.5 0 0 0 2.5 4v2M10 2.5h2A1.5 1.5 0 0 1 13.5 4v2M6 13.5H4A1.5 1.5 0 0 1 2.5 12v-2M10 13.5h2a1.5 1.5 0 0 0 1.5-1.5v-2" /></DockGlyph>;
}
function ExitFullscreenGlyph() {
    return <DockGlyph><path d="M2.5 6H6a1 1 0 0 0 1-1V2.5M13.5 6H10a1 1 0 0 1-1-1V2.5M2.5 10H6a1 1 0 0 1 1 1v2.5M13.5 10H10a1 1 0 0 0-1 1v2.5" /></DockGlyph>;
}
function ResizeHorizontalGlyph() {
    return <DockGlyph><path d="M5 5.5L2.5 8 5 10.5M11 5.5L13.5 8 11 10.5M2.5 8h11" /></DockGlyph>;
}
/** A panel with its right column: the same affordance as the header's region toggle. */
function PanelRightGlyph() {
    return <DockGlyph><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M10 2.5v11" /></DockGlyph>;
}
function Layout({ runtime }: ViewProps) {
    useMobileViewport();
    const saved = useSaved(runtime, 'workbench.preferences', readPreferences);
    const [preferences, setPreferences] = useState(defaultPreferences);
    const [preferencesReady, setPreferencesReady] = useState(false);
    const [error, setError] = useState('');
    const viewportWidth = useViewportWidth();
    const narrow = viewportWidth < 800;
    const inspectorOverlay = viewportWidth < 1150;
    const [mobileSurface, setMobileSurface] = useState<'sidebar' | 'inspector' | null>(null);
    const [resizedWidth, setResizedWidth] = useState<number>();
    const latest = useRef(preferences);
    latest.current = preferences;
    const rail = useRef<HTMLElement>(null);
    const inspector = useRef<HTMLElement>(null);
    const hash = useHash();
    const selection = readWorkbenchSelection(hash);
    useEffect(() => {
        if (!saved.value) return;
        setPreferences(saved.value);
        setPreferencesReady(true);
    }, [saved.value]);
    function persist(update: Partial<WorkbenchPreferences>) {
        const next = { ...latest.current, ...update };
        latest.current = next;
        setPreferences(next);
        void runtime.command('workbench.savePreferences', next, crypto.randomUUID())
            .then(() => setError('')).catch(failure => setError(failure.message));
    }
    function save(update: Partial<WorkbenchPreferences>) {
        if ((narrow && 'sidebarOpen' in update) || (inspectorOverlay && 'inspectorOpen' in update)) {
            setMobileSurface(update.sidebarOpen ? 'sidebar' : update.inspectorOpen ? 'inspector' : null);
            update = { ...update };
            if (narrow) delete update.sidebarOpen;
            if (inspectorOverlay) delete update.inspectorOpen;
            if (!Object.keys(update).length) return;
        }
        persist(update);
    }
    const effective = { ...preferences, sidebarOpen: narrow ? mobileSurface === 'sidebar' : preferences.sidebarOpen, inspectorOpen: inspectorOverlay ? mobileSurface === 'inspector' : preferences.inspectorOpen };
    // The layout owns the region's width and close actions so a replaced container never loses
    // them. The default inspector seats them at the end of its tab strip; any other container
    // gets the same controls as a floating fallback, since it seats nothing of ours.
    const inspectorSeated = runtime.bootstrap.ui.providers[WORKBENCH_INSPECTOR] === 'workbench:inspector';
    const inspectorChrome = <>
        {!inspectorOverlay && <span className={styles.wideSeat}><DockIconButton label="切换右侧栏宽度" pressed={preferences.inspectorWide} onClick={() => { setResizedWidth(undefined); save({ inspectorWide: !preferences.inspectorWide }); }}><ResizeHorizontalGlyph /></DockIconButton></span>}
        <DockIconButton label="关闭右侧栏" onClick={() => save({ inspectorOpen: false })}><PanelRightGlyph /></DockIconButton>
    </>;
    const context: LayoutContext = { preferences: effective, preferencesReady, save, narrow, inspectorOverlay, inspectorChrome };
    useEffect(() => { if(runtime.bootstrap.ui.providers['aork.ui.theme@1']!=='workbench:theme')return;const media = matchMedia('(prefers-color-scheme:dark)'); const apply = () => { const selected = preferences.theme === 'system' ? (media.matches ? 'dark' : 'light') : preferences.theme; document.documentElement.dataset.aorkTheme = selected; document.documentElement.style.colorScheme = selected; for (const [token, value] of Object.entries(selected === 'dark' ? dark : light))
        document.documentElement.style.setProperty(token, value); }; apply(); media.addEventListener('change', apply); return () => media.removeEventListener('change', apply); }, [preferences.theme]);
    const sidebarVisible = effective.sidebarOpen;
    // The right region belongs to whatever the selected inspector provider shows; Files is
    // only the default section inside it. Both region switches keep their own state.
    const inspectorVisible = canOpenInspector(runtime, selection) && effective.inspectorOpen;
    const railWidth = sidebarVisible && !narrow ? 264 : 0;
    const inspectorMin = 360;
    const inspectorMax = Math.max(inspectorMin, viewportWidth - railWidth - 420);
    const preferredWidth = preferences.inspectorWide ? viewportWidth * 0.54 : Math.max(424, Math.min(500, viewportWidth * 0.3));
    const clampWidth = (width: number) => Math.round(Math.max(inspectorMin, Math.min(inspectorMax, width)));
    const inspectorWidth = clampWidth(resizedWidth ?? preferredWidth);
    const rightDrawerOpen = inspectorOverlay && inspectorVisible;
    const leftDrawerOpen = narrow && sidebarVisible;
    useEffect(() => { setMobileSurface(null); }, [selection.workspaceId, selection.sessionId, selection.replyId, selection.creatingSession, new URLSearchParams(hash.slice(1)).get('page')]);
    useEffect(() => {
        if (!leftDrawerOpen) return;
        const close = () => setMobileSurface(null);
        addEventListener(WORKBENCH_REOPEN_REPLY, close);
        addEventListener(WORKBENCH_REOPEN_SESSION, close);
        return () => {
            removeEventListener(WORKBENCH_REOPEN_REPLY, close);
            removeEventListener(WORKBENCH_REOPEN_SESSION, close);
        };
    }, [leftDrawerOpen]);
    useDrawer(rail, narrow && sidebarVisible, () => save({ sidebarOpen: false }));
    useDrawer(inspector, inspectorOverlay && inspectorVisible, () => save({ inspectorOpen: false }));
    return <div className={styles.layout} data-sidebar={sidebarVisible ? 'open' : 'closed'} data-inspector={inspectorVisible ? 'open' : 'closed'} data-wide={preferences.inspectorWide} style={{ gridTemplateColumns: `${railWidth}px minmax(0, 1fr) ${inspectorVisible && !inspectorOverlay ? inspectorWidth : 0}px` }}>
        <aside ref={rail} data-region="left" hidden={!sidebarVisible} className={styles.rail} inert={rightDrawerOpen || undefined} aria-label="工作台侧栏" role={narrow ? 'dialog' : undefined} aria-modal={narrow ? true : undefined}>
            <SavedDefaults.Provider value={{ preferences, preferencesReady, save: persist }}>
                {runtime.renderView('aork.workbench.sidebar@1', context)}
            </SavedDefaults.Provider>
        </aside>
        <div className={styles.center} data-region="center" inert={leftDrawerOpen || rightDrawerOpen || undefined}>
            <header className={styles.header}>{runtime.renderView('aork.workbench.header-view@1', context)}</header>
            {runtime.renderExtensions('aork.workbench.conversation@1', context)}
            <main className={styles.content}>{runtime.renderView('aork.workbench.main@1', context)}</main>
        </div>
        <aside ref={inspector} data-region="right" hidden={!inspectorVisible} className={styles.inspector} aria-label="右侧栏" role={inspectorOverlay ? 'dialog' : undefined} aria-modal={inspectorOverlay ? true : undefined}>
            {!inspectorOverlay && inspectorVisible && <InspectorResize width={inspectorWidth} min={inspectorMin} max={inspectorMax} resize={width => setResizedWidth(clampWidth(width))} />}
            {!inspectorSeated && <div className={styles.regionControls}>{inspectorChrome}</div>}
            <div className={styles.inspectorBody}>{runtime.renderView('aork.workbench.inspector@1', context)}</div>
        </aside>
        {(leftDrawerOpen || rightDrawerOpen) && <div className={styles.drawerBackdrop} aria-hidden="true" onClick={() => save(leftDrawerOpen ? { sidebarOpen: false } : { inspectorOpen: false })} />}
        {(error || saved.error) && <p className={styles.preferenceError} role="alert">布局偏好同步失败：{error || saved.error}</p>}
    </div>;
}
function showsInlineCreate(runtime: UiRuntime, selection: ReturnType<typeof readWorkbenchSelection>) {
    return selection.creatingSession && runtime.bootstrap.ui.providers[SESSION_CREATE] === 'sessions:create';
}
function canOpenInspector(runtime: UiRuntime, selection: ReturnType<typeof readWorkbenchSelection>) {
    // Composing a new Session over an existing one hides that Session's region, which is its own. A Workspace
    // on its own — the new-Session surface with nothing else selected — keeps its region, as a page of its own did.
    return !(showsInlineCreate(runtime, selection) && selection.sessionId) && Boolean(selection.workspaceId || selection.sessionId);
}
/** Right-region dock in dsh's form: the tab strip is the region's whole top edge — chips, the add
 * control, the split control and, in the top-right pane, the region's own chrome. A region with
 * nothing open shows its default page: the start page when no panel type or several are installed,
 * and the type itself when exactly one is. The start page lists one capsule per installed panel
 * type; picking a capsule opens that type as a tab in the start page's place, so the start page is
 * a doorway rather than a page that stays open. Panel types are ordinary extensions on
 * `aork.workbench.inspector-tabs@1`; a tab shows one piece of content, and each Session keeps its
 * own layout in the browser. */
const GUIDE_KIND = 'guide';
const INSPECTOR_STORAGE = 'aork.inspector.v1';
/** A chip's title is whatever a panel body last set for its tab, kept so the chip reads right
 * again before that body mounts. */
const TAB_TITLE_LIMIT = 120;
/** How long a revealed pane glows; mirrors the stylesheet's animation. */
const FLASH_DURATION = 600;
/** For a layout context that offers no way to save: a panel asking to change a preference changes nothing. */
const keepPreferences = (): void => { /* there is nothing to save into */ };
interface InspectorRecord { version: 2; layout: LayoutState; fullscreen: boolean; titles?: Record<string, string> }
/** The compass: the start page's own mark, on its chip and above its capsules. */
function CompassGlyph({ size = 16 }: { size?: number }) {
    return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true"><circle cx="8" cy="8" r="6.4" /><path d="M10.9 5.1l-1.7 4.1-4.1 1.7 1.7-4.1z" fill="currentColor" stroke="none" /></svg>;
}
/** A cube: the placeholder a panel type shows when it registered no icon. */
function CubeGlyph() {
    return <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" aria-hidden="true"><path d="M8 2.5l4.9 2.7v5.6L8 13.5 3.1 10.8V5.2z" /><path d="M3.1 5.2L8 7.9l4.9-2.7M8 7.9v5.6" /></svg>;
}
const START: DockTabDescriptor = { kind: GUIDE_KIND, title: '开始', icon: <CompassGlyph /> };
const freshRecord = (): InspectorRecord => ({ version: 2, layout: emptyLayout(), fullscreen: false });
function inspectorStorageKey(sessionId: string | null): string { return `${INSPECTOR_STORAGE}.${sessionId ?? 'default'}`; }
/** A saved layout is adopted only when it passes the kit's validation, so the region never
 * renders a half-restored dock; anything else is dropped and the region starts fresh. Titles are
 * only how chips read, so a malformed set is dropped on its own without taking the layout with it. */
function loadInspectorRecord(key: string): InspectorRecord {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return freshRecord();
    const saved = JSON.parse(raw) as Partial<InspectorRecord>;
    const layout = saved.version === 2 ? validateLayout(saved.layout) : undefined;
    if (layout) {
      const titles = saved.titles;
      return { version: 2, layout, fullscreen: saved.fullscreen === true, ...(titles && typeof titles === 'object' && !Array.isArray(titles) ? { titles: readTitles(titles) } : {}) };
    }
    localStorage.removeItem(key);
  } catch { /* unreadable storage: the region starts fresh and keeps its layout in memory */ }
  return freshRecord();
}
function readTitles(saved: Record<string, unknown>): Record<string, string> {
  const titles: Record<string, string> = {};
  for (const [id, title] of Object.entries(saved)) if (typeof title === 'string' && id.length <= 128) titles[id] = title.slice(0, TAB_TITLE_LIMIT);
  return titles;
}
/** Whether `tabId` is the one tab docked in the region. Floats do not count: a tab floating
 * while the dock shows one start page still leaves that start page holding the region up. */
function soleDockedTab(state: LayoutState, tabId: TabId): boolean {
  const panes = dockedPanes(state);
  return panes.length === 1 && panes[0]!.tabs.length === 1 && panes[0]!.tabs[0] === tabId;
}
function Inspector({ runtime, context }: ViewProps) {
    const hash = useHash();
    const sessionId = readWorkbenchSelection(hash).sessionId;
    const key = inspectorStorageKey(sessionId);
    return <InspectorDock key={key} runtime={runtime} context={context} storageKey={key} sessionId={sessionId} params={new URLSearchParams(hash.replace(/^#/, ''))} />;
}
function InspectorDock({ runtime, context, storageKey, sessionId, params }: { runtime: UiRuntime; context?: unknown; storageKey: string; sessionId: string | null; params: URLSearchParams }) {
    const layout = layoutContext(context);
    const [initial] = useState(() => loadInspectorRecord(storageKey));
    const [fullscreen, setFullscreen] = useState(initial.fullscreen);
    const [titles, setTitles] = useState<Record<string, string>>(() => initial.titles ?? {});
    const extensions = useMemo(() => runtime.listExtensions(WORKBENCH_INSPECTOR_TABS), [runtime]);
    const byKind = useMemo(() => new Map(extensions.map(extension => [extension.id, extension])), [extensions]);
    const several = useMemo(() => new Set(extensions.filter(extension => extension.multiple).map(extension => extension.id)), [extensions]);
    // Trigger-only panels still accept links and restore saved tabs, but need an explicit target.
    const guideEntries = useMemo(() => extensions.filter(extension => !extension.triggerOnly), [extensions]);
    const only = guideEntries.length === 1 ? guideEntries[0] : undefined;
    // An instance of a multi-instance type needs an identity of its own; a seeded one keeps the
    // identity it was first given for as long as this region is mounted.
    const seedContent = useMemo(() => only && several.has(only.id) ? only.defaultContent ?? crypto.randomUUID() : undefined, [only, several]);
    const settle = useCallback<DockSettle>(state => state.rootId ? undefined : [{ type: 'open-tab', kind: only?.id ?? GUIDE_KIND, ...(seedContent === undefined ? {} : { content: seedContent }) }], [only, seedContent]);
    const controller = useDockController(initial.layout, { settle });
    // A tab's signal is aborted before its record is removed, on every route a removal can take,
    // so a body can tell its tab closing from being switched away from. Switching tabs, collapsing
    // the region and changing Session remove nothing and abort nothing.
    const signals = useRef(new Map<string, AbortController>());
    const dock = useMemo<DockController>(() => ({
        get state() { return controller.state; },
        apply(ops) {
            for (const op of Array.isArray(ops) ? ops : [ops]) if (op.type === 'close-tab') signals.current.get(op.tabId)?.abort();
            controller.apply(ops);
        },
        beginGesture: controller.beginGesture,
        endGesture: controller.endGesture,
        undo: controller.undo,
        redo: controller.redo,
        canUndo: controller.canUndo,
        canRedo: controller.canRedo,
        reset: controller.reset,
    }), [controller]);
    const state = dock.state;
    const panes = dockedPanes(state);
    // The pane to glow once: a reveal of a tab that was already on screen changes nothing visible by itself.
    const [flash, setFlash] = useState<{ paneId: PaneId; serial: number }>();
    const root = useRef<HTMLDivElement>(null);
    // A trigger-only panel may have had a manual landing page in an older layout.
    // Drop that page along with uninstalled types, including tabs whose bodies never mount.
    useEffect(() => {
        const stale = Object.values(state.tabs).filter(tab => {
            if (tab.kind === GUIDE_KIND) return false;
            const extension = byKind.get(tab.kind);
            return !extension || (extension.triggerOnly && extension.defaultContent !== undefined && tab.content === extension.defaultContent);
        });
        if (stale.length) dock.apply(stale.map(tab => ({ type: 'close-tab' as const, tabId: tab.id })));
    }, [dock, byKind, state.tabs]);
    /** Opens panel types, each into `paneId`, else the first docked pane. A type that holds a
     * single instance is focused where it already shows instead of opened twice. A type that
     * holds several is focused when this content already shows, and opened as a new instance
     * otherwise — with an identity of its own whenever the caller gave none. */
    const open = useCallback((kinds: readonly string[], options: { paneId?: PaneId; replaceTabId?: TabId; content?: string } = {}) => {
        const current = dock.state;
        const first = dockedPanes(current)[0];
        const chosen = options.paneId ? current.nodes[options.paneId] : undefined;
        const pane = chosen?.type === 'pane' && chosen.host === 'docked' ? chosen : first;
        const replaced = pane && options.replaceTabId && pane.tabs.includes(options.replaceTabId) ? pane.tabs.indexOf(options.replaceTabId) : undefined;
        const ops: DockOp[] = [];
        // Tabs opened for content that was not showing, and panes whose selected tab was asked for again.
        let opened = 0;
        const revealed: PaneId[] = [];
        kinds.forEach((kind, offset) => {
            const instances = several.has(kind);
            const content = options.content ?? byKind.get(kind)?.defaultContent;
            const showing = instances ? (content === undefined ? undefined : findTabByContent(current, kind, content)) : findTabByKind(current, kind);
            if (showing) {
                ops.push({ type: 'activate-tab', paneId: showing.pane.id, tabId: showing.tab.id });
                // Already this pane's selected tab: the reveal switches nothing, so the pane will say so with a glow.
                if (showing.pane.active === showing.tab.id) revealed.push(showing.pane.id);
            } else {
                opened++;
                ops.push({ type: 'open-tab', kind, ...(pane ? { paneId: pane.id } : {}), ...(replaced === undefined ? {} : { index: replaced + offset }), ...(instances ? { content: content ?? crypto.randomUUID() } : {}) });
            }
        });
        // A tab lending its place gives it up only to content that was not open before: what was
        // already showing elsewhere is revealed where it is, and the tab that asked stays. The
        // start page is the exception, as in dsh: a doorway closes once it has led somewhere, even
        // to a reveal — unless it is the region's one tab, which nothing closes.
        const lending = options.replaceTabId ? current.tabs[options.replaceTabId] : undefined;
        if (lending && (opened > 0 || lending.kind === GUIDE_KIND && !soleDockedTab(current, lending.id))) ops.push({ type: 'close-tab', tabId: lending.id });
        dock.apply(ops);
        if (revealed.length) setFlash(previous => ({ paneId: revealed.at(-1)!, serial: (previous?.serial ?? 0) + 1 }));
    }, [dock, byKind, several]);
    // The start page showing as the region's only tab is its floor: closing that is what the
    // region's own close control is for.
    const lone = panes.length === 1 && panes[0]!.tabs.length === 1 && state.tabs[panes[0]!.tabs[0]!]?.kind === GUIDE_KIND;
    // A selection that carries a type's declared trigger — a `file` link for Files, a `preview`
    // link for the preview — opens that type in place of the start page, the same as picking it
    // there. A multi-instance type opens the link's content once; a later link naming content
    // that is already open brings its tab forward instead. The link stays in the address, so it is
    // answered when what it names changes, not whenever this effect runs again.
    const triggered = extensions.flatMap(extension => {
        const content = extension.opensWith ? params.get(extension.opensWith) : null;
        return content ? [{ kind: extension.id, content, instances: extension.multiple === true }] : [];
    });
    const triggerKey = triggered.map(item => `${item.kind}\u0000${item.content}`).join('\u0001');
    const handled = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (handled.current === triggerKey) return;
        handled.current = triggerKey;
        const current = dock.state;
        const first = dockedPanes(current)[0];
        // A start page showing alone hands its place over to what the link opens.
        const start = first?.tabs.length === 1 && current.tabs[first.tabs[0]!]?.kind === GUIDE_KIND ? first.tabs[0] : undefined;
        const missing: typeof triggered = [];
        for (const item of triggered) {
            // A single-instance type is brought forward by the link only where it is not showing yet.
            if (item.instances && findTabByContent(current, item.kind, item.content)) open([item.kind], { content: item.content });
            else if (!item.instances && findTabByKind(current, item.kind)) continue;
            else missing.push(item);
        }
        for (const [index, item] of missing.entries()) open([item.kind], { ...(index === 0 && start !== undefined ? { replaceTabId: start } : {}), ...(item.instances ? { content: item.content } : {}) });
    }, [dock, open, triggerKey]);
    useEffect(() => {
        const reveal = (event: Event) => {
            const request = (event as CustomEvent<OpenInspectorRequest>).detail;
            if (!sessionId || event.defaultPrevented || typeof request?.trigger !== 'string'
                || typeof request.content !== 'string' || request.content.length === 0 || request.content.length > TAB_CONTENT_LIMIT) return;
            const kinds = extensions.filter(extension => extension.opensWith === request.trigger).map(extension => extension.id);
            if (!kinds.length) return;
            const first = dockedPanes(dock.state)[0];
            const start = first?.tabs.length === 1 && dock.state.tabs[first.tabs[0]!]?.kind === GUIDE_KIND ? first.tabs[0] : undefined;
            open(kinds, { content: request.content, ...(start === undefined ? {} : { replaceTabId: start }) });
            if (layout && !layout.preferences.inspectorOpen) layout.save({ inspectorOpen: true });
            event.preventDefault();
        };
        addEventListener(WORKBENCH_OPEN_INSPECTOR, reveal);
        return () => removeEventListener(WORKBENCH_OPEN_INSPECTOR, reveal);
    }, [dock, extensions, layout, open, sessionId]);
    /** Splits are always side by side and never exceed two panes. The new pane opens on the
     * start page; a tab dropped on the edge takes it instead, and the pane that tab leaves empty
     * returns to the start page. */
    const split = useCallback((paneId: PaneId, side: 'left' | 'right', tabId?: TabId) => {
        dock.apply({ type: 'split-pane', paneId, side: side === 'left' ? 'before' : 'after', direction: 'row', ...(tabId ? { seed: { tabId }, refillKind: GUIDE_KIND } : { seed: { kind: GUIDE_KIND } }) });
    }, [dock]);
    /** Opens `content` with whichever installed type declares `trigger`, as asked by the body of
     * the tab `fromId`: into that tab's pane when it is docked, and closing that tab in the same
     * step when it hands its place over. */
    const openFrom = useCallback((fromId: string, trigger: string, content: string, options?: { replace?: boolean }) => {
        const kinds = extensions.filter(extension => extension.opensWith === trigger).map(extension => extension.id);
        if (!kinds.length) return;
        const from = findTab(dock.state, fromId as TabId);
        open(kinds, { content, ...(from?.pane.host === 'docked' ? { paneId: from.pane.id } : {}), ...(options?.replace && from ? { replaceTabId: from.tab.id } : {}) });
    }, [dock, extensions, open]);
    // Each tab's part of its body's context is built once and then reused, so a body can hold
    // `tab.signal` and the tab's actions across renders. The layout context around it is not stable.
    const tabParts = useRef(new Map<string, InspectorTabContext['tab']>());
    const bodyContext = useCallback((record: TabRecord, floating: boolean): InspectorTabContext => {
        const key = `${record.id}\u0000${floating}`;
        let tab = tabParts.current.get(key);
        if (!tab) {
            let controller = signals.current.get(record.id);
            if (!controller) { controller = new AbortController(); signals.current.set(record.id, controller); }
            const { id } = record;
            tab = Object.freeze({
                id, sessionId, kind: record.kind, floating, signal: controller.signal,
                ...(record.content === undefined ? {} : { content: record.content }),
                open: (trigger: string, content: string, options?: { replace?: boolean }) => openFrom(id, trigger, content, options),
                close: () => dock.apply({ type: 'close-tab', tabId: record.id }),
                setTitle: (title: string) => setTitles(current => current[id] === title ? current : { ...current, [id]: title.slice(0, TAB_TITLE_LIMIT) }),
            });
            tabParts.current.set(key, tab);
        }
        return {
            preferences: layout?.preferences ?? defaultPreferences,
            save: layout?.save ?? keepPreferences,
            narrow: layout?.narrow ?? false,
            ...(layout?.inspectorOverlay !== undefined ? { inspectorOverlay: layout.inspectorOverlay } : {}),
            ...(layout?.inspectorChrome !== undefined ? { inspectorChrome: layout.inspectorChrome } : {}),
            tab,
        };
    }, [dock, sessionId, layout?.preferences, layout?.save, layout?.narrow, layout?.inspectorOverlay, layout?.inspectorChrome, openFrom]);
    useEffect(() => {
        try {
            // Titles belong to their tabs: a closed tab's title is not worth carrying forward.
            const kept = Object.fromEntries(Object.entries(titles).filter(([id]) => state.tabs[id] !== undefined));
            localStorage.setItem(storageKey, JSON.stringify({ version: 2, layout: state, fullscreen, ...(Object.keys(kept).length ? { titles: kept } : {}) } satisfies InspectorRecord));
        } catch { /* storage unavailable: the layout stays in memory */ }
    }, [state, fullscreen, titles, storageKey]);
    // A chip reads what its tab's body last set for it, and the type's label until then.
    const descriptors = useMemo<DockTabDescriptor[]>(() => [START, ...extensions.map(extension => ({ kind: extension.id, title: (record: TabRecord): string => titles[record.id] ?? extension.label ?? extension.id, ...(extension.icon ? { icon: runtime.icon(extension.icon) } : {}) }))], [extensions, runtime, titles]);
    const overlay = layout?.inspectorOverlay === true;
    const chrome = <>
        {!overlay && <DockIconButton label={fullscreen ? '退出全屏' : '全屏右侧栏'} pressed={fullscreen} onClick={() => setFullscreen(value => !value)}>{fullscreen ? <ExitFullscreenGlyph /> : <FullscreenGlyph />}</DockIconButton>}
        {layout?.inspectorChrome}
    </>;
    const stacked = useViewportWidth() < 600;
    const surface = <DockSurface dock={dock} tabs={descriptors} chrome={chrome}
        stacked={stacked}
        labels={stacked ? { splitBlockedNarrow: '屏幕高度不足，收起键盘后再分屏' } : {}}
        canSplit={panes.length < 2}
        canAddTab={paneId => !paneHasKind(state, paneId, GUIDE_KIND)}
        canCloseTab={tabId => !(lone && state.tabs[tabId]?.kind === GUIDE_KIND)}
        onAddTab={paneId => dock.apply({ type: 'open-tab', kind: GUIDE_KIND, paneId })}
        onSplit={split}
        renderBody={(descriptor, record, options) => {
            const paneId = findTab(state, record.id)?.pane.id;
            return descriptor.kind === GUIDE_KIND
                ? <GuideBody runtime={runtime} extensions={guideEntries} pick={kind => open([kind], { replaceTabId: record.id, ...(paneId !== undefined ? { paneId } : {}) })} />
                : runtime.renderExtension(WORKBENCH_INSPECTOR_TABS, descriptor.kind, bodyContext(record, options.floating));
        }} />;
    // The glow a reveal asks for: marked on the pane for one animation. A pane that is not on
    // screen — the region is collapsed, or the tab sits in a hidden pane — has nothing to glow for.
    useEffect(() => {
        if (!flash) return undefined;
        const pane = root.current?.querySelector<HTMLElement>(`[data-dock-pane="${flash.paneId}"], [data-dock-float="${flash.paneId}"]`);
        if (!pane || !pane.getClientRects().length) return undefined;
        pane.dataset.dockFlash = flash.serial % 2 === 0 ? 'even' : 'odd';
        const clear = (): void => { delete pane.dataset.dockFlash; };
        pane.addEventListener('animationend', clear);
        pane.addEventListener('animationcancel', clear);
        // The stylesheet owns the duration; this only keeps the mark from outstaying it.
        const timer = setTimeout(clear, FLASH_DURATION + 400);
        return () => { clearTimeout(timer); pane.removeEventListener('animationend', clear); pane.removeEventListener('animationcancel', clear); };
    }, [flash]);
    // One element in both presentations, so entering or leaving fullscreen moves nothing in the
    // tree: a body keeps its state, and nothing remounts.
    return <div ref={root} className={fullscreen ? styles.dockFullscreen : styles.dockInline} data-inspector-dock data-inspector-fullscreen={fullscreen ? '' : undefined}>{surface}</div>;
}
/** The start page: a muted compass over one capsule per manually available panel type, centred in the pane
 * and scrolling from the top when taller than it. It carries no caption of its own; while four
 * capsules or fewer are listed, each shows its one-line description. */
function GuideBody({ runtime, extensions, pick }: { runtime: UiRuntime; extensions: readonly UiExtension[]; pick(kind: string): void }) {
    const described = extensions.length <= 4;
    return <div className={styles.guide} data-inspector-guide>
        <span className={styles.guideHero} aria-hidden="true"><CompassGlyph size={56} /></span>
        <div className={styles.guideEntries} role="group" aria-label="打开面板">
            {extensions.map(extension => <button key={extension.id} type="button" className={styles.guideEntry} data-inspector-entry={extension.id} onClick={() => pick(extension.id)}>
                <span className={styles.guideEntryIcon} aria-hidden="true">{extension.icon ? runtime.icon(extension.icon) : <CubeGlyph />}</span>
                <span className={styles.guideEntryText}>
                    <span className={styles.guideEntryTitle}>{extension.label ?? extension.id}</span>
                    {described && extension.description && <span className={styles.guideEntryDescription}>{extension.description}</span>}
                </span>
            </button>)}
        </div>
        {!extensions.length && <p className={styles.guideEmpty}>当前没有可手动打开的面板。</p>}
    </div>;
}
function Brand() {
    return <strong className={styles.wordmark}><img src="/assets/aork-mark.svg" width={24} height={24} alt="" draggable={false} />Aork</strong>;
}
function Sidebar({ runtime, context }: ViewProps) {
    const layout = layoutContext(context);
    const providers = runtime.bootstrap.ui.providers;
    return <>
        <div className={styles.brand}>
            <Brand />
            {layout?.narrow && <button className={styles.iconButton} aria-label="关闭导航" onClick={() => layout.save({ sidebarOpen: false })}>×</button>}
        </div>
        <nav className={styles.navigation} aria-label="工作台导航">{runtime.renderExtensions('aork.workbench.navigation@1', context)}</nav>
        <div className={styles.railSections}>
            {/* One browsing region: the Workspace browser draws Workspace rows and, through the Sessions plugin's rows view, the Sessions under them. */}
            {providers['aork.workspace.navigation@1'] && <div className={styles.workspaceSection}>{runtime.renderView('aork.workspace.navigation@1', context)}</div>}
            {runtime.renderExtensions('aork.workbench.rail-sections@1', context)}
        </div>
        <footer className={styles.railFooter}>{runtime.renderView('aork.settings@1', context)}{runtime.renderView('aork.auth.controls@1')}</footer>
    </>;
}
function Header({ runtime, context }: ViewProps) {
    const layout = layoutContext(context);
    const selection = readWorkbenchSelection(useHash());
    const inspectorEnabled = canOpenInspector(runtime, selection);
    return <>
        <button className={styles.iconButton} data-workbench-navigation-toggle aria-label="切换导航" title="切换导航" aria-expanded={layout?.preferences.sidebarOpen} onClick={() => layout?.save({ sidebarOpen: !layout.preferences.sidebarOpen, ...(layout.narrow ? { inspectorOpen: false } : {}) })}>
            <span aria-hidden="true" className={styles.panelIcon} />
        </button>
        <div className={styles.heading}>{!showsInlineCreate(runtime, selection) && (selection.sessionId ? runtime.renderView('aork.sessions.header@1') : !layout?.preferences.sidebarOpen && <Brand />)}</div>
        {runtime.renderExtensions('aork.workbench.header@1', context)}
        {runtime.renderExtensions('aork.workbench.toolbar@1', context)}
        {runtime.renderView('aork.workbench.notifications@1', context)}
        <button className={styles.iconButton} aria-label="切换右侧栏" title="切换右侧栏" aria-expanded={Boolean(inspectorEnabled && layout?.preferences.inspectorOpen)} disabled={!inspectorEnabled} onClick={() => layout?.save({ inspectorOpen: !layout.preferences.inspectorOpen, ...(layout.narrow ? { sidebarOpen: false } : {}) })}>
            <span aria-hidden="true" className={`${styles.panelIcon} ${styles.panelIconRight}`} />
        </button>
        {runtime.renderView('aork.workbench.menu@1', context)}
    </>;
}
function NewSession({ context }: ViewProps) {
    const layout = layoutContext(context);
    const { creatingSession } = readWorkbenchSelection(useHash());
    return <button className={styles.newSession} data-create-session-trigger aria-label="新建会话" aria-current={creatingSession ? 'page' : undefined} onClick={() => {
        if (layout?.narrow) layout.save({ sidebarOpen: false });
        location.hash = withWorkbenchSelection(location.hash, { creatingSession: true });
    }}><span aria-hidden="true">＋</span> 新建会话</button>;
}
function Main({ runtime, context }: ViewProps) { const hash = useHash(); const page = new URLSearchParams(hash.slice(1)).get('page'); return page === 'pending' ? runtime.renderView('aork.workbench.pending@1') : page === 'unread' ? runtime.renderView('aork.workbench.unread@1') : runtime.renderView('aork.workbench.home@1', context); }
function Home({ runtime, context }: ViewProps) { return <>{runtime.renderView('aork.workspace.page@1', context)}</>; }
function PendingLink({ runtime }: ViewProps) { const pending = useSaved(runtime, 'interactions.pendingIndex', pendingIndexSchema.parse); return <button aria-label={`待处理 · ${pending.value?.count ?? '…'}`} onClick={() => go('pending')}>{runtime.icon('pending')} 待处理 · {pending.value?.count ?? '…'}</button>; }
function NotificationEntry({ runtime }: ViewProps) { return <NotificationCenter runtime={runtime} />; }
function Notifications({runtime,context}:ViewProps){return <div className={styles.notifications} aria-label="通知">{runtime.renderExtensions('aork.workbench.notification-sources@1',context)}</div>;}
function Menu({ runtime, context }: ViewProps) {
    const details = useRef<HTMLDetailsElement>(null);
    const summary = useRef<HTMLElement>(null);
    useEffect(() => {
        const close = () => { if (details.current) details.current.open = false; };
        addEventListener('hashchange', close);
        return () => removeEventListener('hashchange', close);
    }, []);
    return (
        <details ref={details} className={styles.menu} onKeyDown={event => {
            if (event.key === 'Escape' && details.current?.open && !(event.target as HTMLElement).closest('dialog')) {
                event.preventDefault();
                details.current.open = false;
                summary.current?.focus();
            }
        }}>
            <summary ref={summary} aria-label="更多菜单">···</summary>
            <div role="menu" onClick={event => {
                if ((event.target as HTMLElement).closest('[role="menuitem"]') && details.current) {
                    details.current.open = false;
                    summary.current?.focus();
                }
            }}>{runtime.renderExtensions('aork.workbench.menu-items@1', context)}</div>
        </details>
    );
}

/** Full-window settings layer (ZCode-style): grouped navigation on the left, a rounded
 * panel with a centered content column on the right. Built-in 外观 first, then every
 * `aork.settings.sections@1` extension stays a plugin contribution (ADR-0004). */
interface SettingsEntry { key: string; label: string; icon: string; extensionId?: string }
/** The sections opened in the settings layer, most recent first, kept in the browser: which entries
 * were used is a local browsing trace rather than a preference another browser needs, and recording
 * it on the server would turn every section change into a durable write. */
const SETTINGS_RECENT_STORE = 'aork.settings.nav.recent.v1';
const SETTINGS_RECENT_LIMIT = 32;
function loadSettingsRecent(): string[] {
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(SETTINGS_RECENT_STORE) ?? '');
        if (!Array.isArray(parsed)) return [];
        return [...new Set(parsed.filter((key): key is string => typeof key === 'string'))].slice(0, SETTINGS_RECENT_LIMIT);
    } catch { return []; }
}
/** A press travels this far before it drags an entry, so a click still only selects it. */
const SETTINGS_DRAG_THRESHOLD = 6;
interface SettingsDrop { key: string; half: 'before' | 'after' }
const SETTINGS_SORT_LABELS: Record<SettingsNavPreferences['sort'], string> = { default: '默认顺序', name: '按名称', recent: '最近使用', custom: '手动排序' };
const SETTINGS_SORTS: readonly SettingsNavPreferences['sort'][] = ['default', 'name', 'recent', 'custom'];
/** Other plugins ask for the settings layer through the shared selection contract: a `settings`
 * key on the address holding a section key (built-in 外观 is `appearance`, an extension section
 * its qualified ID). Present opens the layer on that section; closing clears a leftover key. */
/** An address that names neither a Workspace nor a Session: the new-Session surface. */
const NO_ENTITY = JSON.stringify([null, null]);
function Settings({ runtime, context }: ViewProps) {
    const selection = readWorkbenchSelection(useHash());
    const requested = selection.settings;
    const [open, setOpen] = useState(false);
    // Which Workspace or Session the layer was opened over, and none once it is closed.
    const openedOver = useRef<string | undefined>(undefined);
    useEffect(() => { if (requested !== null) setOpen(true); }, [requested]);
    /** Closing clears a leftover address key so a refresh does not reopen the layer. */
    const close = useCallback(() => {
        if (readWorkbenchSelection(location.hash).settings !== null) location.hash = withWorkbenchSelection(location.hash, { settings: null });
        setOpen(false);
    }, []);
    // A section that chooses another Workspace or Session — an archived Session's title — closes
    // the layer to show that choice, through the address every other selection also goes through.
    // Only a choice does: an address that names neither, such as the new-Session surface or its
    // rewrite still in flight, is not one, and the layer stays open over it as it always has.
    const entity = JSON.stringify([selection.workspaceId, selection.sessionId]);
    useEffect(() => {
        if (!open) { openedOver.current = undefined; return; }
        if (openedOver.current === undefined) { openedOver.current = entity; return; }
        if (entity !== openedOver.current && entity !== NO_ENTITY) close();
    }, [open, entity, close]);
    return <>
        <button className={styles.settingsTrigger} aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <span aria-hidden="true">{runtime.renderIcon?.('settings') ?? settingsGlyphs.settings}</span>设置
        </button>
        {open && createPortal(<SettingsLayer key={requested ?? ''} runtime={runtime} context={context} initial={requested ?? undefined} close={close} />, document.body)}
    </>;
}
function SettingsLayer({ runtime, context, close, initial }: { runtime: UiRuntime; context?: unknown; close(): void; initial?: string | undefined }) {
    const layout = layoutContext(context);
    const layer = useRef<HTMLDivElement>(null);
    const [active, setActive] = useState(initial ?? 'appearance');
    const [query, setQuery] = useState('');
    // Navigation order: the sort and the manual order are layout preferences; the recently-used
    // trace is the browser's own.
    const nav: SettingsNavPreferences = layout?.preferences.settingsNav ?? defaultSettingsNav;
    const [recent, setRecent] = useState<string[]>(loadSettingsRecent);
    const recentList = useRef(recent);
    const [dragging, setDragging] = useState<{ key: string; x: number; y: number; over: SettingsDrop | undefined }>();
    const [announcement, setAnnouncement] = useState('');
    // How a keyboard moves an entry, described once and pointed at from every entry that can move.
    const reorderHint = useId();
    // A press that may yet become a drag, and the click it swallows when it does.
    const gesture = useRef<{ key: string; x: number; y: number } | undefined>(undefined);
    const suppressClick = useRef(false);
    // Inert is removed before the drawer's focus restore runs (cleanup follows declaration order).
    useEffect(() => { const root = document.getElementById('root'); if (root) root.setAttribute('inert', ''); return () => { const node = document.getElementById('root'); if (node) node.removeAttribute('inert'); }; }, []);
    const width = useViewportWidth();
    const compact = width < 600;
    const [showList, setShowList] = useState(() => compact && !initial);
    const showNavigation = compact && showList;
    const returnToList = () => setShowList(true);
    useDrawer(layer, true, compact && !showList ? returnToList : close);
    // Keep the content mounted behind the navigation so going back never clears form edits.
    useLayoutEffect(() => {
        if (!compact || !layer.current) return;
        const target = showNavigation ? '[data-settings-nav-item][aria-current="page"]' : '[data-settings-nav-back]';
        layer.current.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
    }, [showNavigation, compact]);
    const extensions = runtime.listExtensions('aork.settings.sections@1');
    const entries: SettingsEntry[] = [
        { key: 'appearance', label: '外观', icon: 'appearance' },
        ...extensions.map(extension => ({ key: extension.id, label: extension.label ?? extension.id, icon: extension.icon ?? 'settings', extensionId: extension.id })),
    ];
    const ordered = orderSettingsEntries(entries, nav, recent);
    // The icon-only rail hides search. Keep the query for when the field is visible again.
    const needle = !compact && width < 900 ? '' : query.trim().toLowerCase();
    const searching = needle !== '';
    const hasCcSwitch = extensions.some(extension => extension.id === 'cc-switch:cc-switch');
    const [ccSwitchAvailable, setCcSwitchAvailable] = useState<boolean>();
    useEffect(() => {
        if (!hasCcSwitch) return;
        let active = true;
        void runtime.query<{ state: string }>('cc-switch.status', { cache: 'reload' }).then(
            status => { if (active) setCcSwitchAvailable(status.state !== 'unconfigured'); },
            () => { if (active) setCcSwitchAvailable(false); },
        );
        return () => { active = false; };
    }, [hasCcSwitch, runtime]);
    const showLegacyProxy = !hasCcSwitch || ccSwitchAvailable === false;
    const navigation = ordered.filter(entry => showLegacyProxy || entry.key !== 'agent-proxy:agent-proxy');
    const visible = searching ? navigation.filter(entry => entry.label.toLowerCase().includes(needle)) : navigation;
    const agentSection = runtime.listExtensions(AGENT_SETTINGS_SECTIONS).find(extension => extension.id === active);
    const agentSectionParent = agentSection?.id === 'agent-applications:applications' ? 'agent-proxy:agent-proxy' : 'agent-profiles:agents';
    const current = ordered.find(entry => entry.key === active)
        ?? (agentSection && ordered.find(entry => entry.key === agentSectionParent))
        ?? visible[0] ?? navigation[0]!;
    const groups: { title: string; items: SettingsEntry[] }[] = [
        { title: '基础', items: visible.filter(entry => !entry.extensionId) },
        { title: '扩展', items: visible.filter(entry => entry.extensionId) },
    ].filter(group => group.items.length);
    const over = dragging?.over;
    const draggedEntry = dragging && entries.find(entry => entry.key === dragging.key);
    function sectionIcon(entry: SettingsEntry) {
        const fallback = Object.hasOwn(settingsGlyphs, entry.icon)
            ? settingsGlyphs[entry.icon as keyof typeof settingsGlyphs] : settingsGlyphs.settings;
        return <span aria-hidden="true" className={styles.settingsNavIcon} data-settings-icon={entry.icon}>
            {runtime.renderIcon?.(entry.icon) ?? fallback}
        </span>;
    }

    // Opening a section makes it the most recently used one.
    const currentKey = current.key;
    useEffect(() => {
        if (showNavigation || recentList.current[0] === currentKey) return;
        const next = [currentKey, ...recentList.current.filter(key => key !== currentKey)].slice(0, SETTINGS_RECENT_LIMIT);
        recentList.current = next;
        setRecent(next);
        try { localStorage.setItem(SETTINGS_RECENT_STORE, JSON.stringify(next)); } catch { /* it stays in memory */ }
    }, [currentKey, showNavigation]);
    // Escape during a drag cancels the drag alone; the drawer's own Escape still closes the layer.
    useEffect(() => {
        if (!dragging) return;
        const cancel = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault(); event.stopPropagation();
            setDragging(undefined);
        };
        window.addEventListener('keydown', cancel, true);
        return () => window.removeEventListener('keydown', cancel, true);
    }, [Boolean(dragging)]);

    /** A drop or an arrow-key step becomes the saved manual order. Entries only trade places inside
     * their own group: 基础 stays ahead of 扩展 in every order. */
    function commitMove(key: string, order: string[] | undefined) {
        if (!order) return;
        const movedKeys = new Set(order);
        let position = 0;
        const fullOrder = ordered.map(entry => movedKeys.has(entry.key) ? order[position++]! : entry.key);
        layout?.save({ settingsNav: { sort: 'custom', order: fullOrder } });
        // A drag has nothing to see for a screen reader: it is told where the entry landed.
        const shown = orderSettingsEntries(navigation, { sort: 'custom', order }, []);
        const moved = shown.find(entry => entry.key === key);
        if (!moved) return;
        const group = shown.filter(entry => Boolean(entry.extensionId) === Boolean(moved.extensionId));
        setAnnouncement(`${moved.label}已移到第 ${group.indexOf(moved) + 1} 位，共 ${group.length} 项`);
    }
    /** The entry under the pointer that the dragged one may land beside: a sibling of its own group, never itself. */
    function dropAt(x: number, y: number, draggedKey: string): SettingsDrop | undefined {
        const element = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-settings-nav-item]');
        const key = element?.dataset.settingsNavItem;
        const dragged = entries.find(entry => entry.key === draggedKey);
        const target = entries.find(entry => entry.key === key);
        if (!element || !key || !dragged || !target || key === draggedKey) return undefined;
        if (Boolean(target.extensionId) !== Boolean(dragged.extensionId)) return undefined;
        const rect = element.getBoundingClientRect();
        return { key, half: y < rect.top + rect.height / 2 ? 'before' : 'after' };
    }
    function itemPointerDown(event: PointerEvent<HTMLButtonElement>, key: string) {
        suppressClick.current = false;
        if (!event.isPrimary || event.button !== 0) return;
        // A mouse drags from anywhere on the entry. A touch drags only from its grip, which opts out
        // of scrolling, so the rest of the entry stays free to scroll the list.
        if (event.pointerType !== 'mouse' && !(event.target instanceof Element && event.target.closest('[data-settings-nav-grip]'))) return;
        gesture.current = { key, x: event.clientX, y: event.clientY };
    }
    function itemPointerMove(event: PointerEvent<HTMLButtonElement>) {
        const start = gesture.current;
        if (start) {
            if (dragging || Math.abs(event.clientX - start.x) < SETTINGS_DRAG_THRESHOLD && Math.abs(event.clientY - start.y) < SETTINGS_DRAG_THRESHOLD) return;
            gesture.current = undefined;
            suppressClick.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            const { clientX: x, clientY: y } = event;
            setDragging({ key: start.key, x, y, over: dropAt(x, y, start.key) });
            return;
        }
        if (!dragging) return;
        const { clientX: x, clientY: y } = event;
        setDragging(drag => drag ? { ...drag, x, y, over: dropAt(x, y, drag.key) } : drag);
    }
    function itemPointerUp(event: PointerEvent<HTMLButtonElement>) {
        gesture.current = undefined;
        const dragged = dragging;
        setDragging(undefined);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        if (dragged) commitMove(dragged.key, movedSettingsOrder(navigation, dragged.key, dropAt(event.clientX, event.clientY, dragged.key)));
        // The click that ends the press arrives after pointerup: it is swallowed once, then clicks select again.
        setTimeout(() => { suppressClick.current = false; }, 0);
    }
    function itemPointerCancel() {
        // The system took the gesture over: no click follows, so the next one is a real one.
        gesture.current = undefined;
        suppressClick.current = false;
        setDragging(undefined);
    }
    function itemKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, key: string) {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        const order = shiftedSettingsOrder(navigation, key, event.key === 'ArrowUp' ? -1 : 1);
        if (!order) return;
        event.preventDefault();
        commitMove(key, order);
    }
    return <div ref={layer} className={styles.settingsLayer} role="dialog" aria-modal="true" aria-label="设置" data-settings-list={showNavigation} data-settings-dragging={dragging ? '' : undefined}>
        <aside className={styles.settingsNav} aria-label="设置导航">
            <button type="button" className={styles.settingsBack} aria-label="返回工作台" title="返回工作台" onClick={close}>
                {settingsGlyphs.back}<span>返回</span>
            </button>
            <div className={styles.settingsNavTools}>
                <label className={styles.settingsSearch}>
                    {settingsGlyphs.search}
                    <input type="search" placeholder="搜索设置" aria-label="搜索设置" value={query} onChange={event => setQuery(event.target.value)} />
                </label>
                <SettingsSortMenu value={nav.sort} choose={sort => layout?.save({ settingsNav: { sort, order: nav.order } })} />
            </div>
            <nav className={styles.settingsNavList}>
                {groups.map(group => <div key={group.title} className={styles.settingsNavGroup}>
                    <p className={styles.settingsNavGroupTitle}>{group.title}</p>
                    {/* The name stays on the button itself even on an icon-only rail. */}
                    {group.items.map(entry => {
                        // Reordering needs the whole list and a sibling to trade places with.
                        const movable = !searching && group.items.length > 1;
                        return <button key={entry.key} type="button" data-settings-nav-item={entry.key} data-drop={over?.key === entry.key ? over.half : undefined}
                            className={dragging?.key === entry.key ? `${styles.settingsNavItem} ${styles.settingsNavItemDragging}` : styles.settingsNavItem}
                            aria-label={entry.label} title={entry.label} aria-current={current?.key === entry.key ? 'page' : undefined}
                            aria-describedby={movable ? reorderHint : undefined}
                            onClick={() => {
                                if (suppressClick.current) { suppressClick.current = false; return; }
                                setActive(entry.key);
                                setShowList(false);
                                if (readWorkbenchSelection(location.hash).settings !== null) {
                                    location.hash = withWorkbenchSelection(location.hash, { settings: entry.key });
                                }
                            }}
                            onKeyDown={movable ? event => itemKeyDown(event, entry.key) : undefined}
                            onPointerDown={movable ? event => itemPointerDown(event, entry.key) : undefined}
                            onPointerMove={itemPointerMove} onPointerUp={itemPointerUp} onPointerCancel={itemPointerCancel} onLostPointerCapture={() => setDragging(undefined)}>
                            {sectionIcon(entry)}<span className={styles.settingsNavLabel}>{entry.label}</span>
                            {movable && <span aria-hidden="true" className={styles.settingsNavGrip} data-settings-nav-grip="">
                                <svg width="12" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="5" r="1.6" /><circle cx="15" cy="5" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" /><circle cx="9" cy="19" r="1.6" /><circle cx="15" cy="19" r="1.6" /></svg>
                            </span>}
                        </button>;
                    })}
                </div>)}
                {!groups.length && <p className={styles.settingsNavEmpty}>没有匹配的设置项。</p>}
            </nav>
            <footer className={styles.settingsNavFooter}>{runtime.renderView('aork.auth.controls@1')}</footer>
        </aside>
        <section className={styles.settingsPanel} aria-label="设置内容">
            <header className={styles.settingsBreadcrumb}>
                {compact ? <button type="button" className={styles.settingsBack} aria-label="返回设置列表" data-settings-nav-back onClick={returnToList}>
                    {settingsGlyphs.back}设置
                </button> : <><span>设置</span><span aria-hidden="true">›</span></>}
                <strong>{current?.label ?? '设置'}</strong>
                {compact && <button type="button" className={styles.settingsBack} aria-label="返回工作台" onClick={close}>完成</button>}
            </header>
            <main className={styles.settingsContent}>
                {/* A section root carrying data-settings-layout="wide" opts out of the centred column (workbench.module.css). */}
                <div className={styles.settingsColumn}>
                    {current?.key === 'appearance' && <AppearanceSection layout={layout} />}
                    {current?.extensionId && <Fragment key={agentSection?.id ?? current.extensionId}>
                        {runtime.renderExtension('aork.settings.sections@1', current.extensionId, agentSection?.id)}
                    </Fragment>}
                </div>
            </main>
        </section>
        <span role="status" className={styles.settingsSrOnly}>{announcement}</span>
        <span id={reorderHint} className={styles.settingsSrOnly}>按 Alt+↑ 或 Alt+↓ 调整顺序</span>
        {dragging && draggedEntry && <div className={styles.settingsNavGhost} style={{ left: dragging.x + 10, top: dragging.y + 8 }} aria-hidden="true">
            {sectionIcon(draggedEntry)}<span className={styles.settingsNavLabel}>{draggedEntry.label}</span>
        </div>}
    </div>;
}
/** The settings navigation's order menu: three automatic orders and the manual one. Choosing keeps
 * the saved manual order, so returning to 手动排序 restores what was dragged into place. */
function SettingsSortMenu({ value, choose }: { value: SettingsNavPreferences['sort']; choose(sort: SettingsNavPreferences['sort']): void }) {
    const root = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    // A press elsewhere closes it, and so does focus leaving it — which is where Tab out of it leads.
    useEffect(() => {
        if (!open) return;
        const outside = (event: globalThis.PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
        document.addEventListener('pointerdown', outside);
        return () => document.removeEventListener('pointerdown', outside);
    }, [open]);
    useEffect(() => { if (open) menu.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus(); }, [open]);
    // Closing hands focus back to the trigger, whether a choice was made or the menu was dismissed.
    const close = () => { setOpen(false); trigger.current?.focus(); };
    // Escape is caught here first, ahead of the drawer's: with the menu open it closes the menu alone.
    return <div ref={root} className={styles.settingsSort} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
        onKeyDownCapture={event => { if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}>
        <button ref={trigger} type="button" className={styles.settingsSortTrigger} aria-label="排序方式" title="排序方式" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
            {settingsGlyphs.sort}
        </button>
        {open && <div ref={menu} role="menu" aria-label="排序方式" className={styles.settingsSortMenu} onKeyDown={event => {
            const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
            const at = items.indexOf(document.activeElement as HTMLElement);
            const target = { ArrowDown: (at + 1) % items.length, ArrowUp: at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
            if (target === undefined) return;
            event.preventDefault();
            items[target]?.focus();
        }}>
            <p className={styles.settingsSortHeading}>排序方式</p>
            {SETTINGS_SORTS.map(sort => <button key={sort} type="button" role="menuitemradio" aria-checked={value === sort} className={styles.settingsSortItem}
                onClick={() => { close(); if (sort !== value) choose(sort); }}>
                {settingsGlyphs[sort]}{SETTINGS_SORT_LABELS[sort]}
                <span aria-hidden="true" className={styles.settingsSortCheck}>{value === sort && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>}</span>
            </button>)}
            <p className={styles.settingsSortHint}>拖动入口，或聚焦后按 Alt+↑ / Alt+↓ 调整顺序。</p>
        </div>}
    </div>;
}
const conversationDisplayLabels: Record<ConversationDisplayMode, string> = {
    compact: '简洁', standard: '标准', detailed: '详细', verbose: '完全展开',
};
function AppearanceSection({ layout: fallback }: { layout: LayoutContext | undefined }) {
    const layout = useContext(SavedDefaults) ?? fallback;
    const theme = layout?.preferences.theme ?? 'system';
    return <div className={styles.settingsCard}>
        <div className={styles.settingsRow}>
            <div className={styles.settingsRowText}>
                <strong>{settingsGlyphs.contrast}明暗</strong>
                <span>选择浅色、深色或跟随系统的界面外观。</span>
            </div>
            <div className={styles.settingsSegmented} role="radiogroup" aria-label="明暗">
                {(['light', 'dark', 'system'] as const).map(value => <button key={value} type="button" role="radio" aria-checked={theme === value}
                    onClick={() => layout?.save({ theme: value })}>
                    {settingsGlyphs[value]}{({ light: '月之亮面', dark: '月之暗面', system: '跟随系统' })[value]}
                </button>)}
            </div>
        </div>
        <div className={styles.settingsRow}>
            <div className={styles.settingsRowText}>
                <strong>{settingsGlyphs.sidebar}左栏</strong>
                <span>工作台侧栏的默认开关状态。</span>
            </div>
            <div className={styles.settingsSegmented} role="radiogroup" aria-label="左栏默认开关">
                <button type="button" role="radio" aria-checked={layout?.preferences.sidebarOpen === true} onClick={() => layout?.save({ sidebarOpen: true })}>{settingsGlyphs.expand}展开</button>
                <button type="button" role="radio" aria-checked={layout?.preferences.sidebarOpen === false} onClick={() => layout?.save({ sidebarOpen: false })}>{settingsGlyphs.collapse}收起</button>
            </div>
        </div>
        <label className={styles.settingsRow}>
            <span className={styles.settingsRowText}><strong>{settingsGlyphs.steps}工作步骤展示</strong></span>
            <select className={styles.settingsSelect} value={layout?.preferences.conversationDisplay ?? defaultConversationDisplay}
                disabled={!layout || layout.preferencesReady === false} onChange={event => {
                    const selected = conversationDisplaySchema.safeParse(event.currentTarget.value);
                    if (selected.success) layout?.save({ conversationDisplay: selected.data });
                }}>
                {conversationDisplaySchema.options.map(value => <option key={value} value={value}>{conversationDisplayLabels[value]}</option>)}
            </select>
        </label>
    </div>;
}
function Pending({ runtime }: ViewProps) {
    const [after, setAfter] = useState('');
    const pending = useSaved<PendingIndex>(runtime, 'interactions.pendingIndex', pendingIndexSchema.parse, after ? { after } : {});
    const ids = [...new Set(pending.value?.items.map(item => item.sessionId) ?? [])].join(',');
    const sessions = useSaved(runtime, 'sessions.references', sessionReferencesSchema.parse, ids ? { ids } : {});
    function open(item: PendingIndex['items'][number]) {
        const session = sessions.value?.sessions.find(entry => entry.id === item.sessionId);
        if (!session) return;
        openWorkbenchItem({ workspaceId: session.workspaceId, sessionId: session.id }, item.kind === 'form' ? 'input' : 'interaction', item.id);
    }
    return <section className={styles.overview} aria-label="待处理请求列表"><h1>待处理请求</h1><p>{pending.value?.count ?? '…'} 个有效请求</p>{(pending.error || sessions.error) && <p role="alert">{pending.error || sessions.error}</p>}{pending.value?.items.map(item => <article key={item.id}><strong>{item.title}</strong><span>{item.kind === 'form' ? '补充信息' : '权限选择'} · {sessions.value?.sessions.find(entry => entry.id === item.sessionId)?.name ?? '未命名会话'}{sessions.value?.sessions.find(entry => entry.id === item.sessionId)?.nameTruncated&&<small>（名称已缩略）</small>}</span><button disabled={!sessions.value?.sessions.some(entry => entry.id === item.sessionId) || Boolean(pending.error)} aria-label={`打开请求：${item.title}`} onClick={() => open(item)}>打开请求</button></article>)}{pending.value?.count === 0 && <p>没有待处理请求。普通回复和问句不需要审批。</p>}<div>{after && <button onClick={() => setAfter('')}>返回第一页</button>}{pending.value?.next && <button onClick={() => setAfter(pending.value!.next!)}>下一页请求</button>}</div></section>;
}
function Unread({ runtime }: ViewProps) {
    const [after, setAfter] = useState('');
    const heading = useRef<HTMLHeadingElement>(null);
    const unread = useUnreadReplies(runtime, after);
    const newest = !after && unread.value?.items[0];
    return <section className={styles.overview} aria-label="未读回复列表">
        <h1 ref={heading} tabIndex={-1}>未读回复</h1>
        <div className={styles.overviewSummary}>
            <p>{unread.value?.count ?? '…'} 条完成回复</p>
            {newest && <MarkAllRepliesRead runtime={runtime} throughActivityId={newest.activityId}
                unavailable={Boolean(unread.error)} restoreFocus={() => heading.current?.focus()} />}
        </div>
        {unread.error && <p role="alert">{unread.error}</p>}
        {unread.value?.items.map(item => <article key={item.activityId}>
            <strong>{item.sessionName ?? '未命名会话'}</strong>
            <button onClick={() => openWorkbenchItem(item, 'reply', item.activityId)}>打开回复</button>
        </article>)}
        {unread.value?.count === 0 && <p>没有未读回复。</p>}
        {after && <button onClick={() => setAfter('')}>返回第一页</button>}
        {unread.value?.next && <button onClick={() => setAfter(unread.value!.next!)}>下一页回复</button>}
    </section>;
}
function ReadTracker({ runtime, context }: ViewProps) {
    const value = context as ReadTrackerContext | undefined;
    const sessionId = typeof value?.sessionId === 'string' ? value.sessionId : undefined;
    const activityId = typeof value?.activityId === 'string' ? value.activityId : undefined;
    const payloadKey = sessionId && activityId ? JSON.stringify([sessionId, activityId]) : undefined;
    const enabled = value?.enabled !== false;
    const node = useRef<HTMLDivElement>(null);
    const generation = useRef(0);
    const [failure, setFailure] = useState<{ key: string; message: string }>();
    useLayoutEffect(() => {
        const currentGeneration = ++generation.current;
        if (!enabled || !payloadKey) return;
        // Public slots may update context without remounting. Capture immutable
        // IDs and bind command identity/in-flight state to this exact payload.
        const payload = { sessionId: sessionId!, activityIds: [activityId!] };
        const commandId = crypto.randomUUID();
        let live = true;
        let attempted = false;
        let completed = false;
        let stop: (() => void | Promise<void>) | undefined;
        let visibility: ReadableContentObserver | undefined;
        const current = () => live && generation.current === currentGeneration;
        const clearRetry = () => { void stop?.(); stop = undefined; };
        setFailure(undefined);
        const submit = () => {
            if (!current() || completed || attempted || !visibility?.readable()) return;
            attempted = true;
            void runtime.command('workbench.markRead', payload, commandId)
                .then(() => {
                    if (!current()) return;
                    completed = true; clearRetry(); visibility?.dispose(); setFailure(undefined);
                })
                .catch(() => {
                    if (!current()) return;
                    setFailure({ key: payloadKey, message: '已读位置尚未同步' });
                    // A compact timeline may precede the Workbench projection.
                    // Retry only this visible immutable payload with its own ID.
                    if (!stop && visibility?.readable() && runtime.bootstrap.access.state === 'authenticated') {
                        try { stop = runtime.observeSnapshot('workbench.unread', {}, { next() { submit(); }, error() {} }, { owners: ['workbench'] }); }
                        catch { /* Revocation can race the rejected read; its access gate clears this view. */ }
                    }
                })
                .finally(() => { if (current()) attempted = false; });
        };
        if (node.current) visibility = observeReadableContent(node.current, readable => { if (readable) submit(); else clearRetry(); });
        // Layout-effect cleanup fences old attempts at the same commit which
        // exposes a new public context, before observer/network callbacks run.
        return () => { live = false; ++generation.current; visibility?.dispose(); clearRetry(); };
    }, [runtime, payloadKey, sessionId, activityId, enabled]);
    if (!payloadKey) return <p role="alert">READ_TRACKER_CONTEXT_INVALID</p>;
    return <div ref={node} id={enabled ? `reply-${activityId}` : undefined}>{value!.content}{enabled && failure?.key === payloadKey && <small role="status">{failure.message}</small>}</div>;
}

export function activate(context: ClientPluginContext) { for (const [id, view] of Object.entries({ layout: Layout, sidebar: Sidebar, header: Header, main: Main, inspector: Inspector, home: Home, settings: Settings, menu: Menu, notifications: Notifications, pending: Pending, unread: Unread, 'read-tracker': ReadTracker }))
    context.registerView(id, view); context.registerExtension('pending-link', PendingLink);context.registerExtension('new-session',NewSession);context.registerExtension('menu-pending',()=> <button role="menuitem" onClick={()=>go('pending')}>待处理请求</button>);context.registerExtension('menu-unread',()=> <button role="menuitem" onClick={()=>go('unread')}>未读回复</button>);context.registerExtension('unread-indicator',NotificationEntry); context.registerTheme('theme', { version: 1, tokens: { ...light, '--aork-font': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif' } });
    context.registerIcons('icons', {
        version: 1,
        glyphs: settingsGlyphs,
        icons: {
            workspace: '▣', settings: '⚙', diagnostics: 'ⓘ', pending: '◷', session: '◌', files: '▥', unread: '●',
            plugins: '⬡', terminal: '❯', browser: '◎', preview: '▤', appearance: '◐', agents: '⌨', bots: '⚇', 'cc-switch': '⇄', proxy: '⑂',
        },
    });
}
