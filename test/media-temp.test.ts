import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  cleanupStaleMediaDirs,
  createMediaTempDir,
  mediaTempFileName,
  safeMediaExtension,
  sanitizeExtension,
  writeMediaFile,
} from '../src/tools/media-temp.js';

const dirsToClean: string[] = [];
afterEach(() => {
  for (const d of dirsToClean.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('sanitizeExtension attacker-controlled fileName', () => {
  test('allows known media extensions, case-insensitive', () => {
    expect(sanitizeExtension('pdf')).toBe('pdf');
    expect(sanitizeExtension('PNG')).toBe('png');
    expect(sanitizeExtension('mp4')).toBe('mp4');
  });

  test('rejects traversal payloads from fileName', () => {
    // Old code: fileName.split('.').pop() => "txt/../../../../home/user/.bashrc"
    expect(sanitizeExtension('txt/../../../../home/user/.bashrc')).toBe('bin');
    expect(sanitizeExtension('../../evil.sh')).toBe('bin');
    expect(sanitizeExtension('x.txt/../../evil')).toBe('bin');
    expect(sanitizeExtension('/etc/passwd')).toBe('bin');
  });

  test('rejects non-allowlisted and oversized extensions', () => {
    expect(sanitizeExtension('sh')).toBe('bin');
    expect(sanitizeExtension('bashrc')).toBe('bin');
    expect(sanitizeExtension('a'.repeat(50))).toBe('bin');
    expect(sanitizeExtension('')).toBe('bin');
    expect(sanitizeExtension(undefined)).toBe('bin');
    expect(sanitizeExtension(null)).toBe('bin');
  });
});

describe('safeMediaExtension', () => {
  test('non-document types map by media type', () => {
    expect(safeMediaExtension({ type: 'photo' })).toBe('jpg');
    expect(safeMediaExtension({ type: 'video' })).toBe('mp4');
    expect(safeMediaExtension({ type: 'voice' })).toBe('ogg');
    expect(safeMediaExtension({ type: 'audio' })).toBe('mp3');
    expect(safeMediaExtension({ type: 'sticker' })).toBe('bin');
  });

  test('documents sanitize fileName extension', () => {
    expect(safeMediaExtension({ type: 'document', fileName: 'report.pdf' })).toBe('pdf');
    expect(safeMediaExtension({ type: 'document', fileName: '../../evil.sh' })).toBe('bin');
    expect(safeMediaExtension({ type: 'document', fileName: 'x.txt/../../evil' })).toBe('bin');
    expect(safeMediaExtension({ type: 'document' })).toBe('bin');
  });
});

describe('mediaTempFileName', () => {
  test('normal ids produce tg-<chat>-<msg>.<ext>', () => {
    expect(mediaTempFileName(-100123, 45, 'pdf')).toBe('tg--100123-45.pdf');
  });

  test('sanitizes ids and extension', () => {
    expect(mediaTempFileName('../etc', '1;rm', '../../evil.sh')).toBe('tg-x-1.bin');
  });
});

describe('createMediaTempDir', () => {
  test('creates a 0700 dir inside tmpdir with random suffix', () => {
    const dir = createMediaTempDir();
    dirsToClean.push(dir);
    expect(fs.realpathSync(dir)).toMatch(/^.*tg-media-[A-Za-z0-9]+$/);
    expect(path.dirname(fs.realpathSync(dir))).toBe(fs.realpathSync(os.tmpdir()));
    const mode = fs.statSync(dir).mode & 0o777;
    expect(mode).toBe(0o700);
  });
});

describe('writeMediaFile O_EXCL|O_NOFOLLOW, 0600', () => {
  test('writes bytes with mode 0600', async () => {
    const dir = createMediaTempDir();
    dirsToClean.push(dir);
    const p = path.join(dir, 'tg-1-1.bin');
    await writeMediaFile(p, Buffer.from('payload'));
    expect(fs.readFileSync(p, 'utf8')).toBe('payload');
    expect(fs.statSync(p).mode & 0o777).toBe(0o600);
  });

  test('refuses to overwrite an existing file (O_EXCL)', async () => {
    const dir = createMediaTempDir();
    dirsToClean.push(dir);
    const p = path.join(dir, 'tg-1-1.bin');
    fs.writeFileSync(p, 'original', { mode: 0o600 });
    expect(writeMediaFile(p, Buffer.from('evil'))).rejects.toThrow();
    expect(fs.readFileSync(p, 'utf8')).toBe('original');
  });

  test('refuses to write through a symlink (O_NOFOLLOW)', async () => {
    const dir = createMediaTempDir();
    dirsToClean.push(dir);
    const victim = path.join(dir, 'victim');
    fs.writeFileSync(victim, 'untouched', { mode: 0o600 });
    const link = path.join(dir, 'tg-1-1.bin');
    fs.symlinkSync(victim, link);
    expect(writeMediaFile(link, Buffer.from('evil'))).rejects.toThrow();
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
  });
});

describe('end-to-end: malicious fileName stays inside the temp dir', () => {
  test('write with traversal fileName lands inside mediaDir as .bin', async () => {
    const mediaDir = createMediaTempDir();
    dirsToClean.push(mediaDir);
    const outside = path.join(os.tmpdir(), `evil-target-${Date.now()}`);

    const media = { type: 'document', fileName: '../../evil.sh' };
    const ext = safeMediaExtension(media);
    const filePath = path.join(mediaDir, mediaTempFileName(123, 456, ext));

    // Path must stay inside mediaDir
    expect(path.dirname(filePath)).toBe(mediaDir);
    expect(path.extname(filePath)).toBe('.bin');

    await writeMediaFile(filePath, Buffer.from('data'));
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.existsSync(outside)).toBe(false);
    // Nothing named evil.sh anywhere near tmpdir from this write
    expect(fs.existsSync(path.join(os.tmpdir(), 'evil.sh'))).toBe(false);
  });
});

describe('cleanupStaleMediaDirs', () => {
  test('removes old tg-media-* dirs, keeps fresh ones and foreign dirs', () => {
    const old = createMediaTempDir();
    const fresh = createMediaTempDir();
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'not-mine-'));
    dirsToClean.push(fresh, foreign);
    // Backdate the old dir by 48h
    const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(old, past, past);

    const removed = cleanupStaleMediaDirs(24 * 60 * 60 * 1000);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(foreign)).toBe(true);
    dirsToClean.push(old); // already gone; rmSync force handles it
  });

  test('never throws on missing tmpdir entries', () => {
    expect(() => cleanupStaleMediaDirs()).not.toThrow();
  });
});
