export interface RemoteMember {
  id: string;
  name: string;
  avatar: string;
  paused: boolean;
  host: string;
  targetId: string;
  binding?: string;
}

export interface RemoteAsk {
  id: string;
  botId: string;
  name: string;
  status: 'pending' | 'running' | 'failed' | 'completed';
  reply?: string;
  error?: string;
  jobId?: string;
}

declare module './types.js' {
  interface BotsOverview { remotes?: RemoteMember[] }
  interface Post { remoteAsks?: RemoteAsk[] }
}
