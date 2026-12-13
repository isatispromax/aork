import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as acp from '@agentclientprotocol/sdk';
import type * as acpUnstable from '@agentclientprotocol/sdk/unstable';
import { AorkError } from '@aork/sdk';
import { formatPromptAuthenticationError } from '@aork/contracts/agent';
import type { OwnerDescriptor, ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import { runtimeTurnFactSchema, type RuntimeTurnFact, type SteerInput } from '@aork/contracts/runtime';
import { permissionFactSchema, permissionSchema, type PermissionInteraction } from '@aork/contracts/interaction';
import { promptContentSchema } from '@aork/contracts/input';
import type { PromptContent,NegotiatedInput } from '@aork/contracts/input';
import { planEntrySchema } from '@aork/contracts/session';
import type { PlanEntry, ToolDisplay, WorkflowDetail } from '@aork/contracts/session';
import type { InputContent } from '@aork/contracts/structured-input';
import { structuredInputSchema, structuredInputFactSchema, inputDiagnosticFactSchema, inputSubmissionSchema, validateInputContent, nativeInputRequestSchema, type StructuredInput, type InputSubmission } from '@aork/contracts/structured-input';
import { sendTextSchema, turnSchema, type Turn } from '@aork/contracts/session';
import { requestSteer, unconfirmedSteer, type SteeringProtocol, type SteeringResult } from './steering.js';
import type { Operation, operationRepository, PromptOperation, ResponseOperation } from './persistence/repository.js';
import { clipToBytes, jsonBytes, toolOutputOf } from './tool-output.js';
import { workflowTaskDetail, workflowToolDetail } from './workflow.js';
import { backgroundShellDetail, shellCommand, shellTaskPatch } from './background-shell.js';
type Repository = ReturnType<typeof operationRepository>;

// RequestError.message and .data may contain credentials, request URLs and private output.
// Only use the protocol code and the saved authentication method for public recovery advice.
function promptRejection(code: number, profile: Operation['launch']['agent']['profile']) {
    if (code !== -32000) return { reason: `Agent returned a definitive prompt error (code ${code}).` };
    return { authenticationRequired: true as const, reason: formatPromptAuthenticationError(profile) };
}

type TurnFactValue = { [Kind in RuntimeTurnFact['kind']]: Omit<Extract<RuntimeTurnFact, {kind:Kind}>, 'runId'|'generation'|'hostEpoch'|'turnId'> }[RuntimeTurnFact['kind']];
type PermissionContext = Parameters<acp.ClientRequestHandlersByMethod[typeof acp.methods.client.session.requestPermission]>[0];
type SubagentUpdateNotification = { sessionId: string; prompt?: unknown; update: acpUnstable.SubagentUpdate & { sessionUpdate: 'subagent_update' } };
type Update = Parameters<acp.ClientNotificationHandlersByMethod[typeof acp.methods.client.session.update]>[0]['params'] | SubagentUpdateNotification;
type ToolUpdate = Extract<Update['update'], { sessionUpdate: 'tool_call' | 'tool_call_update' }>;
type ToolFact = Extract<RuntimeTurnFact, { kind: 'tool' }>;
type ToolPayload = { input?: unknown; output?: unknown };
type SubagentDetail = Extract<ToolDisplay['detail'], { kind: 'subagent' }>;
interface WorkflowRow {
    fact: ToolFact;
    nativeToolId?: string;
    taskReported: boolean;
    hasWireSnapshot: boolean;
    journal?: { lastRead: number; finalReads: number };
}
interface BackgroundToolRow {
    fact: ToolFact;
    nativeKey: string;
    ambiguous?: true;
}
type WorkflowSnapshotReader = (nativeSessionId: string, workflowRunId: string) => Promise<unknown[] | undefined>;
type Interaction=PermissionInteraction|StructuredInput;
type InputContext=acp.ClientRequestContext<unknown>;
interface Channel {
    value: Interaction;
    settle: () => void;
    respond: (response:ResponseOperation) => void;
    response?: ResponseOperation;
    writeStarted?: boolean;
    invalidated?: boolean;
    dispose: () => void;
    question?: QuestionRow;
}
interface LiveTurn {
    op: Operation;
    agent: acp.ClientContext;
    nativeSessionId: string;
    stop: (reason: string) => Promise<void>;
    tail: Promise<void>;
    pendingBytes: number;
    pendingFrames: number;
    active?: string;
    sequence: number;
    channels: Map<string, Channel>;
    outbound: Map<string, Channel>;
    inputDiagnostic?:boolean;
    closed: boolean;
    failed: boolean;
    invalidations: Interaction[];
    stopOutcome?: {
        confirmed: boolean;
        reason: string;
    };
    stopExpected?: string;
    cancelSent?: string;
    rateLimitedTurn?: string;
    cancelTimer?: ReturnType<typeof setTimeout>;
    prompt?: Promise<void>;
    steeringProtocol?: SteeringProtocol;
    steerDelivery?: Promise<void>;
    settling?: true;
    tools: Map<string, RuntimeTurnFact & {
        kind: 'tool';
    }>;
    /** Raw tool input/output as the Agent sent them, kept only to derive presentation details. */
    raw: Map<string, ToolPayload>;
    recentToolIds: Set<string>;
    /** Workflow jobs can keep reporting after their originating prompt has settled. */
    workflows: Map<string, WorkflowRow>;
    backgroundTools: Map<string, BackgroundToolRow>;
    workflowSnapshotReader?: WorkflowSnapshotReader;
    workflowPoll?: ReturnType<typeof setTimeout>;
    workflowReadPending?: true;
    /** Forms put to the user, by interaction: where each one's transcript row lives. */
    questions: Map<string, QuestionRow>;
}
interface QuestionRow {
    /** The interaction this form belongs to; the row leaves the Turn's list once it settles. */
    interactionId: string;
    toolCallId: string;
    base: { runId: string; generation: number; hostEpoch: string; turnId: string };
}
const active = (op: PromptOperation) => op.state !== 'terminal';
const MAX_WORKFLOWS = 128;
const MAX_BACKGROUND_TOOLS = 128;
const MAX_RECENT_TOOL_IDS = 2000;
const WORKFLOW_REFRESH_MS = 1200;

function displayToolId(id: string): string {
    return id.length <= 200 ? id : `long:${createHash('sha256').update(id).digest('hex')}`;
}

function toolKey(nativeId: string): string {
    return nativeId.length > 200 ? `hashed:${displayToolId(nativeId)}` : `native:${nativeId}`;
}

function settledTool(status: ToolDisplay['status']): boolean {
    return status === 'completed' || status === 'failed';
}

function settledBackgroundTool(tool: ToolDisplay) {
    const detail = tool.detail;
    return detail?.kind === 'bash' ? !['pending', 'in_progress'].includes(detail.status) : settledTool(tool.status);
}

function markTrackingUnavailable(fact: ToolFact): ToolFact {
    const { tool } = fact;
    const { detail } = tool;
    if (settledBackgroundTool(tool)) return fact;
    if (detail?.kind === 'bash') return boundToolFact({ ...fact, tool: { ...tool, detail: { ...detail, status: 'unknown' } } });
    if (detail?.kind !== 'subagent' || detail.background !== true) return fact;
    return boundToolFact({ ...fact, tool: { ...tool, detail: { ...detail, trackingUnavailable: true } } });
}

function workflowDetail(tool: ToolDisplay | undefined): WorkflowDetail | undefined {
    return tool?.detail?.kind === 'workflow' ? tool.detail : undefined;
}

function workflowToolStatus(detail: WorkflowDetail, fallback: ToolDisplay['status']): ToolDisplay['status'] {
    switch (detail.status) {
        case 'running': case 'paused': return 'in_progress';
        case 'completed': return 'completed';
        case 'failed': case 'cancelled': return 'failed';
        default: return fallback;
    }
}

function settledWorkflow(detail: WorkflowDetail | undefined): boolean {
    return detail?.status === 'completed' || detail?.status === 'failed' || detail?.status === 'cancelled';
}

/** A normalized snapshot installs a fresh phases array, including an empty phases
 * array when the payload only contains agents. Scalar updates keep the prior array. */
function receivedWorkflowSnapshot(detail: WorkflowDetail, previous: WorkflowDetail | undefined): boolean {
    return detail.phases !== undefined && detail.phases !== previous?.phases;
}
/** A bounded plain object, or undefined for anything else. */
function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function usesClaudeAir(providerId: string): boolean {
    return providerId === 'claude' || providerId === 'cc-switch.claude';
}
function claudeFailure(meta: unknown) {
    const air = record(record(record(meta)?.jetbrains)?.air);
    return air?.version === 1 ? record(air.sessionFailure) : undefined;
}
/** The text a raw tool result carries: a string, text blocks, or an object with a `text`. */
function textOf(value: unknown): string | undefined {
    if (typeof value === 'string') return value.trim() === '' ? undefined : value;
    if (Array.isArray(value)) { const text = value.map(textOf).filter((item): item is string => item !== undefined).join('\n'); return text === '' ? undefined : text; }
    const object = record(value);
    return object ? textOf(object.text) : undefined;
}
const firstText = (...values: unknown[]) => values.map(textOf).find((value): value is string => value !== undefined);
const clip = (value: string | undefined, limit: number) => value === undefined ? undefined : Array.from(value).slice(0, limit).join('');
const SUBAGENT_TOOL = /^(agent|task|spawn_agent|run_subagent|subagent|dispatch_agent)$/i;
/** The tools an Agent names its task list by when it reports it as an ordinary call. */
const TODO_TOOL = /^(todo_?write|write_todos|update_todos)$/i;
/** The keys an Agent names an authorization link by. Only these are read: a URL found in free
 * text is never turned into a link the reader is asked to open. */
const LINK_KEYS = ['authorizationUrl', 'authorization_url', 'authUrl', 'auth_url', 'loginUrl', 'login_url', 'url'] as const;
/** An http(s) URL the Agent asks the reader to open, read from a named key of its raw input or
 * output. Anything else stays a plain report. */
function linkOf(input: Record<string, unknown> | undefined, output: Record<string, unknown> | undefined): ToolDisplay['detail'] | undefined {
    for (const source of [output, input]) {
        if (!source) continue;
        for (const key of LINK_KEYS) {
            const value = source[key];
            if (typeof value !== 'string') continue;
            const url = value.trim();
            if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
            return { kind: 'link', label: clip(firstText(source.label, source.title, source.name), 200) ?? '打开链接完成授权', url: clip(url, 2000)! };
        }
    }
    return undefined;
}
const planStatuses: PlanEntry['status'][] = ['pending', 'in_progress', 'completed'];
const planPriorities: PlanEntry['priority'][] = ['high', 'medium', 'low'];
/** The keys a call's raw input may name a path or query by; only these are read for the input
 * card's display summary. Content-class keys (`command`, `content`, `old_string`, `new_string`,
 * `prompt`, `todos`…) are never read, so no commands, file bodies or raw arguments cross the
 * display boundary — a call naming none of these keys carries no `input` at all. */
const INPUT_KEYS = ['file_path', 'path', 'filePath', 'paths', 'pattern', 'query', 'glob', 'url'] as const;
/** The distilled display text for a tool call's input: one clipped line per whitelisted key's
 * value, bounded whole-codepoint by bytes like every other display text. */
function inputOf(raw: { input?: unknown }): string | undefined {
    const input = record(raw.input);
    if (!input) return undefined;
    const lines: string[] = [];
    for (const key of INPUT_KEYS) {
        const values = (Array.isArray(input[key]) ? input[key] : [input[key]]).filter((value): value is string => typeof value === 'string' && value.trim() !== '').slice(0, 10);
        for (const value of values) lines.push(`${key}: ${clip(value.trim(), 300)}`);
    }
    return lines.length === 0 ? undefined : clipToBytes(lines.join('\n'), 8000, 4000);
}
/** The task list an Agent reported — an ACP `plan` update's `entries`, or a todo-class call's
 * `todos` — normalized to the contract's entries: bounded content, a valid priority (medium
 * unless the Agent named one) and a valid status (pending unless the Agent named one). */
function planEntriesOf(values: unknown): PlanEntry[] | undefined {
    const list = (Array.isArray(values) ? values : []).slice(0, 200).map((value: unknown) => { const entry = record(value) ?? {}; return { content: clip(textOf(entry.content), 2000) ?? '', priority: planPriorities.includes(entry.priority as PlanEntry['priority']) ? entry.priority : 'medium', status: planStatuses.includes(entry.status as PlanEntry['status']) ? entry.status : 'pending' }; });
    const entries = planEntrySchema.array().max(200).safeParse(list);
    return entries.success ? entries.data : undefined;
}
/** Presentation-only structure read from a tool call's raw input and output, never the raw
 * values themselves. A subagent is the Agent/Task family of tools (as t3code reads Claude's):
 * its type or description names it, and the result text is its report. */
function detailOf(name: string | undefined, raw: ToolPayload, text: string | undefined, prior: ToolDisplay['detail']): ToolDisplay['detail'] | undefined {
    const input = record(raw.input); const output = record(raw.output);
    const previous = prior?.kind === 'subagent' ? prior : undefined;
    if (previous?.background) return subagentDetailOf(input, output, text, previous);
    // A link the reader must open comes first: it is what the report is about.
    const link = linkOf(input, output);
    if (link) return link;
    // A todo-class call reports the task list as an ordinary tool call (custom ACP commands):
    // the same plan snapshot, under the call's own identity instead of the fixed `plan` one.
    const todos = input?.todos;
    if (name !== undefined && TODO_TOOL.test(name)) {
        const previous = prior?.kind === 'plan' ? prior : undefined;
        const entries = Array.isArray(todos) ? planEntriesOf(todos) : previous?.entries;
        if (entries) return { kind: 'plan', entries };
    }
    const agent = (name !== undefined && SUBAGENT_TOOL.test(name)) || (typeof input?.prompt === 'string' && (typeof input.description === 'string' || typeof input.subagent_type === 'string'));
    if (!agent) return prior;
    return subagentDetailOf(input, output, text, previous);
}

function subagentDetailOf(input: Record<string, unknown> | undefined, output: Record<string, unknown> | undefined, text: string | undefined, previous: SubagentDetail | undefined): SubagentDetail {
    const description = clip(firstText(input?.description), 500) ?? previous?.description;
    const prompt = clip(firstText(input?.prompt, input?.message), 4000) ?? previous?.prompt;
    const result = clip(firstText(output?.result, output?.content, output?.summary, output?.finalOutput, text), 4000) ?? previous?.result;
    return {
        kind: 'subagent',
        name: clip(firstText(input?.subagent_type, input?.agent_type, input?.name, input?.description), 200) ?? previous?.name ?? '子代理',
        ...(description !== undefined ? { description } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(input?.run_in_background === true || input?.runInBackground === true || previous?.background ? { background: true } : {}),
        ...(result !== undefined ? { result } : {}),
    };
}
/** Maps an ACP `subagent_update` state snapshot onto the fixed v1 tool status enum.
 * `cancelled` and `unknown` share `failed` (the contract enum is unchanged) and prepend
 * an explicit status label to the report text so presentation stays faithful. */
function subagentStateOf(
    state: acpUnstable.StateUpdate | null | undefined,
    priorStatus: ToolDisplay['status'] | undefined,
    priorResult: string | undefined,
): { status: ToolDisplay['status']; result: string | undefined } {
    if (state === undefined) return { status: priorStatus ?? 'pending', result: priorResult };
    if (state === null) return { status: priorStatus ?? 'pending', result: undefined };
    const stopReason = 'stopReason' in state && typeof state.stopReason === 'string' ? state.stopReason : undefined;
    const error = 'error' in state ? record(state.error) : undefined;
    const stateRecord = record(state);
    const unfinished = stopReason === 'refusal' ? '子代理拒绝了本次请求'
        : stopReason === 'max_tokens' ? '子代理达到输出上限'
        : stopReason === 'max_turn_requests' ? '子代理达到本轮请求上限'
        : undefined;
    const text = firstText(error?.message, stateRecord?.result, stateRecord?.summary, unfinished);
    if (state.state === 'running' || state.state === 'requires_action') {
        return { status: 'in_progress', result: clip(text, 4000) };
    }
    if (state.state === 'unknown') {
        return { status: 'failed', result: clip(text ? `子代理状态未知：${text}` : '子代理状态未知', 4000) };
    }
    if (stopReason === 'cancelled' || state.state === 'cancelled') {
        return { status: 'failed', result: clip(text ? `已取消：${text}` : '已取消', 4000) };
    }
    if (stopReason === 'error') {
        return { status: 'failed', result: clip(text, 4000) };
    }
    return { status: 'completed', result: clip(text, 4000) };
}
/** One durable tool report: storage rejects any fact whose canonical encoding exceeds 32,768
 * bytes, and by the time a report is written its response may already be on the wire to the
 * Agent — a rejected fact would stop the whole Run. Every tool fact is bounded below that
 * limit before it is written, leaving headroom for the base, `kind` and `tool` wrapper keys. */
export const TOOL_FACT_BUDGET = 30000;
/** Presentation answers shrink to the room the settled fact still leaves: strings clip whole
 * code points, arrays lose their tail, and a field that still does not fit drops whole. The
 * Agent already received the answers; the record only carries what the reader can still see. */
function boundAnswers(answers: InputContent, budget: number): InputContent | undefined {
    let current: InputContent = { ...answers };
    while (jsonBytes({ answers: current }) > budget) {
        const entries = Object.entries(current);
        if (entries.length === 0) break;
        const [key, value] = entries.reduce((large, entry) => jsonBytes({ [entry[0]]: entry[1] }) > jsonBytes({ [large[0]]: large[1] }) ? entry : large);
        if (typeof value === 'string' && Array.from(value).length > 1) current = { ...current, [key]: clipToBytes(value, Math.floor(jsonBytes(value) / 2)) };
        else if (Array.isArray(value) && value.length > 1) current = { ...current, [key]: value.slice(0, -1) };
        else { const rest: InputContent = { ...current }; delete rest[key]; current = rest; }
    }
    return jsonBytes({ answers: current }) > budget ? undefined : current;
}
/** One tool fact shrinks instead of failing: the subagent's result, prompt and description
 * clip by bytes; a settled question's answers drop their fields; a plan keeps the longest
 * prefix of entries whose serialized bytes fit; the summary text clips last. Under the
 * contract's own field limits nothing else reaches the bound, so what remains always writes. */
export function boundToolFact(fact: RuntimeTurnFact & { kind: 'tool' }): RuntimeTurnFact & { kind: 'tool' } {
    let value = fact;
    const rebuild = (tool: ToolDisplay) => ({ ...value, kind: 'tool' as const, tool });
    const detail = () => value.tool.detail;
    if (detail()?.kind === 'subagent') {
        const fields: Record<string, unknown> = { ...detail() };
        for (const key of ['result', 'prompt', 'description'] as const) {
            if (jsonBytes(value) <= TOOL_FACT_BUDGET) break;
            const current = fields[key];
            if (typeof current !== 'string') continue;
            delete fields[key];
            const room = TOOL_FACT_BUDGET - jsonBytes(rebuild({ ...value.tool, detail: fields as ToolDisplay['detail'] })) - (jsonBytes({ [key]: '' }) - 2);
            const clipped = room >= 2 ? clipToBytes(current, room) : '';
            if (clipped !== '') fields[key] = clipped;
            value = rebuild({ ...value.tool, detail: fields as ToolDisplay['detail'] });
        }
    }
    const question = detail();
    if (jsonBytes(value) > TOOL_FACT_BUDGET && question?.kind === 'question' && question.answers !== undefined) {
        const { answers, ...rest } = question;
        const without = rebuild({ ...value.tool, detail: rest });
        const kept = boundAnswers(answers, TOOL_FACT_BUDGET - jsonBytes(without) - 1);
        value = kept === undefined ? without : rebuild({ ...without.tool, detail: { ...rest, answers: kept } });
    }
    const plan = detail();
    if (jsonBytes(value) > TOOL_FACT_BUDGET && plan?.kind === 'plan' && plan.entries.length > 0) {
        const base = jsonBytes(rebuild({ ...value.tool, detail: { ...plan, entries: [] } }));
        const kept: PlanEntry[] = [];
        let used = 0;
        for (const entry of plan.entries) {
            const size = jsonBytes(entry) + (kept.length > 0 ? 1 : 0);
            if (base + used + size > TOOL_FACT_BUDGET) break;
            kept.push(entry); used += size;
        }
        value = rebuild({ ...value.tool, detail: { ...plan, entries: kept } });
    }
    if (jsonBytes(value) > TOOL_FACT_BUDGET && value.tool.text !== undefined) {
        const { text, ...fields } = value.tool;
        const rest = { ...fields, outputTruncated: true as const };
        const room = TOOL_FACT_BUDGET - jsonBytes(rebuild(rest)) - (jsonBytes({ text: '' }) - 2);
        const clipped = room >= 2 ? clipToBytes(text, room) : '';
        value = rebuild(clipped === '' ? rest : { ...rest, text: clipped });
    }
    // The contract's own field limits keep every other combination far below the budget; these
    // drops only guarantee that even an impossible fact is bounded rather than written oversize.
    if (jsonBytes(value) > TOOL_FACT_BUDGET && value.tool.detail !== undefined) {
        const { detail: _detail, ...rest } = value.tool;
        value = rebuild(rest);
    }
    if (jsonBytes(value) > TOOL_FACT_BUDGET && value.tool.output !== undefined) {
        const { output: _output, ...rest } = value.tool;
        value = rebuild({ ...rest, outputTruncated: true });
    }
    if (jsonBytes(value) > TOOL_FACT_BUDGET && value.tool.name !== undefined) {
        const { name: _name, ...rest } = value.tool;
        value = rebuild(rest);
    }
    return value;
}
/** No deferred, SDK context or live process authority crosses this owner boundary. */
export function turnEngine(context: ServerPluginContext, repository: Repository, admissionOpen:()=>boolean) {
    const facts = context.factStream('turns', runtimeTurnFactSchema);
    const permissions = context.factStream('permissions', permissionFactSchema);
    const diagnostics=context.factStream('inputDiagnostics',inputDiagnosticFactSchema);
    const inputs = context.factStream('inputs', structuredInputFactSchema);
    function emit(tx:SyncTransaction,id:string,payload:{principal:string;interaction:Interaction}){if('kind' in payload.interaction)inputs.append(tx,id,{principal:payload.principal,interaction:payload.interaction});else permissions.append(tx,id,{principal:payload.principal,interaction:payload.interaction});}
    const runs = new Map<string, LiveTurn>();
    const base = (op: PromptOperation) => ({ runId: op.runId, generation: op.generation, hostEpoch: op.hostEpoch, turnId: op.turnId });
    function append(tx: SyncTransaction, op: PromptOperation, value: TurnFactValue) { facts.append(tx, op.turnId, { ...base(op), ...value }); }
    function fatal(run: LiveTurn, reason='Critical Turn persistence failed; managed execution was stopped.') { if (run.failed)
        return; run.failed = true; run.closed = true; invalidate(run, 'Persistence failed; response channel is closed.'); void run.stop(reason).catch(() => { }); }
    // SDK invokes handlers concurrently. This short ordered lane contains persistence only,
    // never a permission resolver or the lifetime of a prompt.
    function ingest(run: LiveTurn, bytes: number, apply: () => void) {
        if (run.pendingBytes + bytes > 256 * 1024 || run.pendingFrames >= 256) {
            fatal(run,'Agent output exceeded bounded ingestion capacity; managed execution was stopped.');
            return Promise.resolve();
        }
        run.pendingBytes += bytes;
        run.pendingFrames++;
        const task = run.tail.then(() => apply());
        run.tail = task.catch(() => fatal(run)).finally(() => { run.pendingBytes -= bytes; run.pendingFrames--; });
        return run.tail;
    }
    function progress(tx: SyncTransaction, prompt: PromptOperation) { repository.updatePrompt(tx, { ...prompt, state: 'running', progress: true }); if (!prompt.progress)
        append(tx, prompt, { kind: 'state', state: 'running' }); }
    /** One report's durable form, kept in the Turn so a later update can extend it. It is
     * bounded to what durable storage accepts before it is kept or written. */
    function toolFact(run: LiveTurn, base: { runId: string; generation: number; hostEpoch: string; turnId: string }, tool: Omit<ToolDisplay, 'turnId'>): RuntimeTurnFact & { kind: 'tool' } {
        const fact = boundToolFact({ ...base, kind: 'tool' as const, tool: { turnId: base.turnId, ...tool } });
        run.tools.set(tool.toolCallId, fact);
        return fact;
    }
    /** Records how a form ended: the answers it took, or that nobody answered it. */
    function settleQuestion(tx: SyncTransaction, run: LiveTurn, row: QuestionRow, outcome: 'answered' | 'declined' | 'cancelled', answers?: InputContent) {
        const prior = run.tools.get(row.toolCallId)?.tool;
        if (!prior || prior.detail?.kind !== 'question' || prior.detail.outcome !== undefined) { run.questions.delete(row.interactionId); return; }
        const { turnId: _turn, ...rest } = prior;
        const fact = toolFact(run, row.base, { ...rest, status: 'completed', detail: { ...prior.detail, outcome, ...(answers ? { answers } : {}) } });
        facts.append(tx, row.base.turnId, fact);
        run.questions.delete(row.interactionId);
    }
    function current(run: LiveTurn, tx?: SyncTransaction) { if (!run.active)
        return; const op = repository.prompt(run.active, tx); return op && active(op) && op.generation === run.op.launch.run.generation ? op : undefined; }
    function findWorkflow(run: LiveTurn, toolId?: string, taskId?: string): WorkflowRow | undefined {
        if (toolId !== undefined) {
            const exact = run.workflows.get(toolId);
            if (exact) return exact;
        }
        for (const row of run.workflows.values()) {
            if ((toolId !== undefined && toolId === row.nativeToolId) ||
                (taskId !== undefined && taskId === workflowDetail(row.fact.tool)?.taskId)) return row;
        }
        return undefined;
    }
    function publishTrackedTool(run: LiveTurn, fact: ToolFact, followUp?: 'workflowUpdate' | 'backgroundSubagentUpdate' | 'backgroundBashUpdate') {
        const reported = followUp ? boundToolFact({ ...fact, [followUp]: true }) : fact;
        void ingest(run, jsonBytes(reported) + 1000, () => context.transactions.run(tx => {
            const origin = repository.prompt(fact.turnId, tx);
            if (!origin || origin.runId !== fact.runId || origin.generation !== fact.generation || origin.hostEpoch !== fact.hostEpoch) return;
            if (active(origin)) {
                progress(tx, origin);
                facts.append(tx, fact.turnId, fact);
            } else if (followUp) {
                facts.append(tx, fact.turnId, reported);
            }
        }));
    }
    function retainBackgroundTool(run: LiveTurn, nativeKey: string, fact: ToolFact): boolean {
        const { toolCallId, detail } = fact.tool;
        if (detail?.kind !== 'bash' && !(detail?.kind === 'subagent' && detail.background === true)) return false;
        const rows = run.backgroundTools;
        if (!rows.has(toolCallId) && rows.size >= MAX_BACKGROUND_TOOLS) {
            const settled = [...rows].find(([, row]) => settledBackgroundTool(row.fact.tool));
            if (!settled) return false;
            rows.delete(settled[0]);
        }
        rows.set(toolCallId, { nativeKey, fact });
        return true;
    }
    function shellTask(run: LiveTurn, update: Record<string, unknown>, taskId: string, nativeToolId: string | undefined) {
        const spawn = update.sessionUpdate === 'async_task_spawned';
        const byTask = [...run.backgroundTools.values()].find(({ fact }) =>
            fact.tool.detail?.kind === 'bash' && fact.tool.detail.taskId === taskId);
        if (spawn ? update.taskType !== 'shell' : !byTask) return false;
        const byTool = nativeToolId ? run.backgroundTools.get(nativeToolId) : undefined;
        const row = byTask ?? byTool;
        const key = nativeToolId ? toolKey(String(update.toolCallId)) : undefined;
        if (row?.ambiguous || (row && row.fact.tool.detail?.kind !== 'bash') ||
            (byTool && row !== byTool) || (row && key && row.nativeKey !== key && row.nativeKey !== 'task:' + taskId)) return true;
        const live = current(run);
        const origin = row?.fact ?? (live && base(live));
        if (!origin) return true;
        const id = row?.fact.tool.toolCallId ?? nativeToolId ?? `bash:${createHash('sha256').update(taskId).digest('hex')}`;
        const prior = row?.fact.tool ?? run.tools.get(id)?.tool;
        const previous = prior?.detail;
        if ((!prior && run.recentToolIds.has(id)) || (previous && previous.kind !== 'bash')) return true;
        const patch = shellTaskPatch(update, taskId, previous);
        if (!patch) return true;
        const input = prior?.input ?? (origin.turnId === live?.turnId ? shellCommand(run.raw.get(id)?.input) : undefined);
        const fact = boundToolFact({ runId: origin.runId, generation: origin.generation, hostEpoch: origin.hostEpoch, turnId: origin.turnId, kind: 'tool', tool: {
            toolCallId: id, turnId: origin.turnId, name: 'Bash', kind: 'execute', title: patch.detail.description ?? 'Bash',
            status: 'in_progress', ...prior, ...(input ? { input } : {}), ...patch,
        } });
        if (row && isDeepStrictEqual(row.fact, fact)) return true;
        const nativeKey = row?.nativeKey ?? key ?? 'task:' + taskId;
        if (!retainBackgroundTool(run, nativeKey, fact)) return true;
        if (origin.turnId === live?.turnId) run.tools.set(id, fact);
        publishTrackedTool(run, fact, row ? 'backgroundBashUpdate' : undefined);
        return true;
    }
    function storeWorkflow(run: LiveTurn, row: WorkflowRow, previous: WorkflowRow | undefined) {
        const { fact } = row;
        if (previous && previous.nativeToolId === row.nativeToolId && previous.taskReported === row.taskReported &&
            previous.hasWireSnapshot === row.hasWireSnapshot && isDeepStrictEqual(previous.fact, fact)) return;
        if (!previous && run.workflows.size >= MAX_WORKFLOWS) {
            const evict = [...run.workflows.values()].find(({ fact: entry }) =>
                entry.tool.status === 'completed' || entry.tool.status === 'failed');
            if (!evict) return;
            run.workflows.delete(evict.fact.tool.toolCallId);
        }
        if (run.workflowSnapshotReader) row.journal = previous?.journal ?? { lastRead: 0, finalReads: 0 };
        run.workflows.set(fact.tool.toolCallId, row);
        if (run.active === fact.turnId) run.tools.set(fact.tool.toolCallId, fact);
        publishTrackedTool(run, fact, previous ? 'workflowUpdate' : undefined);
        scheduleWorkflowPoll(run);
    }
    function scheduleWorkflowPoll(run: LiveTurn) {
        const reader = run.workflowSnapshotReader;
        if (!reader || run.closed || run.workflowPoll || run.workflowReadPending) return;
        const row = [...run.workflows.values()]
            .filter(entry => !entry.hasWireSnapshot && workflowDetail(entry.fact.tool)?.runId && entry.journal && entry.journal.finalReads < 2)
            .sort((left, right) => left.journal!.lastRead - right.journal!.lastRead)[0];
        const runId = workflowDetail(row?.fact.tool)?.runId;
        if (!row?.journal || !runId) return;
        const journal = row.journal;
        const { toolCallId, turnId } = row.fact.tool;
        run.workflowPoll = setTimeout(() => {
            delete run.workflowPoll;
            const currentRow = run.workflows.get(toolCallId);
            const currentDetail = workflowDetail(currentRow?.fact.tool);
            if (run.closed || currentRow?.journal !== journal || currentRow.hasWireSnapshot || currentDetail?.runId !== runId) {
                scheduleWorkflowPoll(run);
                return;
            }
            journal.lastRead = Date.now();
            if (settledWorkflow(currentDetail) || currentRow.fact.tool.status === 'completed' || currentRow.fact.tool.status === 'failed') journal.finalReads++;
            run.workflowReadPending = true;
            void reader(run.nativeSessionId, runId).catch(() => undefined).then(snapshot => {
                const latest = run.workflows.get(toolCallId);
                const detail = workflowDetail(latest?.fact.tool);
                if (!snapshot || run.closed || !latest || latest.journal !== journal || latest.hasWireSnapshot ||
                    latest.fact.turnId !== turnId || detail?.runId !== runId) return;
                const updated = workflowTaskDetail({ workflow_progress: snapshot }, detail);
                const fact = boundToolFact({ ...latest.fact, tool: { ...latest.fact.tool, detail: updated } });
                storeWorkflow(run, { ...latest, fact }, latest);
            }).finally(() => {
                delete run.workflowReadPending;
                scheduleWorkflowPoll(run);
            });
        }, Math.max(0, WORKFLOW_REFRESH_MS - (Date.now() - journal.lastRead)));
        run.workflowPoll.unref();
    }
    function workflowCall(run: LiveTurn, update: ToolUpdate, id: string, live: PromptOperation | undefined, output: Partial<ToolDisplay> | undefined): boolean {
        let row = findWorkflow(run, id);
        const prior = row?.fact.tool ?? run.tools.get(id)?.tool;
        const raw = run.raw.get(id);
        const reported = {
            name: 'name' in update && typeof update.name === 'string' ? update.name : prior?.name,
            title: update.title ?? prior?.title,
            rawInput: 'rawInput' in update ? update.rawInput : raw?.input,
            rawOutput: 'rawOutput' in update ? update.rawOutput : raw?.output,
            _meta: update._meta,
        };
        let detail = workflowToolDetail(reported, workflowDetail(prior), output?.text);
        if (!detail) return false;
        if (!row) {
            row = findWorkflow(run, undefined, detail.taskId);
            if (row) detail = workflowToolDetail(reported, workflowDetail(row.fact.tool), output?.text) ?? detail;
        }
        // A patch whose original call is out of the retained window cannot seed a
        // new row in a later prompt. A prior generic report can still be enriched.
        if (!row && (!live || (update.sessionUpdate === 'tool_call_update' && !prior))) return true;
        const previous = workflowDetail(row?.fact.tool);
        if (previous?.taskId !== undefined && detail.taskId !== previous.taskId) detail = { ...detail, taskId: previous.taskId };
        if (previous?.runId !== undefined && detail.runId !== previous.runId) detail = { ...detail, runId: previous.runId };
        if (previous?.status && (row?.taskReported || settledWorkflow(previous))) {
            detail = { ...detail, status: previous.status, ...(previous.summary ? { summary: previous.summary } : {}) };
        }
        const origin = row?.fact ?? (live && base(live));
        if (!origin) return true;
        const shown = update.content == null ? (row?.fact.tool ?? output) : output;
        const status = workflowToolStatus(detail, update.status ?? prior?.status ?? 'pending');
        const fact = boundToolFact({ runId: origin.runId, generation: origin.generation, hostEpoch: origin.hostEpoch, turnId: origin.turnId, kind: 'tool', tool: {
            turnId: origin.turnId,
            toolCallId: row?.fact.tool.toolCallId ?? id,
            title: (update.title ?? prior?.title ?? 'Workflow').slice(0, 500),
            name: 'Workflow', kind: 'workflow', status, detail,
            ...(shown?.text !== undefined ? { text: shown.text } : {}),
            ...(shown?.output !== undefined ? { output: shown.output } : {}),
            ...(shown?.outputTruncated ? { outputTruncated: true } : {}),
        } });
        storeWorkflow(run, { fact, nativeToolId: id, taskReported: row?.taskReported ?? false,
            hasWireSnapshot: Boolean(row?.hasWireSnapshot || receivedWorkflowSnapshot(detail, previous)) }, row);
        run.raw.delete(id);
        return true;
    }
    function flushInvalidations(run: LiveTurn) { if (!run.invalidations.length)
        return; const pending = [...run.invalidations]; context.transactions.run(tx => { for (const value of pending)
        emit(tx, value.id, { principal: run.op.launch.principal, interaction: value }); }); run.invalidations.splice(0, pending.length); }
    function responseValue(channel:Channel,state:Interaction['state'],reason?:string):Interaction {const value=channel.value;return {...value,...(channel.response?('kind' in value?{selectedAction:channel.response.submission?.action}:{selectedOptionId:channel.response.optionId}):{}),state,...(reason?{reason}:{})};}
    function finishResponse(run:LiveTurn,channel:Channel,state:Interaction['state'],reason?:string) {
        const value=responseValue(channel,state,reason);
        context.transactions.run(tx=>{if(channel.response)repository.putResponse(tx,{...channel.response,state:'terminal',interaction:value});emit(tx,value.id,{principal:run.op.launch.principal,interaction:value});
            // The transcript row takes the answers the Agent was given, or the reason it got none.
            const row=channel.question;const submission=channel.response?.submission;
            if(row&&'kind' in value)settleQuestion(tx,run,row,submission===undefined?'cancelled':submission.action==='accept'?'answered':submission.action==='decline'?'declined':'cancelled',submission?.action==='accept'?submission.content:undefined);});
    }
    function responseMatches(channel:Channel,response:ResponseOperation){
        const live=channel.value;const saved=response.interaction;
        if(live.id!==saved.id||live.runId!==saved.runId||live.sessionId!==saved.sessionId||live.turnId!==saved.turnId||live.generation!==saved.generation||live.hostEpoch!==saved.hostEpoch||live.nativeSessionId!==saved.nativeSessionId||typeof live.requestId!==typeof saved.requestId||live.requestId!==saved.requestId)return false;
        return 'kind' in live?'kind' in saved&&response.optionId===undefined&&response.submission!==undefined&&validInput(live,response.submission):!('kind' in saved)&&response.submission===undefined&&live.options.some(option=>option.optionId===response.optionId);
    }
    function responseOpen(run:LiveTurn,channel:Channel) {
        const parent=repository.get(run.op.launch.run.runId);const prompt=current(run);
        return admissionOpen()&&!run.closed&&!run.failed&&!channel.invalidated&&parent?.state==='ready'&&!parent.stopRequested&&prompt&&!prompt.cancelRequested&&prompt.turnId===channel.value.turnId&&prompt.generation===channel.value.generation&&prompt.hostEpoch===channel.value.hostEpoch&&channel.value.nativeSessionId===run.nativeSessionId&&(!channel.response||responseMatches(channel,channel.response));
    }
    function validInput(value:StructuredInput,submission:InputSubmission){const parsed=inputSubmissionSchema.safeParse(submission);return parsed.success&&(parsed.data.action!=='accept'||!Object.keys(validateInputContent(value.requestedSchema,parsed.data.content)).length);}
    function dispatchResponses() {
        for(const response of repository.responses()) {
            if(response.state!=='pending'||response.interaction.hostEpoch!==context.owner.hostEpoch)continue;
            const value=response.interaction;const run=runs.get(value.runId);const channel=run?.channels.get(JSON.stringify([typeof value.requestId,value.requestId]));
            if(!run||!channel||!responseMatches(channel,response)||!responseOpen(run,channel)) {
                const invalid={...value,state:'cancelled' as const,...('kind' in value?{selectedAction:response.submission?.action}:{selectedOptionId:response.optionId}),reason:'The response channel closed before delivery.'};
                context.transactions.run(tx=>{repository.putResponse(tx,{...response,state:'terminal',interaction:invalid});emit(tx,value.id,{principal:repository.get(value.runId,tx)!.launch.principal,interaction:invalid});});continue;
            }
            // A durable attempt precedes resolving the SDK handler. Its response may
            // still be queued, so the physical writer rechecks the gate once more.
            context.transactions.run(tx=>repository.putResponse(tx,{...response,state:'attempting'}));
            channel.response={...response,state:'attempting'};run.outbound.set(JSON.stringify([typeof value.requestId,value.requestId]),channel);channel.respond(response);
        }
    }
    function invalidate(run: LiveTurn, reason: string) {
        const channels = [...run.channels.values()];
        run.channels.clear();
        for (const channel of channels) {
            channel.invalidated=true;
            channel.dispose();
            channel.settle();
            const value = responseValue(channel,channel.writeStarted||channel.response&&!reason.toLowerCase().includes('cancel')?'delivery_unknown':reason.toLowerCase().includes('cancel')?'cancelled':'expired', reason);
            if(channel.response)context.transactions.run(tx=>repository.putResponse(tx,{...channel.response!,state:'terminal',interaction:value}));
            run.invalidations.push(value);
            void ingest(run, 1000, () => flushInvalidations(run));
        }
    }
    function reportSteer(tx: SyncTransaction, op: PromptOperation, guideId: string, result: SteeringResult) {
        // On restart the Session may already have projected 'cancelling' as 'interrupted'.
        // Preserve the durable cancellation here so an unsent guide cannot re-enter its queue.
        if (op.cancelRequested && result.outcome === 'promptRequired') {
            result = { outcome: 'failed', reason: '当前轮次已取消，引导未发送。' };
        }
        append(tx, op, { kind: 'steer', guideId, ...result });
    }
    function closePrompt(tx: SyncTransaction, op: PromptOperation) {
        const { steer, settledGuideIds: _ids, ...rest } = op;
        // A pending guide has never left the Host. An attempted one must not be replayed.
        if (steer) reportSteer(tx, op, steer.guideId, steer.state === 'pending' ? { outcome: 'promptRequired' } : unconfirmedSteer);
        repository.updatePrompt(tx, { ...rest, state: 'terminal' });
    }
    /** The original prompt can finish before the extension reply. Keep the Turn open
     * until that reply is committed, without blocking the ordered notification lane. */
    function settlePrompt(run: LiveTurn, apply: () => void) {
        run.settling = true;
        if (run.cancelTimer) clearTimeout(run.cancelTimer);
        const finish = () => ingest(run, 1000, apply);
        return run.steerDelivery ? run.steerDelivery.then(finish) : finish();
    }
    function dispatchSteer(run: LiveTurn, guideId: string) {
        if (!run.steeringProtocol || run.steerDelivery || run.settling) return;
        const guide = context.transactions.run(tx => {
            const prompt = current(run, tx);
            if (prompt?.steer?.state !== 'pending' || prompt.steer.guideId !== guideId || prompt.cancelRequested) return;
            const parent = repository.get(prompt.runId, tx);
            if (!parent || parent.stopRequested || parent.state !== 'ready' || parent.launch.run.generation !== prompt.generation
                || parent.launch.run.hostEpoch !== prompt.hostEpoch || prompt.hostEpoch !== context.owner.hostEpoch) return;
            repository.updatePrompt(tx, { ...prompt, steer: { ...prompt.steer, state: 'attempting' } });
            return prompt.steer;
        });
        if (!guide) return;
        run.steerDelivery = requestSteer(run.agent, run.steeringProtocol, run.nativeSessionId, guide)
            .then(result => ingest(run, 1000, () => context.transactions.run(tx => {
                const prompt = current(run, tx);
                if (prompt?.steer?.state !== 'attempting' || prompt.steer.guideId !== guideId) return;
                const { steer: _sent, ...rest } = prompt;
                repository.updatePrompt(tx, { ...rest, settledGuideIds: [...(rest.settledGuideIds ?? []), guideId] });
                reportSteer(tx, prompt, guideId, result);
            }))).catch(() => fatal(run)).finally(() => { delete run.steerDelivery; });
    }
    function terminal(run: LiveTurn, state: Turn['state'], failure?: string | ReturnType<typeof promptRejection>, stopReason?: string, dispatchPaused?: boolean) { context.transactions.run(tx => { const op = current(run, tx); if (!op)
        return; closePrompt(tx, op);
        // Before the Turn closes, every form still open reads as unanswered.
        for (const row of run.questions.values()) settleQuestion(tx, run, row, 'cancelled');
        const detail = typeof failure === 'string' ? { reason: failure } : failure;
        append(tx, op, { kind: 'state', state, ...detail, ...(stopReason ? { stopReason } : {}), ...(dispatchPaused === undefined ? {} : { dispatchPaused }) }); }); if (run.cancelTimer)
        clearTimeout(run.cancelTimer); delete run.cancelTimer; delete run.active; delete run.cancelSent; delete run.settling; run.tools.clear();
        for (const id of run.raw.keys()) {
            run.recentToolIds.delete(id);
            run.recentToolIds.add(id);
            if (run.recentToolIds.size > MAX_RECENT_TOOL_IDS) run.recentToolIds.delete(run.recentToolIds.values().next().value!);
        }
        run.raw.clear(); invalidate(run, 'Prompt finished; response channel is closed.'); }
    // Before listeners: old attempted work is classified from durable attributable progress;
    // accepted/pending input is retained and paused by Sessions, never resent.
    context.transactions.run(tx => { for (const op of repository.prompts(tx)) {
        if (!active(op) || op.hostEpoch === context.owner.hostEpoch)
            continue;
        closePrompt(tx, op);
        append(tx, op, { kind: 'state', dispatchPaused: true, state: op.state === 'pending' ? 'accepted' : op.progress ? 'interrupted' : 'delivery_unknown', reason: 'Host restarted before a definitive prompt result; no input is automatically resent.' });
    } });
    function inputFailure(parent:Operation,input:{content?:PromptContent[];text:string;configurationRevision?:number|undefined;configuration?:NegotiatedInput|undefined}){
        if(parent.launch.run.negotiated?.revision!==input.configurationRevision||!isDeepStrictEqual(parent.launch.run.negotiated,input.configuration)||parent.launch.run.configuration&&['accepted','dispatching','delivery_unknown'].includes(parent.launch.run.configuration.state))return 'Run configuration changed before input dispatch. Submit a new input using the current Run options.';
        return contentFailure(parent, input.content ?? [{ type: 'text', text: input.text }]);
    }
    function contentFailure(parent: Operation, content: PromptContent[]) {
        const parsed=promptContentSchema.array().min(1).max(5).safeParse(content);if(!parsed.success||Buffer.byteLength(JSON.stringify(parsed.data))>512*1024)return 'Captured input no longer satisfies supported prompt bounds.';
        for(const block of parsed.data){const capabilities=parent.launch.run.negotiated?.prompt;if(block.type==='image'?!capabilities?.image:block.type==='audio'?!capabilities?.audio:block.type==='resource'?!capabilities?.embeddedContext:false)return 'Run does not support the captured prompt content.';}
    }
    context.transactions.run(tx=>{for(const response of repository.responses(tx)){if(response.state==='terminal'||response.interaction.hostEpoch===context.owner.hostEpoch)continue;const value={...response.interaction,state:response.state==='attempting'?'delivery_unknown' as const:'expired' as const,...('kind' in response.interaction?{selectedAction:response.submission?.action}:{selectedOptionId:response.optionId}),reason:'Host restarted; interaction responses are never automatically resent.'};repository.putResponse(tx,{...response,state:'terminal',interaction:value});emit(tx,value.id,{principal:repository.get(value.runId,tx)!.launch.principal,interaction:value});}});
    return {
        response(tx:SyncTransaction,owner:OwnerDescriptor,principal:string,value:PermissionInteraction,optionId:string) {
            context.verifyOwner(owner);const op=repository.get(value.runId,tx);
            if(!op||op.launch.owner.serviceOwners['aork.interactions@1']?.pluginId!==owner.pluginId||op.launch.principal!==principal)throw new AorkError('INTERACTION_OWNER_INVALID','Only the selected Interaction owner can admit a response',409);
            if(value.hostEpoch!==context.owner.hostEpoch||value.generation!==op.launch.run.generation||value.sessionId!==op.launch.run.sessionId||!value.options.some(option=>option.optionId===optionId))throw new AorkError('INTERACTION_CLOSED','The response context is no longer current',409);
            if(repository.responses(tx).some(response=>response.interaction.id===value.id))throw new AorkError('INTERACTION_CLOSED','A response was already admitted',409);
            repository.putResponse(tx,{interaction:value,optionId,state:'pending'});
        },
        inputResponse(tx:SyncTransaction,owner:OwnerDescriptor,principal:string,value:StructuredInput,submission:InputSubmission){
            context.verifyOwner(owner);const op=repository.get(value.runId,tx);
            if(!op||op.launch.owner.serviceOwners['aork.interactions@1']?.pluginId!==owner.pluginId||op.launch.principal!==principal)throw new AorkError('INTERACTION_OWNER_INVALID','Only the selected Interaction owner can admit a response',409);
            if(value.hostEpoch!==context.owner.hostEpoch||value.generation!==op.launch.run.generation||value.sessionId!==op.launch.run.sessionId||!validInput(value,submission))throw new AorkError('INTERACTION_CLOSED','The response context is no longer current',409);
            if(repository.responses(tx).some(response=>response.interaction.id===value.id))throw new AorkError('INTERACTION_CLOSED','A response was already admitted',409);
            repository.putResponse(tx,{interaction:value,submission,state:'pending'});
        },
        promptWriting(op: Operation) {
            const run = runs.get(op.launch.run.runId);
            const turnId = run?.active;
            if (!run || run.closed || !turnId) return;
            return () => {
                const sentAt = new Date().toISOString();
                void ingest(run, 1000, () => context.transactions.run(tx => {
                    const prompt = current(run, tx);
                    if (prompt?.turnId === turnId && prompt.state === 'attempting' && !run.closed) {
                        append(tx, prompt, { kind: 'promptSent', sentAt });
                    }
                }));
            };
        },
        claudeStatus(op: Operation, sessionId: string, update: Record<string, unknown>) {
            const run = runs.get(op.launch.run.runId);
            const turnId = run?.active;
            if (!run || run.closed || run.nativeSessionId !== sessionId || !turnId || run.rateLimitedTurn === turnId) return;
            const failure = claudeFailure(update._meta);
            if (failure?.severity !== 'warning' || failure.category !== 'limit') return;
            // Prompt warnings use a native prompt UUID. Autonomous workflow warnings are session-scoped.
            if (typeof failure.id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:error$/i.test(failure.id)) return;
            // AIR v1 omits the typed failure kind and reason on api_retry warnings.
            // The adapter uses a fixed HTTP status prefix. Ignore the rest of the text.
            if (typeof failure.details !== 'string' || !failure.details.startsWith('HTTP 429 (rate limited). Next attempt ')) return;
            run.rateLimitedTurn = turnId;
            void ingest(run, 1000, () => context.transactions.run(tx => {
                const prompt = current(run, tx);
                if (prompt?.turnId === turnId && prompt.state === 'attempting' && !prompt.cancelRequested && !run.closed) {
                    append(tx, prompt, { kind: 'promptRateLimited' });
                }
            }));
        },
        beforeResponse(op:Operation,id:unknown,message:Record<string,unknown>) {
            const run=runs.get(op.launch.run.runId);const key=JSON.stringify([typeof id,id]);const channel=run?.outbound.get(key);
            if(!run||!channel?.response){const result=message.result as {outcome?:{outcome?:string};action?:string}|undefined;return result?.outcome?.outcome==='selected'?{...message,result:{outcome:{outcome:'cancelled'}}}:result?.action==='accept'||result?.action==='decline'?{...message,result:{action:'cancel'}}:message;}
            if(!responseOpen(run,channel)) {if(!channel.invalidated){channel.invalidated=true;finishResponse(run,channel,'cancelled','Cancellation or connection change closed the response before writing.');}return {...message,result:'kind' in channel.value?{action:'cancel'}:{outcome:{outcome:'cancelled'}}};}
            channel.writeStarted=true;return message;
        },
        responseWritten(op:Operation,id:unknown,success:boolean) {
            const run=runs.get(op.launch.run.runId);const key=JSON.stringify([typeof id,id]);const channel=run?.outbound.get(key);
            if(!run||!channel?.response)return;
            run.channels.delete(key);run.outbound.delete(key);channel.dispose();
            if(!channel.invalidated)finishResponse(run,channel,success?'responded':channel.response?'delivery_unknown':'expired',success?undefined:'Interaction response delivery is uncertain; it will not be resent.');
        },
        facts: facts.source, permissions: permissions.source, inputs:inputs.source, diagnostics:diagnostics.source,
        ready(op: Operation, agent: acp.ClientContext, nativeSessionId: string, stop: LiveTurn['stop'], workflowSnapshotReader?: WorkflowSnapshotReader, steeringProtocol?: SteeringProtocol) { runs.set(op.launch.run.runId, { op, agent, nativeSessionId, stop, ...(steeringProtocol ? { steeringProtocol } : {}), tail: Promise.resolve(), pendingBytes: 0, pendingFrames: 0, sequence: 0, channels: new Map(), outbound:new Map(), closed: false, failed: false, invalidations: [], tools: new Map(), raw: new Map(), recentToolIds: new Set(), workflows: new Map(), backgroundTools: new Map(), ...(workflowSnapshotReader ? { workflowSnapshotReader } : {}), questions: new Map() }); },
        accept(tx: SyncTransaction, owner: OwnerDescriptor, input: {
            turnId: string;
            runId: string;
            generation: number;
            text: string;content:PromptContent[];configurationRevision?:number|undefined;configuration?:NegotiatedInput|undefined;
        }) {
            context.verifyOwner(owner);
            sendTextSchema.parse({ sessionId: repository.get(input.runId, tx)?.launch.run.sessionId, text: input.text });
            const run = repository.get(input.runId, tx);
            if (!run || runs.get(input.runId)?.closed || run.state !== 'ready' || run.stopRequested || run.launch.owner.pluginId !== owner.pluginId || run.launch.run.generation !== input.generation || run.launch.run.hostEpoch !== context.owner.hostEpoch || !runs.has(input.runId))
                throw new AorkError('RUN_NOT_READY', 'Run is unavailable for prompt dispatch', 409);
            if (repository.prompts(tx).some(op => op.runId === input.runId && active(op)))
                throw new AorkError('SESSION_TURN_ACTIVE', 'Run already has an active prompt', 409);
            const failure=inputFailure(run,input);
            if(failure){const failed={...input,hostEpoch:context.owner.hostEpoch,state:'terminal' as const,progress:false,cancelRequested:false};repository.insertPrompt(tx,failed);append(tx,failed,{kind:'state',state:'failed',reason:failure});return;}
            repository.insertPrompt(tx, { ...input, hostEpoch: context.owner.hostEpoch, state: 'pending', progress: false, cancelRequested: false });
        },
        steer(tx: SyncTransaction, owner: OwnerDescriptor, input: SteerInput) {
            context.verifyOwner(owner);
            const parent = repository.get(input.runId, tx);
            const run = runs.get(input.runId);
            if (!admissionOpen() || !parent || !run || run.closed || parent.stopRequested || parent.state !== 'ready'
                || parent.launch.owner.pluginId !== owner.pluginId || parent.launch.run.generation !== input.generation
                || parent.launch.run.hostEpoch !== context.owner.hostEpoch) {
                throw new AorkError('RUN_NOT_READY', 'Run is unavailable for steering', 409);
            }
            if (!run.steeringProtocol || !parent.launch.run.negotiated?.prompt.steering) {
                throw new AorkError('STEER_UNSUPPORTED', '当前 Agent 不支持运行中引导。', 409);
            }
            const prompt = repository.prompt(input.turnId, tx);
            if (!prompt || !active(prompt) || prompt.cancelRequested || run.settling || prompt.runId !== input.runId
                || prompt.generation !== input.generation || prompt.hostEpoch !== context.owner.hostEpoch
                || (prompt.state !== 'pending' && run.active !== prompt.turnId)) {
                throw new AorkError('STEER_TURN_ENDED', '当前轮次已结束或正在取消。', 409);
            }
            if (prompt.steer || prompt.settledGuideIds?.includes(input.guideId)) {
                throw new AorkError('STEER_BUSY', '引导消息已受理，请等待处理结果。', 409);
            }
            if (input.guideId === prompt.turnId || !turnSchema.shape.id.safeParse(input.guideId).success
                || contentFailure(parent, input.content)) {
                throw new AorkError('STEER_INVALID', '当前 Agent 无法接收该引导内容。', 409);
            }
            repository.updatePrompt(tx, { ...prompt, steer: { guideId: input.guideId, content: input.content, state: 'pending' } });
        },
        cancel(tx: SyncTransaction, owner: OwnerDescriptor, turnId: string) { context.verifyOwner(owner); const op = repository.prompt(turnId, tx); const run = op && repository.get(op.runId, tx); if (!op || !run || run.launch.owner.pluginId !== owner.pluginId || op.hostEpoch !== context.owner.hostEpoch)
            throw new AorkError('TURN_UNAVAILABLE', 'Turn has no current live response channel', 409); if (active(op))
            repository.updatePrompt(tx, { ...op, cancelRequested: true }); },
        workflowTask(op: Operation, sessionId: string, update: Record<string, unknown>) {
            const run = runs.get(op.launch.run.runId);
            const taskId = update.asyncTaskId;
            if (!run || run.closed || sessionId !== run.nativeSessionId || typeof taskId !== 'string' || !taskId.trim() || taskId.length > 200) return;
            const spawn = update.sessionUpdate === 'async_task_spawned';
            const nativeToolId = typeof update.toolCallId === 'string' && update.toolCallId ? displayToolId(update.toolCallId) : undefined;
            if (shellTask(run, update, taskId, nativeToolId)) return;
            if (spawn && update.taskType !== 'workflow') return;
            const byTask = findWorkflow(run, undefined, taskId);
            const byTool = nativeToolId === undefined ? undefined : findWorkflow(run, nativeToolId);
            if ((byTask && byTool && byTask !== byTool) || (!spawn && !byTask)) return;
            const row = byTask ?? byTool;
            const previous = workflowDetail(row?.fact.tool);
            if (previous?.taskId !== undefined && previous.taskId !== taskId) return;
            if (row?.nativeToolId && nativeToolId && row.nativeToolId !== nativeToolId) return;
            const prompt = row ? undefined : current(run);
            if (!row && !prompt) return;
            let detail = workflowTaskDetail(update, previous);
            if (previous?.status && settledWorkflow(previous) && !settledWorkflow(detail)) {
                detail = { ...detail, status: previous.status, ...(previous.summary ? { summary: previous.summary } : {}) };
            }
            const toolCallId = row?.fact.tool.toolCallId ?? nativeToolId ?? `workflow:${createHash('sha256').update(taskId).digest('hex')}`;
            const prior = row?.fact.tool ?? run.tools.get(toolCallId)?.tool;
            const origin = row?.fact ?? (prompt && base(prompt));
            if (!origin) return;
            const fact = boundToolFact({ runId: origin.runId, generation: origin.generation, hostEpoch: origin.hostEpoch, turnId: origin.turnId, kind: 'tool', tool: {
                ...prior,
                turnId: origin.turnId, toolCallId, title: prior?.title ?? detail.name ?? 'Workflow',
                name: 'Workflow', kind: 'workflow',
                status: workflowToolStatus(detail, prior?.status ?? 'in_progress'),
                detail: { ...detail, taskId },
            } });
            const boundToolId = nativeToolId ?? row?.nativeToolId;
            storeWorkflow(run, { fact, ...(boundToolId === undefined ? {} : { nativeToolId: boundToolId }), taskReported: true,
                hasWireSnapshot: Boolean(row?.hasWireSnapshot || receivedWorkflowSnapshot(detail, previous)) }, row);
        },
        update(op: Operation, params: Update) {
            const run = runs.get(op.launch.run.runId);
            if (!run || run.closed || params.sessionId !== run.nativeSessionId) return;
            const update = params.update;
            const live = current(run);
            if (!live && update.sessionUpdate !== 'tool_call_update') return;
            if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                const id = displayToolId(update.toolCallId);
                // A short native ID may be identical to the displayed hash of a long ID.
                const nativeKey = toolKey(update.toolCallId);
                const retained = run.backgroundTools.get(id);
                if (retained && retained.nativeKey !== nativeKey) return;
                // A new call reusing an earlier ID can still be displayed on its own Turn,
                // but a subsequent patch has no way to say which of the two calls it updates.
                if (retained && !retained.ambiguous && update.sessionUpdate === 'tool_call' && retained.fact.turnId !== live?.turnId) {
                    retained.ambiguous = true;
                    const untracked = markTrackingUnavailable(retained.fact);
                    if (untracked !== retained.fact) publishTrackedTool(run, untracked, untracked.tool.detail?.kind === 'bash' ? 'backgroundBashUpdate' : 'backgroundSubagentUpdate');
                    retained.fact = untracked;
                }
                if (retained?.ambiguous && update.sessionUpdate === 'tool_call_update') return;
                const background = retained?.ambiguous ? undefined : retained;
                const prior = background?.fact.tool ?? findWorkflow(run, id)?.fact.tool ?? run.tools.get(id)?.tool;
                if (!live && !background && !workflowDetail(prior)) return;
                const output = update.content == null ? prior : toolOutputOf(update.content);
                if (!background && workflowCall(run, update, id, live, output)) return;
                // Some adapters start a report with a patch. Accept that for new IDs while
                // keeping known late reports out of a newer Turn.
                if (!prior && update.sessionUpdate === 'tool_call_update' && run.recentToolIds.has(id)) return;
                const origin = background?.fact ?? (live && base(live));
                if (!origin) return;
                const inCurrentTurn = origin.turnId === live?.turnId;
                if (background && settledBackgroundTool(background.fact.tool) && update.status !== undefined && update.status !== background.fact.tool.status) return;
                if (inCurrentTurn && run.tools.size >= 2000 && !run.tools.has(id)) {
                    fatal(run);
                    return;
                }
                const raw = (inCurrentTurn ? run.raw.get(id) : undefined) ?? {};
                // An absent key leaves a raw value as it was; a present one replaces it.
                if ('rawInput' in update) raw.input = update.rawInput;
                if ('rawOutput' in update) raw.output = update.rawOutput;
                if (inCurrentTurn) run.raw.set(id, raw);
                const text = output?.text;
                const name = 'name' in update && typeof update.name === 'string' && update.name ? update.name.slice(0, 100) : undefined;
                const kind = 'kind' in update && typeof update.kind === 'string' ? update.kind.slice(0, 50) : undefined;
                const status = update.status ?? prior?.status ?? 'pending';
                const shell = backgroundShellDetail(name ?? prior?.name, kind ?? prior?.kind, raw.input, raw.output, update._meta, status, prior?.detail);
                const detail = shell ?? detailOf(name ?? prior?.name, raw, inCurrentTurn || update.content != null ? text : undefined, prior?.detail?.kind === 'question' ? undefined : prior?.detail);
                const input = shell ? shellCommand(raw.input) ?? prior?.input
                    : !inCurrentTurn && !('rawInput' in update) ? prior?.input : inputOf(raw);
                let fact = boundToolFact({ runId: origin.runId, generation: origin.generation, hostEpoch: origin.hostEpoch, turnId: origin.turnId, kind: 'tool', tool: {
                    turnId: origin.turnId,
                    toolCallId: id,
                    title: ('title' in update && typeof update.title === 'string' ? update.title : prior?.title ?? 'Agent tool report').slice(0, 500),
                    status,
                    ...(text !== undefined ? { text } : {}),
                    ...(output?.output !== undefined ? { output: output.output } : {}),
                    ...(output?.outputTruncated ? { outputTruncated: true } : {}),
                    ...(input !== undefined ? { input } : {}),
                    ...(name ?? prior?.name ? { name: name ?? prior?.name } : {}),
                    ...(kind ?? prior?.kind ? { kind: kind ?? prior?.kind } : {}),
                    ...(detail ? { detail } : {}),
                } });
                const tracked = !retained?.ambiguous && retainBackgroundTool(run, nativeKey, fact);
                if (!tracked) fact = markTrackingUnavailable(fact);
                if (inCurrentTurn) run.tools.set(id, fact);
                if (tracked) {
                    publishTrackedTool(run, fact, background ? shell ? 'backgroundBashUpdate' : 'backgroundSubagentUpdate' : undefined);
                    return;
                }
                void ingest(run, jsonBytes(fact) + 1000, () => context.transactions.run(tx => { const prompt = current(run, tx); if (!prompt)
                    return; progress(tx, prompt); facts.append(tx, prompt.turnId, fact); }));
                return;
            }
            if (!live) return;
            const turnBase = base(live);
            if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
                // The Agent's reasoning streams beside its reply: the same chunking, on its own channel.
                const thought = update.sessionUpdate === 'agent_thought_chunk';
                const text = update.content.type === 'text' ? update.content.text : '[Unsupported Agent content]';
                let chunk = '';
                let bytes = 0;
                const flush = () => { if (!chunk)
                    return; const saved = chunk; chunk = ''; bytes = 0; const sequence = ++run.sequence; void ingest(run, Buffer.byteLength(JSON.stringify(saved)) + 1000, () => context.transactions.run(tx => { const prompt = current(run, tx); if (!prompt)
                    return; progress(tx, prompt); append(tx, prompt, { kind: 'text', sequence, text: saved, ...(thought ? { channel: 'thought' as const } : {}), ...('messageId' in update && typeof update.messageId === 'string' && update.messageId.length > 0 && update.messageId.length <= 200 ? { messageId: update.messageId } : {}) }); })); };
                for (const point of text) {
                    const size = Buffer.byteLength(JSON.stringify(point));
                    if (bytes + size > 8000 || chunk.length + point.length > 4000)
                        flush();
                    chunk += point;
                    bytes += size;
                }
                flush();
            }
            else if (update.sessionUpdate === 'plan') {
                // The Agent's task list as it last reported it (ACP `plan`): one report per Turn,
                // each later state replacing the first where it arrived.
                const entries = planEntriesOf(update.entries);
                if (!entries) return;
                const fact = toolFact(run, turnBase, { toolCallId: 'plan', title: '任务', kind: 'plan', status: entries.length > 0 && entries.every(entry => entry.status === 'completed') ? 'completed' : 'in_progress', detail: { kind: 'plan', entries } });
                void ingest(run, jsonBytes(fact) + 1000, () => context.transactions.run(tx => { const prompt = current(run, tx); if (!prompt)
                    return; progress(tx, prompt); facts.append(tx, prompt.turnId, fact); }));
            }
            else if (update.sessionUpdate === 'subagent_update') {
                if (!update.sessionId) return;
                const rawId = `subagent:${update.sessionId}`;
                const id = rawId.length <= 200 ? rawId : `subagent:${createHash('sha256').update(update.sessionId).digest('hex')}`;
                if (run.tools.size >= 2000 && !run.tools.has(id)) {
                    fatal(run);
                    return;
                }
                const prior = run.tools.get(id)?.tool;
                const previous = prior?.detail?.kind === 'subagent' ? prior.detail : undefined;
                const description = update.description === null ? undefined : clip(textOf(update.description), 500) ?? previous?.description;
                const incomingTitle = update.title === null ? undefined : clip(textOf(update.title), 200);
                const name = incomingTitle ?? (update.title === null ? undefined : previous?.name && previous.name !== '子代理' ? previous.name : undefined) ?? (description ? clip(description, 200) : undefined) ?? '子代理';
                const { status, result } = subagentStateOf(update.state, prior?.status, previous?.result);
                const prompt = ('prompt' in params ? clip(textOf(params.prompt), 4000) : undefined) ?? previous?.prompt;
                const detail: ToolDisplay['detail'] = {
                    kind: 'subagent',
                    name,
                    ...(description !== undefined ? { description } : {}),
                    ...(prompt !== undefined ? { prompt } : {}),
                    ...(previous?.background ? { background: true } : {}),
                    ...(result !== undefined ? { result } : {}),
                };
                const fact = toolFact(run, turnBase, {
                    toolCallId: id,
                    title: name,
                    kind: 'subagent',
                    status,
                    detail,
                });
                void ingest(run, jsonBytes(fact) + 1000, () => context.transactions.run(tx => { const prompt = current(run, tx); if (!prompt)
                    return; progress(tx, prompt); facts.append(tx, prompt.turnId, fact); }));
            }
            else if (update.sessionUpdate === 'usage_update') {
                const usage = { used: update.used, size: update.size, ...(update.cost ? { cost: { amount: update.cost.amount, currency: update.cost.currency } } : {}) };
                void ingest(run, 1000, () => context.transactions.run(tx => { const prompt = current(run, tx); if (prompt)
                    append(tx, prompt, { kind: 'usage', usage }); }));
            }
        },
        permission(op: Operation, ctx: PermissionContext, stop:(reason:string)=>Promise<void>): Promise<acp.RequestPermissionResponse> {
            const run = runs.get(op.launch.run.runId);
            if(ctx.signal.aborted||run?.closed)return Promise.resolve({outcome:{outcome:'cancelled'}});
            const reject=(reason:string)=>{if(run){run.failed=true;run.closed=true;invalidate(run,reason);}void stop(reason).catch(()=>{});return Promise.resolve<acp.RequestPermissionResponse>({outcome:{outcome:'cancelled'}});};
            const prompt = run && current(run);
            if(!run||!prompt||ctx.params.sessionId!==run.nativeSessionId||ctx.requestId===undefined)return reject('Unsolicited Agent permission request closed its managed connection.');
            if(repository.get(prompt.runId)?.stopRequested||prompt.cancelRequested)return Promise.resolve({outcome:{outcome:'cancelled'}});
            const requestId=ctx.requestId;const key=JSON.stringify([typeof requestId,requestId]);
            if(run.channels.has(key)||run.channels.size>=16)return reject('Agent permission channel limit exceeded; managed execution was stopped.');
            const candidate = permissionSchema.safeParse({ id: randomUUID(), sessionId: op.launch.run.sessionId, runId: prompt.runId, generation: prompt.generation, hostEpoch: prompt.hostEpoch, turnId: prompt.turnId, nativeSessionId: run.nativeSessionId, requestId, title: Array.from(ctx.params.toolCall.title ?? 'Agent permission request').slice(0, 250).join(''), options: ctx.params.options.map(option => ({ optionId: option.optionId, name: Array.from(option.name).slice(0, 100).join(''), kind: option.kind })), state: 'pending' });
            if (!candidate.success)return reject('Agent permission request exceeded supported bounds; managed execution was stopped.');
            const value = candidate.data;
            if(new Set(value.options.map(option=>option.optionId)).size!==value.options.length)return reject('Agent permission options have duplicate identities; managed execution was stopped.');
            const factBytes = Buffer.byteLength(JSON.stringify({ principal: op.launch.principal, interaction: value }));
            if (factBytes > 24000)return reject('Agent permission request exceeded durable bounds; managed execution was stopped.');
            return new Promise(resolve => {
                let settled = false;
                const settle = () => { if (!settled) {
                    settled = true;
                    resolve({ outcome: { outcome: 'cancelled' } });
                } };
                const abort = () => { if (run.channels.get(key) !== channel)
                    return; run.channels.delete(key); channel.invalidated=true; channel.dispose(); settle(); if(channel.response)context.transactions.run(tx=>repository.putResponse(tx,{...channel.response!,state:'terminal',interaction:responseValue(channel,channel.response?'delivery_unknown':'expired','Agent response channel disconnected or was cancelled.')})); void ingest(run, 1000, () => context.transactions.run(tx => emit(tx, value.id, { principal: op.launch.principal, interaction: { ...value, state: channel.response?'delivery_unknown':'expired', reason: 'Agent response channel disconnected or was cancelled.' } }))); };
                const channel: Channel = { value, settle, respond(response){if(!settled&&response.optionId!==undefined){settled=true;resolve({outcome:{outcome:'selected',optionId:response.optionId}});}}, dispose: () => ctx.signal.removeEventListener('abort', abort) };
                run.channels.set(key, channel);
                ctx.signal.addEventListener('abort', abort, { once: true });
                void ingest(run, factBytes + 4000, () => context.transactions.run(tx => { const currentPrompt = current(run, tx); if (!currentPrompt || currentPrompt.cancelRequested || run.closed || settled)
                    return; progress(tx, currentPrompt); emit(tx, value.id, { principal: op.launch.principal, interaction: value }); }));
            });
        },
        input(op:Operation,ctx:InputContext,stop:(reason:string)=>Promise<void>):Promise<acp.CreateElicitationResponse>{
            const run=runs.get(op.launch.run.runId);const prompt=run&&current(run);
            const parsed=nativeInputRequestSchema.safeParse(ctx.params);
            if(!parsed.success){
                if(run&&prompt&&!run.inputDiagnostic){run.inputDiagnostic=true;const diagnostic={id:randomUUID(),sessionId:op.launch.run.sessionId,...base(prompt),code:'INPUT_UNSUPPORTED' as const,message:'此 Agent 请求超出当前工作表单能力；认证、URL 或未知字段约束未启用。' as const};void ingest(run,1000,()=>context.transactions.run(tx=>diagnostics.append(tx,diagnostic.id,{principal:op.launch.principal,diagnostic})));}
                throw acp.RequestError.invalidParams(undefined,'Aork supports bounded non-sensitive Session work forms only; URL, request scope, unknown fields or constraints are unsupported');
            }
            const params=parsed.data;
            if(ctx.signal.aborted||run?.closed)return Promise.resolve({action:'cancel'});
            if(!run||!prompt||params.sessionId!==run.nativeSessionId||ctx.requestId===undefined)throw acp.RequestError.invalidParams(undefined,'Only a current Session work form is supported');
            if(repository.get(prompt.runId)?.stopRequested||prompt.cancelRequested)return Promise.resolve({action:'cancel'});
            const requestId=ctx.requestId;const key=JSON.stringify([typeof requestId,requestId]);
            if(run.channels.has(key)||run.channels.size>=16){void stop('Agent response channel limit exceeded; managed execution was stopped.');throw acp.RequestError.invalidParams(undefined,'Response channel limit exceeded');}
            const value=structuredInputSchema.parse({id:randomUUID(),kind:'structured',sessionId:op.launch.run.sessionId,runId:prompt.runId,generation:prompt.generation,hostEpoch:prompt.hostEpoch,turnId:prompt.turnId,nativeSessionId:run.nativeSessionId,requestId,title:params.message,source:{method:'elicitation/create',providerId:op.launch.agent.profile.providerId,...(params.toolCallId!=null?{toolCallId:params.toolCallId}:{})},requestedSchema:params.requestedSchema,state:'pending'});
            const bytes=Buffer.byteLength(JSON.stringify({principal:op.launch.principal,interaction:value}));
            if(bytes>24000)throw acp.RequestError.invalidParams(undefined,'Form exceeds supported durable bounds');
            return new Promise(resolve=>{
                let settled=false;const settle=()=>{if(!settled){settled=true;resolve({action:'cancel'});}};
                const abort=()=>{if(run.channels.get(key)!==channel)return;run.channels.delete(key);channel.invalidated=true;channel.dispose();settle();const expired=responseValue(channel,channel.response?'delivery_unknown':'expired','Agent response channel disconnected or was cancelled.');if(channel.response)context.transactions.run(tx=>repository.putResponse(tx,{...channel.response!,state:'terminal',interaction:expired}));void ingest(run,1000,()=>context.transactions.run(tx=>emit(tx,value.id,{principal:op.launch.principal,interaction:expired})));};
                const channel:Channel={value,settle,respond(response){if(!settled&&response.submission){settled=true;resolve(response.submission);}},dispose:()=>ctx.signal.removeEventListener('abort',abort)};
                run.channels.set(key,channel);ctx.signal.addEventListener('abort',abort,{once:true});
                // The form also joins the Turn as a report, so the transcript keeps the question beside the answers.
                void ingest(run,bytes*2+4000,()=>context.transactions.run(tx=>{const currentPrompt=current(run,tx);if(!currentPrompt||currentPrompt.cancelRequested||run.closed||settled)return;progress(tx,currentPrompt);emit(tx,value.id,{principal:op.launch.principal,interaction:value});
                    const row:QuestionRow={interactionId:value.id,toolCallId:`question:${value.id}`,base:{runId:currentPrompt.runId,generation:currentPrompt.generation,hostEpoch:currentPrompt.hostEpoch,turnId:currentPrompt.turnId}};run.questions.set(value.id,row);channel.question=row;
                    facts.append(tx,currentPrompt.turnId,toolFact(run,row.base,{toolCallId:row.toolCallId,title:params.message.slice(0,500),status:'pending',kind:'question',name:'elicitation',detail:{kind:'question',message:params.message.slice(0,500),schema:params.requestedSchema}}));}));
            });
        },
        tick() {
            dispatchResponses();
            for (const prompt of repository.prompts()) {
                if (!active(prompt) || prompt.hostEpoch !== context.owner.hostEpoch)
                    continue;
                const run = runs.get(prompt.runId);
                if (!run || run.closed)
                    continue;
                if (prompt.state === 'pending' && !run.active) {
                    run.active = prompt.turnId;
                    run.sequence = 0;
                    // A Turn keeps only its own reports: the raw payloads behind them are read
                    // once, to derive the presentation detail, and never outlive the Turn.
                    run.tools.clear();
                    run.raw.clear();
                    try {
                        const initiated = context.transactions.run(tx => { const latest = repository.prompt(prompt.turnId, tx)!; const parent = repository.get(prompt.runId, tx); if (!parent || parent.stopRequested || parent.state !== 'ready'||parent.launch.run.runId!==latest.runId||parent.launch.run.generation!==latest.generation||parent.launch.run.hostEpoch!==latest.hostEpoch||latest.hostEpoch!==context.owner.hostEpoch||parent.launch.owner.pluginId!==run.op.launch.owner.pluginId) {
                            closePrompt(tx, latest);
                            append(tx, latest, { kind: 'state', state: 'cancelled', reason: 'Run ended before prompt delivery.' });
                            return false;
                        } const failure=inputFailure(parent,latest);if(failure){closePrompt(tx, latest);append(tx,latest,{kind:'state',state:'failed',reason:failure});return false;} repository.updatePrompt(tx, { ...latest, state: 'attempting' }); append(tx, latest, { kind: 'state', state: latest.cancelRequested ? 'cancelling' : 'dispatching' }); return true; });
                        if (!initiated) {
                            delete run.active;
                            continue;
                        }
                        if (prompt.cancelRequested) {
                            void ingest(run, 1000, () => terminal(run, 'cancelled', 'Cancelled before prompt delivery.', undefined, false));
                            continue;
                        }
                        const response = run.agent.request<acp.PromptResponse, acp.PromptRequest>(acp.methods.agent.session.prompt, { sessionId: run.nativeSessionId, prompt: prompt.content??[{ type: 'text' as const, text: prompt.text }] } satisfies acp.PromptRequest);
                        run.prompt = response.then(result => settlePrompt(run, () => {
                            // Negotiating AIR moves Claude provider errors from a JSON-RPC rejection into an end_turn response.
                            const airError = result.stopReason === 'end_turn' && usesClaudeAir(run.op.launch.agent.profile.providerId)
                                && claudeFailure(result._meta)?.severity === 'error';
                            if (airError) terminal(run, 'failed', 'Agent 返回了服务请求错误。');
                            else terminal(run, result.stopReason === 'cancelled' ? 'cancelled' : 'completed', undefined, result.stopReason);
                        }), error => settlePrompt(run, () => { if (error instanceof acp.RequestError) {
                            terminal(run, 'failed', promptRejection(error.code, run.op.launch.agent.profile));
                            return;
                        } if (run.stopExpected)
                            return; const latest = current(run); if (latest)
                            terminal(run, latest.progress ? 'interrupted' : 'delivery_unknown', 'Agent connection lost before a definitive prompt result. No input is automatically resent.'); })).then(() => { }).catch(() => fatal(run));
                    }
                    catch {
                        fatal(run);
                    }
                }
                if (run.settling || run.closed || run.active !== prompt.turnId) continue;
                if (prompt.steer?.state === 'pending' && !prompt.cancelRequested) {
                    try { dispatchSteer(run, prompt.steer.guideId); } catch { fatal(run); }
                }
                if (prompt.cancelRequested && run.cancelSent !== prompt.turnId) {
                    run.cancelSent = prompt.turnId;
                    invalidate(run, 'Turn cancellation closed the response channel.');
                    void run.tail.then(() => {
                        if (!run.closed && run.active === prompt.turnId) return run.agent.notify(acp.methods.agent.session.cancel, { sessionId: run.nativeSessionId });
                    }).catch(() => { });
                    run.cancelTimer = setTimeout(() => { if (run.active === prompt.turnId) {
                        run.stopExpected = 'Cancellation grace expired; managed execution was stopped.';
                        void run.stop(run.stopExpected);
                    } }, 1500);
                }
            }
        },
        revoke(runId: string, reason: string) { const run = runs.get(runId); if (!run)
            return; run.closed = true; run.stopExpected = reason; invalidate(run, reason); if (run.workflowPoll) clearTimeout(run.workflowPoll); if (run.cancelTimer)
            clearTimeout(run.cancelTimer); },
        async stopped(runId: string, confirmed: boolean, reason: string) { const run = runs.get(runId); if (!run)
            return; run.stopOutcome = { confirmed, reason }; await run.prompt; await run.tail; await ingest(run, 1000, () => { flushInvalidations(run); const prompt = current(run); if (prompt)
            terminal(run, confirmed && prompt.cancelRequested ? 'cancelled' : prompt.progress ? 'interrupted' : 'delivery_unknown', reason); }); if (confirmed && !run.active && !run.invalidations.length)
            runs.delete(runId); },
        flushStopped() { for (const [runId, run] of runs) {
            const outcome = run.stopOutcome;
            if (!outcome)
                continue;
            flushInvalidations(run);
            const prompt = current(run);
            if (prompt)
                terminal(run, outcome.confirmed && prompt.cancelRequested ? 'cancelled' : prompt.progress ? 'interrupted' : 'delivery_unknown', outcome.reason);
            if (outcome.confirmed && !run.active)
                runs.delete(runId);
        } },
        async drain() { for (const run of runs.values())
            await run.tail; },
    };
}
