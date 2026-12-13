import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { codeBuddyLoginLocation } from '@aork/contracts/agent';

/** Check the isolated account's login marker without opening its credential file. */
export async function observeCodeBuddyLogin(nativeHome: string): Promise<'observed' | 'absent' | 'unknown'> {
  if (!isAbsolute(nativeHome)) return 'unknown';
  const { dataDirectory, directory, filename } = codeBuddyLoginLocation(process.platform);
  try {
    const marker = await stat(join(nativeHome, dataDirectory, directory, filename));
    return marker.isFile() ? 'observed' : 'absent';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}
