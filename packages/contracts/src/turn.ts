import { z } from 'zod';
import { negotiatedInputSchema, attachmentSnapshotSchema, attachmentReferenceSchema, INPUT_LIMITS } from './input.js';
import { inputContentSchema, requestedInputSchema } from './structured-input.js';
export const turnStateSchema = z.enum(['accepted', 'queued', 'removed', 'dispatching', 'running', 'cancelling', 'completed', 'cancelled', 'failed', 'delivery_unknown', 'interrupted']);
export const turnSchema = z.object({ id: z.uuid(), sessionId: z.uuid(), runId: z.uuid(), generation: z.number().int().positive(), state: turnStateSchema, configuration:negotiatedInputSchema.optional(),configurationRun:z.object({runId:z.uuid(),generation:z.number().int().positive()}).strict().optional(),attachments:z.array(attachmentSnapshotSchema).max(INPUT_LIMITS.attachments).optional(), hasAgentProgress:z.boolean().optional(), /** Settled history copied from the source of a fork. */ inherited: z.literal(true).optional(), acceptanceOrder: z.number().int().positive(), createdAt: z.iso.datetime(),
  /** Queue moves exchange dispatch positions without changing acceptance receipts. */
  queueOrder: z.number().int().positive().optional(),
  queueEditId: z.uuid().optional(),
  sendNow: z.literal(true).optional(),
  pendingGuideId: z.uuid().optional(),
  /** The Host finished writing the prompt to the Agent connection. */
  promptSentAt: z.iso.datetime().optional(),
  /** The Agent refused the submitted prompt and requested authentication. */
  authenticationRequired: z.literal(true).optional(),
  /** The Agent reported a retryable rate limit while waiting for the first output. */
  rateLimited: z.literal(true).optional(),
  /** The moment this Turn first settled, when observed. */
  endedAt: z.iso.datetime().optional(), stopReason: z.string().max(100).optional(), reason: z.string().max(500).optional(), usage: z.object({ used: z.number().nonnegative(), size: z.number().nonnegative(), cost: z.object({ amount: z.number().nonnegative(), currency: z.string().max(30) }).optional() }).optional() }).strict();
export type Turn = z.infer<typeof turnSchema>;
export const isTurnRunning = (turn: Pick<Turn, 'state'>) =>
  turn.state === 'dispatching' || turn.state === 'running' || turn.state === 'cancelling';
export const compareTurnOrder = (left: Turn, right: Turn) =>
  (left.queueOrder ?? left.acceptanceOrder) - (right.queueOrder ?? right.acceptanceOrder);
/** Pin a follow-up to the Turn the user saw. A stale browser must never interrupt a newer Turn. */
export const followupSchema = z.object({ delivery: z.enum(['startNow', 'guide']), turnId: z.uuid() }).strict();
export type Followup = z.infer<typeof followupSchema>;
/** Whitespace is user content; trim is used only to reject an empty input. */
export const sendTextSchema = z.object({ sessionId: z.uuid(), text: z.string().max(16000).refine(value => value.trim().length > 0, 'Enter text').refine(value => new TextEncoder().encode(value).byteLength <= 16000, 'Input exceeds 16000 UTF-8 bytes').refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 24000, 'Escaped input exceeds the durable message limit'),attachments:z.array(attachmentReferenceSchema).max(INPUT_LIMITS.attachments).optional(),
  expectedConfiguration: z.object({ runId: z.uuid(), revision: z.number().int().positive() }).strict().optional(),
  followup: followupSchema.optional(),
}).strict();
export const changeQueuedTurnSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sendNow'), turnId: z.uuid(), activeTurnId: z.uuid() }).strict(),
  z.object({ action: z.literal('move'), turnId: z.uuid(), beforeTurnId: z.uuid().nullable() }).strict(),
  z.object({ action: z.literal('lock'), turnId: z.uuid(), editId: z.uuid(), expectedText: sendTextSchema.shape.text.optional() }).strict(),
  z.object({ action: z.literal('unlock'), turnId: z.uuid(), editId: z.uuid() }).strict(),
  z.object({ action: z.literal('edit'), turnId: z.uuid(), editId: z.uuid(), text: sendTextSchema.shape.text }).strict(),
]);
export type QueuedTurnChange = z.infer<typeof changeQueuedTurnSchema>;
export const cancelTurnSchema = z.object({ turnId: z.uuid() }).strict();
/** `thought` is the Agent's visible reasoning, kept apart from its reply. `order` places the
 * message among the Turn's tool reports by arrival; records without it keep their turn order. */
export const timelineMessageSchema = z.object({ id: z.string().max(200), turnId: z.uuid(), role: z.enum(['user', 'agent', 'thought']), sequence: z.number().int().nonnegative(), text: z.string().max(16000), messageId: z.string().max(200).optional(), order: z.number().int().nonnegative().optional(),
  guide: z.enum(['pending', 'injected', 'failed', 'delivery_unknown']).optional(),
  attachments: turnSchema.shape.attachments,
}).strict();
/** One task of the Agent's plan, as the Agent last reported it. */
export const planEntrySchema = z.object({ content: z.string().max(2000), priority: z.enum(['high', 'medium', 'low']), status: z.enum(['pending', 'in_progress', 'completed']) }).strict();
export type PlanEntry = z.infer<typeof planEntrySchema>;
export const WORKFLOW_PREVIEW_LIMITS = { phases: 24, agents: 48, edges: 64, bytes: 16000, agentResult: 2400 } as const;
export const SESSION_WORKFLOW_AGENT_DETAIL = 'sessions.workflowAgent';
export const SESSION_SUBAGENT_DETAIL = 'sessions.subagent';
export const WORKFLOW_AGENT_DETAIL_LIMITS = { entries: 128, text: 16000, bytes: 192 * 1024 } as const;
const toolTextSchema = z.string().max(4000);
const transcriptToolSchema = z.object({
  input: toolTextSchema.optional(),
  text: toolTextSchema.optional(),
  outputTruncated: z.literal(true).optional(),
  // A native call alone does not establish whether the tool succeeded.
  status: z.enum(['completed', 'failed']).optional(),
}).strict();
export const workflowAgentDetailSchema = z.object({
  label: z.string().max(200).optional(),
  entries: z.array(z.object({
    id: z.string().max(200),
    // A thought carries the same visible summary as an ACP agent_thought_chunk.
    kind: z.enum(['text', 'tool', 'thought', 'result']),
    text: z.string().max(WORKFLOW_AGENT_DETAIL_LIMITS.text),
    tool: transcriptToolSchema.optional(),
  }).strict().refine(entry => entry.kind === 'tool' || entry.tool === undefined)).max(WORKFLOW_AGENT_DETAIL_LIMITS.entries),
  truncated: z.literal(true).optional(),
  /** The Host has a native log entry for this workflow Agent. */
  available: z.literal(true).optional(),
}).strict();
export type WorkflowAgentDetail = z.infer<typeof workflowAgentDetailSchema>;
const workflowDetailSchema = z.object({
  kind: z.literal('workflow'),
  name: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
  status: z.enum(['running', 'paused', 'completed', 'failed', 'cancelled']).optional(),
  runId: z.string().max(200).optional(),
  taskId: z.string().max(200).optional(),
  scriptPath: z.string().max(500).optional(),
  script: z.string().max(4000).optional(),
  summary: z.string().max(2000).optional(),
  lastToolName: z.string().max(100).optional(),
  usage: z.object({ totalTokens: z.number().int().nonnegative(), toolUses: z.number().int().nonnegative(), durationMs: z.number().int().nonnegative() }).strict().optional(),
  /** Literal phase names from the script. Runtime snapshots keep their own observed phase IDs. */
  declaredPhases: z.array(z.string().max(200)).max(WORKFLOW_PREVIEW_LIMITS.phases).optional(),
  phases: z.array(z.object({ index: z.number().int().nonnegative(), title: z.string().max(200), alongside: z.array(z.number().int().nonnegative()).max(WORKFLOW_PREVIEW_LIMITS.phases).optional() }).strict()).max(WORKFLOW_PREVIEW_LIMITS.phases).optional(),
  agents: z.array(z.object({
    id: z.string().max(128).optional(), label: z.string().max(200), state: z.string().max(32), phaseIndex: z.number().int().nonnegative().optional(),
    attempt: z.number().int().nonnegative().optional(), tokens: z.number().int().nonnegative().optional(),
    toolCalls: z.number().int().nonnegative().optional(), durationMs: z.number().int().nonnegative().optional(),
    lastToolName: z.string().max(100).optional(), lastToolSummary: z.string().max(400).optional(),
    result: z.string().max(WORKFLOW_PREVIEW_LIMITS.agentResult).optional(), resultTruncated: z.literal(true).optional(),
  }).strict()).max(WORKFLOW_PREVIEW_LIMITS.agents).optional(),
  edges: z.array(z.object({ from: z.string().max(128), to: z.string().max(128) }).strict()).max(WORKFLOW_PREVIEW_LIMITS.edges).optional(),
  truncated: z.literal(true).optional(),
}).strict();
export type WorkflowDetail = z.infer<typeof workflowDetailSchema>;
/** What a structured report shows beyond its summary text. Presentation data only: no raw
 * arguments, outputs or metadata cross this boundary. */
export const toolDetailSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('plan'), entries: z.array(planEntrySchema).max(200) }).strict(),
  /** A form the Agent put to the user, with the answers it finally took (absent while unanswered). */
  z.object({ kind: z.literal('question'), message: z.string().max(500), schema: requestedInputSchema, answers: inputContentSchema.optional(), outcome: z.enum(['answered', 'declined', 'cancelled']).optional() }).strict(),
  z.object({ kind: z.literal('subagent'), name: z.string().max(200), description: z.string().max(500).optional(), prompt: z.string().max(4000).optional(), background: z.boolean().optional(), trackingUnavailable: z.literal(true).optional(), result: z.string().max(4000).optional() }).strict(),
  // A detached command may still be running after the tool that launched it completed.
  z.object({
    kind: z.literal('bash'), background: z.literal(true), taskId: z.string().min(1).max(200).optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'failed', 'cancelled', 'unknown']),
    description: z.string().max(500).optional(), startedAt: z.iso.datetime().optional(),
  }).strict(),
  workflowDetailSchema,
  /** A link the reader has to open to let the Agent continue (an authorization page). */
  z.object({ kind: z.literal('link'), label: z.string().max(200), url: z.string().max(2000) }).strict(),
]);
export const TOOL_OUTPUT_LIMITS = { blocks: 8, bytes: 8000, lines: 120, lineText: 400, path: 512, resourceName: 200 } as const;
const diffLineSchema = z.object({
  kind: z.enum(['context', 'add', 'remove']),
  text: z.string().max(TOOL_OUTPUT_LIMITS.lineText),
  oldLine: z.number().int().positive().optional(),
  newLine: z.number().int().positive().optional(),
  ending: z.enum(['crlf', 'none']).optional(),
}).strict();
const toolOutputBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('diff'),
    path: z.string().max(TOOL_OUTPUT_LIMITS.path),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    /** Line numbers are relative to the before/after texts the Agent supplied for this block. */
    lines: z.array(diffLineSchema).max(TOOL_OUTPUT_LIMITS.lines),
    truncated: z.literal(true).optional(),
  }).strict(),
  z.object({ type: z.literal('terminal') }).strict(),
  z.object({ type: z.literal('image') }).strict(),
  z.object({ type: z.literal('audio') }).strict(),
  z.object({ type: z.literal('resource'), name: z.string().max(TOOL_OUTPUT_LIMITS.resourceName).optional() }).strict(),
  z.object({ type: z.literal('unsupported') }).strict(),
]);
export type ToolOutputBlock = z.infer<typeof toolOutputBlockSchema>;
const toolOutputSchema = z.array(toolOutputBlockSchema).max(TOOL_OUTPUT_LIMITS.blocks).refine(
  blocks => new TextEncoder().encode(JSON.stringify(blocks)).byteLength <= TOOL_OUTPUT_LIMITS.bytes,
  'Tool output preview exceeds its display byte limit',
);
export const toolDisplaySchema = z.object({
  turnId: z.uuid(), toolCallId: z.string().max(200), title: z.string().max(500),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed']), kind: z.string().max(50).optional(),
  /** The Agent's own name of the tool (its wire name); drives the row's presentation. */
  name: z.string().max(100).optional(),
  text: toolTextSchema.optional(),
  /** A bounded display of structured content. Media bytes, terminal IDs and resource URIs stay with the Agent. */
  output: toolOutputSchema.optional(),
  outputTruncated: z.literal(true).optional(),
  /** A bounded display of the tool's input, including command text in native child transcripts. */
  input: toolTextSchema.optional(),
  order: z.number().int().nonnegative().optional(), detail: toolDetailSchema.optional(),
}).strict();
export type ToolDisplay = z.infer<typeof toolDisplaySchema>;
/** Projection-only omissions never change the immutable accepted Turn. */
export const timelineTurnSchema=turnSchema.extend({detailsOmitted:z.literal(true).optional(),configurationRevision:z.number().int().positive().optional(),attachmentCount:z.number().int().nonnegative().max(INPUT_LIMITS.attachments).optional()}).strict();
export const timelinePreviewSchema=timelineMessageSchema.extend({truncated:z.literal(true).optional()}).strict();
/** `plan` is the Session's plan as last reported; reports and messages interleave by `order`. */
export const sessionTimelineSchema = z.object({ sessionId: z.uuid(), completedReplies:z.array(z.object({activityId:z.uuid(),turnId:z.uuid()}).strict()).default([]), dispatchPaused: z.boolean(), turns: z.array(timelineTurnSchema), messages: z.array(timelinePreviewSchema), tools: z.array(toolDisplaySchema), plan: z.array(planEntrySchema).max(200).optional(), truncated: z.boolean() }).strict();
export type SessionTimeline = z.infer<typeof sessionTimelineSchema>;
export const SESSION_TURN_DETAIL='sessions.turn';
export const turnDetailSchema=z.object({sessionId:z.uuid(),turn:turnSchema,input:timelineMessageSchema.extend({role:z.literal('user')}).strict()}).strict();
export type TurnDetail=z.infer<typeof turnDetailSchema>;

export const removeQueuedTurnSchema = z.object({ turnId: z.uuid() }).strict();
export const continueQueueSchema = z.object({ sessionId: z.uuid(), runId: z.uuid(), allowNewContext: z.boolean().default(false) }).strict();
export const queueStateSchema = z.object({ sessionId: z.uuid(), dispatchPaused: z.boolean(), runId: z.uuid().optional() }).strict();

export const replyPageSchema=z.object({activityId:z.uuid(),sessionId:z.uuid(),turnId:z.uuid(),messages:z.array(timelineMessageSchema),next:z.string().optional()}).strict();
export type ReplyPage=z.infer<typeof replyPageSchema>;
