import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Telegram's limit for photos. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** 4000 parts of 512 KB. Premium accounts may send more, but mtcute cannot. */
export const MAX_FILE_BYTES = 4000 * 512 * 1024;

/** Relative to the user's home directory. */
const SECRET_PATHS = [
  '.telegram-mcp',
  '.ssh',
  '.gnupg',
  '.aws',
  '.config',
  '.azure',
  '.kube',
  '.docker',
  '.password-store',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.git-credentials',
  'Library/Keychains',
  // Telegram Desktop keeps its session data here on macOS.
  'Library/Application Support',
];

/** File or directory names that are refused anywhere: .env*, *.env, keychains, SSH private keys. */
const SECRET_NAME = /^\.env|\.env$|\.keychain(-db)?$|^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i;

/** more secret-shaped names — key material, credential stores, shell histories. */
const SECRET_NAME_PATTERNS: RegExp[] = [
  SECRET_NAME,
  /\.(pem|p12|pfx|kdbx)$/i,
  /^(secrets?\.|credentials)/i,
  /^\.(bash|zsh|sh|fish)_history$/i,
];

/**
 * pseudo-filesystems that must never be sent. /proc/self/environ (and
 * same-user /proc/<pid>/environ) carries the daemon's environment — API_HASH,
 * TELEGRAM_MCP_TOKEN — whenever those come from env.
 */
const REFUSED_PREFIXES = ['/proc', '/sys', '/dev'];

function nameIsSecret(name: string): boolean {
  return SECRET_NAME_PATTERNS.some((re) => re.test(name));
}

export interface SendableFile {
  /** Symlinks resolved. */
  path: string;
  /** Name shown to the recipient. */
  name: string;
  size: number;
}

/**
 * Checks a path that an agent wants to send. Agents also read untrusted
 * messages, which may try to talk them into sending private files, so obvious
 * secret locations are refused. This is a safety net, not a sandbox: an agent
 * with shell access can copy a secret somewhere else first.
 *
 * @param privatePaths  more files or directories to refuse: the daemon's own, wherever its config puts them
 */
export function checkSendableFile(filePath: unknown, maxBytes: number, privatePaths: string[] = []): SendableFile {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new Error('filePath must be an absolute path');
  }
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync.native(filePath);
    stat = fs.statSync(real);
  } catch (e: any) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw new Error(`file not found: ${filePath}`);
    throw new Error(`cannot read ${filePath}: ${e.message}`);
  }

  // The path as given counts too: ~/.aws/credentials may be a link into a dotfiles directory.
  const given = path.resolve(filePath);
  const secrets = [...SECRET_PATHS.map((p) => path.join(os.homedir(), p)), ...privatePaths];
  const refused = [given, real].some(
    (p) =>
      p.split(path.sep).some((name) => nameIsSecret(name)) ||
      REFUSED_PREFIXES.some((pfx) => isInside(p, pfx)) ||
      secrets.some((s) => isInside(p, s) || isInside(p, realOrSame(s))),
  );
  if (refused) throw new Error(`refusing to send ${filePath}: it is in a location that usually holds secrets`);

  if (stat.isDirectory()) throw new Error(`${filePath} is a directory, not a file`);
  // a hard link to a secret elsewhere passes every path check; refuse those.
  if (stat.nlink > 1) throw new Error(`refusing to send ${filePath}: it has multiple hard links (nlink ${stat.nlink})`);
  if (!stat.isFile()) throw new Error(`${filePath} is not a regular file`);
  if (stat.size === 0) throw new Error(`${filePath} is empty`);
  if (stat.size > maxBytes) {
    throw new Error(`${filePath} is too large: ${stat.size} bytes, the limit is ${maxBytes}`);
  }
  try {
    fs.closeSync(fs.openSync(real, 'r'));
  } catch (e: any) {
    throw new Error(`cannot read ${filePath}: ${e.message}`);
  }
  return { path: real, name: path.basename(given), size: stat.size };
}

/** Ignores case, like the default macOS file system. */
function isInside(p: string, parent: string): boolean {
  const a = p.toLowerCase();
  const b = parent.toLowerCase();
  return a === b || a.startsWith(b + path.sep);
}

function realOrSame(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}
