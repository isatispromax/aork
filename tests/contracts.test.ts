import { expect, test, vi } from 'vitest';
import * as workspaceContracts from '@aork/contracts/workspace';
import { createWorkspaceSchema, readWorkbenchSelection, withWorkbenchSelection, workspaceOverviewSchema, workspaceSchema } from '@aork/contracts/workspace';
import { artifactChangedSchema, artifactSchema, registerArtifactSchema, withArtifactSelection } from '@aork/contracts/artifact';
import { completedReplyFactSchema, createLinkedSessionSchema, createSessionSchema, replyPageSchema, sessionReferencesSchema, sessionTimelineSchema, timelineMessageSchema, toolDisplaySchema, turnDetailSchema } from '@aork/contracts/session';
import { runtimeTurnFactSchema } from '@aork/contracts/runtime';
import { TOOL_SELECTION, toolRefSchema } from '@aork/contracts/tools';
import type { ToolRef, ToolSelectionDraftContext } from '@aork/contracts/tools';
import { structuredInputSchema } from '@aork/contracts/structured-input';
import { defaultPreferences, defaultSettingsNav, openSessionAtEnd, openWorkbenchItem, preferencesSchema, readPreferences, replySummarySchema, settingsNavSchema, WORKBENCH_CONVERSATION_BAND, WORKBENCH_INSPECTOR, WORKBENCH_INSPECTOR_TABS, WORKBENCH_RAIL_SECTIONS, WORKBENCH_REOPEN_REPLY, WORKBENCH_REOPEN_SESSION, WORKBENCH_SIDEBAR } from '@aork/contracts/workbench';
import { UI_CONTRACTS, UI_EXTENSION_TARGETS } from '@aork/sdk/client';
import { pluginManifestSchema } from '@aork/sdk';

const uuid = () => crypto.randomUUID();
const externalWorkspace = {
  id: uuid(), name: 'Env', createdAt: new Date().toISOString(),
  requestedDirectory: '/srv/env', directory: '/srv/env',
  scope: { root: '/srv/env', recursive: true }, directoryIdentity: { device: 'd1', inode: '42' },
};

test('workspace contract exports no project symbols', () => {
  const residue = Object.keys(workspaceContracts).filter(key => /project/i.test(key));
  expect(residue).toEqual([]);
});

test('workbench selection reads workspace-scoped URL state without project keys', () => {
  const selection = readWorkbenchSelection('#workspace=ws-1&session=s-1&reply=r-1&createSession=1&artifact=a-1&artifactVersion=v-1');
  expect(selection).toEqual({ workspaceId: 'ws-1', sessionId: 's-1', replyId: 'r-1', creatingSession: true, settings: null });
});

test('notification navigation clears reply anchors and returns an already open Session to the end', () => {
  const target = { workspaceId: uuid(), sessionId: uuid(), activityId: uuid() };
  const address = { hash: '#page=unread&custom=keep&reply=old&createSession=1' };
  const dispatch = vi.fn();
  vi.stubGlobal('location', address);
  vi.stubGlobal('dispatchEvent', dispatch);
  try {
    openSessionAtEnd(target);
    const selection = { workspace: target.workspaceId, session: target.sessionId, custom: 'keep' };
    expect(Object.fromEntries(new URLSearchParams(address.hash))).toEqual(selection);
    expect(dispatch).not.toHaveBeenCalled();
    address.hash += '&reply=old';
    openSessionAtEnd(target);
    expect(Object.fromEntries(new URLSearchParams(address.hash))).toEqual(selection);
    openSessionAtEnd(target);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: WORKBENCH_REOPEN_SESSION, detail: { sessionId: target.sessionId, activityId: target.activityId },
    }));
  } finally {
    vi.unstubAllGlobals();
  }
});

test('opening an unread reply selects its exact address and reopens it on a second click', () => {
  const target = { workspaceId: uuid(), sessionId: uuid() };
  const activityId = uuid();
  const address = { hash: '#page=unread&custom=keep' };
  const dispatch = vi.fn();
  vi.stubGlobal('location', address);
  vi.stubGlobal('dispatchEvent', dispatch);
  try {
    openWorkbenchItem(target, 'reply', activityId);
    expect(Object.fromEntries(new URLSearchParams(address.hash))).toEqual({
      workspace: target.workspaceId, session: target.sessionId, reply: activityId, custom: 'keep',
    });
    expect(dispatch).not.toHaveBeenCalled();
    openWorkbenchItem(target, 'reply', activityId);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: WORKBENCH_REOPEN_REPLY, detail: activityId }));
    openWorkbenchItem(target, 'reply', uuid());
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('settings section travels the selection contract as a key, not a label', () => {
  // The entry key is what the settings layer matches: built-in 外观 is `appearance`, an extension
  // section its qualified ID. A value round-trips and a null clears it.
  const hash = withWorkbenchSelection('workspace=ws-1&session=s-1&custom=keep', { settings: 'agent-profiles:agents' });
  expect(new URLSearchParams(hash).get('settings')).toBe('agent-profiles:agents');
  expect(readWorkbenchSelection(`#${hash}`).settings).toBe('agent-profiles:agents');
  const cleared = withWorkbenchSelection(`#${hash}`, { settings: null });
  expect(new URLSearchParams(cleared).has('settings')).toBe(false);
  expect(readWorkbenchSelection(`#${cleared}`).settings).toBe(null);
  // Writing a section never invents other keys: the unrelated custom key alone survives.
  expect(new URLSearchParams(cleared).get('custom')).toBe('keep');
  expect([...new URLSearchParams(cleared).keys()].sort()).toEqual(['custom', 'session', 'workspace']);
});

test('switching workspace or session clears the settings request', () => {
  const hash = withWorkbenchSelection('workspace=ws-1&settings=agent-profiles:agents', { sessionId: 's-9' });
  expect(new URLSearchParams(hash).has('settings')).toBe(false);
  const workspaceSwitch = withWorkbenchSelection('workspace=ws-1&settings=appearance', { workspaceId: 'ws-2' });
  expect(new URLSearchParams(workspaceSwitch).has('settings')).toBe(false);
  // A settings-only update leaves every entity key alone.
  const settingsOnly = withWorkbenchSelection('workspace=ws-1&session=s-1', { settings: 'agent-profiles:agents' });
  const values = new URLSearchParams(settingsOnly);
  expect(values.get('workspace')).toBe('ws-1');
  expect(values.get('session')).toBe('s-1');
  expect(values.get('settings')).toBe('agent-profiles:agents');
});

test('switching workspace clears directory, file and artifact selection', () => {
  const hash = withWorkbenchSelection('workspace=ws-1&artifact=a-1&artifactVersion=v-2&directory=/srv/env&file=main.ts&line=3', { workspaceId: 'ws-2' });
  const values = new URLSearchParams(hash);
  expect(values.get('workspace')).toBe('ws-2');
  for (const key of ['artifact', 'artifactVersion', 'directory', 'file', 'line']) expect(values.has(key)).toBe(false);
});

test('selection update never emits project or artifactProject keys', () => {
  const hash = withArtifactSelection(withWorkbenchSelection('', { workspaceId: 'ws-1' }), { artifactId: 'a-1', versionId: 'v-1' });
  const values = new URLSearchParams(hash);
  expect(values.get('artifact')).toBe('a-1');
  expect(values.get('artifactVersion')).toBe('v-1');
  expect(values.has('artifactProject')).toBe(false);
  expect(values.has('project')).toBe(false);
});

test('artifact selection update preserves unrelated plugin keys and clears on null', () => {
  const hash = withArtifactSelection('workspace=ws-1&artifact=old&artifactVersion=old-v&custom=keep', { artifactId: 'a-2', versionId: null });
  const values = new URLSearchParams(hash);
  expect(values.get('artifact')).toBe('a-2');
  expect(values.has('artifactVersion')).toBe(false);
  expect(values.get('custom')).toBe('keep');
});

test('workspace schemas attribute everything to workspace, not project', () => {
  expect(workspaceSchema.safeParse(externalWorkspace).success).toBe(true);
  expect(workspaceSchema.safeParse({ ...externalWorkspace, projectId: uuid() }).success).toBe(false);
  const workspaceInput = { name: 'Env', directory: '/srv/env' };
  expect(createWorkspaceSchema.safeParse({ workspace: workspaceInput }).success).toBe(true);
  expect(createWorkspaceSchema.safeParse({ projectId: uuid(), workspace: workspaceInput }).success).toBe(false);
  // The managed/external discriminator is gone: any management field fails the strict input.
  expect(createWorkspaceSchema.safeParse({ workspace: { ...workspaceInput, management: 'external' } }).success).toBe(false);
  expect(createWorkspaceSchema.safeParse({ workspace: { name: 'Env', management: 'managed' } }).success).toBe(false);
  expect(workspaceOverviewSchema.safeParse({ workspaces: [externalWorkspace] }).success).toBe(true);
  expect(workspaceOverviewSchema.safeParse({ projects: [], workspaces: [] }).success).toBe(false);
});

test('artifact contracts attribute registration to workspace', () => {
  const workspaceId = uuid();
  const registration = { workspaceId, title: 'Report', source: { kind: 'external-reference', url: 'https://example.com/report' } };
  expect(registerArtifactSchema.safeParse(registration).success).toBe(true);
  expect(registerArtifactSchema.safeParse({ projectId: workspaceId, title: 'Report', source: { kind: 'external-reference', url: 'https://example.com/report' } }).success).toBe(false);
  const artifact = { id: uuid(), workspaceId, title: 'Report', createdAt: new Date().toISOString(), archived: false };
  expect(artifactSchema.safeParse(artifact).success).toBe(true);
  expect(artifactChangedSchema.safeParse({ artifactId: uuid(), versionId: uuid(), ordinal: 1, workspaceId }).success).toBe(true);
  expect(artifactChangedSchema.safeParse({ artifactId: uuid(), versionId: uuid(), ordinal: 1, projectId: workspaceId }).success).toBe(false);
});

test('session contracts drop project attribution', () => {
  const workspaceId = uuid(); const profileId = uuid();
  expect(createSessionSchema.safeParse({ name: 'S', workspaceId, profileId }).success).toBe(true);
  expect(createSessionSchema.safeParse({ name: 'S', projectId: uuid(), workspaceId, profileId }).success).toBe(false);
  expect(completedReplyFactSchema.safeParse({ principal: 'p1', activityId: uuid(), sessionId: uuid(), turnId: uuid(), workspaceId, sessionName: 'S', source: 'live-completion' }).success).toBe(true);
  expect(completedReplyFactSchema.safeParse({ principal: 'p1', activityId: uuid(), sessionId: uuid(), turnId: uuid(), projectId: uuid(), workspaceId, sessionName: 'S', source: 'live-completion' }).success).toBe(false);
  expect(sessionReferencesSchema.safeParse({ sessions: [{ id: uuid(), name: 'S', workspaceId }] }).success).toBe(true);
  expect(sessionReferencesSchema.safeParse({ sessions: [{ id: uuid(), name: 'S', projectId: uuid(), workspaceId }] }).success).toBe(false);
  expect(createLinkedSessionSchema.safeParse({ sourceSessionId: uuid(), name: 'S', workspaceId, profileId }).success).toBe(true);
  expect(createLinkedSessionSchema.safeParse({ sourceSessionId: uuid(), name: 'S', projectId: uuid(), workspaceId, profileId }).success).toBe(false);
});

test('reply summaries attribute activity to workspace only', () => {
  const summary = { activityId: uuid(), sessionId: uuid(), turnId: uuid(), workspaceId: uuid(), sessionName: 'S' };
  expect(replySummarySchema.safeParse(summary).success).toBe(true);
  expect(replySummarySchema.safeParse({ ...summary, projectId: uuid() }).success).toBe(false);
});

test('records written before order, name, detail, plan and channel still satisfy the turn contracts', () => {
  const sessionId = uuid(); const turnId = uuid();
  // The pre-release shapes: no `thought` role, no `order`, no tool `name` or `detail`.
  const userMessage = { id: 'msg-1', turnId, role: 'user', sequence: 0, text: '看看这个目录' };
  const agentMessage = { id: 'msg-2', turnId, role: 'agent', sequence: 1, text: '已列出文件', messageId: 'am-1' };
  expect(timelineMessageSchema.safeParse(userMessage).success).toBe(true);
  expect(timelineMessageSchema.safeParse(agentMessage).success).toBe(true);
  expect(timelineMessageSchema.parse(userMessage)).toEqual(userMessage);

  const tool = { turnId, toolCallId: 'call-1', title: '列出工作区文件', status: 'completed', kind: 'fs.list', text: '读取了 3 个文件' };
  expect(toolDisplaySchema.safeParse(tool).success).toBe(true);
  expect(toolDisplaySchema.parse(tool)).toEqual(tool);

  const turn = { id: turnId, sessionId, runId: uuid(), generation: 1, state: 'completed', acceptanceOrder: 1, createdAt: new Date().toISOString() };
  const timeline = { sessionId, completedReplies: [{ activityId: uuid(), turnId }], dispatchPaused: false, turns: [turn], messages: [userMessage, agentMessage], tools: [tool], truncated: false };
  expect(sessionTimelineSchema.safeParse(timeline).success).toBe(true);
  // Parsing must not conjure a `plan` (or `order`/`name`/`detail`) into an old record.
  expect(sessionTimelineSchema.parse(timeline)).toEqual(timeline);

  const detail = { sessionId, turn, input: userMessage };
  expect(turnDetailSchema.safeParse(detail).success).toBe(true);
  expect(turnDetailSchema.parse(detail)).toEqual(detail);

  const page = { activityId: uuid(), sessionId, turnId, messages: [userMessage, agentMessage] };
  expect(replyPageSchema.safeParse(page).success).toBe(true);
  expect(replyPageSchema.parse(page)).toEqual(page);

  const fact = { kind: 'text', runId: uuid(), generation: 1, hostEpoch: uuid(), turnId, sequence: 1, text: '正在读取文件', messageId: 'am-1' };
  expect(runtimeTurnFactSchema.safeParse(fact).success).toBe(true);
  expect(runtimeTurnFactSchema.parse(fact)).toEqual(fact);
});

test('a pre-update form record with option-level _meta still reads through the structured interaction contract', () => {
  const interaction = {
    id: uuid(), sessionId: uuid(), runId: uuid(), generation: 1, hostEpoch: uuid(), turnId: uuid(),
    nativeSessionId: 'native-1', requestId: 'req-1', title: '选择部署方式', state: 'pending',
    kind: 'structured',
    source: { method: 'elicitation/create', providerId: 'provider-claude', toolCallId: 'call-1' },
    requestedSchema: {
      type: 'object', title: '部署',
      properties: {
        mode: { type: 'string', title: '方式', oneOf: [
          { const: 'chip', title: '芯片菜单', _meta: { preview: '一个预览' }, order: 2, ui: { widget: 'chip' } },
          { const: 'tabs', title: '标签页', _meta: null },
        ] },
      },
      required: ['mode'],
    },
  };
  expect(structuredInputSchema.safeParse(interaction).success).toBe(true);
  // Strip semantics: the Agent's option extras are dropped and only the persistent keys survive.
  const mode = structuredInputSchema.parse(interaction).requestedSchema.properties.mode! as { oneOf?: Array<{ const: string; title?: string | null }> };
  expect(mode.oneOf).toEqual([{ const: 'chip', title: '芯片菜单' }, { const: 'tabs', title: '标签页' }]);
});

test('UI contracts drop the project page contract', () => {
  expect(UI_CONTRACTS).not.toContain('aork.workspace.project-page@1');
});

test('the tool selection view stays one public contract and drafts without a Session', () => {
  // The Hero's "＋" panel reuses the same view contract, so no new entry joins the list.
  expect(UI_CONTRACTS).toContain(TOOL_SELECTION);
  expect(UI_CONTRACTS.filter(name => name.startsWith('aork.tools.')).length).toBe(1);
  // A creation surface has no Session: the draft context carries the refs the composer
  // submits through sessions.create, and the view only lists the public catalog.
  const draft: ToolSelectionDraftContext = { version: 1, draft: true, value: [{ id: 'aork.example.tool', definitionVersion: '1' }] as ToolRef[], disabled: false, onChange: () => {} };
  expect(draft).toMatchObject({ version: 1, draft: true, disabled: false });
  expect(toolRefSchema.parse(draft.value[0]).definitionVersion).toBe('1');
});


test('the three workbench regions are public contracts and each region owns extension targets', () => {
  for (const contract of [WORKBENCH_SIDEBAR, WORKBENCH_INSPECTOR]) expect(UI_CONTRACTS).toContain(contract);
  for (const target of [WORKBENCH_RAIL_SECTIONS, WORKBENCH_CONVERSATION_BAND, WORKBENCH_INSPECTOR_TABS]) expect(UI_EXTENSION_TARGETS).toContain(target);
  // Regions are separately replaceable, so a right-region section is not a Files-only surface.
  expect(UI_EXTENSION_TARGETS).not.toContain('aork.workbench.files@1');
  // The stacked-sections target was replaced by the panel-type registry in one release.
  expect(UI_EXTENSION_TARGETS).not.toContain('aork.workbench.inspector-sections@1');
});

test('a panel type declares its instances, start-page line and selection trigger, and nothing else', () => {
  const manifest = (extension: Record<string, unknown>) => ({ manifestVersion: 1, id: 'workspace', version: '0.1.0', sdkRange: '^0.1.0', ui: { providers: [], extensions: [{ id: 'files-section', target: WORKBENCH_INSPECTOR_TABS, ...extension }] } });
  const declared = pluginManifestSchema.parse(manifest({ order: 10, label: '文件', icon: 'files', multiple: false, description: '浏览、搜索、预览与编辑工作区文件', opensWith: 'file' }));
  expect(declared.ui.extensions[0]).toMatchObject({ label: '文件', icon: 'files', multiple: false, description: '浏览、搜索、预览与编辑工作区文件', opensWith: 'file' });
  expect(pluginManifestSchema.parse(manifest({ multiple: true, defaultContent: 'directory' })).ui.extensions[0]).toMatchObject({ defaultContent: 'directory' });
  expect(pluginManifestSchema.parse(manifest({ opensWith: 'file', triggerOnly: true })).ui.extensions[0]).toMatchObject({ triggerOnly: true });
  // Every field is optional, so a panel type stays a one-line declaration.
  expect(pluginManifestSchema.parse(manifest({})).ui.extensions[0]).toMatchObject({ id: 'files-section', order: 0 });
  // The declaration stays closed: a typo is a startup diagnostic, not a silently ignored hint.
  expect(() => pluginManifestSchema.parse(manifest({ opensWhen: 'file' }))).toThrow();
  expect(() => pluginManifestSchema.parse(manifest({ opensWith: 'File Selection' }))).toThrow();
  expect(() => pluginManifestSchema.parse(manifest({ triggerOnly: 'true' }))).toThrow();
  expect(() => pluginManifestSchema.parse(manifest({ defaultContent: 'x'.repeat(1025) }))).toThrow();
});

test('layout preferences name the right region rather than Files and read legacy records', () => {
  const current = { theme: 'dark', sidebarOpen: false, inspectorOpen: true, inspectorWide: true };
  expect(preferencesSchema.safeParse(current).success).toBe(true);
  expect(preferencesSchema.safeParse({ theme: 'dark', sidebarOpen: false, filesOpen: true, filesWide: true }).success).toBe(false);
  expect(readPreferences(current)).toEqual(current);
  // Legacy records keep the user's theme and both switches instead of resetting the page.
  expect(readPreferences({ theme: 'light', sidebarOpen: false, filesOpen: false, filesWide: true })).toEqual({ theme: 'light', sidebarOpen: false, inspectorOpen: false, inspectorWide: true });
  expect(readPreferences({ theme: 'light', sidebarOpen: false, inspectorOpen: false, filesWide: true })).toEqual({ theme: 'light', sidebarOpen: false, inspectorOpen: false, inspectorWide: true });
  // Malformed or absent records fall back per field without throwing.
  expect(readPreferences(undefined)).toEqual(defaultPreferences);
  expect(readPreferences('nonsense')).toEqual(defaultPreferences);
  expect(readPreferences({ theme: 'neon', sidebarOpen: true, inspectorOpen: 'yes', inspectorWide: null })).toEqual(defaultPreferences);
  expect(readPreferences({ ...current, theme: 'system' })).toEqual({ ...current, theme: 'system' });
});

test('conversation presentation modes round-trip without changing legacy layout preferences', () => {
  const base = { ...defaultPreferences, theme: 'dark', inspectorOpen: false };
  for (const conversationDisplay of ['compact', 'standard', 'detailed', 'verbose']) {
    expect(readPreferences(preferencesSchema.parse({ ...base, conversationDisplay }))).toEqual({ ...base, conversationDisplay });
  }
  expect(preferencesSchema.safeParse({ ...base, conversationDisplay: 'unknown' }).success).toBe(false);
  expect(readPreferences({ ...base, conversationDisplay: 'unknown' })).toEqual(base);
  expect(readPreferences({ ...base, theme: 'unknown', conversationDisplay: 'detailed' })).toEqual({ ...base, theme: 'system', conversationDisplay: 'detailed' });
});

test('the settings navigation order is an optional preference: absent is the default, a sound one round-trips, a broken one falls back alone', () => {
  const base = { theme: 'dark', sidebarOpen: false, inspectorOpen: true, inspectorWide: true };
  const nav = { sort: 'custom', order: ['plugin-management:section', 'agent-proxy:agent-proxy'] };
  // Records written before the navigation could be ordered read exactly as they did.
  expect(preferencesSchema.safeParse(base).success).toBe(true);
  expect(readPreferences(base)).toEqual(base);
  expect(readPreferences({ ...base, settingsNav: nav })).toEqual({ ...base, settingsNav: nav });
  // Every sort the layer offers is a saved shape, with or without a manual order.
  for (const sort of ['default', 'name', 'recent', 'custom']) expect(settingsNavSchema.safeParse({ sort, order: [] }).success).toBe(true);
  expect(defaultSettingsNav).toEqual({ sort: 'default', order: [] });
  // The shape is closed: an unknown sort, a missing order or a stray field is not a preference.
  expect(settingsNavSchema.safeParse({ sort: 'alphabetical', order: [] }).success).toBe(false);
  expect(settingsNavSchema.safeParse({ sort: 'custom' }).success).toBe(false);
  expect(settingsNavSchema.safeParse({ ...nav, pinned: true }).success).toBe(false);
  // A broken one is dropped alone: the other fields keep their values and the order is the default.
  expect(readPreferences({ ...base, settingsNav: { sort: 'alphabetical', order: [] } })).toEqual(base);
  expect(readPreferences({ ...base, settingsNav: { sort: 'custom', order: [7] } })).toEqual(base);
  // while a sound one survives the recovery of a broken neighbouring field.
  expect(readPreferences({ ...base, theme: 'neon', settingsNav: nav })).toEqual({ ...base, theme: 'system', settingsNav: nav });
});
