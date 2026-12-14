import { execFile, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

/** Blank user and zero port let OpenSSH choose them from its configuration. */
export interface SystemSshTarget {
  host: string;
  sshPort: number;
  user: string;
}
export interface SshConfig extends SystemSshTarget {
  system?: boolean;
  address: string;
  port: number;
  password?: string;
  identityFile?: string;
}
export interface WorkbenchVersions {
  remote: string;
  local: string;
  state: 'same' | 'available' | 'newer';
}
interface DeployOptions {
  assets: string;
  confirm(fingerprint: string): Promise<boolean>;
  confirmSystem?(target: SystemSshTarget & { hostname: string; address: string; port: number }): Promise<boolean>;
  progress(message: string): void;
  signal: AbortSignal;
  update?: {
    certificate: string;
    confirm(versions: WorkbenchVersions): Promise<boolean>;
  };
}

const exec = promisify(execFile);
const stages = new Map(Object.entries({
  check: '正在检查服务器环境…', upload: '正在上传工作台…', runtime: '正在准备 Node 运行时…',
  native: '正在编译原生依赖，可能需要几分钟…', start: '正在启动工作台…', authorize: '正在为桌面端授权…',
  inspect: '正在检查工作台版本…', stop: '正在检查运行中的任务并安全停止工作台…',
  backup: '正在备份工作台…', switch: '正在切换工作台版本…',
  verify: '正在验证新版工作台…', rollback: '更新未成功，正在恢复原版本…',
}));
const failures = new Map(Object.entries({
  platform: '需要 glibc Linux x64 或 ARM64 服务器。', root: '请使用非 root 账号。',
  address: '请选择服务器实际拥有的 IPv4 地址。', port: '工作台端口不可用，请更换端口。',
  conflict: '目标目录或端口已绑定其他安装，请核对原有地址或更换端口。',
  tools: '请检查服务器上的 Python 3、make、g++、OpenSSL、tar、gzip、flock 和 sha256sum。',
  archive: '部署包校验或解压失败，请检查网络和磁盘空间。',
  runtime: '安装 Node 失败，请检查 curl 和服务器访问 nodejs.org 的网络。',
  native: '原生依赖编译失败，请检查编译工具和磁盘空间。',
  start: '工作台未能启动，请检查服务器端口和 host.log。',
  authorize: '登录授权失败，请检查服务器上的工作台状态。', busy: '正在部署同一工作台，请稍后重试。',
  missing: '未找到原工作台，请核对 SSH 登录用户和工作台地址。',
  certificate: '工作台证书与已有记录不符，已停止操作。请核对 SSH 服务器和工作台地址。',
  stale: '远程工作台版本已变化，请重新检查更新。',
  newer: '远程工作台版本较新，无法降级。请更新桌面端。',
  active: '工作台有任务或终端正在运行。请等待任务结束、关闭终端后再检查更新。',
  unsafe: '此版本无法安全自动停止。请先在服务器上手动停止工作台，再检查更新。',
  backup: '备份失败，请检查服务器可用空间和目录权限。',
  rollback: '更新未成功，已恢复原版本。请检查服务器的 update-failed.log 后重试。',
  updated_auth: '工作台已更新，但桌面端授权失败。请在 SSH 配置中重新连接。',
  recovery: '无法确认工作台已恢复，请检查服务器上的安装目录和 host.log。',
}));

const validAlias = (value: string) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/.test(value);
const validUser = (value: string) => value !== 'root' && /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(value);
const validPort = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535;

/** Project only user-entered options. Do not retain output from ssh -G, which
 * can include key paths, proxy commands and environment variables. */
export function systemSshTarget(value: unknown): SystemSshTarget | undefined {
  if (!value || typeof value !== 'object') return;
  const { host, user, sshPort } = value as Partial<SystemSshTarget>;
  if (typeof host === 'string' && validAlias(host) && typeof user === 'string' && (!user || validUser(user)) &&
      typeof sshPort === 'number' && (sshPort === 0 || validPort(sshPort))) return { host, user, sshPort };
}

export function validateSshConfig(input: SshConfig) {
  const { host, sshPort, user, address, port, password, identityFile, system } = input;
  if (system && (password !== undefined || identityFile !== undefined))
    throw new Error('系统 SSH 免密登录不接受密码或手动选择的私钥。');
  if (system ? !validAlias(host) : host.length > 253 || !host.split('.').every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))
    throw new Error('请输入 SSH 服务器的 IPv4 地址或主机名。');
  if (!(system && sshPort === 0) && !validPort(sshPort)) throw new Error('SSH 端口范围为 1–65535。');
  if (!(system && user === '') && !validUser(user)) throw new Error('请输入非 root 的 Linux 用户名。');
  if (!(system && address === '') && (!isIPv4(address) || /^(0|127)\./.test(address) || Number(address.split('.')[0]) >= 224))
    throw new Error('请填写服务器上可直接访问的工作台 IPv4 地址。');
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === sshPort)
    throw new Error('工作台端口应为 1024–65535，且不能与 SSH 端口相同。');
  if (password !== undefined && (!password || /[\r\n\0]/.test(password) || Buffer.byteLength(password) > 1024))
    throw new Error('密码或口令无效。');
  if (identityFile !== undefined && (!isAbsolute(identityFile) || /[\0\r\n%]/.test(identityFile)))
    throw new Error('请选择本机 SSH 私钥文件。');
}

// ssh-keyscan is untrusted. Reconstruct the one record the user actually
// verifies, without copying host patterns, markers or comments into known_hosts.
export function serverKey(scan: string) {
  for (const kind of ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa']) {
    for (const line of scan.split('\n')) {
      const [, type, encoded] = line.trim().split(/\s+/);
      if (type !== kind || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue;
      const key = Buffer.from(encoded, 'base64');
      if (key.length <= 4 + kind.length || key.readUInt32BE() !== kind.length || key.toString('utf8', 4, 4 + kind.length) !== kind) continue;
      const fingerprint = createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
      return { fingerprint: 'SHA256:' + fingerprint, record: 'aork-deploy ' + kind + ' ' + key.toString('base64') + '\n' };
    }
  }
  throw new Error('未取得 SSH 主机密钥，请检查服务器地址、SSH 端口和网络。');
}

// The helper contains no secret. A private FIFO holds a single line in kernel
// memory until ssh asks, or until we close it if no password was requested.
async function askpass(directory: string, password: string) {
  const helper = join(directory, 'askpass');
  const fifo = helper + '.pipe';
  await exec('/usr/bin/mkfifo', ['-m', '600', fifo]);
  await writeFile(helper, '#!/bin/sh\nIFS= read -r answer < "$0.pipe" || exit 1\nrm -f "$0.pipe"\nprintf "%s\\n" "$answer"\n', { mode: 0o700 });
  const fd = await open(fifo, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    await fd.writeFile(password + '\n');
    return { helper, fd };
  } catch (error) {
    await fd.close();
    throw error;
  }
}

export function deploymentResult(line: string, address: string, port: number) {
  const match = /^AORK_READY ([A-Za-z0-9_-]{1,4096}) (v1\.[A-Za-z0-9_-]{1,1999}\.[A-Za-z0-9_-]{43})$/.exec(line);
  if (match) {
    try {
      const leaf = new X509Certificate(Buffer.from(match[1]!, 'base64url'));
      if (leaf.checkIP(address) && leaf.validFromDate.getTime() <= Date.now() && leaf.validToDate.getTime() > Date.now())
        return { origin: 'https://' + address + ':' + port, certificate: leaf.toString(), cookie: match[2]! };
    } catch { /* Never echo the remote reply. */ }
  }
  throw new Error('工作台返回的证书或授权无效，请核对服务器地址和时间。');
}

// The remote version becomes a shell argument on confirmation. Exclude anything
// outside the bootstrap protocol, including suffixes, whitespace and control bytes.
export function workbenchVersions(line: string): WorkbenchVersions {
  const [, remote, local, state] = /^AORK_VERSION (\S+) (\S+) (same|available|newer)$/.exec(line) ?? [];
  const tag = /^\d{1,9}\.\d{1,9}\.\d{1,9}\+[a-f0-9]{12}$/;
  if (!remote || !local || !tag.test(local) || !(remote === 'legacy' || tag.test(remote))
      || (state !== 'same' && state !== 'available' && state !== 'newer')
      || (remote === local) !== (state === 'same') || (remote === 'legacy' && state !== 'available'))
    throw new Error('工作台返回的版本信息无效，请重新检查。');
  return { remote, local, state };
}

async function runDeployment(config: SshConfig, args: string[], env: NodeJS.ProcessEnv, options: DeployOptions, directory?: string) {
  const { assets, signal, update } = options;
  // Both SSH sessions use one target, known_hosts and bootstrap (including its
  // expected archive digest). No secret or externally supplied command enters the URL.
  const script = await readFile(join(assets, 'bootstrap.sh'), 'utf8');
  const quoted = "'" + script.replaceAll("'", "'\\''") + "'";
  const base = 'sh -c ' + quoted + ' aork ' + config.address + ' ' + config.port + ' desktop';
  async function send(command: string, check: boolean) {
    signal.throwIfAborted();
    // Each OpenSSH invocation gets its own single-use password pipe, even if
    // the previous invocation authenticated without asking for the passphrase.
    const prompt = directory && config.password ? await askpass(await mkdtemp(join(directory, 'prompt-')), config.password) : undefined;
    try {
      const environment = prompt ? { ...env, SSH_ASKPASS: prompt.helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'aork' } : env;
      return await requestSsh(config, args, environment, options, command, check);
    } finally { await prompt?.fd.close(); }
  }
  let command = base;
  if (update) {
    const certificate = new X509Certificate(update.certificate);
    if (!certificate.checkIP(config.address)) throw new Error(failures.get('certificate'));
    const pin = createHash('sha256').update(certificate.raw).digest('base64url');
    const versions = workbenchVersions(await send(base + ' check ' + pin, true));
    const { remote, state } = versions;
    const confirmed = await update.confirm(versions);
    if (state !== 'available' || !confirmed) return;
    command += ' update ' + remote + ' ' + pin;
  }
  const result = deploymentResult(await send(command, false), config.address, config.port);
  if (update && result.certificate.trim() !== update.certificate.trim()) throw new Error(failures.get('certificate'));
  return result;
}

async function requestSsh(config: SshConfig, args: string[], env: NodeJS.ProcessEnv, options: DeployOptions, command: string, check: boolean) {
  const { assets, signal, progress } = options;
  const timeout = AbortSignal.timeout(check ? 60_000 : 15 * 60_000);
  const child = spawn('/usr/bin/ssh', [...args, '--', config.host, command], {
    stdio: ['pipe', 'pipe', 'pipe'], env, signal: AbortSignal.any([signal, timeout]),
  });
  const done = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code));
  });
  let lineBuffer = '', ready = '', failure = '', stderr = '';
  let received = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (stderr.length < 8192) stderr += chunk;
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    received += chunk.length;
    if (received > 65536) { failure = '工作台响应过长。'; child.kill(); return; }
    const lines = (lineBuffer + chunk).split('\n');
    lineBuffer = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith('AORK_STAGE ')) progress(stages.get(line.slice(11)) ?? '正在部署…');
      if (line.startsWith('AORK_ERROR ')) failure = failures.get(line.slice(11)) ?? '服务器未能完成部署。';
      if (line.startsWith('AORK_READY ') || line.startsWith('AORK_VERSION ')) {
        if (ready) failure = '工作台返回了重复响应。';
        ready = line;
      }
    }
  });
  const sent = check ? undefined : pipeline(createReadStream(join(assets, 'aork-ssh.tar.gz')), child.stdin).then(() => true, () => false);
  if (check) child.stdin.end();
  const code = await done;
  signal.throwIfAborted();
  if (timeout.aborted) throw new Error('SSH 操作超时，请检查服务器状态。');
  if (failure) throw new Error(failure);
  if (code !== 0 || (sent && !await sent)) {
    if (config.system) {
      if (/HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed|REVOKED HOST KEY/.test(stderr))
        throw new Error('系统 SSH 检测到主机密钥变更或撤销，已停止部署。请先向管理员核实。');
      if (/Host key verification failed|strict checking/.test(stderr))
        throw new Error('系统 SSH 未信任该主机。请先在终端连接并核对主机指纹，再重试。');
      if (/Permission denied|Authentication failed|invalid format|signing failed/.test(stderr))
        throw new Error('系统 SSH 免密登录失败，请检查用户名、密钥和 SSH Agent，或切换认证方式。');
    }
    if (/Permission denied|Authentication failed|invalid format/.test(stderr)) throw new Error('SSH 登录失败，请核对用户、认证方式和凭据。');
    if (/Host key verification failed|HOST IDENTIFICATION HAS CHANGED/.test(stderr)) throw new Error('SSH 主机密钥与已确认的指纹不符，连接已终止。');
    throw new Error('SSH 连接中断，请检查网络、登录凭据和服务器状态。');
  }
  return ready;
}

const connectionOptions = ['-T', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
  '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=15',
  '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'];

async function deployWithSystemSsh(config: SshConfig, options: DeployOptions) {
  const { signal, progress, confirmSystem } = options;
  const { host, port } = config;
  const args = [...connectionOptions, '-o', 'BatchMode=yes', '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ControlMaster=no'];
  if (config.sshPort) args.push('-p', String(config.sshPort));
  if (config.user) args.push('-l', config.user);
  // Both invocations must use the original alias. In particular a jump host,
  // keychain, IdentityAgent or HostKeyAlias may only match that alias.
  const env = { ...process.env, LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' };
  progress('正在读取系统 SSH 配置…');
  const { stdout } = await exec('/usr/bin/ssh', ['-G', ...args, '--', host], {
    env, signal, timeout: 15_000, maxBuffer: 256 * 1024,
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error('无法读取系统 SSH 配置，请检查 OpenSSH 和主机别名。');
  });
  signal.throwIfAborted();
  const hostname = /^hostname (\S+)$/m.exec(stdout)?.[1];
  const user = /^user (\S+)$/m.exec(stdout)?.[1];
  const sshPort = Number(/^port (\d+)$/m.exec(stdout)?.[1]);
  if (!hostname || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,252}$/.test(hostname) || !user || !validPort(sshPort))
    throw new Error('无法解析系统 SSH 的主机、用户名或端口。');
  const address = config.address || hostname;
  if (!isIPv4(address)) throw new Error('系统 SSH 的 HostName 不是 IPv4 地址，请填写工作台 IPv4 地址。');
  const resolved = { ...config, user, sshPort, address };
  validateSshConfig(resolved);
  if (!await confirmSystem?.({ host, hostname, user, sshPort, address, port }))
    throw new Error(options.update ? '已取消检查。' : '已取消部署。');
  signal.throwIfAborted();
  // Keep the alias for key and proxy selection, but bind both connections to
  // the approved endpoint even if SSH configuration changes during the prompt.
  if (options.update) {
    args.push('-o', 'HostName=' + hostname);
    if (!config.sshPort) args.push('-p', String(sshPort));
    if (!config.user) args.push('-l', user);
  }
  progress('正在使用系统 SSH 免密登录…');
  return runDeployment(resolved, args, env, options);
}

export async function deploySsh(input: SshConfig, options: DeployOptions) {
  const config = { ...input };
  validateSshConfig(config);
  const { signal, confirm, progress } = options;
  signal.throwIfAborted();
  if (config.system) return deployWithSystemSsh(config, options);
  const { host, sshPort, user, identityFile, password } = config;
  const scan = await exec('/usr/bin/ssh-keyscan', ['-T', '8', '-p', String(sshPort), '-t', 'ed25519,ecdsa,rsa', host],
    { timeout: 15_000, signal, maxBuffer: 64 * 1024 }).catch(() => {
    throw new Error('无法获取 SSH 主机密钥，请检查 OpenSSH、地址和端口。');
  });
  const key = serverKey(scan.stdout);
  if (!await confirm(key.fingerprint)) throw new Error(options.update ? '已取消检查。' : '已取消部署。');
  signal.throwIfAborted();
  progress('正在登录 SSH…');
  const directory = await mkdtemp(join(tmpdir(), 'aork-ssh-'));
  try {
    const knownHosts = join(directory, 'known_hosts');
    await writeFile(knownHosts, key.record, { mode: 0o600 });
    const args = ['-F', '/dev/null', ...connectionOptions, '-p', String(sshPort), '-l', user,
      '-o', 'HostKeyAlias=aork-deploy',
      '-o', 'UserKnownHostsFile="' + knownHosts + '"', '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'NumberOfPasswordPrompts=1'];
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' };
    if (identityFile) args.push('-i', identityFile, '-o', 'IdentitiesOnly=yes');
    if (!identityFile && !password && process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    args.push('-o', 'PreferredAuthentications=' + (password && !identityFile ? 'password' : 'publickey'));
    if (!password) args.push('-o', 'BatchMode=yes');
    return await runDeployment(config, args, env, options, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
