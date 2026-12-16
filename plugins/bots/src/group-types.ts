import type { deviceAttachmentSchema } from '@aork/contracts/input';
import type { z } from 'zod';
import type { Bot, Post } from './types.js';
import type { RemoteMember } from './remote-types.js';

export type GroupMember = Bot | RemoteMember;

export interface GroupThread { id: string; title: string; createdAt: string; automatic?: boolean | undefined }
export type GroupAttachment = z.infer<typeof deviceAttachmentSchema>;
export interface GroupPage { posts: Post[]; before?: string }
export interface GroupDelivery {
  botId: string;
  name: string;
  host: string;
  text: string;
  historyCount: number;
}
export interface GroupPreview { deliveries: GroupDelivery[]; digest: string }

declare module './types.js' {
  interface Group {
    workspaceId?: string | undefined;
    homeDirectory?: string | undefined;
    /** A fresh identity each time a member joins, independent of display names. */
    memberKeys?: Record<string, string> | undefined;
    lastRemotePostId?: string | undefined;
    revision?: number | undefined;
    /** 'all', 'mentions', or the ID of the default responder. */
    replyMode?: string | undefined;
    peerRequests?: boolean | undefined;
    threads?: GroupThread[] | undefined;
  }
  interface Job {
    threadId?: string | undefined;
    queueAfterId?: string | undefined;
    requestedBy?: { id: string; name: string };
  }
  interface Post {
    threadId?: string | undefined;
    replyTo?: { id: string; excerpt: string } | undefined;
    attachments?: GroupAttachment[] | undefined;
    automationName?: string | undefined;
    queueFollowUps?: boolean;
  }
}

declare module './items-types.js' {
  interface BotItem {
    groupSource?: { groupId: string; threadId?: string; postId?: string };
  }
}
