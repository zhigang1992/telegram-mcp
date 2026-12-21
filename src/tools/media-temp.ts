import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Safe temp-file handling for downloaded Telegram media .
 *
 * Rules:
 * - Extensions come from attacker-controlled fileName: basename() + allowlist, else "bin".
 * - One mkdtemp dir per download batch (0700), never a predictable name in tmpdir.
 * - Writes use O_CREAT|O_EXCL|O_NOFOLLOW with mode 0600 (chmod after, umask-proof).
 * - Stale tg-media-* dirs are cleaned by age (daemon start + per batch).
 */

const MEDIA_EXT_ALLOWLIST = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp',
  'mp4', 'mov', 'mkv', 'avi', 'webm',
  'mp3', 'ogg', 'oga', 'opus', 'm4a', 'wav', 'aac', 'flac',
  'pdf', 'txt', 'md', 'csv',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'zip', 'tar', 'gz', 'bz2', 'xz', '7z',
  'apk', 'exe', 'dmg', 'iso',
  'mpg', 'mpeg', 'ts', 'm4v', '3gp',
  'amr', 'awb', 'mid', 'midi',
]);

const STALE_MEDIA_DIR_RE = /^tg-media-[A-Za-z0-9]{6,}$/;

/** Sanitize an attacker-controlled extension: basename, allowlist, fallback "bin". */
export function sanitizeExtension(raw: string | undefined | null): string {
  if (!raw) return 'bin';
  const base = path.basename(raw);
  const ext = base.toLowerCase();
  return MEDIA_EXT_ALLOWLIST.has(ext) ? ext : 'bin';
}

/** Extension for a media object; documents use their fileName (sanitized). */
export function safeMediaExtension(media: { type: string; fileName?: string }): string {
  const typeMap: Record<string, string> = {
    photo: 'jpg',
    video: 'mp4',
    voice: 'ogg',
    audio: 'mp3',
  };
  if (media.type === 'document' && media.fileName) {
    const raw = media.fileName.split('.').pop();
    return sanitizeExtension(raw);
  }
  return typeMap[media.type] || 'bin';
}

/** Build a safe file name inside a media temp dir. Ids are digits-only. */
export function mediaTempFileName(chatId: unknown, msgId: unknown, ext: string): string {
  const safeId = (v: unknown) => String(v).replace(/[^0-9-]/g, '') || 'x';
  return `tg-${safeId(chatId)}-${safeId(msgId)}.${sanitizeExtension(ext)}`;
}

/** Create the per-batch download dir: mkdtemp => random name, mode 0700. */
export function createMediaTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tg-media-'));
}

/** Write media bytes: O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, mode 0600 (chmod re-applies past umask). */
export async function writeMediaFile(filePath: string, data: Uint8Array): Promise<void> {
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const fh = await fs.promises.open(filePath, flags, 0o600);
  try {
    await fh.writeFile(data);
  } finally {
    await fh.close();
  }
  await fs.promises.chmod(filePath, 0o600);
}

/**
 * Remove tg-media-* dirs in tmpdir older than maxAgeMs. Best effort:
 * never throws, returns count of dirs removed.
 */
export function cleanupStaleMediaDirs(maxAgeMs = 24 * 60 * 60 * 1000): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(os.tmpdir());
  } catch {
    return 0;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!STALE_MEDIA_DIR_RE.test(name)) continue;
    const dir = path.join(os.tmpdir(), name);
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) continue;
      if (now - st.mtimeMs > maxAgeMs) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      }
    } catch {
      // gone or unreadable — skip
    }
  }
  return removed;
}
