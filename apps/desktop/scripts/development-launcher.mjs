import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, cp } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export async function prepareDevelopmentLauncher(executable, directory) {
  if (process.platform !== 'darwin') return executable;

  // macOS takes the menu bar and Dock name from the bundle. Keep the executable name
  // inside it because the runtime uses that name to detect unpackaged development mode.
  const bundle = join(directory, 'Aork.app');
  await cp(resolve(dirname(executable), '..', '..'), bundle, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });

  const contents = join(bundle, 'Contents');
  const plist = join(contents, 'Info.plist');
  for (const [key, value] of [
    ['CFBundleDisplayName', 'Aork'],
    ['CFBundleName', 'Aork'],
    ['CFBundleIdentifier', 'com.aork.desktop.dev'],
    ['CFBundleIconFile', 'Aork.icns'],
  ]) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  }
  await copyFile(new URL('../build/icon.icns', import.meta.url), join(contents, 'Resources', 'Aork.icns'));
  return join(contents, 'MacOS', basename(executable));
}
