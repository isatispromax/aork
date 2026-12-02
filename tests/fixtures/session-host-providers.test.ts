import { afterEach, expect, test } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { extraProvidersFlag, sessionEnvironment, sessionHost } from './session-host.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

test('the optional controlled Providers stay off until the switch file, then register, install and observe host login', async () => {
  const bare = await sessionHost();
  cleanup.push(() => bare.close());
  expect((await (await bare.query('agents.overview')).json()).providers.map((provider: { id: string }) => provider.id)).toEqual(['session.test']);
  await bare.close(); cleanup.pop();

  // `augment` runs before the profile is applied and before the Host launches, so the switch
  // file written here is read by the plugin at activation.
  const f = await sessionHost(false, async ({ directory }) => { await writeFile(extraProvidersFlag(directory), 'on'); });
  cleanup.push(() => f.close());
  const overview = await (await f.query('agents.overview')).json();
  expect(overview.providers.map((provider: { id: string; detection: { status: string; version?: string; reason?: string; installable?: boolean } }) => ({ id: provider.id, detection: provider.detection }))).toEqual([
    { id: 'session.hostlogin', detection: { status: 'available', version: '1.2.3' } },
    { id: 'session.installable', detection: { status: 'unavailable', reason: 'adapter-missing', installable: true } },
    { id: 'session.plain', detection: { status: 'available', version: '1.2.3' } },
    { id: 'session.test', detection: { status: 'available', version: '1.2.3' } },
  ]);

  // The plain type takes no parameters, so a Session can be created from the type alone.
  const environment = await sessionEnvironment(f);
  const created = await f.command('sessions.create', { workspaceId: environment.workspace.id, providerId: 'session.plain' });
  expect(created.status).toBe(200);
  expect((await created.json()).result.profile).toMatchObject({ providerId: 'session.plain', origin: 'default', authentication: 'none', parameters: {}, credentialRef: null });

  // The installable type advertises an installable adapter; its host-login Profile is gated on
  // the observed login, and the maintainer install flips the Provider's own detection.
  const profile = await (await f.command('agents.createProfile', { name: 'Installable', providerId: 'session.installable', parameters: {}, versionRequirement: '*', authentication: 'host-login', credentialRef: null })).json();
  expect(profile.result).toMatchObject({ providerId: 'session.installable', authentication: 'host-login' });
  const row = async (): Promise<{ availability: string; reason: string | null; credentialStatus: string }> => (await (await f.query('agents.overview')).json()).profiles.find((entry: { profile: { id: string } }) => entry.profile.id === profile.result.id);
  expect(await row()).toMatchObject({ availability: 'unavailable', reason: 'adapter-missing', credentialStatus: 'host-login-absent' });
  const installed = await f.command('agents.installAdapter', { providerId: 'session.installable' });
  expect(installed.status).toBe(200);
  // A plain command answers with the Provider description itself, detection already re-run.
  expect(await installed.json()).toMatchObject({ id: 'session.installable', detection: { status: 'available', version: '1.2.3' } });
  expect((await (await f.query('agents.overview')).json()).providers.find((provider: { id: string }) => provider.id === 'session.installable').detection).toEqual({ status: 'available', version: '1.2.3' });
  // Installed but not signed in: the host-login Profile stays gated on the observed login.
  expect(await row()).toMatchObject({ availability: 'unavailable', reason: 'native-authentication-required', credentialStatus: 'host-login-absent' });
  expect((await f.command('test.installableState', { hostLogin: true })).status).toBe(200);
  expect(await row()).toMatchObject({ availability: 'available', reason: null, credentialStatus: 'host-login-observed' });
}, 30_000);
