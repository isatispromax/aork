import { z } from 'zod';
import { readWorkbenchSelection, withWorkbenchSelection } from './workspace.js';
/** Workbench projection watermarks are reply IDs, never global browser event cursors. */
export const replySummarySchema = z.object({ activityId: z.uuid(), sessionId: z.uuid(), turnId: z.uuid(), workspaceId: z.uuid(), sessionName: z.string().max(120).optional() }).strict();
export const unreadPageSchema = z.object({ count: z.number().int().nonnegative(), items: z.array(replySummarySchema), next: z.string().optional() }).strict();
export type UnreadPage = z.infer<typeof unreadPageSchema>;
export const markReadSchema = z.object({ sessionId: z.uuid(), activityIds: z.array(z.uuid()).min(1).max(100) }).strict();
export const markAllReadSchema = z.object({ throughActivityId: z.uuid() }).strict();
export const markAllReadResultSchema = z.object({ count: z.number().int().nonnegative() }).strict();
export const markUnreadSchema = z.object({ sessionId: z.uuid() }).strict();
/** An explicit reopen of the selected reply, with the activity ID as the event detail. */
export const WORKBENCH_REOPEN_REPLY = 'aork:reopen-reply';
/** A mounted Session needs an explicit jump to the end even when its address stays the same. */
export const WORKBENCH_REOPEN_SESSION = 'aork:reopen-session';
export interface ReopenSessionRequest { sessionId: string; activityId?: string }
export function openSessionAtEnd({ workspaceId, sessionId, activityId }: ReopenSessionRequest & { workspaceId: string }) {
    const previous = readWorkbenchSelection(location.hash);
    location.hash = withWorkbenchSelection(location.hash, { workspaceId, sessionId, creatingSession: false });
    if (previous.workspaceId === workspaceId && previous.sessionId === sessionId) {
        dispatchEvent(new CustomEvent<ReopenSessionRequest>(WORKBENCH_REOPEN_SESSION, {
            detail: { sessionId, ...(activityId && { activityId }) },
        }));
    }
}
/** Jump to a particular item from either the Session rows or a Workbench list.
 * Selecting the same reply twice needs a fresh visibility check even without a hash change. */
export function openWorkbenchItem({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }, target: 'input' | 'interaction' | 'reply', id: string) {
    const previous = readWorkbenchSelection(location.hash);
    const values = new URLSearchParams(withWorkbenchSelection(location.hash, { workspaceId, sessionId, creatingSession: false }));
    values.set(target, id);
    location.hash = values.toString();
    if (target === 'reply' && previous.replyId === id && previous.sessionId === sessionId && previous.workspaceId === workspaceId) {
        dispatchEvent(new CustomEvent(WORKBENCH_REOPEN_REPLY, { detail: id }));
    }
}
/** The three workbench regions are independently replaceable; each region also exposes
 * multi-plugin extension targets. Region containers and sections use only public
 * queries/commands; the right region is not owned by Files. Inspector tabs are panel
 * types: each extension declares one openable right-region panel type. */
export const WORKBENCH_SIDEBAR = 'aork.workbench.sidebar@1';
export const WORKBENCH_MAIN = 'aork.workbench.main@1';
export const WORKBENCH_INSPECTOR = 'aork.workbench.inspector@1';
export const WORKBENCH_RAIL_SECTIONS = 'aork.workbench.rail-sections@1';
export const WORKBENCH_INSPECTOR_TABS = 'aork.workbench.inspector-tabs@1';
export const WORKBENCH_CONVERSATION_BAND = 'aork.workbench.conversation@1';
/** Cancel the event after handling it so the caller can offer details in place if no inspector handles it. */
export const WORKBENCH_OPEN_INSPECTOR = 'aork:open-inspector';
export interface OpenInspectorRequest {
    trigger: string;
    content: string;
}
/** How the settings layer's left navigation orders its entries, for the same principal as the other
 * preferences. `order` names entry keys — the built-in 外观 is `appearance`, an extension section its
 * qualified ID — in the manual order; entries it does not name keep the default order after those it
 * does. Keys are bounded ASCII so a saved record stays inside the preferences snapshot's byte budget. */
export const SETTINGS_NAV_ORDER_LIMIT = 64;
export const settingsNavSchema = z.object({ sort: z.enum(['default', 'name', 'recent', 'custom']), order: z.array(z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/)).max(SETTINGS_NAV_ORDER_LIMIT) }).strict();
export type SettingsNavPreferences = z.infer<typeof settingsNavSchema>;
export const defaultSettingsNav: SettingsNavPreferences = { sort: 'default', order: [] };
export const conversationDisplaySchema = z.enum(['compact', 'standard', 'detailed', 'verbose']);
export type ConversationDisplayMode = z.infer<typeof conversationDisplaySchema>;
export const defaultConversationDisplay: ConversationDisplayMode = 'standard';
export const preferencesSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']),
  sidebarOpen: z.boolean(),
  inspectorOpen: z.boolean(),
  inspectorWide: z.boolean(),
  settingsNav: settingsNavSchema.optional(),
  conversationDisplay: conversationDisplaySchema.optional(),
}).strict();
export type WorkbenchPreferences = z.infer<typeof preferencesSchema>;
export const defaultPreferences: WorkbenchPreferences = { theme: 'system', sidebarOpen: true, inspectorOpen: true, inspectorWide: false };
/** Legacy records named the right region after Files. Reading them is presentation
 * recovery, not business state: unknown or malformed fields fall back to defaults. */
export function readPreferences(value: unknown): WorkbenchPreferences {
  if (!value || typeof value !== 'object') return defaultPreferences;
  const record = value as Record<string, unknown>;
  const pick = (name: keyof WorkbenchPreferences, legacy?: string) => record[name] !== undefined ? record[name] : legacy ? record[legacy] : undefined;
  const display = conversationDisplaySchema.safeParse(record.conversationDisplay);
  const candidate = {
    theme: pick('theme'),
    sidebarOpen: pick('sidebarOpen'),
    inspectorOpen: pick('inspectorOpen', 'filesOpen'),
    inspectorWide: pick('inspectorWide', 'filesWide'),
    settingsNav: pick('settingsNav'),
    ...(display.success ? { conversationDisplay: display.data } : {}),
  };
  const parsed = preferencesSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  const merged = { ...defaultPreferences, ...Object.fromEntries(Object.entries(candidate).filter(([, field]) => typeof field === 'boolean' || field === 'light' || field === 'dark' || field === 'system')) };
  // Sound choices survive recovery of the rest of the record.
  const nav = settingsNavSchema.safeParse(candidate.settingsNav);
  if (nav.success) merged.settingsNav = nav.data;
  if (display.success) merged.conversationDisplay = display.data;
  const recovered = preferencesSchema.safeParse(merged);
  return recovered.success ? recovered.data : defaultPreferences;
}
export const pageParametersSchema = z.object({
  after: z.string().regex(/^(0|[1-9][0-9]{0,15})$/).default('0'),
  order: z.enum(['oldest', 'newest']).default('oldest'),
}).strict();
/** Public presentation-only marker for opaque/non-hit-tested owned layers.
 * Layouts set it to "covered" on the content scope while an opaque layer covers
 * that scope. They may instead use standard inert/aria-hidden/modal semantics.
 * Removing a cover is not itself a read acknowledgment: content must still be
 * visible and exposed. This marker cannot grant any server/business authority. */
export const READ_VISIBILITY_ATTRIBUTE = 'data-aork-read-visibility';
/** Public wrapper contract: render reply content and expose truthful standard/owned-layer
 * visibility. Only complete replies can be tracked. A committed slot does not imply it was seen.
 * The caller may update Session/activity in one mounted slot without remounting;
 * read attempts and late callbacks must remain bound to their immutable payload. */
export interface ReadTrackerContext {
    sessionId: string;
    activityId: string;
    content: import('react').ReactNode;
    /** Set to false while a reply is incomplete to keep the wrapper mounted without tracking it. Defaults to true. */
    enabled?: boolean;
}
/** Layout child context is presentation only. Services still validate every command. */
export interface WorkbenchLayoutContext {
    preferences: WorkbenchPreferences;
    save(update: Partial<WorkbenchPreferences>): void;
    /** True after the principal's saved preferences have been applied. */
    preferencesReady?: boolean;
    narrow: boolean;
    /** True while the right region is presented as a compact overlay drawer rather
     * than a docked column. Region providers use it to hide desktop-only controls. */
    inspectorOverlay?: boolean;
    /** The layout's own right-region controls (width toggle, close), presentation only. The
    default inspector seats them at the end of its tab strip; a replaced container may render
    them wherever it keeps its region chrome, or leave them to the layout's fallback. */
    inspectorChrome?: import('react').ReactNode;
}
/** What the default right region hands a panel body: the layout context plus the tab being shown.
 * A panel type declared with `multiple` opens one tab per piece of content and reads its identity
 * from `tab.content`, so its processes, connections and cached bytes stay keyed by it.
 * Presentation only, like the layout context, and recreated on layout renders: key effects by
 * `tab.id` and `tab.content`, never by the object's identity. A body is unmounted whenever its
 * tab is not the active one, the region is collapsed or the Session changes; `tab.signal` is
 * aborted only when the tab itself closes. */
export interface InspectorTabContext extends WorkbenchLayoutContext {
    readonly tab: {
        /** Stable for the tab's life and saved with the Session's layout. */
        readonly id: string;
        /** The Session whose layout holds this tab; null while the selection has no Session. */
        readonly sessionId: string | null;
        /** The panel type's qualified extension ID. */
        readonly kind: string;
        /** What this instance shows — an address, a key. Absent for a single-instance panel type. */
        readonly content?: string;
        /** True while the tab sits in a floating window rather than in the docked region. */
        readonly floating: boolean;
        /** Aborted when the tab closes: the body's cue to end what it owns. Not aborted by a tab switch, a collapsed region or a Session change. */
        readonly signal: AbortSignal;
        /** Opens `content` with the installed panel type that declares `opensWith` as `trigger`, in
        * this tab's pane unless the tab floats. Nothing happens when no type declares the trigger,
        * so a caller names the trigger and never another plugin's ID. */
        open(trigger: string, content: string, options?: { replace?: boolean }): void;
        close(): void;
        /** The chip's title for this tab. Until a body sets one the chip shows the type's label. */
        setTitle(title: string): void;
    };
}
/** A temporary terminal requested by the official Agent login action after a user click. */
export interface OfficialLoginTerminalContext {
    readonly kind: 'official-agent-login';
    readonly terminalId: string;
    readonly command: string;
    readonly reauthenticate?: '/login';
    readonly shell: string;
    readonly signal: AbortSignal;
}
