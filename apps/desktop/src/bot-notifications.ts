import { fetchHost, type HostSource } from './host-source.js';
import type { NotificationRequest } from './notification.js';

interface Policy {
  muted?: boolean;
  needsPermission?: boolean;
  taskComplete?: boolean;
  couldNotFinish?: boolean;
}

/** Never filter the event stream or unread indicators. Only the system banner is optional. */
export function allowsBotNotice(request: NotificationRequest, policy?: Policy): boolean {
  if (!policy) return true;
  if (policy.muted) return false;
  if (request.kind === 'interaction') return policy.needsPermission !== false;
  if (request.kind === 'turn' && request.key.endsWith(':completed')) return policy.taskComplete !== false;
  if (request.key.endsWith(':failed') || request.key.endsWith(':unknown')) return policy.couldNotFinish !== false;
  // Stopping a Run or cancelling an input isn't a separate Bot task outcome.
  return false;
}

export async function botNoticeAllowed(source: HostSource, graph: string, request: NotificationRequest): Promise<boolean> {
  const path = '/api/snapshots/bots.notificationPolicy?' + new URLSearchParams({ sessionId: request.sessionId });
  const response = await fetchHost(source, path, {
    headers: { Cookie: source.cookie, 'X-Aork-Graph': graph },
    signal: AbortSignal.timeout(3000),
  });
  // An older Host does not offer a notification policy.
  if (!response.ok) return true;
  const envelope = await response.json() as { snapshot?: { notifications?: Policy } };
  return allowsBotNotice(request, envelope.snapshot?.notifications);
}
