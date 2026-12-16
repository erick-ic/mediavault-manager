import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { MediaType } from '../../../shared/types';
import { safeLog } from '../security/logger';

// Disable libvips file/operation cache so sharp never holds mmap'd file handles
// on Cryptomator virtual mounts (/Volumes/*), which would block vault locking.
sharp.cache(false);

const PHOTO_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.heic',
  '.heif',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif'
]);

const VIDEO_EXTS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.mkv',
  '.webm',
  '.avi',
  '.wmv',
  '.flv',
  '.ts',
  '.mts'
]);

const FILE_EXTS = new Set([
  // Documents & text
  '.txt',
  '.md',
  '.rtf',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.csv',
  '.ppt',
  '.pptx',
  // Archives & packages
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz'
]);

const IGNORED_NAMES = new Set([
  '.DS_Store',
  '.Spotlight-V100',
  '.Trashes',
  '.fseventsd',
  '.TemporaryItems',
  '.DocumentRevisions-V100',
  '.AppleDouble',
  '.localized',
  'Icon\r',
  'Thumbs.db',
  'desktop.ini'
]);

export function shouldIgnoreEntry(name: string): boolean {
  if (IGNORED_NAMES.has(name)) return true;
  if (name.startsWith('._')) return true;
  const lower = name.toLowerCase();
  // Ignore Baidu Netdisk & download client temporary progress files
  if (
    lower.includes('.baiduyun.') ||
    lower.endsWith('.downloading') ||
    lower.endsWith('.download') ||
    lower.endsWith('.crdownload') ||
    lower.endsWith('.part') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.aria2') ||
    lower.endsWith('.td') ||
    lower.endsWith('.td.cfg')
  ) {
    return true;
  }
  return false;
}

export function classifyMediaExt(fileName: string): { mediaType: MediaType; ext: string } | null {
  const ext = path.extname(fileName).toLowerCase();
  if (PHOTO_EXTS.has(ext)) {
    return { mediaType: 'photo', ext };
  }
  if (VIDEO_EXTS.has(ext)) {
    return { mediaType: 'video', ext };
  }
  if (FILE_EXTS.has(ext)) {
    return { mediaType: 'file', ext };
  }
  return null;
}

export interface MediaMetadataResult {
  width: number | null;
  height: number | null;
  durationSec: number | null;
  thumbnailJpeg: Buffer | null;
}

function resolveBinary(name: string): string {
  const candidates = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return name;
}

const FFMPEG_BIN = resolveBinary('ffmpeg');
const FFPROBE_BIN = resolveBinary('ffprobe');
const SIPS_BIN = '/usr/bin/sips';
const HEIF_EXTS = new Set(['.heic', '.heif']);

export function isHeifExt(extOrPath: string): boolean {
  const lower = extOrPath.toLowerCase();
  return HEIF_EXTS.has(lower.startsWith('.') ? lower : path.extname(lower));
}

/**
 * Transcodes a macOS HEIC/HEIF photo to an in-memory JPEG buffer via native /usr/bin/sips,
 * immediately deleting the temporary file so no plaintext remains on disk.
 */
export async function transcodeHeicToJpegBuffer(
  fullPath: string,
  options?: { maxDimension?: number; quality?: number }
): Promise<Buffer | null> {
  if (process.platform !== 'darwin' || !fs.existsSync(SIPS_BIN)) {
    return null;
  }
  const tmpOut = path.join(os.tmpdir(), `mv-heic-${crypto.randomUUID()}.jpg`);
  const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(options?.quality ?? 88)];
  if (options?.maxDimension) {
    args.push('-Z', String(options.maxDimension));
  }
  args.push(fullPath, '--out', tmpOut);
  try {
    await runExecFile(SIPS_BIN, args);
    const buf = await fs.promises.readFile(tmpOut);
    return buf.length > 0 ? buf : null;
  } catch (err) {
    safeLog.warn('MediaProcessor', 'sips HEIC transcode failed', {
      reason: err instanceof Error ? err.message : 'unknown'
    });
    return null;
  } finally {
    await fs.promises.unlink(tmpOut).catch(() => {});
  }
}

async function extractHeicMetadataViaSips(fullPath: string): Promise<MediaMetadataResult> {
  let width: number | null = null;
  let height: number | null = null;
  if (process.platform === 'darwin' && fs.existsSync(SIPS_BIN)) {
    try {
      const info = await runExecFile(SIPS_BIN, ['-g', 'pixelWidth', '-g', 'pixelHeight', fullPath]);
      const wMatch = info.match(/pixelWidth:\s*(\d+)/);
      const hMatch = info.match(/pixelHeight:\s*(\d+)/);
      if (wMatch) width = Number(wMatch[1]);
      if (hMatch) height = Number(hMatch[1]);
    } catch {
      // Non-fatal
    }
  }
  const thumbnailJpeg = await transcodeHeicToJpegBuffer(fullPath, {
    maxDimension: 360,
    quality: 78
  });
  return { width, height, durationSec: null, thumbnailJpeg };
}

export async function extractMediaMetadata(
  fullPath: string,
  mediaType: MediaType
): Promise<MediaMetadataResult> {
  if (mediaType === 'photo') {
    return extractPhotoMetadata(fullPath);
  }
  if (mediaType === 'video') {
    return extractVideoMetadata(fullPath);
  }
  return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
}

async function extractPhotoMetadata(fullPath: string): Promise<MediaMetadataResult> {
  // Prebuilt sharp/libvips on macOS does not bundle an HEVC decoder for .heic/.heif;
  // use native macOS sips directly for Apple HEIC/HEIF photos.
  if (process.platform === 'darwin' && isHeifExt(fullPath)) {
    return extractHeicMetadataViaSips(fullPath);
  }

  try {
    // Read into Buffer first so the OS file handle is closed immediately before libvips decodes
    // (prevents mmap from keeping /Volumes/<vault> busy when Cryptomator locks).
    const inputBuf = await fs.promises.readFile(fullPath);
    const image = sharp(inputBuf, { failOn: 'none' }).rotate();
    const meta = await image.metadata();
    const thumbnailJpeg = await image
      .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();

    return {
      width: meta.width ?? null,
      height: meta.height ?? null,
      durationSec: null,
      thumbnailJpeg
    };
  } catch (err) {
    if (process.platform === 'darwin') {
      const fallback = await extractHeicMetadataViaSips(fullPath);
      if (fallback.thumbnailJpeg) return fallback;
    }
    safeLog.warn('MediaProcessor', 'Photo metadata/thumbnail fallback', {
      reason: err instanceof Error ? err.name : 'unknown'
    });
    return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
  }
}

async function extractVideoMetadata(fullPath: string): Promise<MediaMetadataResult> {
  let width: number | null = null;
  let height: number | null = null;
  let durationSec: number | null = null;

  try {
    const probeJson = await runExecFile(FFPROBE_BIN, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height:format=duration',
      '-of',
      'json',
      fullPath
    ]);
    const parsed = JSON.parse(probeJson) as {
      streams?: Array<{ width?: number; height?: number }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    if (stream?.width) width = Number(stream.width);
    if (stream?.height) height = Number(stream.height);
    if (parsed.format?.duration) {
      const d = Number(parsed.format.duration);
      if (Number.isFinite(d) && d >= 0) durationSec = d;
    }
  } catch {
    // Non-fatal: continue to attempt thumbnail extraction
  }

  let thumbnailJpeg: Buffer | null = null;
  try {
    const seekSec = durationSec && durationSec > 2 ? Math.min(1, durationSec * 0.1) : 0;
    thumbnailJpeg = await runExecFileBuffer(FFMPEG_BIN, [
      '-v',
      'error',
      '-ss',
      String(seekSec),
      '-i',
      fullPath,
      '-frames:v',
      '1',
      '-vf',
      "scale='min(360,iw)':-2",
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-q:v',
      '5',
      'pipe:1'
    ]);
    if (thumbnailJpeg.length === 0) {
      thumbnailJpeg = null;
    }
  } catch {
    thumbnailJpeg = null;
  }

  return { width, height, durationSec, thumbnailJpeg };
}

function runExecFile(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function runExecFileBuffer(bin: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: 20_000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      }
    );
  });
}
