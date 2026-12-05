import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LogRecord { time: string; event: string; [field: string]: unknown }

/** The shell's own local log: one JSON record per line, in the application's data directory. */
export interface ShellLog { readonly file: string; write(event: string, fields?: Record<string, unknown>): void }

export function createShellLog(file: string): ShellLog {
  mkdirSync(dirname(file), { recursive: true });
  const write = (event: string, fields: Record<string, unknown> = {}) => {
    const record: LogRecord = { time: new Date().toISOString(), event, ...fields };
    const line = JSON.stringify(record);
    // The log never breaks the shell: a directory that cannot be written only costs the record.
    try { appendFileSync(file, `${line}\n`); } catch { /* the log file is unavailable */ }
    console.error(line);
  };
  return { file, write };
}

/** The records the shell wrote so far; an unreadable log is an empty one. */
export function readShellLog(file: string): LogRecord[] {
  let content: string;
  try { content = readFileSync(file, 'utf8'); } catch { return []; }
  return content.split('\n').filter(line => line.trim()).flatMap(line => {
    try { return [JSON.parse(line) as LogRecord]; } catch { return []; }
  });
}
