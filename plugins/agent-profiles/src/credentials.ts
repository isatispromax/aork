import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { AorkError } from '@aork/sdk';
import type { ScopedState } from '@aork/sdk/server';

const managedKeyId = 'credentials.masterKeyId';
const fingerprint = (key: Buffer) => createHash('sha256').update(key).digest('hex');
const unavailable = () => new AorkError('CREDENTIAL_KEY_UNAVAILABLE', '凭据主密钥不可用。请检查宿主账号的密钥目录权限，或恢复原来的 32 字节主密钥文件并重启宿主。', 503);

/** The independent key is never persisted in scoped state, domain rows, receipts or events. */
async function loadMasterKey(file: unknown, expectedId?: unknown): Promise<Buffer | undefined> {
  if (typeof file !== 'string' || !isAbsolute(file)) return undefined;
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const facts = await handle.stat();
      if (!facts.isFile() || facts.size !== 32 || (facts.mode & 0o077) !== 0 || (process.getuid && facts.uid !== process.getuid())) return undefined;
      const key = await handle.readFile();
      if (key.length === 32 && (expectedId === undefined || fingerprint(key) === expectedId)) return key;
      key.fill(0);
    } finally { await handle.close(); }
  } catch { return undefined; }
}

async function keyDirectory(create: boolean): Promise<string> {
  const directory = join(homedir(), '.aork-keys');
  if (!isAbsolute(directory) || !process.getuid) throw unavailable();
  if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const facts = await lstat(directory);
  if (!facts.isDirectory() || (facts.mode & 0o077) !== 0 || facts.uid !== process.getuid()) throw unavailable();
  return directory;
}

async function loadManagedKey(id: unknown): Promise<Buffer | undefined> {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return;
  const directory = await keyDirectory(false).catch(() => undefined);
  if (!directory) return;
  return loadMasterKey(join(directory, id + '.key'), id);
}

async function createManagedKey(state: ScopedState): Promise<Buffer> {
  const bytes = randomBytes(32);
  try {
    const id = fingerprint(bytes);
    const file = join(await keyDirectory(true), id + '.key');
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    // Verify that the next Host can reopen the key before accepting a secret.
    const saved = await loadManagedKey(id);
    if (!saved) throw unavailable();
    saved.fill(0);
    state.set(managedKeyId, id);
    return bytes;
  } catch {
    bytes.fill(0);
    throw unavailable();
  }
}

/** Provision only an empty store. An explicit configuration or an existing
 * credential always needs its original key, even if the file disappears. */
export async function credentialCipher(file: unknown, state: ScopedState, hasCredentials: () => boolean) {
  const id = state.get(managedKeyId);
  const canCreate = file === undefined && id === undefined && !hasCredentials();
  // An explicit path may relocate a managed key, but must never split the store across two keys.
  let key = file === undefined ? await loadManagedKey(id) : await loadMasterKey(file, id);
  let initializing: Promise<Buffer> | undefined;
  return {
    available: Boolean(key) || canCreate,
    dispose() { key?.fill(0); },
    async encrypt(secret: string, reference: string, providerId: string): Promise<string> {
      if (!key && canCreate) {
        // Concurrent first saves must encrypt with the same persisted key.
        initializing ??= createManagedKey(state);
        try { key = await initializing; } finally { initializing = undefined; }
      }
      if (!key) throw unavailable();
      const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(JSON.stringify({ version: 1, reference, providerId })));
      const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
      return JSON.stringify({ version: 1, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') });
    },
    decrypt(encrypted: string, reference: string, providerId: string): string {
      if (!key) throw unavailable();
      try {
        const value = JSON.parse(encrypted) as { version: number; nonce: string; tag: string; ciphertext: string };
        if (value.version !== 1) throw new Error('Unsupported envelope');
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.nonce, 'base64'));
        decipher.setAAD(Buffer.from(JSON.stringify({ version: 1, reference, providerId })));
        decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(value.ciphertext, 'base64')), decipher.final()]).toString('utf8');
      } catch { throw new AorkError('CREDENTIAL_UNREADABLE', 'The credential cannot be decrypted with the configured master key', 503); }
    },
  };
}
