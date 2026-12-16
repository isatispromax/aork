import { z } from 'zod';
import { cleanBotText, importPath } from './import-text.js';

export const topicLimit = 256 * 1024;
export const transferLimit = 2 * 1024 * 1024;
const encoded = (text: string) => new TextEncoder().encode(text).byteLength;
export const topicKey = (name: string) => name.normalize('NFKC').toLowerCase();
export function topicFilename(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 200 || encoded(value) > 250) return false;
  const name = topicKey(value);
  return /^[^. /\\:][^/\\:]*\.md$/u.test(name) && !/[\p{Cc}\p{Cf}]/u.test(name)
    && !!importPath({ name, webkitRelativePath: 'bot/memory/' + name });
}

export const topicSchema = z.strictObject({
  name: z.string().refine(topicFilename),
  text: z.string().max(topicLimit).refine(text => {
    const clean = cleanBotText(text);
    return !clean.omitted && clean.text === text.trim() && encoded(text) <= topicLimit;
  }),
});
export type Topic = z.infer<typeof topicSchema>;
export const topicImportSchema = z.array(topicSchema).min(1).max(128).refine(topics =>
  new Set(topics.map(topic => topicKey(topic.name))).size === topics.length &&
  topics.reduce((sum, topic) => sum + encoded(topic.text), 0) <= transferLimit);
