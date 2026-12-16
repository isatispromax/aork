export interface WorkerInfo {
  id: string;
  sourceSessionId: string;
  sourceTurnId?: string;
  branch: string;
  base: string;
  providerId: string;
  /** Only worktrees created by the managed Home flow carry this provenance. */
  managed?: { targetId: string; homeSessionId: string; baseBranch: string };
  /** A user explicitly allowed this Worker to operate on an existing Workspace. */
  takeover?: true;
  /** Direct activity outside a Bot dispatch permanently excludes automatic cleanup. */
  userActivity?: true;
  released?: true;
}

export interface WorkerProposal {
  turnId: string;
  task: string;
  action?: 'dispatch' | 'takeover' | 'followUp' | undefined;
  workerId?: string | undefined;
  error?: string;
}

export interface CleanupPreview {
  sessionId: string;
  branch: string;
  reason: string;
  eligible: boolean;
}

export interface CleanupRecord {
  sessionId: string;
  branch: string;
  directory: string;
  at: string;
  state: 'released' | 'removed' | 'failed';
  reason: string;
}

declare module './types.js' {
  interface Bot {
    workerCleanup?: boolean | undefined;
    workerDelegation?: boolean | undefined;
  }
  interface BotsOverview {
    workerHistory?: Record<string, CleanupRecord[]>;
  }
  interface Chat {
    worker?: WorkerInfo;
  }
  interface Job {
    workerId?: string;
    workerSummary?: string;
    workerSettledAt?: string;
    workerRequestId?: string;
    workerReportFor?: string;
    workerAutomatic?: true;
  }
}
