import { AorkError } from '@aork/sdk';
import type { BrowserEventDraft, SyncTransaction } from '@aork/sdk/server';
import { INPUT_LIMITS, type PromptContent } from '@aork/contracts/input';
import { isTurnRunning, type QueuedTurnChange, type Turn } from '@aork/contracts/session';
import type { sessionRepository } from './persistence/repository.js';

type Repository = ReturnType<typeof sessionRepository>;
export const queuedTurn = (turn: Turn) => turn.state === 'queued' || turn.state === 'accepted';
export const turnChanged = (turn: Turn): BrowserEventDraft => ({
  type: 'sessions.turnChanged', version: 1, entityId: turn.id, payload: turn,
});

export function followupTarget(turns: Turn[], id: string, runId: string): Turn {
  const turn = turns.find(isTurnRunning);
  if (!turn || turn.id !== id || turn.runId !== runId || turn.state === 'cancelling') {
    throw new AorkError('FOLLOWUP_TARGET_CHANGED', '当前轮次已变化，请确认消息后重新发送。', 409);
  }
  if (turn.pendingGuideId) throw new AorkError('STEER_BUSY', '正在等待 Agent 接收引导，请稍后再试。', 409);
  return turn;
}

export function requireEditable(turn: Turn, paused: boolean) {
  if (!queuedTurn(turn) || (turn.sendNow && !paused)) {
    throw new AorkError('TURN_ALREADY_DISPATCHED', '消息已进入发送流程。', 409);
  }
  if (turn.queueEditId) throw new AorkError('QUEUE_EDIT_LOCKED', '这条消息正在编辑。', 409);
}

/** Rotate only the affected queue positions. The receipt and the input ID stay with their message. */
export function moveQueuedTurn(repository: Repository, tx: SyncTransaction, queue: Turn[], turn: Turn,
  beforeTurnId: string | null, events: BrowserEventDraft[]) {
  const others = queue.filter(item => item.id !== turn.id);
  const target = beforeTurnId === null ? others.length : others.findIndex(item => item.id === beforeTurnId);
  if (target < 0 || others.length !== queue.length - 1) throw new AorkError('QUEUE_CHANGED', '队列已变化，请重试。', 409);
  others.splice(target, 0, turn);
  let result = turn;
  for (const [index, item] of others.entries()) {
    const slot = queue[index]!;
    if (item.id === slot.id && item.sendNow === slot.sendNow) continue;
    const updated = { ...item, queueOrder: slot.queueOrder ?? slot.acceptanceOrder };
    repository.updateTurn(tx, updated);
    events.push(turnChanged(updated));
    if (item.id === turn.id) result = updated;
  }
  return result;
}

export function editQueuedTurn(repository: Repository, tx: SyncTransaction, turn: Turn,
  change: Extract<QueuedTurnChange, { action: 'edit' | 'lock' | 'unlock' }>, events: BrowserEventDraft[]) {
  if (change.action === 'lock') {
    if (change.expectedText !== undefined && change.expectedText !== repository.message(`${turn.id}:user`, tx)?.text) {
      throw new AorkError('QUEUE_CHANGED', '这条消息已更新，请重新打开编辑。', 409);
    }
    return { ...turn, queueEditId: change.editId };
  }
  if (turn.queueEditId !== change.editId) throw new AorkError('QUEUE_EDIT_EXPIRED', '编辑已被解除，原消息可能已发送。', 409);
  if (change.action === 'edit') {
    // Replace only the text block. Attachments are snapshots and must never be reread from disk.
    const message = repository.message(`${turn.id}:user`, tx);
    const original = repository.input(turn.id, tx);
    if (!message || original?.[0]?.type !== 'text') throw new AorkError('TURN_INPUT_MISSING', '未找到原始消息。', 409);
    const content: PromptContent[] = [{ type: 'text', text: change.text }, ...original.slice(1)];
    const bytes = (turn.attachments ?? []).reduce((size, item) => size + item.size, Buffer.byteLength(change.text));
    if (bytes > INPUT_LIMITS.totalBytes || Buffer.byteLength(JSON.stringify(content)) > 512 * 1024) {
      throw new AorkError('RUN_INPUT_TOO_LARGE', '修改后的消息和附件过大。', 413);
    }
    const updated = { ...message, text: change.text };
    repository.updateInput(tx, turn.id, content);
    repository.updateMessage(tx, message.id, updated);
    events.push({ type: 'sessions.messageChanged', version: 1, entityId: turn.id, payload: updated });
  }
  const { queueEditId, ...released } = turn;
  return released;
}
