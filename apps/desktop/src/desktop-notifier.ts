import { notificationText } from './notification.js';
import type { NotificationRequest } from './notification.js';
import type { ShellLog } from './log.js';
import type { SessionAddress } from './session-lookup.js';

/** The shell's own system notifications. The window is the workbench; the notice is the shell's
 * own answer to a fact the workbench cannot show while it is in the background. The platform's
 * notice is handed in, so the shell's own rule stays free of the platform. */

/** A notice the shell asked the platform for. */
export interface SystemNotice {
  /** The user clicked the notice. */
  onClick(handler: () => void): void;
}

export interface DesktopNotifierOptions {
  /** The shell's own log: the record of a requested notice is the shell's own trace. */
  log: ShellLog;
  /** Whether the window is in front of the user right now. */
  isFocused(): boolean;
  /** The Session's own facts, as the Host's public view has them. */
  describe(sessionId: string): Promise<SessionAddress | undefined>;
  /** Whether a per-session preference allows this system banner. */
  allow?(request: NotificationRequest): Promise<boolean>;
  /** Brings the window forward and opens the Session. */
  openSession(address: SessionAddress): void;
  /** Asks the platform for a notice. */
  showNotice(title: string, body: string): SystemNotice;
}

export interface DesktopNotifier {
  /** Announces the request — unless the user is already looking at the window. */
  announce(request: NotificationRequest): void;
}

export function createDesktopNotifier(options: DesktopNotifierOptions): DesktopNotifier {
  return {
    announce(request) {
      // The window in front of the user is the notice itself: the user is already looking at it.
      if (options.isFocused()) return;
      void (async () => {
        // The Session's own name belongs to the notice; a Host that cannot answer it costs the
        // notice its name, never the notice itself.
        const allowed = options.allow?.(request).catch(() => true);
        const address = await options.describe(request.sessionId).catch(() => undefined);
        if ((allowed && !await allowed) || options.isFocused()) return;
        const text = notificationText(request, address?.name);
        options.log.write('notification.requested', {
          kind: request.kind,
          sessionId: request.sessionId,
          title: text.title,
          body: text.body,
        });
        try {
          const notice = options.showNotice(text.title, text.body);
          const destination = address ?? { sessionId: request.sessionId };
          notice.onClick(() => options.openSession(request.target ? { ...destination, target: request.target } : destination));
        } catch (error) {
          options.log.write('notification.failed', { message: error instanceof Error ? error.message : String(error) });
        }
      })();
    },
  };
}
