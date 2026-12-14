// Runs as the authenticated SSH user beside the Host. Only a scoped session
// travels back on stdout. The launch link stays on the server.
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';

export async function grant(origin, certFile, log, kind) {
  const target = new URL(origin);
  if (!['desktop', 'mobile', 'probe'].includes(kind) || target.origin !== origin ||
      target.protocol !== 'https:' || !isIPv4(target.hostname)) throw new Error();
  const leaf = new X509Certificate(await readFile(certFile));
  if (!leaf.checkIP(target.hostname)) throw new Error();
  const pin = createHash('sha256').update(leaf.raw).digest('base64url');
  const cookieName = '__Host-aork_session-' + createHash('sha256').update(origin).digest('base64url');

  function call(path, cookie, payload, csrf) {
    return new Promise((resolve, reject) => {
      const headers = { Origin: origin };
      if (cookie) headers.Cookie = cookieName + '=' + cookie;
      if (csrf) headers['X-Aork-CSRF'] = csrf;
      if (payload) headers['Content-Type'] = 'application/json';
      // No redirects, no public trust roots, no proxy or shared connection pool.
      const req = request(target, {
        method: payload ? 'POST' : 'GET', path, headers, ca: leaf.toString(), agent: false,
        signal: AbortSignal.timeout(10_000),
      }, async response => {
        try {
          if (response.statusCode !== (path.startsWith('/?') ? 303 : 200)) throw new Error();
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          const header = response.headers['set-cookie']?.[0];
          if (header?.startsWith(cookieName + '=')) {
            const value = header.slice(cookieName.length + 1).split(';')[0];
            if (!/^[A-Za-z0-9_.-]{1,2048}$/.test(value)) throw new Error();
            resolve({ cookie: value });
          } else resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (error) {
          response.destroy();
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(payload ? JSON.stringify(payload) : undefined);
    });
  }

  const lines = (await readFile(log, 'utf8')).split('\n');
  const startup = lines.findLast(line => line.startsWith('{"event":"host.listening",'));
  const link = new URL(JSON.parse(startup).accessUrl);
  if (link.origin !== origin || link.pathname !== '/' || !link.searchParams.get('token')) throw new Error();
  // An update must not create another paired phone or consume a pending invitation.
  if (kind === 'probe') {
    const boot = await call('/api/bootstrap');
    if (!boot.hostEpoch || !boot.pluginGraphHash || boot.access?.state !== 'unauthenticated') throw new Error();
    return [pin];
  }
  const { cookie } = await call('/' + link.search);
  if (!cookie) throw new Error();
  if (kind === 'desktop') return [leaf.raw.toString('base64url'), cookie];

  // SSH proves ownership of this installation. Approve only the exact claim
  // just made over this authenticated channel, then revoke the temporary
  // administrator session, including on failure. Never displace a pending scan.
  const { access, pluginGraphHash } = await call('/api/bootstrap', cookie);
  const command = (payload, name = 'auth.mobile') => call('/api/commands/' + name, cookie, {
    apiVersion: 1, commandVersion: 1, commandId: randomUUID(), pluginGraphHash, payload,
  }, access.csrfToken);
  let invitation;
  try {
    const devices = await call('/api/queries/auth.devices', cookie);
    if (!devices.canManage || devices.invitation) throw new Error();
    invitation = await command({ action: 'invite', origin, preserveExisting: true });
    const fragment = new URLSearchParams(new URL(invitation.url).hash.slice(1));
    if (fragment.get('pin') !== pin) throw new Error();
    const { id, secret } = await call('/api/pairing', undefined, {
      action: 'claim', invite: fragment.get('pair'), name: 'Android · SSH',
    });
    await command({ action: 'approve', id });
    const result = await call('/api/pairing', undefined, { action: 'poll', id, secret });
    if (!result.cookie) throw new Error();
    invitation = undefined;
    return [pin, result.cookie];
  } finally {
    if (invitation) await command({ action: 'cancel', id: invitation.id }).catch(() => {});
    await command({}, 'auth.logout');
  }
}

if (import.meta.main) try {
  const [certificate, session] = await grant(...process.argv.slice(2));
  if (process.argv[5] === 'probe') console.log('AORK_UPDATED', certificate);
  else console.log('AORK_READY', certificate, session);
} catch {
  // Avoid printing exceptions which could contain a request URL or headers.
  process.exitCode = 1;
}
