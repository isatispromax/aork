/** The new-Session surface: deepseek-harness's hero (ui-conversation EmptyHero and HeroShell,
 * MIT) with the Agent type choice it does not have. A greeting, the Workspace chip, and the
 * composer card centred in the column. Pressing Enter does not "create" a Session in a form: it
 * creates the Session, names it after the message, and the Session starts its Agent and sends the
 * message as soon as the Agent is ready. Until a Workspace is chosen the card is that picker. */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ViewProps } from '@aork/sdk/client';
import { isAgentProxyProvider } from '@aork/contracts/agent';
import type { CommandReceipt } from '@aork/sdk/durable';
import { readWorkbenchSelection, withWorkbenchSelection } from '@aork/contracts/workspace';
import type { Session } from '@aork/contracts/session';
import { SESSION_DRAFT_ACTIONS, SESSION_INPUT_EXTENSIONS, type SessionDraftContext } from '@aork/contracts/input';
import type { AttachmentReference, ConfigurationChange, SessionInputContext } from '@aork/contracts/input';
import { TOOL_SELECTION } from '@aork/contracts/tools';
import type { ToolRef, ToolSelectionDraftContext } from '@aork/contracts/tools';
import { Composer } from './composer.js';
import { AGENT_OPTIONS_MENU_LABEL, AgentTypeChip, useSessionAgents } from './agent-type.js';
import { ConfigChips, PermissionChip } from './config-chips.js';
import { WorkspaceChip } from './workspace-chip.js';
import { AddContext, AttachmentList } from './attachments.js';
import { useAgentOptions, useSelection, useWorkspaces } from './data.js';
import { clearFirstSend, matchingAgentOptionRecord, readAgentChoice, readAgentConfiguration, offeredAgentOptions, rememberModelReasoning, savedAgentConfiguration, writeAgentChoice, writeAgentConfiguration, writeFirstSend } from './first-send.js';
import type { AgentChoice, FirstSend, SavedAgentConfiguration } from './first-send.js';
import { chosenEntry, isAutomaticProfile } from './agent-types.js';
import { draftModelOptions, primaryModel, reasoningOption, selectedValue } from './model-options.js';
import css from './hero.module.css';
import dialogStyles from './sessions.module.css';

/** ZCode's time-of-day greeting (ConversationDraftEmptyState): the hero's one line. */
export function greeting(date = new Date()): string {
  const hour = date.getHours();
  if (hour < 5) return '夜深了';
  if (hour < 9) return '早上好';
  if (hour < 12) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}
interface HeroDraft { text: string; attachments: AttachmentReference[]; tools: ToolRef[]; configuration: SavedAgentConfiguration }
const draftKey = (identity: string) => `aork.heroDraft:${identity}`;
function readDraft(identity: string): HeroDraft {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftKey(identity)) ?? 'null') as Partial<HeroDraft> | null;
    if (saved && typeof saved.text === 'string') return { text: saved.text, attachments: Array.isArray(saved.attachments) ? saved.attachments : [], tools: Array.isArray(saved.tools) ? saved.tools : [], configuration: savedAgentConfiguration(saved.configuration) };
  } catch { /* the draft stays in memory when browser storage is disabled */ }
  return { text: '', attachments: [], tools: [], configuration: { options: {} } };
}
function creationScope(selection: ReturnType<typeof readWorkbenchSelection>) { return `${selection.workspaceId}:${selection.sessionId}`; }
/** A draft already typed keeps its own choices; an empty one starts from the type's last ones. */
function restoredDraft(identity: string, providerId: string, draft: HeroDraft): HeroDraft {
  return draft.text.trim() || draft.attachments.length ? draft : { ...draft, configuration: readAgentConfiguration(identity, providerId) };
}

function Hero({ runtime, chosen, close, inline }: ViewProps & { chosen: ReturnType<typeof readWorkbenchSelection>; close(): void; inline: boolean }) {
  const identity = runtime.bootstrap.access.identity ?? '';
  const headingId = useId();
  const mounted = useRef(false);
  const restoreFocus = useRef(false);
  const { workspaces, error: workspaceError } = useWorkspaces(runtime);
  const { overview, error: agentError, followsProxyConnection, entries, hasDetectedAgents, emptyText: emptyAgentText } = useSessionAgents(runtime);
  const kept = useAgentOptions(runtime);
  const [rememberedChoice, setChoice] = useState<AgentChoice | undefined>(() => readAgentChoice(identity));
  const [draft, setDraft] = useState<HeroDraft>(() => {
    const saved = readDraft(identity);
    return rememberedChoice ? restoredDraft(identity, rememberedChoice.providerId, saved) : saved;
  });
  const [workspaceId, setWorkspaceId] = useState(chosen.workspaceId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  // One command identity per attempted payload: a lost response replays the receipt, not a second Session.
  const createAttempt = useRef<{ key: string; commandId: string } | undefined>(undefined);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => {
    if (!inline) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => document.getElementById(`hero-input-${headingId}`)?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      if (!restoreFocus.current) return;
      // The mobile navigation drawer restores its opener as it closes on route change.
      requestAnimationFrame(() => {
        const candidates = [opener, ...document.querySelectorAll<HTMLElement>('[data-create-session-trigger]'), document.querySelector<HTMLElement>('[data-workbench-navigation-toggle]')];
        candidates.find(element => element && element !== document.body && element.getClientRects().length && !element.closest('[inert]'))?.focus({ preventScroll: true });
      });
    };
  }, [inline, headingId]);
  useEffect(() => { if (chosen.workspaceId) setWorkspaceId(chosen.workspaceId); }, [chosen.workspaceId]);
  const chosenEntryValue = chosenEntry(entries, rememberedChoice);
  const rememberedProfile = overview?.profiles.find(({ profile }) => profile.id === rememberedChoice?.profileId)?.profile;
  const automaticConnection = followsProxyConnection && rememberedProfile
    && isAgentProxyProvider(rememberedProfile.providerId) && isAutomaticProfile(rememberedProfile);
  const candidate = automaticConnection && rememberedChoice ? { providerId: rememberedChoice.providerId } : rememberedChoice;
  const chosenProfile = chosenEntryValue?.children?.find(item => item.profileId === candidate?.profileId);
  const availableChoice = chosenProfile ?? ((!candidate?.profileId || chosenEntryValue?.profileId === candidate.profileId) ? chosenEntryValue : undefined);
  const choice = availableChoice?.usable ? candidate : undefined;
  // Default to the first usable Profile only when there is no remembered choice. If the
  // remembered Agent is gone, retain the draft and let the reader choose where to send it.
  useEffect(() => {
    if (rememberedChoice || !entries) return;
    const first = entries.find(entry => entry.usable || entry.children?.some(item => item.usable));
    if (!first) return;
    const child = first.children?.find(item => item.usable);
    const profileId = child ? child.profileId : first.profileId;
    const picked = profileId === undefined ? { providerId: first.providerId } : { providerId: first.providerId, profileId };
    setChoice(picked);
    setDraft(current => restoredDraft(identity, picked.providerId, current));
  }, [entries, rememberedChoice, identity]);
  const workspace = workspaces?.find(item => item.id === workspaceId);
  const detection = overview?.providers.find(item => item.id === choice?.providerId)?.detection;
  const history = matchingAgentOptionRecord(choice, kept?.options, detection)?.modelReasoning;
  const profile = overview?.profiles.find(item => item.profile.id === choice?.profileId)?.profile;
  const { negotiated, configuration, modelReasoning, reasoningUnconfirmed } = draftModelOptions(
    offeredAgentOptions(identity, choice, kept?.options, detection), draft.configuration, history, profile, workspace?.id,
  );
  const inputId = `hero-input-${headingId}`;
  const save = (next: HeroDraft) => { setDraft(next); try { sessionStorage.setItem(draftKey(identity), JSON.stringify(next)); } catch { /* the draft stays in memory */ } };
  function configure(change: ConfigurationChange | undefined) {
    if (!choice) return;
    const model = primaryModel(negotiated);
    const thought = reasoningOption(negotiated);
    let updated: SavedAgentConfiguration = { ...draft.configuration, ...configuration };
    if (!change || change.kind === 'mode') updated.modeId = change?.modeId;
    else {
      const { configId, value } = change;
      const options = { ...configuration.options };
      if (model && thought && configId === thought.id && typeof value === 'string') {
        const modelId = selectedValue(model, options[model.id]);
        updated = rememberModelReasoning(updated, { modelId, optionId: configId, value });
        options[model.id] = modelId;
        delete options[configId];
      } else {
        if (configId === model?.id && thought) delete options[thought.id];
        options[configId] = String(value);
      }
      updated.options = options;
    }
    save({ ...draft, configuration: updated });
    writeAgentConfiguration(identity, choice.providerId, updated);
  }
  function pickAgent(next: AgentChoice) {
    if (!choice) setError('');
    setChoice(next);
    writeAgentChoice(identity, next);
    if (!choice || choice.providerId !== next.providerId || choice.profileId !== next.profileId) {
      save({ ...draft, configuration: readAgentConfiguration(identity, next.providerId) });
    }
  }
  function pickWorkspace(id: string) {
    setWorkspaceId(id);
    // The address names the Workspace, so cancelling, reloading and linking mean the same thing.
    location.hash = withWorkbenchSelection(location.hash, { workspaceId: id });
  }
  async function submit() {
    if (!navigator.onLine || busy || !draft.text.trim()) return;
    if (!workspace) { setWorkspaceOpen(true); return; }
    if (!choice) { setAgentOpen(true); setError('先选择一种 Agent 类型。'); return; }
    setBusy(true); setError('');
    const payload = { workspaceId: workspace.id, tools: draft.tools, ...(choice.profileId !== undefined ? { profileId: choice.profileId } : { providerId: choice.providerId }) };
    const key = JSON.stringify(payload);
    if (createAttempt.current?.key !== key) createAttempt.current = { key, commandId: crypto.randomUUID() };
    try {
      // No name: the Session takes its title from this first message.
      const receipt = await runtime.command<CommandReceipt<Session>>('sessions.create', payload, createAttempt.current.commandId, { version: 1 });
      const session = receipt.result;
      const options = { ...configuration.options };
      if (modelReasoning) delete options[modelReasoning.optionId];
      const first: FirstSend = { text: draft.text, attachments: draft.attachments, configuration: { ...configuration, options },
        ...(modelReasoning ? { modelReasoning } : {}), startCommandId: crypto.randomUUID(), sendCommandId: crypto.randomUUID() };
      writeFirstSend(identity, session.id, first);
      try { sessionStorage.removeItem(draftKey(identity)); } catch { /* nothing stored */ }
      const current = readWorkbenchSelection(location.hash);
      if (mounted.current && current.creatingSession && creationScope(current) === creationScope(chosen)) {
        restoreFocus.current = false;
        location.hash = withWorkbenchSelection(location.hash, { workspaceId: session.workspaceId, sessionId: session.id, creatingSession: false });
      }
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : '创建失败，可使用同一命令重试'); }
    finally { if (mounted.current) setBusy(false); }
  }
  const cancel = () => { restoreFocus.current = inline; close(); };
  const placeholder = workspace ? '描述你想完成的工作…' : '选择工作区以开始';
  const canSend = Boolean(workspace && choice && draft.text.trim());
  // The "＋" panel adds artifact versions and the tools the Session starts with, both through the
  // public contracts: input extensions draft against the chosen Workspace (no Session yet), the
  // tool selection view drafts refs that sessions.create submits as the Session's tools.
  const inputContext: SessionInputContext | undefined = workspace ? { version: 1, workspaceId: workspace.id, attachments: draft.attachments, disabled: busy, onAttachmentsChange: attachments => save({ ...draft, attachments }) } : undefined;
  const toolContext: ToolSelectionDraftContext | undefined = workspace ? { version: 1, draft: true, value: draft.tools, disabled: busy, onChange: tools => save({ ...draft, tools }) } : undefined;
  const currentDraft = useRef(draft);
  useLayoutEffect(() => { currentDraft.current = draft; }, [draft]);
  const actions: SessionDraftContext = {
    ...(workspace ? { workspaceId: workspace.id } : {}),
    text: draft.text, disabled: busy, hasAttachments: draft.attachments.length > 0,
    replaceText(text) {
      if (!busy && mounted.current && currentDraft.current === draft && text.length <= 16000) {
        save({ ...draft, text });
        document.getElementById(inputId)?.focus();
      }
    },
  };
  const surface = <section className={css.surface} data-phase="hero" aria-labelledby={headingId} onKeyDown={event => {
    if (inline && !busy && event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && !(event.target instanceof HTMLSelectElement) && !(event.target as HTMLElement).closest('[role="menu"], [role="dialog"]')) { event.preventDefault(); cancel(); }
  }}>
    <div className={css.stack}>
      <h1 id={headingId} className={css.hiddenTitle}>新建会话</h1>
      <p className={css.headline} aria-hidden="true"><img src="/assets/aork-mark.svg" width={34} height={34} alt="" draggable={false} data-hero-mark />{greeting()}</p>
      <div className={css.row}>
        <div className={css.workspace}>
          <WorkspaceChip runtime={runtime} workspaces={workspaces ?? []} value={workspaceId} onChange={pickWorkspace} disabled={busy} forceOpen={workspaceOpen} onForceConsumed={() => setWorkspaceOpen(false)} />
          {workspace && <span className={css.path} title={workspace.directory}>{workspace.directory}</span>}
        </div>
        <div className={css.agent}>
          <AgentTypeChip runtime={runtime} entries={entries} error={agentError} emptyText={emptyAgentText} choice={candidate} onChange={pickAgent}
            disabled={busy || !workspace} forceOpen={agentOpen} onForceConsumed={() => setAgentOpen(false)} />
        </div>
      </div>
      <Composer variant="hero" inputId={inputId} value={draft.text} onChange={text => save({ ...draft, text })} onSubmit={() => void submit()} placeholder={placeholder} inputLabel="消息输入" maxLength={16000} autoFocus
        locked={busy}
        accessories={<>
          {runtime.renderExtensions(SESSION_DRAFT_ACTIONS, actions)}
          <AttachmentList attachments={draft.attachments} disabled={busy || !workspace} onRemove={item => save({ ...draft, attachments: draft.attachments.filter(value => value !== item) })} />
        </>}
        leading={<>
          {workspace && <AddContext runtime={runtime} workspaceId={workspace.id} attachments={draft.attachments} capabilities={{ text: negotiated?.prompt.embeddedContext ?? true, image: negotiated?.prompt.image ?? true, unconfirmed: !negotiated, audio: negotiated?.prompt.audio ?? false }} disabled={busy} onAttachmentsChange={attachments => save({ ...draft, attachments })}>
            {inputContext && runtime.renderExtensions(SESSION_INPUT_EXTENSIONS, inputContext)}
            {toolContext && <section aria-label="下次运行的工具">{runtime.renderView(TOOL_SELECTION, toolContext)}</section>}
          </AddContext>}
          <PermissionChip negotiated={negotiated} requestedMode={configuration.modeId} disabled={busy || !workspace}
            onUseDefault={() => configure(undefined)}
            onChange={modeId => configure({ kind: 'mode', modeId })} />
        </>}
        trailing={negotiated && <ConfigChips negotiated={negotiated} current={configuration} reasoningUnconfirmed={reasoningUnconfirmed} disabled={busy || !workspace} onChange={configure} />}
        primary={{ kind: busy ? 'sending' : 'send', label: '发送消息', disabled: busy || !canSend, onClick: () => void submit() }}
        under={<>
          {(error || workspaceError) && <p role="alert" className={dialogStyles.error}>{error || workspaceError}</p>}
          {entries?.length === 0 && <p role="status" className={css.hint}>
            {emptyAgentText}。{runtime.bootstrap.ui.providers['aork.settings@1'] && `打开「${AGENT_OPTIONS_MENU_LABEL}」${hasDetectedAgents ? '添加' : '查看'}。`}
          </p>}
          {!workspace && workspaces && !workspaces.length && <p role="status" className={css.hint}>先添加一个工作区。</p>}
        </>}
        {...(workspace ? {} : { trigger: { label: '选择工作区', onActivate: () => setWorkspaceOpen(true) } })}
      />
    </div>
  </section>;
  if (inline) return surface;
  return <Modal title="新建会话" busy={busy} close={close}>{surface}</Modal>;
}

function Modal({ title, busy, close, children }: { title: string; busy: boolean; close(): void; children: import('react').ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const before = document.activeElement as HTMLElement | null; dialog.current?.showModal(); return () => { dialog.current?.close(); if (before?.isConnected) before.focus(); }; }, []);
  return <dialog ref={dialog} className={dialogStyles.dialog} aria-label={title} onCancel={event => { event.preventDefault(); if (!busy) close(); }}>{children}</dialog>;
}

export function Create({ runtime, context }: ViewProps) {
  const chosen = useSelection();
  const close = () => { location.hash = withWorkbenchSelection(location.hash, { creatingSession: false }); };
  const inline = Boolean(context && typeof context === 'object' && 'inline' in context && context.inline === true);
  return chosen.creatingSession ? <Hero key={creationScope(chosen)} runtime={runtime} chosen={chosen} close={close} inline={inline} /> : null;
}
