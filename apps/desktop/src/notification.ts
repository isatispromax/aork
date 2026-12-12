/** The shell's reading of the Host's public events. The shell decides what the user is told;
 * it reads no business state beyond the fields a notice is made of, and it never writes
 * anything back. */

/** The parts of a durable event the shell reads. The Host sends the whole event; the shell only
 * needs its type, the entity it belongs to and the payload's own state. */
export interface DurableEventLike {
  readonly type: string;
  readonly entityId: string;
  readonly payload: unknown;
}

/** What kind of fact the shell announces. */
export type NotificationKind = 'interaction' | 'turn' | 'run';

export interface NotificationTarget {
  readonly key: 'interaction' | 'input' | 'reply';
  readonly id: string;
}

/** One thing the user has to know about. */
export interface NotificationRequest {
  readonly kind: NotificationKind;
  /** The Session the user has to go back to. */
  readonly sessionId: string;
  /** The headline: what has to be looked at. */
  readonly title: string;
  /** What the fact says, under the headline. */
  readonly detail: string;
  /** The identity of this fact: the same one is never announced twice. */
  readonly key: string;
  /** The exact request or readable reply within the Session. */
  readonly target?: NotificationTarget;
}

/** The Turn states that end a Turn. A Turn that is still going is not news. */
const TURN_ENDED = new Set(['completed', 'failed', 'cancelled']);

/** The Run states the shell announces. There is no failed Run: a Run that cannot be verified
 * becomes `unknown`, and that is what the user has to know about. */
const RUN_ENDED = new Set(['stopped', 'unknown']);

/** What each ended Turn says, in the shell's own words. */
const TURN_DETAIL: Record<string, string> = {
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

/** The notice the Host's public events make: a pending Interaction, a Turn that ended, a Run
 * that stopped or became unknown. Everything else the Host publishes is the workbench's own
 * business and never reaches the notification. */
export function notificationFor(event: DurableEventLike): NotificationRequest | undefined {
  const payload = readPayload(event.payload);
  if (!payload) return undefined;
  const sessionId = readString(payload, 'sessionId');
  if (!sessionId) return undefined;
  if (event.type === 'sessions.replyCompleted') {
    const turnId = readString(payload, 'turnId');
    const activityId = readString(payload, 'activityId');
    if (!turnId || !activityId) return undefined;
    return turnNotice(sessionId, turnId, 'completed', { key: 'reply', id: activityId });
  }
  const state = readString(payload, 'state');
  if (!state) return undefined;
  if (event.type === 'interactions.changed' || event.type === 'interactions.inputChanged') {
    if (state !== 'pending') return undefined;
    return {
      kind: 'interaction',
      sessionId,
      title: '待处理交互',
      detail: readString(payload, 'title') || '等待你的回应',
      key: `${event.type}:${event.entityId}:${state}`,
      target: { key: event.type === 'interactions.inputChanged' ? 'input' : 'interaction', id: event.entityId },
    };
  }
  if (event.type === 'sessions.turnChanged') {
    if (!TURN_ENDED.has(state)) return undefined;
    return turnNotice(sessionId, event.entityId, state);
  }
  if (event.type === 'sessions.runChanged') {
    if (!RUN_ENDED.has(state)) return undefined;
    return {
      kind: 'run',
      sessionId,
      title: state === 'stopped' ? '运行实例已结束' : '运行实例状态未知',
      detail: '',
      key: `run:${event.entityId}:${state}`,
    };
  }
  return undefined;
}

function turnNotice(sessionId: string, turnId: string, state: string, target?: NotificationTarget): NotificationRequest {
  return {
    kind: 'turn',
    sessionId,
    title: '执行轮次结束',
    detail: TURN_DETAIL[state] ?? state,
    key: `turn:${turnId}:${state}`,
    ...(target ? { target } : {}),
  };
}

/** The text the system shows: the headline, and the Session the fact belongs to under it. */
export function notificationText(request: NotificationRequest, sessionName?: string): { title: string; body: string } {
  const parts = sessionName ? [`「${sessionName}」`, request.detail] : [request.detail];
  return { title: request.title, body: parts.filter(part => part.length > 0).join('：') };
}

/** The shell's own memory of what it already announced: one fact is announced once, however
 * often the Host publishes it. */
export interface NotificationDecider {
  /** What this event would announce; nothing when it announces nothing new. */
  consider(event: DurableEventLike): NotificationRequest | undefined;
}

export function createNotificationDecider(options: { limit?: number } = {}): NotificationDecider {
  const limit = options.limit ?? 512;
  const announced = new Set<string>();
  return {
    consider(event) {
      const request = notificationFor(event);
      if (!request) return undefined;
      if (announced.has(request.key)) return undefined;
      announced.add(request.key);
      // The memory is bounded: a long-lived shell keeps the recent facts, not all of them.
      if (announced.size > limit) announced.delete(announced.values().next().value!);
      return request;
    },
  };
}

function readPayload(payload: unknown): Record<string, unknown> | undefined {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : undefined;
}

function readString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : '';
}
