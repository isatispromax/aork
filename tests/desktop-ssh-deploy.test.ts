import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { execFileSync, type SpawnOptions } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploySsh, serverKey, validateSshConfig, workbenchVersions } from '../apps/desktop/src/ssh-deploy.js';

const tools = vi.hoisted(() => ({ banner: '', ssh: vi.fn(), resolve: vi.fn() }));
vi.mock('node:child_process', async importOriginal => {
  const child = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...child,
    execFile: Object.assign(() => {}, {
      [promisify.custom]: (file: string, args: string[]) => file === '/usr/bin/ssh-keyscan'
        ? Promise.resolve({ stdout: tools.banner })
        : file === '/usr/bin/ssh' ? tools.resolve(args) : promisify(child.execFile)(file, args),
    }),
    spawn: tools.ssh,
  };
});

const config = { host: 'aork.test', user: 'deploy', sshPort: 2202, address: '192.168.10.8', port: 6688 };
const key = Buffer.concat([Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0 '), Buffer.alloc(32, 4)]);
const banner = '* ssh-ed25519 ' + key.toString('base64') + ' comment';
const assets = join(process.cwd(), 'dist/deploy');
const controller = new AbortController();
const options = { assets, signal: controller.signal, progress: vi.fn(), confirm: vi.fn(async () => true) };
afterEach(() => vi.clearAllMocks());

test('SSH validates both endpoints before scanning and cannot insert SSH options or shell fragments', () => {
  expect(() => validateSshConfig(config)).not.toThrow();
  for (const bad of [{ host: '-v' }, { host: 'a;b' }, { user: 'root' }, { user: 'a\nb' },
    { address: '127.0.0.1' }, { address: '192.168.0.8; ls' }, { address: '0.0.0.0' },
    { port: 1023 }, { port: 65536 }, { port: 2202 }, { sshPort: NaN }, { identityFile: 'relative' },
    { password: 'a\nb' }]) expect(() => validateSshConfig({ ...config, ...bad })).toThrow();
});

test('rejecting the scanned fingerprint never starts SSH or sends the password', async () => {
  tools.banner = banner;
  const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  expect(serverKey(banner)).toEqual({ fingerprint, record: 'aork-deploy ssh-ed25519 ' + key.toString('base64') + '\n' });
  expect(() => serverKey('a ssh-rsa ' + key.toString('base64'))).toThrow();
  options.confirm.mockResolvedValueOnce(false);
  await expect(deploySsh({ ...config, password: 'unused' }, options)).rejects.toThrow('已取消');
  expect(options.confirm).toHaveBeenCalledWith(fingerprint);
  expect(tools.ssh).not.toHaveBeenCalled();
});

test('OpenSSH receives only a pinned key, a one-shot password pipe and the packaged archive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aork-ssh-test-'));
  const password = ' /test $ " password\\ with spaces ';
  const cookie = 'v1.YQ.' + 'x'.repeat(43);
  const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  try {
    const cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-subj','/CN=test','-addext','subjectAltName=IP:' + config.address,'-keyout',join(dir,'key.pem'),'-out',cert],
      { stdio: 'ignore' });
    const leaf = new X509Certificate(readFileSync(cert));
    // Keep the command and its bytes together while other suites rebuild dist.
    const archive = readFileSync(join(assets, 'aork-ssh.tar.gz'));
    const hash = createHash('sha256').update(archive).digest('hex');
    writeFileSync(join(dir, 'aork-ssh.tar.gz'), archive);
    writeFileSync(join(dir, 'bootstrap.sh'), readFileSync('deploy/ssh/bootstrap.sh', 'utf8').replace('AORK_BUNDLE_HASH', hash));
    tools.banner = banner;
    let helper = '';
    tools.ssh.mockImplementationOnce((file: string, args: string[], opts: SpawnOptions) => {
      expect(file).toBe('/usr/bin/ssh');
      expect(JSON.stringify([args, opts.env])).not.toContain(password);
      const effective = execFileSync(file, ['-G', ...args], { encoding: 'utf8', env: opts.env! });
      expect(effective).toContain('hostkeyalias aork-deploy');
      expect(effective).toMatch(/stricthostkeychecking (true|yes)/);
      expect(effective).toContain('preferredauthentications password');
      const known = args.find(arg => arg.startsWith('UserKnownHostsFile='))!.split('"')[1]!;
      expect(readFileSync(known, 'utf8')).toBe(serverKey(banner).record);
      helper = opts.env!.SSH_ASKPASS!;
      expect(readFileSync(helper, 'utf8')).not.toContain(password);
      expect(statSync(helper + '.pipe').isFIFO()).toBe(true);
      expect(execFileSync(helper, [], { encoding: 'utf8', timeout: 5000 })).toBe(password + '\n');
      expect(existsSync(helper + '.pipe')).toBe(false);
      expect(args.at(-1)).toContain(hash);
      expect(args.at(-1)).toMatch(/ aork 192\.168\.10\.8 6688 desktop$/);
      return spawn(process.execPath, ['-e', [
        "const h = require('node:crypto').createHash('sha256');",
        "process.stdin.on('data', bytes => h.update(bytes)).on('end', () => {",
        "if(h.digest('hex')!==process.argv[1]) process.exit(1);",
        "console.log('AORK_STAGE check');console.log('AORK_READY',process.argv[2],process.argv[3]);});",
      ].join('\n'), hash, leaf.raw.toString('base64url'), cookie], opts);
    });
    const result = await deploySsh({ ...config, password }, { ...options, assets: dir });
    expect(existsSync(helper)).toBe(false);
    expect(result).toEqual({ certificate: leaf.toString(), cookie, origin: 'https://192.168.10.8:6688' });
    expect(options.progress).toHaveBeenCalledWith('正在检查服务器环境…');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('server output and credentials are never echoed when the upload fails', async () => {
  const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  tools.banner = banner;
  tools.ssh.mockImplementationOnce(() => spawn(process.execPath, ['-e',
    "console.error('sensitive value');console.log('AORK_ERROR port');process.exitCode=1;"]));
  await expect(deploySsh(config, options)).rejects.toThrow(/^工作台端口不可用，请更换端口。$/);
});

const system = { system: true, host: 'dev_box', user: '', sshPort: 0, address: '', port: 6688 };
const resolved = 'hostname 192.168.10.8\nuser deploy\nport 2202\n';
test('system SSH uses the alias and the desktop agent without overriding known_hosts or prompting for a password', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aork-system-ssh-'));
  const file = join(dir, 'config');
  const confirmSystem = vi.fn(async () => true);
  const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  try {
    vi.stubEnv('SSH_AUTH_SOCK', join(dir, 'agent.sock'));
    writeFileSync(file, [
      'Host dev_box', '  User deploy', '  HostName 192.168.10.8', '  Port 2202',
      '  IdentityFile ~/.ssh/custom_key', '  ProxyJump relay', '  StrictHostKeyChecking no',
    ].join('\n'));
    // Use OpenSSH's real configuration parser, isolated from the developer's SSH files.
    const effective = (args: string[]) => execFileSync('/usr/bin/ssh', ['-F', file, ...args], { encoding: 'utf8' });
    tools.resolve.mockImplementation(async (args: string[]) => ({ stdout: effective(args) }));
    tools.ssh.mockImplementationOnce((name: string, args: string[], opts: SpawnOptions) => {
      expect(name).toBe('/usr/bin/ssh');
      expect(args.slice(-3, -1)).toEqual(['--', 'dev_box']);
      expect(args.at(-1)).toMatch(/ aork 192\.168\.10\.8 6688 desktop$/);
      expect(args).not.toContain('-F');
      expect(args.join(' ')).not.toMatch(/KnownHostsFile|HostKeyAlias|IdentitiesOnly/);
      expect(opts.env?.SSH_AUTH_SOCK).toBe(join(dir, 'agent.sock'));
      expect(opts.env?.SSH_ASKPASS_REQUIRE).toBe('never');
      const settings = effective(['-G', ...args]);
      expect(settings).toMatch(/batchmode (yes|true)/);
      expect(settings).toMatch(/stricthostkeychecking (yes|true)/);
      expect(settings).toMatch(/clearallforwardings (yes|true)/);
      expect(settings).toMatch(/forwardagent (no|false)/);
      expect(settings).toContain('identityfile ~/.ssh/custom_key');
      expect(settings).toContain('proxyjump relay');
      return spawn(process.execPath, ['-e', 'console.error("sensitive Host key verification failed.");process.exit(1)'], opts);
    });
    await expect(deploySsh(system, { ...options, confirmSystem })).rejects.toThrow(/^系统 SSH 未信任该主机。请先在终端连接并核对主机指纹，再重试。$/);
    expect(confirmSystem).toHaveBeenCalledWith({ ...config, host: 'dev_box', hostname: config.address });
    expect(options.confirm).not.toHaveBeenCalled();
    confirmSystem.mockResolvedValueOnce(false);
    await expect(deploySsh({ ...system, sshPort: 2203, user: 'alice' }, { ...options, confirmSystem })).rejects.toThrow('已取消');
    expect(confirmSystem).toHaveBeenLastCalledWith({ ...config, host: 'dev_box', user: 'alice', sshPort: 2203, hostname: config.address });
    expect(tools.ssh).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    tools.resolve.mockReset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('system SSH rejects unsafe targets and incomplete configuration before login', async () => {
  for (const bad of [{ host: '-v' }, { host: 'srv;pwd' }, { host: 'a b' }, { password: 'no' }, { identityFile: '/no' }])
    await expect(deploySsh({ ...system, ...bad }, options)).rejects.toThrow();
  expect(tools.resolve).not.toHaveBeenCalled();
  for (const [from, to, error] of [['deploy', 'root', 'root'], ['2202', '6688', '端口'], ['192.168.10.8', 'dev.test', 'IPv4']] as const) {
    tools.resolve.mockResolvedValueOnce({ stdout: resolved.replace(from, to) });
    await expect(deploySsh(system, options)).rejects.toThrow(error);
  }
  tools.resolve.mockResolvedValueOnce({ stdout: resolved });
  await expect(deploySsh(system, options)).rejects.toThrow('已取消');
  expect(tools.ssh).not.toHaveBeenCalled();
});

describe('SSH workbench updates', () => {
  const local = '0.1.0+123456789abc';
  const remote = '0.1.0+abcdef987654';
  const cookie = 'v1.YQ.' + 'x'.repeat(43);
  const bytes = 'verified-archive';
  let directory: string, certificate: string, ready: string, pin: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'aork SSH update-'));
    const cert = join(directory, 'leaf.pem');
    execFileSync('openssl', ['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-subj','/CN=test','-addext','subjectAltName=IP:' + config.address,'-keyout',join(directory,'key.pem'),'-out',cert],
      { stdio: 'ignore' });
    const leaf = new X509Certificate(readFileSync(cert));
    certificate = leaf.toString();
    pin = createHash('sha256').update(leaf.raw).digest('base64url');
    ready = 'AORK_READY ' + leaf.raw.toString('base64url') + ' ' + cookie;
    writeFileSync(join(directory, 'bootstrap.sh'), 'echo bootstrap');
    writeFileSync(join(directory, 'aork-ssh.tar.gz'), bytes);
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  async function reply(line: string, step = 'check', inspect?: (args: string[], opts: SpawnOptions) => void) {
    const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    tools.banner = banner;
    tools.ssh.mockImplementationOnce((file: string, args: string[], opts: SpawnOptions) => {
      expect(file).toBe('/usr/bin/ssh');
      expect(args.at(-1)).toBe("sh -c 'echo bootstrap' aork 192.168.10.8 6688 desktop " + step + ' ' + pin);
      inspect?.(args, opts);
      // A real subprocess checks that the first connection sends no payload
      // and the update sends exactly the bundled archive.
      return spawn(process.execPath, ['-e', [
        "let body = ''; process.stdin.on('data', chunk => body += chunk).on('end', () => {",
        "if(body !== process.argv[1]) process.exit(2);",
        "console.log('AORK_STAGE inspect'); console.log(process.argv[2]); });",
      ].join('\n'), step === 'check' ? '' : bytes, line], opts);
    });
  }

  test.each([
    [local, 'same', true], ['0.2.0+111111111111', 'newer', true], ['legacy', 'available', false],
  ] as const)('does not upload a bundle after %s / %s without an approved upgrade', async (installed, state, approved) => {
    await reply('AORK_VERSION ' + installed + ' ' + local + ' ' + state);
    const confirm = vi.fn(async () => approved);
    const result = await deploySsh(config, { ...options, assets: directory, update: { certificate, confirm } });
    expect(result).toBeUndefined();
    expect(confirm).toHaveBeenCalledWith({ remote: installed, local, state });
    expect(tools.ssh).toHaveBeenCalledTimes(1);
  });

  test('a confirmed update uses the checked version, original SSH alias and pinned TLS leaf', async () => {
    tools.resolve.mockResolvedValueOnce({ stdout: resolved });
    const confirmSystem = vi.fn(async () => true);
    const confirm = vi.fn(async () => true);
    const checkAlias = (args: string[]) => {
      expect(args.slice(-3, -1)).toEqual(['--', 'dev_box']);
      expect(args).toContain('HostName=' + config.address);
      expect(args[args.indexOf('-p') + 1]).toBe('2202');
      expect(args[args.indexOf('-l') + 1]).toBe('deploy');
    };
    await reply('AORK_VERSION ' + remote + ' ' + local + ' available', 'check', checkAlias);
    await reply('AORK_STAGE verify\n' + ready, 'update ' + remote, args => {
      expect(confirm).toHaveBeenCalledOnce();
      checkAlias(args);
    });
    const result = await deploySsh(system, { ...options, assets: directory, confirmSystem, update: { certificate, confirm } });
    expect(result).toEqual({ origin: 'https://192.168.10.8:6688', cookie, certificate });
    expect(confirmSystem).toHaveBeenCalledOnce();
    expect(tools.resolve).toHaveBeenCalledOnce();
    expect(options.progress).toHaveBeenCalledWith('正在验证新版工作台…');
  });

  test('password checks and updates use distinct one-shot pipes and keep the same verified key', async () => {
    const password = 'unique-test-passphrase';
    const helpers: string[] = [];
    const knownHosts: string[] = [];
    const target = { ...config, password };
    const inspect = (args: string[], opts: SpawnOptions) => {
      expect(JSON.stringify([args, opts.env])).not.toContain(password);
      expect(args.slice(-3, -1)).toEqual(['--', config.host]);
      const file = args.find(arg => arg.startsWith('UserKnownHostsFile='))!.split('"')[1]!;
      expect(readFileSync(file, 'utf8')).toBe(serverKey(banner).record);
      knownHosts.push(file);
      const helper = opts.env!.SSH_ASKPASS!;
      helpers.push(helper);
      expect(execFileSync(helper, [], { encoding: 'utf8', timeout: 5000 })).toBe(password + '\n');
    };
    await reply('AORK_VERSION legacy ' + local + ' available', 'check', inspect);
    await reply(ready, 'update legacy', inspect);
    const result = await deploySsh(target, {
      ...options, assets: directory, update: { certificate, confirm: async () => {
        target.host = 'other.example';
        return true;
      } },
    });
    expect(result?.cookie).toBe(cookie);
    expect(new Set(knownHosts).size).toBe(1);
    expect(new Set(helpers).size).toBe(2);
    expect(helpers.some(helper => existsSync(helper))).toBe(false);
    expect(options.confirm).toHaveBeenCalledOnce();
  });

  test('an updated Host cannot swap its TLS leaf even for a valid certificate for the same address', async () => {
    const replacement = execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-subj', '/CN=other', '-addext', 'subjectAltName=IP:' + config.address,
      '-keyout', join(directory, 'other.pem')], { stdio: ['ignore', 'pipe', 'ignore'] });
    await reply('AORK_VERSION ' + remote + ' ' + local + ' available');
    await reply('AORK_READY ' + new X509Certificate(replacement).raw.toString('base64url') + ' ' + cookie, 'update ' + remote);
    await expect(deploySsh(config, { ...options, assets: directory, update: { certificate, confirm: async () => true } }))
      .rejects.toThrow('证书');
  });

  test('never interpolates malformed, untrusted or contradictory versions into a second SSH command', () => {
    for (const fields of ['legacy;echo ' + local + ' available', local + ' ' + local + ' available',
      remote + ' ' + local + ' same', 'legacy ' + local + ' newer', 'legacy $HOST available',
      remote + ' ' + local + ' available extra', '$(pwd) ' + local + ' available'])
      expect(() => workbenchVersions('AORK_VERSION ' + fields)).toThrow('版本信息无效');
  });

  test.each([
    ['active', '任务或终端'], ['unsafe', '手动停止'], ['rollback', '已恢复原版本'],
    ['recovery', '无法确认'], ['stale', '重新检查更新'], ['certificate', '证书'],
  ])('reports %s without exposing remote text or accepting a stray grant', async (code, message) => {
    await reply('AORK_VERSION ' + remote + ' ' + local + ' available');
    await reply('AORK_ERROR ' + code + '\n' + ready, 'update ' + remote);
    await expect(deploySsh(config, { ...options, assets: directory, update: { certificate, confirm: async () => true } }))
      .rejects.toThrow(message);
  });
});
