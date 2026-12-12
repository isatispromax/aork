import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';

export const CC_SWITCH_COMMIT = 'c2825a3cba3fc8521dfd5e45bb50772805345022';
export const CC_SWITCH_VERSION = '4.0.51';
export const CC_SWITCH_BUNDLE_ID = 'com.aork.ccswitch';
export const CC_SWITCH_RENDERER_MAX_BYTES = 8 * 1024 * 1024;

export function ccSwitchDependencyDirectory(): string {
  const defaultDirectory = platform() === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Aork', 'cc-switch')
    : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'aork', 'cc-switch');
  return resolve(process.env.AORK_CC_SWITCH_DEPENDENCY || defaultDirectory);
}

export function ccSwitchNativeDataDirectory(nativeHome: string): string {
  return platform() === 'darwin'
    ? join(nativeHome, 'Library', 'Application Support', CC_SWITCH_BUNDLE_ID)
    : join(nativeHome, '.local', 'share', CC_SWITCH_BUNDLE_ID);
}
