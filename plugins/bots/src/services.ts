import type { ServerPluginContext, SyncTransaction } from '@aork/sdk/server';
import type { SessionAutomation, SessionsService } from '@aork/contracts/session';
import { WORKSPACE_SERVICE, type WorkspaceService } from '@aork/contracts/workspace';
import { z } from 'zod';
import { changed, events, type createJobs } from './jobs.js';
import type { Roster, Store } from './persistence/repository.js';

export type Change = { roster: Roster; principal: string; tx: SyncTransaction };
export type BotServices = ReturnType<typeof botServices>;

/** Every Bot command updates the principal's state and publishes its invalidation in one transaction. */
export function botServices(context: ServerPluginContext, sessions: SessionsService, api: SessionAutomation,
  store: Store, jobs: ReturnType<typeof createJobs>) {
  function register<P, R, F = undefined>(
    name: string, payload: z.ZodType<P>, result: z.ZodType<R>,
    apply: (input: P, change: Change, prepared: F) => R,
    prepare?: (input: P, principal: string) => Promise<F>,
  ) {
    context.durableCommand<P, F, R>('bots.' + name, {
      version: 1, payload, result, events,
      admit(input, request, commit) {
        if (name !== 'update' || !input || typeof input !== 'object' || !('topicImport' in input)
          || !input.topicImport || !('id' in input)) return commit();
        const bot = store.load(request.identity!).bots.find(item => item.id === input.id);
        // A new or migrated Home has not been registered yet and cannot have a Run.
        if (!bot?.homeDirectory) return commit();
        return context.service<WorkspaceService>(WORKSPACE_SERVICE).withWritePermission(bot.workspaceId, commit);
      },
      ...(prepare ? { prepare: (input: P, request: { identity?: string }) => prepare(input, request.identity!) } : {}),
      execute(input, prepared, tx, request) {
        const principal = request.identity!;
        const roster = store.load(principal, tx);
        const value = apply(input, { roster, principal, tx }, prepared);
        store.save(tx, principal, roster);
        return { result: value, events: changed('roster') };
      },
    });
  }
  function change<P>(name: string, payload: z.ZodType<P>, apply: (input: P, change: Change) => void) {
    register(name, payload, z.null(), (input, change) => { apply(input, change); return null; });
  }
  return { context, sessions, api, jobs, store, change, register };
}
