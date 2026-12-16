import { z } from 'zod';

const name = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/)
  .refine(value => !['aork', 'constructor', 'prototype'].includes(value.toLowerCase()));
const value = z.string().max(4096).refine(text => !text.includes('\0'));
const command = z.string().trim().min(1).max(2048)
  .refine(text => !/[\p{Cc}\p{Cf}]/u.test(text) &&
    /^(?:[\w.+-]+|\/(?!\/).+|[A-Za-z]:[\\/].+)$/u.test(text) && text !== '.' && text !== '..');
export const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine(key => !['__proto__', 'constructor', 'prototype'].includes(key));

const spec = z.strictObject({
  type: z.literal('stdio').optional(),
  command,
  args: z.array(value).max(64).default([]),
  env: z.record(envKey, value).default({}).refine(record => Object.keys(record).length <= 32),
});

export const localMcpInput = spec.extend({ name });
export type LocalMcpInput = z.infer<typeof localMcpInput>;
export type LocalMcpList = {
  available: boolean;
  workspace?: { id: string; name: string; variables: { id: string; name: string }[] };
  servers: { id: string; name: string; enabled: boolean; argCount: number; variables: string[]; grants: string[] }[];
};

/** A single named server or the familiar mcpServers map. Reject remote transports
 * and unknown keys instead of silently turning an HTTP entry into a command. */
export function parseLocalMcp(text: string): LocalMcpInput[] {
  try {
    const input: unknown = JSON.parse(text);
    const single = localMcpInput.safeParse(input);
    if (single.success) return [single.data];
    const { mcpServers } = z.strictObject({ mcpServers: z.record(name, spec) }).parse(input);
    const entries = Object.entries(mcpServers);
    if (entries.length > 0 && entries.length <= 8) return entries.map(([name, entry]) => ({ name, ...entry }));
  } catch { /* Parser details may quote credentials. */ }
  throw new Error('请检查 JSON、名称和本机命令。仅支持 stdio，每个 Bot 最多配置 8 个服务。');
}
