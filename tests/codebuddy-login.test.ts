import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { observeCodeBuddyLogin } from '../plugins/cc-switch/src/codebuddy.js';

test('CC Switch observes only the CodeBuddy login marker in its own home', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aork-codebuddy-login-'));
  try {
    const appData = process.platform === 'darwin' ? 'Library/Application Support'
      : process.platform === 'win32' ? 'AppData/Local' : '.local/share';
    const marker = join(appData, 'CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info');
    const nativeHome = join(root, 'cc-switch');
    const login = join(nativeHome, marker);
    await mkdir(dirname(join(root, marker)), { recursive: true });
    await writeFile(join(root, marker), 'system account');
    expect(await observeCodeBuddyLogin(nativeHome)).toBe('absent');
    await mkdir(dirname(login), { recursive: true });
    await writeFile(login, 'unreadable', { mode: 0 });
    expect(await observeCodeBuddyLogin(nativeHome)).toBe('observed');
    await rm(login);
    expect(await observeCodeBuddyLogin(nativeHome)).toBe('absent');
    await mkdir(login);
    expect(await observeCodeBuddyLogin(nativeHome)).toBe('absent');
    expect(await observeCodeBuddyLogin(join(root, marker))).toBe('unknown');
  } finally { await rm(root, { recursive: true, force: true }); }
});
