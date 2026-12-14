import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

// Build from the same staged distribution on desktop and Android. The only
// platform-specific dependencies are rebuilt from their locked sources on Linux.
export async function stageSshBundle(root, out, inputHash) {
  const source = join(root, 'deploy/ssh');
  const staging = await mkdtemp(join(root, '.aork/ssh-'));
  try {
    const require = createRequire(join(root, 'package.json'));
    const copyModule = async (name, from = require) => {
      const manifest = from.resolve(name + '/package.json');
      await cp(dirname(manifest), join(staging, 'node_modules', name), {
        recursive: true,
        filter: file => !['node_modules', 'build', 'prebuilds', 'test', 'tests'].includes(basename(file))
          && !basename(file).startsWith('.') && !file.endsWith('.node'),
      });
      return createRequire(manifest);
    };
    const sqlite = await copyModule('better-sqlite3');
    await copyModule('file-uri-to-path', await copyModule('bindings', sqlite));
    await copyModule('nan', await copyModule('fs-ext'));
    const scripts = ['grant.mjs', 'install.sh', 'update.py', 'legacy_stop.py'];
    for (const name of scripts) await cp(join(source, name), join(staging, name));
    // The source fingerprint is stable across repackaging. Tar metadata is not.
    const { version } = require(join(root, 'package.json'));
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('SSH releases require a numeric version.');
    const release = version + '+' + inputHash.slice(0, 12) + ' ' + Date.now();
    await writeFile(join(staging, 'release.txt'), release + '\n');
    await cp(out, join(staging, 'dist'), { recursive: true });

    const destination = join(out, 'deploy');
    await mkdir(destination);
    const archive = join(destination, 'aork-ssh.tar.gz');
    await promisify(execFile)('tar', ['-czf', archive, '-C', staging, 'dist', 'node_modules', ...scripts, 'release.txt'],
      { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const hash = createHash('sha256').update(await readFile(archive)).digest('hex');
    const bootstrap = await readFile(join(source, 'bootstrap.sh'), 'utf8');
    if (!bootstrap.includes('AORK_BUNDLE_HASH') || !bootstrap.includes('AORK_RELEASE')) throw new Error('SSH bootstrap is missing its archive digest.');
    await writeFile(join(destination, 'bootstrap.sh'), bootstrap.replace('AORK_BUNDLE_HASH', hash).replace('AORK_RELEASE', release));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
