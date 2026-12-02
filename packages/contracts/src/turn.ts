import { z } from 'zod';
import { negotiatedInputSchema, attachmentSnapshotSchema, attachmentReferenceSchema, INPUT_LIMITS } from './input.js';
import { inputContentSchema, requestedInputSchema } from './structured-input.js';
export const turnStateSchema = z.enum(['accepted', 'queued', 'removed', 'dispatching', 'running', 'cancelling', 'completed', 'cancelled', 'failed', 'delivery_unknown', 'interrupted']);
export const turnSchema = z.object({ id: z.uuid(), sessionId: z.uuid(), runId: z.uuid(), generation: z.number().int().positive(), state: turnStateSchema, configuration:negotiatedInputSchema.optional(),configurationRun:z.object({runId:z.uuid(),generation:z.number().int().positive()}).strict().optional(),attachments:z.array(attachmentSnapshotSchema).max(INPUT_LIMITS.attachments).optional(), hasAgentProgress:z.boolean().optional(), acceptanceOrder: z.number().int().positive(), createdAt: z.iso.datetime(), /** The moment this Turn first settled; absent while it runs and when a Host restart backfilled the state. */ endedAt: z.iso.datetime().optional(), stopReason: z.string().max(100).optional(), reason: z.string().max(500).optional(), usage: z.object({ used: z.number().nonnegative(), size: z.number().nonnegative(), cost: z.object({ amount: z.number().nonnegative(), currency: z.string().max(30) }).optional() }).optional() }).strict();
export type Turn = z.infer<typeof turnSchema>;
/** Whitespace is user content; trim is used only to reject an empty input. */
export const sendTextSchema = z.object({ sessionId: z.uuid(), text: z.string().max(16000).refine(value => value.trim().length > 0, 'Enter text').refine(value => new TextEncoder().encode(value).byteLength <= 16000, 'Input exceeds 16000 UTF-8 bytes').refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 24000, 'Escaped input exceeds the durable message limit'),attachments:z.array(attachmentReferenceSchema).max(INPUT_LIMITS.attachments).optional() }).strict();
export const cancelTurnSchema = z.object({ turnId: z.uuid() }).strict();
/** `thought` is the Agent's visible reasoning, kept apart from its reply. `order` places the
 * message among the Turn's tool reports by arrival; records without it keep their turn order. */
export const timelineMessageSchema = z.object({ id: z.string().max(200), turnId: z.uuid(), role: z.enum(['user', 'agent', 'thought']), sequence: z.number().int().nonnegative(), text: z.string().max(16000), messageId: z.string().max(200).optional(), order: z.number().int().nonnegative().optional() }).strict();
/** One task of the Agent's plan, as the Agent last reported it. */
export const planEntrySchema = z.object({ content: z.string().max(2000), priority: z.enum(['high', 'medium', 'low']), status: z.enum(['pending', 'in_progress', 'completed']) }).strict();
export type PlanEntry = z.infer<typeof planEntrySchema>;
/** What a structured report shows beyond its summary text. Presentation data only: no raw
 * arguments, outputs or metadata cross this boundary. */
export const toolDetailSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('plan'), entries: z.array(planEntrySchema).max(200) }).strict(),
  /** A form the Agent put to the user, with the answers it finally took (absent while unanswered). */
  z.object({ kind: z.literal('question'), message: z.string().max(500), schema: requestedInputSchema, answers: inputContentSchema.optional(), outcome: z.enum(['answered', 'declined', 'cancelled']).optional() }).strict(),
  z.object({ kind: z.literal('subagent'), name: z.string().max(200), description: z.string().max(500).optional(), prompt: z.string().max(4000).optional(), background: z.boolean().optional(), result: z.string().max(4000).optional() }).strict(),
  /** A link the reader has to open to let the Agent continue (an authorization page). */
  z.object({ kind: z.literal('link'), label: z.string().max(200), url: z.string().max(2000) }).strict(),
]);
export const toolDisplaySchema = z.object({ turnId: z.uuid(), toolCallId: z.string().max(200), title: z.string().max(500), status: z.enum(['pending', 'in_progress', 'completed', 'failed']), kind: z.string().max(50).optional(), /** The Agent's own name of the tool (its wire name); drives the row's presentation. */ name: z.string().max(100).optional(), text: z.string().max(4000).optional(), /** A display summary distilled from a few path- and query-class keys of the raw input — not the raw arguments themselves; a call naming none of them carries none. */ input: z.string().max(4000).optional(), order: z.number().int().nonnegative().optional(), detail: toolDetailSchema.optional() }).strict();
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
