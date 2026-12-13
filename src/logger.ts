import * as fs from 'node:fs';
import * as path from 'node:path';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFn = (level: LogLevel, msg: string) => void;

/**
 * Line logger. Writes to the log file when one is given; also to stderr when
 * stderr is a terminal (or there is no file), so launchd's stderr capture does
 * not duplicate every line.
 */
export function createLogger(file: string | null): LogFn {
  // Synchronous writes, so lines logged right before process.exit are not lost.
  let fd: number | null = null;
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, 'a', 0o600);
  }
  const toStderr = fd === null || process.stderr.isTTY;
  return (level, msg) => {
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}\n`;
    if (fd !== null) fs.writeSync(fd, line);
    if (toStderr) process.stderr.write(line);
  };
}
