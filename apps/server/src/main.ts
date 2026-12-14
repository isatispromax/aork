import { queuePluginEnable } from './initial-enable.js';
import { diagnostic } from './diagnostics.js';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { enablePluginWithInitialSchema, maintainAccess, maintainProfile, startHost } from './host.js';
import { installPlugin } from './install.js';
import { installShutdownChannel } from './shutdown.js';
import { listenForSshUpdate } from './ssh-update.js';

const { values, positionals } = parseArgs({ options: { 'tls-cert': { type: 'string' }, 'tls-key': { type: 'string' }, 'data-dir': { type: 'string', default: '.aork' }, host: { type: 'string' }, port: { type: 'string' }, 'distribution-dir': { type: 'string' }, profile: { type: 'string' }, grant: { type: 'string', multiple: true }, 'on-restart': { type: 'boolean' }, 'insecure-loopback': { type: 'boolean' }, 'public-origin': { type: 'string' }, 'dev-reload': { type: 'boolean' } }, allowPositionals: true, allowNegative: true });
const options = { dataDir: resolve(values['data-dir']), ...(values.host ? { host: values.host } : {}), ...(values.port ? { port: Number(values.port) } : {}), ...(values['distribution-dir'] ? { distributionDir: resolve(values['distribution-dir']) } : {}), ...(values['insecure-loopback'] !== undefined ? { insecureLoopback: values['insecure-loopback'] } : {}), ...(values['public-origin'] ? { publicOrigin: values['public-origin'] } : {}) };
try {
  if (process.versions.node !== '24.22.3') throw new Error('Aork requires the locked Node 24 runtime; see .node-version');
  const command = positionals[0] ?? 'serve';
  if (values['on-restart'] && (command !== 'plugin' || positionals[1] !== 'enable' || values.grant))
    throw new Error('--on-restart requires plugin enable without --grant');
  if (values.grant && !(command === 'plugin' && positionals[1] === 'enable')) throw new Error('--grant requires plugin enable');
  if (command === 'serve') {
    const sshUpdate = process.platform === 'linux' && process.env.AORK_SSH_UPDATE === '1';
    delete process.env.AORK_SSH_UPDATE;
    const cert = values['tls-cert'];
    const key = values['tls-key'];
    if ((cert !== undefined || key !== undefined) && (!cert || !key)) throw new Error('Supply both --tls-cert and --tls-key');
    const host = await startHost({ ...options, ...(cert && key ? { tls: { cert: resolve(cert), key: resolve(key) } } : {}), devReload: values['dev-reload'] === true,
      ...(sshUpdate && { requireHealthyGraph: true, pendingUpdate: resolve('.update-pending') }),
    });
    if (sshUpdate) {
      try {
        // A diagnostic-only Host must never be reported as a successful replacement.
        if (!host.accessUrl) throw new Error('SSH Host failed to activate the authenticated workbench');
        const stopListening = await listenForSshUpdate(host, () => shutdown());
        const shutdown = installShutdownChannel({ close() { stopListening(); return host.close(); } });
      } catch (error) { await host.close(); throw error; }
    } else installShutdownChannel(host);
    console.log(JSON.stringify({ event: 'host.listening', url: host.url, ...(host.accessUrl ? { accessUrl: host.accessUrl } : {}), dataDir: host.dataDir, ...(sshUpdate && { pid: process.pid }) }));
  } else if (command === 'plugin' && positionals[1] === 'install' && positionals[2]) {
    console.log(JSON.stringify(await installPlugin({ ...options, archive: resolve(positionals[2]), ...(values.profile ? { profile: JSON.parse(await readFile(values.profile, 'utf8')) } : {}) })));
  } else if (command === 'plugin' && positionals[1] === 'enable' && positionals[2] && positionals[3] && positionals.length === 4 && !values.profile) {
    const target = { ...options, pluginId: positionals[2], version: positionals[3] };
    const result = values['on-restart'] ? await queuePluginEnable(target)
      : await enablePluginWithInitialSchema({ ...target, ...(values.grant ? { grants: values.grant } : {}) });
    console.log(JSON.stringify(result));
  } else if (command === 'access' && (positionals[1] === 'rotate' || positionals[1] === 'recover')) {
    console.log(JSON.stringify(await maintainAccess({ ...options, action: positionals[1] })));
  } else if (command === 'doctor' || (command === 'profile' && positionals[1] === 'show')) {
    console.log(JSON.stringify(await maintainProfile(options), null, 2));
  } else if (command === 'profile' && positionals[1] === 'apply' && positionals[2]) {
    console.log(JSON.stringify(await maintainProfile({ ...options, profile: JSON.parse(await readFile(positionals[2], 'utf8')) }), null, 2));
  } else throw new Error('Usage: aork [serve | doctor | plugin install <archive> [--profile <file>] | plugin enable <id> <version> [--grant <capability> | --on-restart] | profile show | profile apply <file> | access rotate|recover] [--data-dir <directory>] [--port <port>] [--insecure-loopback] [--public-origin <origin>] [--tls-cert <file> --tls-key <file>]');
} catch (error) {
  const metadata = error instanceof SyntaxError || (error instanceof Error && error.name === 'ZodError');
  const detail = diagnostic(error);
  console.error(JSON.stringify({ event: 'host.failed', code: metadata ? detail.code : error && typeof error === 'object' && 'code' in error ? error.code : 'STARTUP_FAILED', message: metadata ? detail.message : error instanceof Error ? error.message : 'Startup failed', diagnostic: detail }));
  process.exitCode = 1;
}
