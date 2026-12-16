import { z } from 'zod';
import {toolRefSchema} from './tools.js';
import type { FactSource, ReadSnapshot, SyncTransaction, OwnerDescriptor } from '@aork/sdk/server';
import { publicRunSchema } from './runtime.js';

import { profileSnapshotSchema } from './agent.js';
import { workspaceDirectoryStatusSchema, workspaceSchema } from './workspace.js';
import { configOptionSchema, negotiatedInputSchema } from './input.js';

export const SESSIONS_SERVICE = 'aork.sessions@1';
/** The Session rows of the Workspace browser (`aork.workspace.navigation@1`): one Workspace group,
 * the flat list, or the search results. The browser owns the tree and draws the Workspace rows;
 * this view draws only Session rows. */
export const SESSION_ROWS = 'aork.sessions.rows@1';
/** What one Session rows view draws: one Workspace group (`workspaceId` null is the trailing 未分组
 * bucket), the single flat list, or the rows matching a query. */
export type SessionRowsScope = { kind: 'group'; workspaceId: string | null } | { kind: 'flat' } | { kind: 'search'; query: string };
/** Presentation-only context the Workspace browser hands a Session rows view; recreated on browser
 * renders, so effects key on its fields rather than on the object. */
export interface SessionRowsContext {
    scope: SessionRowsScope;
    /** Session order selected in the browser's view options. */
    orderBy: 'updated' | 'manual';
    /** Nesting depth below the browser's root, in 12px steps. */
    depth: number;
    /** A row drag committed a manual order; the browser selects that order. */
    onManualOrder(): void;
    /** A Session chosen elsewhere — a search result, the address — that its group must show and scroll to. */
    revealSessionId?: string | undefined;
    /** The view showed the revealed Session. */
    onRevealed?(sessionId: string): void;
}
export const SESSION_CREATE = 'aork.sessions.create@1';
export const SESSION_DETAIL = 'aork.sessions.detail@1';
export const SESSION_COMPOSER = 'aork.sessions.composer@1';
export const SESSION_MESSAGES = 'aork.sessions.messages@1';
/** A standalone public Agent reply. The first visible extension in profile order renders
 * the supplied text without opening a Session or acknowledging it as read. */
export const SESSION_REPLY_BODY = 'aork.sessions.reply-body@1';
export interface SessionReplyBodyContext { text: string; streaming: boolean }
export const SESSION_TOOLS = 'aork.sessions.tools@1';
export * from './turn.js';
export * from './background-tasks.js';
import { isTurnRunning, turnSchema, type Turn } from './turn.js';
import { INPUT_LIMITS } from './input.js';
const id = z.uuid();
/** A Session names either a saved Profile or an Agent type whose default Profile is used
 * (and created on first use). Without a name the Session is titled after its first accepted input. */
const createSessionBaseSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  workspaceId: id,
  profileId: id.optional(),
  providerId: z.string().regex(/^[a-z][a-z0-9.-]*$/).max(100).optional(),
  tools:z.array(toolRefSchema).max(8).default([]),
}).strict();
export const createSessionSchema = createSessionBaseSchema.refine(value => (value.profileId === undefined) !== (value.providerId === undefined), 'Choose exactly one of profileId or providerId');
/** Saved configuration selection is an immutable value, separate from a later Run's launch snapshot. */
export const sessionSchema = createSessionBaseSchema.omit({tools:true, providerId:true}).extend({
  /** Absent until the first accepted input titles this Session; `autoTitle` says so. */
  name: z.string().trim().min(1).max(120).optional(), id, status: z.enum(['open', 'archived']), createdAt: z.iso.datetime(),
  /** True until the first accepted input titles this Session. */
  autoTitle: z.boolean().optional(),
  /** Presentation-only ordering fields; old records without them stay valid. */
  updatedAt: z.iso.datetime().optional(),
  pinned: z.boolean().optional(),
  order: z.number().int().nonnegative().optional(),
  workspace: workspaceSchema, profile: profileSnapshotSchema.omit({ stateDirectory: true }), providerLabel: z.string().min(1).max(120),
  /** Present only when this Session was created by an explicit context handoff; never a native-session identity. */
  linkedFrom: z.object({ sessionId: id }).strict().optional(),
  /** The source and settled turn whose history was copied into this Session. */
  forkedFrom: z.object({ sessionId: id, turnId: id, contextTruncated: z.literal(true).optional() }).strict().optional(),
}).strict();
export const sessionEntrySchema = z.object({
  session: sessionSchema, execution: z.union([z.object({ state: z.literal('not-started') }).strict(),publicRunSchema]),
  environment: z.object({ status: z.enum(['open', 'unavailable']), directory: workspaceDirectoryStatusSchema }).strict(),
  currentTurn:turnSchema.optional(), dispatchPaused:z.boolean(),
  /** Continuing a paused queue on the current Run needs consent for a different native context. */
  queueRequiresNewContext: z.literal(true).optional(),
  /** Explicit handoff successors of this Session, newest first; source relationships stay inspectable. */
  linkedTo: z.array(z.object({ sessionId: id }).strict()).max(10),
}).strict();
export const sessionEnvironmentsSchema=z.object({environments:z.array(z.object({sessionId:z.uuid(),environment:sessionEntrySchema.shape.environment}).strict())}).strict();
export const sessionsProjectionSchema = z.object({ sessions: z.array(sessionEntrySchema.omit({ environment: true })) }).strict();
export type SessionsProjection = z.infer<typeof sessionsProjectionSchema>;
export type SessionEntry = z.infer<typeof sessionEntrySchema>;
export function isSessionWorking({ session, execution, currentTurn }: Pick<SessionEntry, 'session' | 'execution' | 'currentTurn'>): boolean {
  return session.status === 'open' && (execution.state === 'starting' || execution.state === 'stopping'
    || (execution.state === 'ready' && currentTurn !== undefined && isTurnRunning(currentTurn)));
}
export const sessionsOverviewSchema = z.object({ sessions: z.array(sessionEntrySchema) }).strict();
const modelReasoningObservationSchema = z.object({
  modelId: z.string().min(1).max(200),
  profileId: id,
  profileRevision: profileSnapshotSchema.shape.revision,
  /** Automatic connections can resolve to different providers in different Workspaces. */
  workspaceId: id.optional(),
  /** Null means the Agent advertised this model without a thinking level. */
  thought: configOptionSchema.refine(option => option.type === 'select' && option.category === 'thought_level').nullable(),
}).strict();
/** What an Agent's latest ready Run negotiated, plus thinking levels previously observed for its models. */
export const agentOptionRecordSchema = z.object({
  providerId: profileSnapshotSchema.shape.providerId,
  adapterVersion: z.string().min(1).max(100),
  negotiated: negotiatedInputSchema,
  modelReasoning: z.array(modelReasoningObservationSchema).max(16).optional(),
}).strict();
/** The input each registered Agent type last negotiated (`sessions.agentOptions`): what the new-Session surface offers before it has a Run to ask. The Sessions owner records it when a Run becomes ready and on each later update; it is a preview, since the first Run of a Session applies a choice only among what it then advertises itself. */
export const agentOptionsSchema = z.object({ options: z.array(agentOptionRecordSchema) }).strict();
export type AgentOptionRecord = z.infer<typeof agentOptionRecordSchema>;
export type AgentOptions = z.infer<typeof agentOptionsSchema>;
export const archiveSessionSchema = z.object({ id }).strict();
/** The automatic archival rule the Sessions owner keeps per identity: a Session that has gone this
 * many days without activity is archived on the next check, unless it is pinned or busy.
 * `inactiveDays` 0 turns automatic archival off. */
export const sessionArchivePolicySchema = z.object({
  inactiveDays: z.number().int().min(0).max(3650),
  /** When a check last archived a Session; null until the first time. */
  lastAutoArchiveAt: z.iso.datetime().nullable(),
}).strict();
export const setArchivePolicySchema = sessionArchivePolicySchema.pick({ inactiveDays: true }).strict();
export type SessionArchivePolicy = z.infer<typeof sessionArchivePolicySchema>;
export const forkSessionSchema = createSessionBaseSchema.pick({ name: true, profileId: true, providerId: true }).extend({
  sourceSessionId: id,
  sourceTurnId: id.optional(),
}).strict().refine(value => value.profileId === undefined || value.providerId === undefined, 'Choose only one of profileId or providerId');
/** Session browser presentation commands. Name rules match sessions.create. */
export const renameSessionSchema = z.object({ id, name: z.string().trim().min(1).max(120) }).strict();
export const setPinSchema = z.object({ id, pinned: z.boolean() }).strict();
/** One manual-order write per Workspace: the full open-Session sequence of that group. */
export const reorderSchema = z.object({ workspaceId: id, orderedIds: z.array(id).max(500) }).strict();
export type Session = z.infer<typeof sessionSchema>;
export type SessionsOverview = z.infer<typeof sessionsOverviewSchema>;
/** Trusted server service. Browser reads always apply authenticated principal scope. */
export const completedReplyFactSchema = z.object({ principal:z.string(), activityId:z.uuid(), sessionId:z.uuid(), turnId:z.uuid(), workspaceId:z.uuid(), sessionName:z.string().max(120).optional(), source:z.literal('live-completion') }).strict();
export type CompletedReplyFact = z.infer<typeof completedReplyFactSchema>;
/** An archived Session clears unread replies through its last live completion. */
export const archivedSessionRepliesFactSchema = z.object({ principal: z.string(), sessionId: id, throughActivityId: id }).strict();
export type ArchivedSessionRepliesFact = z.infer<typeof archivedSessionRepliesFactSchema>;
export const deletedSessionFactSchema = z.object({ principal: z.string(), sessionId: id }).strict();
export type DeletedSessionFact = z.infer<typeof deletedSessionFactSchema>;
/** Trusted plugins may schedule work on behalf of an authenticated principal. Session creation
 * participates in the caller's transaction. Run/Turn acceptance opens a new transaction after
 * preparation, with a final caller check so a paused or removed job cannot race its commit. */
export interface SessionAutomation {
  prepareSession(principal: string, choice: { workspaceId: string; profileId?: string | undefined; providerId?: string | undefined }): Promise<string>;
  createSession(tx: SyncTransaction, principal: string, spec: {
    name?: string; workspaceId: string; profileId: string; tools?: import('./tools.js').ToolRef[];
    /** Copy completed conversation history only within the same Workspace and identity. */
    continueFrom?: string;
  }): Session;
  hasCurrentProfile(tx: SyncTransaction, session: Session): boolean;
  /** Always creates a fresh Run. A concurrent interactive start wins or loses admission atomically. */
  startRun(principal: string, sessionId: string, guard: (tx: SyncTransaction, runId: string) => void): Promise<void>;
  /** Stops the Run only if that exact Turn was its last and nothing else still needs it.
   * Without a Turn ID, only a Run that has not accepted an input can be stopped. */
  stopIfIdle(principal: string, sessionId: string, runId: string, turnId?: string): void;
  /** The expected predecessor protects an unattended send from intervening user input. Null means an unused chat. */
  sendText(principal: string, sessionId: string, text: string, guard: (tx: SyncTransaction, turn: Turn) => void, expected: { runId: string; turnId: string | null; attachments?: import('./input.js').AttachmentReference[] | undefined }): Promise<Turn>;
  /** Withdraws an accepted input in the caller's cancellation transaction only before dispatch. */
  removeIfQueued(tx: SyncTransaction, principal: string, sessionId: string, turnId: string): boolean;
  /** Cancel only this owned Turn, never a later interactive input on the same Run. */
  cancelTurn(tx: SyncTransaction, principal: string, sessionId: string, turnId: string): boolean;
  inspect(principal: string, sessionId: string, tx?: SyncTransaction): {
    session: Session;
    runState: SessionEntry['execution']['state'];
    /** A ready Run may be reused, but the caller must pin the exact Run and last Turn. */
    runId?: string | undefined;
    /** The most recently accepted Turn, excluding removed inputs. */
    turn?: Turn | undefined;
    dispatchPaused: boolean;
  } | undefined;
  /** Completed replies contain up to 8,000 characters of Agent text. A transcript can opt
   * into the same public text for a live Turn. Thoughts and tool output are excluded. */
  readTurn(principal: string, sessionId: string, turnId: string, tx?: SyncTransaction | ReadSnapshot,
    options?: { includePartial: boolean; includeInput?: boolean }): { turn: Turn; reply: string; input?: string | undefined } | undefined;
  /** A synchronous read at input acceptance and dispatch. Return undefined for unrelated
   * Sessions or throw to refuse a message. The prefix never becomes a user transcript entry. */
  registerContextProvider(owner: OwnerDescriptor, provider: (tx: SyncTransaction, principal: string, sessionId: string) => string | undefined,
    requiredOptions?: (tx: SyncTransaction, principal: string, sessionId: string) => Record<string, string> | undefined): () => void;
}
export interface SessionsService {
  /** Includes inactive and archived sessions when determining whether a managed checkout may retire. */
  isOnlySessionInWorkspace?(tx: SyncTransaction, workspaceId: string, sessionId: string): boolean;
  readonly automation?: SessionAutomation;
  /** Only live completion creates this fact; carried history is never a completion. */
  readonly replyFacts: FactSource<CompletedReplyFact>;
  readonly archivedReplyFacts?: FactSource<ArchivedSessionRepliesFact>;
  readonly deletedSessionFacts?: FactSource<DeletedSessionFact>;
  /** Validates explicit user association, including archived history; never claims authorship. */
  requireSource(principal:string, source:{sessionId:string;turnId:string}, transaction?:SyncTransaction):{sessionId:string;turnId:string;workspaceId:string};
  getSession(id: string, transaction?: SyncTransaction): Session | undefined;
  requireOpenSession(id: string, transaction: SyncTransaction): Session;
  /** A lifecycle owner must reject archive while its Run cannot be safely archived.
   * Archival never calls stop, changes Run state, or releases a Workspace Claim. */
  registerArchiveParticipant(participant: { id: string; assertCanArchive(session: Session, transaction: SyncTransaction): void }): () => void;
  /** The artifact owner registers explicit version reads for input capture and handoff carry.
   * Ownership scoping and immutability stay with the registering owner; Sessions never
   * stores artifact data. Without a registration, artifact selections are rejected. */
  registerArtifactVersions(reader: ArtifactVersionReader): () => void;
}
/** Structural subset of the artifacts owner contract; never a live facade. */
export interface ArtifactVersionReader {
  inspectVersion(principal: string, versionId: string): { id: string; artifactId: string; ordinal: number; content: { kind: 'captured-file'; contentId: string; sha256: string; size: number; filename: string } | { kind: 'external-reference'; url: string } };
  readVersion(principal: string, versionId: string): Promise<Uint8Array>;
}

/** Navigation labels may be compact; immutable full names remain in sessions.detail. */
export const sessionReferencesSchema=z.object({sessions:z.array(z.object({id:z.uuid(),name:z.string().max(120).optional(),nameTruncated:z.literal(true).optional(),workspaceId:z.uuid()}).strict())}).strict();
export type SessionReferences=z.infer<typeof sessionReferencesSchema>;

export const SESSION_HANDOFF = 'aork.sessions.handoff@1';
const handoffKind=z.enum(['text','image','audio']);
/** Only what the user explicitly selected is carried; nothing is inferred from history. */
export const handoffCarrySchema=z.object({
  summary:z.string().max(16000).refine(value=>value.trim().length>0,'Enter summary text').refine(value=>new TextEncoder().encode(value).length<=16000,'Summary exceeds 16000 UTF-8 bytes').refine(value=>new TextEncoder().encode(JSON.stringify(value)).length<=24000,'Escaped summary exceeds the durable message limit').optional(),
  files:z.array(z.object({workspaceId:id,path:z.string().min(1).max(4096),kind:handoffKind}).strict()).max(INPUT_LIMITS.attachments).default([]),
  artifactVersions:z.array(z.object({versionId:id,kind:handoffKind}).strict()).max(INPUT_LIMITS.attachments).default([]),
}).strict().refine(value=>value.files.length+value.artifactVersions.length<=INPUT_LIMITS.attachments,'Carry at most four file or artifact selections');
export type HandoffCarry=z.infer<typeof handoffCarrySchema>;
/** Files carried across Workspaces are copied to a controlled target path at handoff creation. */
export const handoffRecordSchema=z.object({
  id, sessionId:id, sourceSessionId:id, createdAt:z.iso.datetime(),
  state:z.enum(['pending','sent']), turnId:id.optional(),
  carry:z.object({
    summary:z.string().max(16000).optional(),
    files:z.array(z.object({path:z.string().min(1).max(4096),kind:handoffKind}).strict()).max(INPUT_LIMITS.attachments),
    artifactVersions:z.array(z.object({versionId:id,artifactId:id,ordinal:z.number().int().positive(),kind:handoffKind,filename:z.string().min(1).max(4096),size:z.number().int().nonnegative(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(INPUT_LIMITS.attachments),
  }).strict(),
}).strict();
export type SessionHandoff=z.infer<typeof handoffRecordSchema>;
export const handoffQuerySchema=z.object({sessionId:id}).strict();
export const handoffPageSchema=z.object({handoff:handoffRecordSchema.nullable()}).strict();
export const createLinkedSessionSchema=z.object({sourceSessionId:id,name:z.string().trim().min(1).max(120),workspaceId:id,profileId:id,carry:handoffCarrySchema.default({files:[],artifactVersions:[]})}).strict();
export const sendHandoffSchema=z.object({sessionId:id}).strict();
/** Starts the Session's next Run. When an earlier Run left a native session, the Run continues it
 * when the Agent can load it and otherwise opens a fresh native context; the caller chooses nothing. */
export const startRunSchema=z.object({sessionId:id}).strict();
