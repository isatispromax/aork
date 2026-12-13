import { z } from 'zod';
import { toolDisplaySchema, turnSchema } from './turn.js';

export const SESSION_BACKGROUND_TASKS = 'sessions.backgroundTasks';
export const SESSION_BACKGROUND_TASK_INDEX = 'sessions.backgroundTaskIndex';
export const BACKGROUND_TASKS_LIMIT = 32;

export const backgroundTasksSchema = z.object({
  sessionId: z.uuid(),
  tasks: z.array(z.object({
    tool: toolDisplaySchema,
    turn: turnSchema.pick({ id: true, runId: true, generation: true, state: true, inherited: true }),
  }).strict()).max(BACKGROUND_TASKS_LIMIT),
  truncated: z.literal(true).optional(),
}).strict();
export type BackgroundTasks = z.infer<typeof backgroundTasksSchema>;

export const backgroundTaskIndexSchema = z.object({
  count: z.number().int().nonnegative(),
  items: z.array(z.object({
    sessionId: z.uuid(),
    workspaceId: z.uuid(),
    sessionName: z.string().max(120).optional(),
    title: z.string().min(1).max(320),
    kind: z.enum(['workflow', 'subagent', 'bash']),
    status: z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'cancelled', 'unknown']),
    turnId: z.uuid(),
    toolCallId: z.string().max(200),
  }).strict()).max(BACKGROUND_TASKS_LIMIT),
  truncated: z.literal(true).optional(),
}).strict();
export type BackgroundTaskIndex = z.infer<typeof backgroundTaskIndexSchema>;
