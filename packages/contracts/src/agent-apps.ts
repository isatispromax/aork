import { z } from 'zod';

export const AGENT_APPS = 'aork.agent.apps@1';
export const agentAppActionSchema = z.enum(['install', 'upgrade', 'uninstall']);
export const agentAppRequestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/),
  action: agentAppActionSchema,
  installationId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
export const agentAppExecutionSchema = agentAppRequestSchema.extend({
  targetVersion: z.string().max(100).optional(),
}).strict();

export type AgentAppAction = z.infer<typeof agentAppActionSchema>;
export type AgentAppRequest = z.infer<typeof agentAppRequestSchema>;
export type AgentAppExecution = z.infer<typeof agentAppExecutionSchema>;

export interface AgentAppInstallation {
  id: string;
  source: 'managed' | 'npm' | 'configured' | 'external';
  path: string;
  version?: string;
  probeFailed?: true;
  active: boolean;
  canUpgrade: boolean;
  canUninstall: boolean;
  manualCommands?: Partial<Record<'upgrade' | 'uninstall', string>>;
}

export interface AgentApplication {
  id: string;
  label: string;
  description: string;
  program: string;
  packageName?: string;
  installedVersion?: string;
  probeFailed?: true;
  latestVersion?: string;
  latestError?: string;
  installations: AgentAppInstallation[];
  manualCommands: Partial<Record<AgentAppAction, string>>;
  canInstall: boolean;
  canUpgrade: boolean;
  canUninstall: boolean;
}

export interface AgentApplicationsOverview {
  applications: AgentApplication[];
  checkedAt: string | null;
}

export interface AgentAppPlan extends AgentAppRequest {
  label: string;
  packageName?: string;
  path?: string;
  currentVersion?: string;
  targetVersion?: string;
  command?: string;
}

export type AgentAppProgramGuard = <T>(programPath: string, operation: () => Promise<T>) => Promise<T>;

/** Work runs on the execution host. The request names only server-discovered applications and installations. */
export interface AgentAppsService {
  list(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<AgentApplication[]>;
  plan(input: AgentAppRequest, signal?: AbortSignal): Promise<AgentAppPlan>;
  execute(input: AgentAppExecution, signal?: AbortSignal, withProgramMaintenance?: AgentAppProgramGuard): Promise<AgentApplication>;
}
