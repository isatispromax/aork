import { botPreferenceFields, type AvatarOutfit } from './bot-preferences.js';
import { cleanBotText, importPath } from './import-text.js';
import { topicFilename, topicKey, topicLimit, transferLimit, type Topic } from './import-topics.js';
import { scheduleSchema } from './schedule.js';
import type { Automation, Bot } from './types.js';

export type Ability = NonNullable<Bot['abilities']>[number];
type Recipe = Pick<Automation, 'name' | 'prompt' | 'schedule' | 'reuseSession'>;
export interface Transfer {
  name: string;
  avatar?: string;
  avatarColor?: string;
  avatarOutfit?: AvatarOutfit;
  purpose: string;
  memory: string;
  topics?: Topic[];
  abilities: Ability[];
  automations: Recipe[];
}

export function abilityError(abilities: Ability[]) {
  if (abilities.length > 8) return '每个 Bot 最多保存 8 项能力。';
  if (abilities.some(item => !item.name.trim() || !item.text.trim())) return '请补全能力名称和说明。';
  if (abilities.some(item => item.name.length > 60 || item.text.length > 4000)) return '能力名称最多 60 个字符，单项说明最多 4000 个字符。';
  if (new Set(abilities.map(item => item.name.trim().toLowerCase())).size !== abilities.length) return '能力名称不能重复。';
  if (abilities.reduce((sum, item) => sum + item.text.length, 0) > 12000) return '能力说明总长不能超过 12000 个字符。';
  return '';
}

function object(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

// Recognise native Aork schedules, Orca RRULE / cron strings and OpenClaw / Hermes jobs.
function readSchedule(job: Record<string, unknown>) {
  const native = scheduleSchema.safeParse(job.schedule);
  if (native.success) return native.data;
  const raw = object(job.schedule);
  if (raw.kind === 'at') return scheduleSchema.safeParse({ kind: 'once', at: raw.at }).data;
  const source = typeof job.schedule === 'string' ? job.schedule : raw.expr ?? raw.expression ?? raw.rrule ?? job.rrule ?? job.cron;
  if (typeof source !== 'string') return;
  const expression = source.trim().replace(/^RRULE:/i, '');
  const kind = /^FREQ=/i.test(expression) ? 'rrule' : 'cron';
  const timeZone = raw.tz ?? raw.timeZone ?? job.timeZone ?? job.timezone;
  return scheduleSchema.safeParse({ kind, expression, ...(timeZone !== undefined && { timeZone }) }).data;
}

type LocalFile = Pick<File, 'name' | 'webkitRelativePath' | 'size' | 'text'>;
export async function readImport(files: readonly LocalFile[], reply = '') {
  const draft: Transfer = { name: '', purpose: '', memory: '', abilities: [], automations: [] };
  const notices = new Set<string>();
  const entries = new Map<string, string>();
  let omitted = 0;
  let bytes = 0;
  let skipped = 0;
  const clean = (value: unknown) => {
    if (typeof value !== 'string') return '';
    const filtered = cleanBotText(value);
    omitted += filtered.omitted;
    return filtered.text;
  };
  const title = (value: unknown, limit = 60) => clean(value).replace(/[\p{Cc}]/gu, ' ').slice(0, limit).trim();
  for (const file of files) {
    const path = importPath(file);
    if (!path || file.size > (/aork-bot\.json$/i.test(path) ? transferLimit : topicLimit) ||
      bytes + file.size > transferLimit || entries.size >= 128 || entries.has(path)) {
      skipped++;
      continue;
    }
    bytes += file.size;
    const text = await file.text();
    if (text.includes('\0')) { skipped++; continue; }
    entries.set(path, text);
  }
  const bundled = new Set((entries.get('skills/.bundled_manifest') ?? '').split(/\r?\n/).map(line => line.split(':')[0]));
  const purposes: string[] = [];
  const notes: string[] = [];
  function addTopic(name: unknown, value: unknown) {
    if (!topicFilename(name) || typeof value !== 'string' || value.includes('\0') ||
      new TextEncoder().encode(value).length > topicLimit || (draft.topics?.length ?? 0) >= 128 ||
      draft.topics?.some(entry => topicKey(entry.name) === topicKey(name))) {
      skipped++;
      return;
    }
    const text = clean(value);
    if (text) (draft.topics ??= []).push({ name, text: text === value.trim() ? value : text });
  }
  function addAbility(label: unknown, value: unknown) {
    const name = title(label);
    const text = clean(value);
    if (!name || !text || bundled.has(name) || draft.abilities.some(item => item.name.toLowerCase() === name.toLowerCase())) {
      skipped++;
      return;
    }
    draft.abilities.push({ name, text });
  }
  function addRecipes(input: unknown) {
    if (!Array.isArray(input)) return;
    for (const candidate of input) {
      const job = object(candidate);
      const schedule = readSchedule(job);
      const name = title(job.name ?? job.title, 100);
      const prompt = clean(job.prompt ?? job.message ?? job.instruction ?? object(job.payload).message);
      if (job.script || job.no_agent || job.runsScript || !schedule || !name || !prompt || prompt.length > 4000) {
        notices.add('已略过脚本任务、缺少名称或提示的任务，以及无法准确转换的计划。');
        continue;
      }
      if (draft.automations.some(item => item.name.toLowerCase() === name.toLowerCase())) { skipped++; continue; }
      draft.automations.push({ name, prompt, schedule, ...(typeof job.reuseSession === 'boolean' && { reuseSession: job.reuseSession }) });
    }
  }

  for (const [path, content] of entries) {
    if (path === 'skills/.bundled_manifest') continue;
    if (/\.json$/i.test(path)) {
      let raw: unknown;
      try { raw = JSON.parse(content); }
      catch { notices.add('已略过无法解析的 JSON 文件。'); continue; }
      const root = object(raw);
      if (root.format === 'aork-bot' && root.version !== 1) throw new Error('暂不支持此版本的 Bot 导出文件。');
      if (/^(?:bot|(?:.*\.)?aork-bot)\.json$/i.test(path)) {
        draft.name ||= title(root.name);
        const avatar = root.avatar;
        if (typeof avatar === 'string' && (/^[A-Z]\d$/.test(avatar) ||
          avatar.length <= 32768 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(avatar))) draft.avatar = avatar;
        const color = botPreferenceFields.avatarColor.safeParse(root.avatarColor).data;
        const outfit = botPreferenceFields.avatarOutfit.safeParse(root.avatarOutfit).data;
        if (color) draft.avatarColor = color;
        if (outfit) draft.avatarOutfit = outfit;
        purposes.push(clean(root.purpose ?? root.soul));
        notes.push(clean(root.memory));
        if (Array.isArray(root.topics)) for (const topic of root.topics) addTopic(object(topic).name, object(topic).text);
        if (Array.isArray(root.abilities)) for (const ability of root.abilities) addAbility(object(ability).name, object(ability).text);
      }
      addRecipes(Array.isArray(raw) ? raw : root.automations ?? root.jobs ?? root.schedules);
    } else if (/^memory\/[^/]+\.md$/i.test(path)) {
      addTopic(path.slice('memory/'.length), content);
    } else if (/(?:^|\/)SKILL\.(?:md|txt)$/i.test(path)) {
      const dir = path.split('/').at(-2);
      if (dir && bundled.has(dir)) { skipped++; continue; }
      addAbility(content.match(/^name:[ \t]*(.+)$/im)?.[1] ?? dir, content);
    } else if (/^(?:soul|persona|identity|instructions|agents|claude)\./i.test(path)) {
      const body = clean(content);
      if (/^identity\./i.test(path))
        draft.name ||= title(body.match(/^[ \t*-]*name[ \t*]*:[ \t*]*(.+)$/im)?.[1]?.replace(/\*+$/, ''));
      purposes.push(body);
    } else {
      notes.push(clean(content).replace(/^§$/gm, ''));
    }
  }
  const response = clean(reply);
  if (response) notes.push('原 Bot 的说明（仅供参考）\n' + response);
  draft.purpose = [...new Set(purposes.filter(Boolean))].join('\n\n');
  draft.memory = [...new Set(notes.filter(Boolean))].join('\n\n');
  if (!(draft.name || draft.purpose || draft.memory || draft.topics?.length || draft.abilities.length || draft.automations.length))
    throw new Error('未找到可导入的资料。请选择 Bot 自己的目录、配置导出文件或粘贴原 Bot 的说明。');
  if (!draft.name) draft.name = title(files[0]?.webkitRelativePath.split('/')[0]?.replace(/[-_ ]export$/i, ''));
  if (skipped) notices.add(`已略过 ${skipped} 个不支持、重复、过大或随应用内置的文件及条目。`);
  if (omitted) notices.add(`已过滤 ${omitted} 处疑似密钥或含参数的链接。仍需人工核对。`);
  return { draft, notices: [...notices] };
}

// Updates are additive. Existing instructions, edited abilities and enabled schedules stay intact.
export function newMaterial(incoming: Transfer, local: Transfer) {
  const existing = new Set(local.memory.split('\n').map(line => line.trim()));
  const additions = incoming.memory.split('\n').filter(line => !line.trim() || !existing.has(line.trim())).join('\n').trim();
  return {
    ...incoming,
    purpose: incoming.purpose.trim() === local.purpose.trim() ? '' : incoming.purpose,
    memory: additions,
    ...(incoming.topics && { topics: incoming.topics.filter(topic => !local.topics?.some(item => topicKey(item.name) === topicKey(topic.name))) }),
    abilities: incoming.abilities.filter(item => !local.abilities.some(saved => saved.name.trim().toLowerCase() === item.name.toLowerCase())),
    automations: incoming.automations.filter(item => !local.automations.some(saved => saved.name.trim().toLowerCase() === item.name.toLowerCase())),
  };
}

// A portable definition deliberately excludes Host-specific IDs, launch settings, secrets, tools,
// group destinations, session history and job results. Memory requires an explicit opt-in.
export function exportBot(bot: Bot, automations: Automation[], includeMemory: boolean, topics: Topic[] = []) {
  let omitted = 0;
  const clean = (value: string) => {
    const filtered = cleanBotText(value);
    omitted += filtered.omitted;
    return filtered.text;
  };
  const portable = {
    format: 'aork-bot', version: 1, name: clean(bot.name), avatar: bot.avatar, purpose: clean(bot.purpose),
    ...(bot.avatarColor && { avatarColor: bot.avatarColor }),
    ...(bot.avatarOutfit && { avatarOutfit: bot.avatarOutfit }),
    ...(includeMemory && { memory: clean(bot.memory) }),
    ...(topics.length && { topics: topics.filter(item => topicFilename(item.name)).map(({ name, text }) => {
      const filtered = clean(text);
      return { name, text: filtered === text.trim() ? text : filtered };
    }) }),
    abilities: (bot.abilities ?? []).map(({ name, text }) => ({ name: clean(name), text: clean(text) })),
    automations: automations.filter(item => item.botId === bot.id).map(({ name, prompt, schedule, reuseSession }) => ({
      name: clean(name), prompt: clean(prompt), schedule, reuseSession,
    })),
  };
  return { portable, omitted };
}
