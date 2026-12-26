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

const AUDIO_EXTS = new Set([
  '.mp3',
  '.m4a',
  '.aac',
  '.flac',
  '.wav',
  '.ogg',
  '.opus',
  '.wma',
  '.aiff',
  '.aif',
  '.alac',
  '.ape',
  '.amr',
  '.mka'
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
  // Ignore Baidu Netdisk, download client & MediaVault atomic temporary files
  if (
    lower.includes('.baiduyun.') ||
    lower.endsWith('.downloading') ||
    lower.endsWith('.download') ||
    lower.endsWith('.crdownload') ||
    lower.endsWith('.part') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.mvtmp') ||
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
  if (AUDIO_EXTS.has(ext)) {
    return { mediaType: 'audio', ext };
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

export function resolveBinary(name: string): string {
  const candidates = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return name;
}

export const FFMPEG_BIN = resolveBinary('ffmpeg');
export const FFPROBE_BIN = resolveBinary('ffprobe');
const SIPS_BIN = '/usr/bin/sips';
const HEIF_EXTS = new Set(['.heic', '.heif']);

// Dedicated 0o700 temp directory for transient sips HEIC transcoding (cleaned on startup & exit)
const HEIC_TEMP_DIR = path.join(os.tmpdir(), 'mediavault-heic-scratch');

// Avoid spawning repeated failing processes when ffmpeg/ffprobe are not installed
let ffmpegAvailable: boolean | null = null;
let ffprobeAvailable: boolean | null = null;

// Guard against OOM on abnormally huge raster images (e.g. 150MB uncompressed TIFF)
const MAX_SHARP_BUFFER_BYTES = 120 * 1024 * 1024;
const SHARP_MAX_INPUT_PIXELS = 268_402_689; // ~16384x16384

export function isHeifExt(extOrPath: string): boolean {
  const lower = extOrPath.toLowerCase();
  return HEIF_EXTS.has(lower.startsWith('.') ? lower : path.extname(lower));
}

/**
 * Sweeps any orphaned HEIC temp files from previous runs or crashes (called on app startup & quit).
 */
export function cleanupHeicTempDir(): void {
  try {
    if (fs.existsSync(HEIC_TEMP_DIR)) {
      fs.rmSync(HEIC_TEMP_DIR, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup error
  }
}

function ensureHeicTempDir(): string {
  if (!fs.existsSync(HEIC_TEMP_DIR)) {
    fs.mkdirSync(HEIC_TEMP_DIR, { recursive: true, mode: 0o700 });
  }
  return HEIC_TEMP_DIR;
}

/**
 * Transcodes a macOS HEIC/HEIF photo to an in-memory JPEG buffer via native /usr/bin/sips,
 * using a private 0o700 scratch folder and immediately unlinking the temporary output.
 */
export async function transcodeHeicToJpegBuffer(
  fullPath: string,
  options?: { maxDimension?: number; quality?: number; signal?: AbortSignal }
): Promise<Buffer | null> {
  if (process.platform !== 'darwin' || !fs.existsSync(SIPS_BIN)) {
    return null;
  }
  if (options?.signal?.aborted) return null;

  const tmpDir = ensureHeicTempDir();
  const tmpOut = path.join(tmpDir, `mv-heic-${crypto.randomUUID()}.jpg`);
  const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(options?.quality ?? 88)];
  if (options?.maxDimension) {
    args.push('-Z', String(options.maxDimension));
  }
  args.push(path.resolve(fullPath), '--out', tmpOut);
  try {
    await runExecFile(SIPS_BIN, args, options?.signal);
    const buf = await fs.promises.readFile(tmpOut);
    return buf.length > 0 ? buf : null;
  } catch (err) {
    if (err instanceof Error && err.message === 'ABORTED') {
      return null;
    }
    safeLog.warn('MediaProcessor', 'sips HEIC transcode failed', {
      reason: err instanceof Error ? err.name : 'unknown'
    });
    return null;
  } finally {
    await fs.promises.unlink(tmpOut).catch(() => {});
  }
}

export async function probeHeicDimensionsViaSips(
  fullPath: string,
  signal?: AbortSignal
): Promise<{ width: number | null; height: number | null }> {
  let width: number | null = null;
  let height: number | null = null;
  if (process.platform === 'darwin' && fs.existsSync(SIPS_BIN)) {
    try {
      const info = await runExecFile(
        SIPS_BIN,
        ['-g', 'pixelWidth', '-g', 'pixelHeight', path.resolve(fullPath)],
        signal
      );
      const wMatch = info.match(/pixelWidth:\s*(\d+)/);
      const hMatch = info.match(/pixelHeight:\s*(\d+)/);
      if (wMatch) width = Number(wMatch[1]);
      if (hMatch) height = Number(hMatch[1]);
    } catch {
      // Non-fatal
    }
  }
  return { width, height };
}

async function extractHeicMetadataViaSips(
  fullPath: string,
  signal?: AbortSignal
): Promise<MediaMetadataResult> {
  const { width, height } = await probeHeicDimensionsViaSips(fullPath, signal);
  const thumbnailJpeg = await transcodeHeicToJpegBuffer(fullPath, {
    maxDimension: 360,
    quality: 78,
    signal
  });
  return { width, height, durationSec: null, thumbnailJpeg };
}

export async function extractMediaMetadata(
  fullPath: string,
  mediaType: MediaType,
  signal?: AbortSignal
): Promise<MediaMetadataResult> {
  if (signal?.aborted) {
    return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
  }
  if (mediaType === 'photo') {
    return extractPhotoMetadata(fullPath, signal);
  }
  if (mediaType === 'video') {
    return extractVideoMetadata(fullPath, signal);
  }
  if (mediaType === 'audio') {
    return extractAudioMetadata(fullPath, signal);
  }
  return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
}

/**
 * Normalizes an in-memory image buffer (e.g. fetched from a share URL) into a 480px JPEG thumbnail.
 */
export async function normalizeCoverImageBufferToJpeg(inputBuf: Buffer): Promise<Buffer> {
  if (!inputBuf || inputBuf.length === 0) {
    throw new Error('封面图片数据为空');
  }
  if (inputBuf.length > MAX_SHARP_BUFFER_BYTES) {
    throw new Error('封面图片体积过大');
  }
  const jpeg = await sharp(inputBuf, {
    failOn: 'none',
    limitInputPixels: SHARP_MAX_INPUT_PIXELS
  })
    .rotate()
    .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
  if (!jpeg || jpeg.length === 0) {
    throw new Error('生成封面缩略图失败');
  }
  return jpeg;
}

/**
 * Generates a normalized JPEG cover thumbnail from a user-selected local image file
 * (used for custom audio cover art). Reads into memory first to avoid holding OS file handles.
 */
export async function generateCoverThumbnailJpeg(imagePath: string): Promise<Buffer> {
  const resolved = path.resolve(imagePath);
  const stat = await fs.promises.stat(resolved);
  if (!stat.isFile()) {
    throw new Error('所选封面不是有效文件');
  }
  if (stat.size > MAX_SHARP_BUFFER_BYTES) {
    throw new Error('封面图片体积过大，请选择 120MB 以内的图片');
  }

  if (process.platform === 'darwin' && isHeifExt(resolved)) {
    const buf = await transcodeHeicToJpegBuffer(resolved, { maxDimension: 480, quality: 82 });
    if (buf && buf.length > 0) return buf;
    throw new Error('无法转换 HEIC 封面图片');
  }

  try {
    const inputBuf = await fs.promises.readFile(resolved);
    const jpeg = await sharp(inputBuf, {
      failOn: 'none',
      limitInputPixels: SHARP_MAX_INPUT_PIXELS
    })
      .rotate()
      .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    if (!jpeg || jpeg.length === 0) {
      throw new Error('生成封面缩略图失败');
    }
    return jpeg;
  } catch (err) {
    if (process.platform === 'darwin') {
      const fallback = await transcodeHeicToJpegBuffer(resolved, { maxDimension: 480, quality: 82 });
      if (fallback && fallback.length > 0) return fallback;
    }
    throw err instanceof Error ? err : new Error('不支持的封面图片格式');
  }
}

async function extractPhotoMetadata(
  fullPath: string,
  signal?: AbortSignal
): Promise<MediaMetadataResult> {
  // Prebuilt sharp/libvips on macOS does not bundle an HEVC decoder for .heic/.heif;
  // use native macOS sips directly for Apple HEIC/HEIF photos.
  if (process.platform === 'darwin' && isHeifExt(fullPath)) {
    return extractHeicMetadataViaSips(fullPath, signal);
  }

  try {
    const stat = await fs.promises.stat(fullPath);
    if (stat.size > MAX_SHARP_BUFFER_BYTES) {
      safeLog.warn('MediaProcessor', 'Skipping thumbnail for oversized raster image', {
        fileSize: stat.size
      });
      return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
    }
    if (signal?.aborted) {
      return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
    }

    // Read into Buffer first so the OS file handle is closed immediately before libvips decodes
    // (prevents mmap from keeping /Volumes/<vault> busy when Cryptomator locks).
    const inputBuf = await fs.promises.readFile(fullPath);
    const image = sharp(inputBuf, {
      failOn: 'none',
      limitInputPixels: SHARP_MAX_INPUT_PIXELS
    });
    const meta = await image.metadata();
    // Respect EXIF orientation 5..8 where display width and height are transposed
    const swapped = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8;
    const width = (swapped ? meta.height : meta.width) ?? null;
    const height = (swapped ? meta.width : meta.height) ?? null;

    const thumbnailJpeg = await image
      .rotate()
      .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();

    return {
      width,
      height,
      durationSec: null,
      thumbnailJpeg
    };
  } catch (err) {
    if (process.platform === 'darwin' && !signal?.aborted) {
      const fallback = await extractHeicMetadataViaSips(fullPath, signal);
      if (fallback.thumbnailJpeg) return fallback;
    }
    safeLog.warn('MediaProcessor', 'Photo metadata/thumbnail fallback', {
      reason: err instanceof Error ? err.name : 'unknown'
    });
    return { width: null, height: null, durationSec: null, thumbnailJpeg: null };
  }
}

async function extractVideoMetadata(
  fullPath: string,
  signal?: AbortSignal
): Promise<MediaMetadataResult> {
  let width: number | null = null;
  let height: number | null = null;
  let durationSec: number | null = null;
  const resolvedPath = path.resolve(fullPath);

  if (ffprobeAvailable !== false && !signal?.aborted) {
    try {
      const probeJson = await runExecFile(
        FFPROBE_BIN,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration',
          '-of',
          'json',
          resolvedPath
        ],
        signal
      );
      ffprobeAvailable = true;
      const parsed = JSON.parse(probeJson) as {
        streams?: Array<{
          width?: number;
          height?: number;
          tags?: { rotate?: string };
          side_data_list?: Array<{ rotation?: number }>;
        }>;
        format?: { duration?: string };
      };
      const stream = parsed.streams?.[0];
      if (stream?.width) width = Number(stream.width);
      if (stream?.height) height = Number(stream.height);
      const rawRot =
        Number(stream?.tags?.rotate ?? stream?.side_data_list?.find((s) => typeof s.rotation === 'number')?.rotation ?? 0);
      if (Number.isFinite(rawRot) && Math.abs(rawRot) % 180 === 90 && width && height) {
        [width, height] = [height, width];
      }
      if (parsed.format?.duration) {
        const d = Number(parsed.format.duration);
        if (Number.isFinite(d) && d >= 0) durationSec = d;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        ffprobeAvailable = false;
      }
      // Non-fatal: continue to attempt thumbnail extraction
    }
  }

  let thumbnailJpeg: Buffer | null = null;
  if (ffmpegAvailable !== false && !signal?.aborted) {
    try {
      const seekSec = durationSec && durationSec > 2 ? Math.min(1, durationSec * 0.1) : 0;
      thumbnailJpeg = await runExecFileBuffer(
        FFMPEG_BIN,
        [
          '-nostdin',
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-ss',
          String(seekSec),
          '-i',
          resolvedPath,
          '-frames:v',
          '1',
          '-vf',
          "scale='if(gt(iw,ih),min(360,iw),-2)':'if(gt(iw,ih),-2,min(360,ih))'",
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          '-q:v',
          '5',
          'pipe:1'
        ],
        signal
      );
      ffmpegAvailable = true;
      if (thumbnailJpeg.length === 0) {
        thumbnailJpeg = null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        ffmpegAvailable = false;
      }
      thumbnailJpeg = null;
    }
  }

  return { width, height, durationSec, thumbnailJpeg };
}

async function extractAudioMetadata(
  fullPath: string,
  signal?: AbortSignal
): Promise<MediaMetadataResult> {
  let durationSec: number | null = null;
  const resolvedPath = path.resolve(fullPath);

  if (ffprobeAvailable !== false && !signal?.aborted) {
    try {
      const probeJson = await runExecFile(
        FFPROBE_BIN,
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'json',
          resolvedPath
        ],
        signal
      );
      ffprobeAvailable = true;
      const parsed = JSON.parse(probeJson) as {
        format?: { duration?: string };
      };
      if (parsed.format?.duration) {
        const d = Number(parsed.format.duration);
        if (Number.isFinite(d) && d >= 0) durationSec = d;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        ffprobeAvailable = false;
      }
    }
  }

  // Best-effort read-only extraction of embedded album/cover artwork (ID3 APIC / MP4 covr / FLAC picture)
  let thumbnailJpeg: Buffer | null = null;
  if (ffmpegAvailable !== false && !signal?.aborted) {
    try {
      const rawCover = await runExecFileBuffer(
        FFMPEG_BIN,
        [
          '-nostdin',
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-i',
          resolvedPath,
          '-an',
          '-vframes',
          '1',
          '-vf',
          "scale='if(gt(iw,ih),min(480,iw),-2)':'if(gt(iw,ih),-2,min(480,ih))'",
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          '-q:v',
          '4',
          'pipe:1'
        ],
        signal
      );
      ffmpegAvailable = true;
      if (rawCover.length > 0) {
        thumbnailJpeg = rawCover;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        ffmpegAvailable = false;
      }
      // Most audio files without embedded artwork will exit non-zero on -vframes 1; ignore quietly
      thumbnailJpeg = null;
    }
  }

  return { width: null, height: null, durationSec, thumbnailJpeg };
}

function runExecFile(bin: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const child = execFile(
      bin,
      args,
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' },
      (err, stdout) => {
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(signal?.aborted ? new Error('ABORTED') : err);
        else resolve(stdout);
      }
    );
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
        }, 500).unref();
      } catch {
        // already exited
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function runExecFileBuffer(bin: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const child = execFile(
      bin,
      args,
      { timeout: 20_000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' },
      (err, stdout) => {
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(signal?.aborted ? new Error('ABORTED') : err);
        else resolve(stdout);
      }
    );
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already exited
          }
        }, 500).unref();
      } catch {
        // already exited
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
