import { z } from 'zod';
import { AorkError } from '@aork/sdk';
import type { ServerPluginContext } from '@aork/sdk/server';
import { AGENT_APPS, agentAppExecutionSchema, agentAppRequestSchema } from '@aork/contracts/agent-apps';
import type { AgentApplicationsOverview, AgentAppsService } from '@aork/contracts/agent-apps';
import { ACP_RUNTIME } from '@aork/contracts/runtime';
import type { AcpRuntime } from '@aork/contracts/runtime';

const checkSchema = z.strictObject({});

function parse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new AorkError('INVALID_AGENT_APPLICATION_COMMAND', '应用操作参数无效');
  return parsed.data;
}

export function activate(context: ServerPluginContext): void {
  const service = context.service<AgentAppsService>(AGENT_APPS);
  let checkedAt: string | null = null;
  let checking: Promise<AgentApplicationsOverview> | undefined;

  context.query('agentApplications.overview', {
    access: 'authenticated',
    async execute() {
      if (checking) return checking;
      return { applications: await service.list(), checkedAt };
    },
  });
  context.command('agentApplications.check', {
    access: 'authenticated',
    execute(payload) {
      parse(checkSchema, payload);
      checking ??= (async () => {
        const applications = await service.list({ refresh: true, signal: AbortSignal.timeout(30_000) });
        checkedAt = new Date().toISOString();
        return { applications, checkedAt };
      })()
        .finally(() => { checking = undefined; });
      return checking;
    },
  });
  context.command('agentApplications.plan', {
    access: 'authenticated',
    execute(payload) {
      return service.plan(parse(agentAppRequestSchema, payload), AbortSignal.timeout(30_000));
    },
  });
  context.command('agentApplications.apply', {
    access: 'authenticated',
    execute(payload) {
      const input = parse(agentAppExecutionSchema, payload);
      const signal = AbortSignal.timeout(10 * 60_000);
      if (input.action === 'install' || !context.owner.serviceOwners[ACP_RUNTIME]) return service.execute(input, signal);
      const runtime = context.service<AcpRuntime>(ACP_RUNTIME);
      if (!runtime.withProgramMaintenance) throw new AorkError('AGENT_PROGRAM_MAINTENANCE_UNAVAILABLE', '当前 Runtime 无法确认程序是否正在使用，无法升级或卸载', 409);
      return service.execute(input, signal, (path, operation) => runtime.withProgramMaintenance!(input.id, path, operation));
    },
  });
}
