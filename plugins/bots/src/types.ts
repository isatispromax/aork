import type { ToolRef } from '@aork/contracts/tools';
import type { Schedule } from './schedule.js';

export interface Bot {
  /** The Host-owned folder. workspaceId identifies its registration. */
  homeDirectory?: string | undefined;
  homeIdentity?: { device: string; inode: string } | undefined;
  inboxWorkspaceId?: string | undefined;
  homeRevision?: string | undefined;
  homeError?: string | undefined;
  targetWorkspaceId?: string | undefined;
  kickoff?: 'blank' | 'template' | 'import' | undefined;
  kickoffJobId?: string | undefined;
  id: string;
  name: string;
  avatar: string;
  purpose: string;
  memory: string;
  abilities?: { name: string; text: string }[] | undefined;
  configuration?: Record<string, string> | undefined;
  toolsEnabled?: boolean | undefined;
  appsEnabled?: boolean | undefined;
  workspaceTools?: ToolRef[] | undefined;
  workspaceId: string;
  providerId: string;
  profileId: string;
  paused: boolean;
  homeSessionId: string;
  createdAt: string;
  updatedAt: string;
}
export interface Chat {
  /** Kept on the link even after the job leaves the recent-activity window. */
  external?: boolean;
  configuration?: Record<string, string>;
  toolsEnabled?: boolean;
  appHomeId?: string;
  workspaceTools?: ToolRef[];
  sessionId: string;
  botId: string;
  workspaceId: string;
  name: string;
  kind: 'home' | 'chat' | 'automation' | 'group' | 'worker';
  createdAt: string;
}
export interface Automation {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  schedule: Schedule;
  groupId?: string | undefined;
  reuseSession?: boolean | undefined;
  enabled: boolean;
  lastError?: string | undefined;
  nextAt?: string | undefined;
}
export interface Group {
  id: string;
  name: string;
  memberIds: string[];
}
export interface Job {
  connectorId?: string;
  peer?: boolean;
  id: string;
  botId: string;
  sessionId: string;
  workspaceId: string;
  title: string;
  createdAt: string;
  automationId?: string | undefined;
  groupId?: string | undefined;
  postId?: string | undefined;
  status: 'pending' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled';
  error?: string | undefined;
}
export interface Post {
  id: string;
  groupId: string;
  text: string;
  createdAt: string;
  jobs: (Job & { reply: string; preview?: string; botName: string })[];
}
export interface BotsOverview {
  timeZone: string;
  queueFollowUps?: boolean;
  notes?: { id: string; botId: string; sessionId: string; text: string }[];
  enabled: boolean;
  bots: Bot[];
  chats: Chat[];
  automations: Automation[];
  groups: Group[];
  jobs: Job[];
}
