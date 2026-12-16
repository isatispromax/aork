import { useEffect, useReducer, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import type { Job, Post } from './types.js';
import type { GroupPage } from './group-types.js';

type Thread = { key: string; posts?: Post[]; before?: string; error: string };
export function activeJob(job: Job) {
  return job.status === 'pending' || job.status === 'starting' || job.status === 'running';
}
export function usePosts(runtime: UiRuntime, groupId: string | undefined, jobs: Job[] | undefined,
  threadId: string | undefined, query: string, before: string | undefined, lastRemotePostId?: string) {
  const search = query.trim();
  const key = JSON.stringify([groupId, threadId, search, before]);
  const [thread, setThread] = useState<Thread>();
  const [revision, refresh] = useReducer(value => value + 1, 0);
  // Share the rail's event stream. Only changes to this group's jobs invalidate its transcript.
  const activity = jobs?.filter(job => job.groupId === groupId && job.threadId === threadId).map(job => job.id + job.status).join(',');
  useEffect(() => {
    if (!groupId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    // Even if event delivery stalls, follow every outstanding recipient through completion.
    // Only the saved snapshot is retried. A failed read must never repeat bots.post.
    const read = async () => {
      try {
        const { snapshot } = await runtime.snapshot<GroupPage>('bots.posts', {
          groupId, ...(threadId && { threadId }), ...(search && { search }), ...(before && { before }),
        });
        if (!live) return;
        setThread({ key, ...snapshot, error: '' });
        if (snapshot.posts.some(post => post.jobs.some(activeJob)
          || post.remoteAsks?.some(ask => ask.status === 'pending' || ask.status === 'running'))) {
          timer = setTimeout(read, 1500);
        }
      } catch (reason) {
        if (!live) return;
        const error = reason instanceof Error ? reason.message : '群聊刷新失败';
        setThread(current => ({ ...(current?.key === key && current), key, error }));
        timer = setTimeout(read, 3000);
      }
    };
    const resume = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    if (search) timer = setTimeout(read, 180);
    else void read();
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [runtime, groupId, threadId, key, search, before, activity, revision, lastRemotePostId]);
  const current = thread?.key === key ? thread : undefined;
  return { posts: current?.posts, older: current?.before, error: current?.error ?? '', refresh };
}
