import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AorkError } from '@aork/sdk';
import type { Workspace, WorkspaceService } from '@aork/contracts/workspace';
import type { SyncTransaction } from '@aork/sdk/server';
import type { Bot } from './types.js';
import { cleanBotText } from './import-text.js';

type Skills = NonNullable<Bot['abilities']>;
const unavailable = () => new AorkError('BOT_HOME_UNAVAILABLE', 'Bot 主目录或文件不可用，请检查目录、文件类型和权限后刷新。', 409);
const conflict = () => new AorkError('BOT_HOME_CHANGED', '主目录里的文件已更新，请保留草稿，对比最新内容后再保存。', 409);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

function checkDirectory(dir: string, create = false) {
  try {
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const info = lstatSync(dir, { bigint: true });
    if (!info.isDirectory() || realpathSync(dir) !== dir) throw unavailable();
    return info;
  } catch { throw unavailable(); }
}

function checkedRoot(bot: Bot) {
  if (!bot.homeDirectory || !bot.homeIdentity) throw unavailable();
  const stat = checkDirectory(bot.homeDirectory);
  if (String(stat.dev) !== bot.homeIdentity.device || String(stat.ino) !== bot.homeIdentity.inode) throw unavailable();
  return bot.homeDirectory;
}

function read(path: string, max = 256 * 1024) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > max) throw unavailable();
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
  } catch (error) {
    if (absent(error)) return undefined;
    throw unavailable();
  } finally { if (fd !== undefined) closeSync(fd); }
}

function replace(path: string, text: string, before: string | undefined) {
  if (text === before) return;
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx', flush: true });
    if (read(path) !== before) throw conflict();
    renameSync(temp, path);
  } finally { try { unlinkSync(temp); } catch { /* already renamed */ } }
}

function skillFolder(name: string) {
  return /^[\p{L}\p{N}_-]{1,60}$/u.test(name) ? name : 'skill-' + hash(name).slice(0, 16);
}

function generated(bot: Bot) {
  const { id, name, providerId, avatar, avatarColor, avatarOutfit, skillWorkspaceIds } = bot;
  return {
    'bot.json': JSON.stringify({ id, name, agent: providerId, avatar, avatarColor, avatarOutfit, skillWorkspaceIds }, null, 2) + '\n',
    'AGENTS.md': [
      '# ' + name, '', '这是你在 Aork 的独立主目录。',
      'SOUL.md 记录你的长期职责，只有主人明确要求时才改动。',
      'MEMORY.md 每行记录一条事实。详细笔记放在 memory/<主题>.md，切勿保存凭据。',
      '在 skills/<名称>/SKILL.md 查阅自己的技能。代码工作交给目标工作区的 Worker。',
      'AGENTS.md、CLAUDE.md 和 bot.json 由 Aork 管理。', '',
    ].join('\n'),
    'CLAUDE.md': '@AGENTS.md\n',
  };
}

function syncGenerated(bot: Bot) {
  const root = checkedRoot(bot);
  for (const [file, text] of Object.entries(generated(bot))) {
    const path = join(root, file);
    const before = read(path);
    if (file === 'bot.json' && before !== undefined) {
      try { if (JSON.parse(before).id !== bot.id) throw unavailable(); }
      catch { throw unavailable(); }
    }
    replace(path, text, before);
  }
}

function ownSkills(root: string, known: Skills) {
  const dir = join(root, 'skills');
  checkDirectory(dir);
  const names = new Map(known.map(skill => [skillFolder(skill.name), skill.name]));
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
  const order = [...names.keys()];
  entries.sort((a, b) => (names.has(a.name) ? order.indexOf(a.name) : Infinity) - (names.has(b.name) ? order.indexOf(b.name) : Infinity));
  const result: Skills = [];
  let remaining = 12000;
  for (const item of entries.slice(0, 128)) {
    if (result.length >= 8) break;
    const name = names.get(item.name) ?? item.name;
    if (skillFolder(name) !== item.name) continue;
    const folder = join(dir, item.name);
    checkDirectory(folder);
    const text = read(join(folder, 'SKILL.md'));
    if (!text?.trim() || text.length > 4000 || text.length > remaining) continue;
    result.push({ name, text });
    remaining -= text.length;
  }
  return result;
}

function revision(bot: Bot) {
  return hash(JSON.stringify([bot.purpose, bot.memory, bot.abilities ?? []]));
}

/** Only an empty directory reserved by Workspace for this Bot may be seeded. */
export function initializeHome(bot: Bot, workspace: Workspace) {
  bot.workspaceId = workspace.id;
  bot.homeDirectory = workspace.directory;
  bot.homeIdentity = workspace.directoryIdentity;
  const root = checkedRoot(bot);
  if (readdirSync(root).length) throw unavailable();
  checkDirectory(join(root, 'memory'), true);
  checkDirectory(join(root, 'skills'), true);
  replace(join(root, 'SOUL.md'), bot.purpose, undefined);
  replace(join(root, 'MEMORY.md'), bot.memory, undefined);
  for (const skill of bot.abilities ?? []) {
    const folder = join(root, 'skills', skillFolder(skill.name));
    checkDirectory(folder, true);
    replace(join(folder, 'SKILL.md'), skill.text, undefined);
  }
  syncGenerated(bot);
  bot.homeRevision = revision(bot);
}

export function readHome(bot: Bot) {
  if (!bot.homeDirectory) return;
  try {
    const root = checkedRoot(bot);
    const purpose = read(join(root, 'SOUL.md'));
    const memory = read(join(root, 'MEMORY.md'));
    if (purpose === undefined || memory === undefined) throw unavailable();
    if (purpose.length > 4000 || memory.length > 8000) {
      bot.homeError = '职责最多 4000 字符，长期记忆最多 8000 字符。请在「文件」里精简或将详细内容移到 memory 专题。';
      return;
    }
    const skills = ownSkills(root, bot.abilities ?? []);
    bot.purpose = purpose;
    bot.memory = memory;
    bot.abilities = skills;
    bot.homeRevision = revision(bot);
    delete bot.homeError;
  } catch {
    bot.homeError = unavailable().message;
  }
}

/** A save of unrelated metadata must never put an earlier copy back on disk. */
export function saveHome(bot: Bot, prior: Bot | undefined) {
  if (!bot.homeDirectory || !prior?.homeDirectory) return;
  const changed = revision(bot) !== bot.homeRevision;
  if (changed) {
    const root = checkedRoot(bot);
    const disk = { ...prior };
    readHome(disk);
    if (disk.homeError || !bot.homeRevision || disk.homeRevision !== bot.homeRevision) throw conflict();
    const updates = new Map((bot.abilities ?? []).map(skill => [skillFolder(skill.name), skill]));
    if (updates.size !== (bot.abilities ?? []).length) throw conflict();
    const original = new Map((disk.abilities ?? []).map(skill => [skillFolder(skill.name), skill]));
    for (const [key, skill] of updates) {
      const folder = join(root, 'skills', key);
      checkDirectory(folder, true);
      replace(join(folder, 'SKILL.md'), skill.text, original.get(key)?.text);
    }
    for (const [key, skill] of original) if (!updates.has(key)) {
      const path = join(root, 'skills', key, 'SKILL.md');
      if (read(path) !== skill.text) throw conflict();
      // Retain the old instructions and any supporting files when a skill is removed.
      renameSync(path, path + '.removed-' + randomUUID());
    }
    replace(join(root, 'SOUL.md'), bot.purpose, disk.purpose);
    replace(join(root, 'MEMORY.md'), bot.memory, disk.memory);
    bot.homeRevision = revision(bot);
  }
  if (JSON.stringify(generated(bot)) !== JSON.stringify(generated(prior))) syncGenerated(bot);
}

export function linkedContext(bot: Bot, service: WorkspaceService, tx: SyncTransaction) {
  if (!bot.homeDirectory) return;
  const result: string[] = [];
  const target = bot.targetWorkspaceId && service.getWorkspace(bot.targetWorkspaceId, tx);
  if (target && !target.managedBy) result.push('关联工作区 ' + JSON.stringify({ name: target.name, directory: target.directory }));
  let remaining = 12000;
  for (const id of bot.skillWorkspaceIds ?? []) {
    const workspace = service.getWorkspace(id, tx);
    if (!workspace || workspace.managedBy || remaining <= 0) continue;
    const root = workspace.directory;
    for (const source of ['.agents/skills', '.claude/skills', 'skills']) {
      const dir = join(root, source);
      try {
        const info = checkDirectory(root);
        if (String(info.dev) !== workspace.directoryIdentity.device || String(info.ino) !== workspace.directoryIdentity.inode) break;
        checkDirectory(dir);
        for (const item of readdirSync(dir, { withFileTypes: true }).slice(0, 64)) {
          if (!item.isDirectory() || remaining <= 0) continue;
          checkDirectory(join(dir, item.name));
          const text = read(join(dir, item.name, 'SKILL.md'));
          if (!text) continue;
          const part = cleanBotText(text).text.slice(0, Math.min(remaining, 4000));
          remaining -= part.length;
          result.push(workspace.name + '/' + item.name + '\n' + part);
        }
      } catch { /* source unavailable or absent */ }
    }
  }
  return result.join('\n\n');
}
