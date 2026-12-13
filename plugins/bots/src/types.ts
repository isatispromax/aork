import type { Schedule } from './schedule.js';

export interface Bot {
  id: string;
  name: string;
  avatar: string;
  purpose: string;
  memory: string;
  workspaceId: string;
  providerId: string;
  profileId: string;
  paused: boolean;
  homeSessionId: string;
  createdAt: string;
  updatedAt: string;
}
export interface Chat {
  sessionId: string;
  botId: string;
  workspaceId: string;
  name: string;
  kind: 'home' | 'chat' | 'automation' | 'group';
  createdAt: string;
}
export interface Automation {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  schedule: Schedule;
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
  enabled: boolean;
  bots: Bot[];
  chats: Chat[];
  automations: Automation[];
  groups: Group[];
  jobs: Job[];
}
