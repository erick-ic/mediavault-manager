import fs from 'node:fs';
import path from 'node:path';
import { decryptBuffer, encryptBuffer } from '../security/crypto';
import { safeLog } from '../security/logger';

/**
 * Stores thumbnails encrypted with AES-256-GCM under opaque media IDs (`<mediaId>.enc`).
 * Maintains a bounded in-memory LRU cache that is immediately purged when a vault locks.
 */
export class EncryptedThumbnailStore {
  private readonly dirPath: string;
  private readonly key32: Buffer;
  private readonly memCache = new Map<string, Buffer>();
  private readonly maxMemItems: number;

  constructor(dirPath: string, key32: Buffer, maxMemItems = 400) {
    this.dirPath = dirPath;
    this.key32 = key32;
    this.maxMemItems = maxMemItems;
    fs.mkdirSync(this.dirPath, { recursive: true, mode: 0o700 });
  }

  private filePathFor(mediaId: string): string {
    // Sanitize to prevent path traversal
    const safeId = mediaId.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.dirPath, `${safeId}.enc`);
  }

  has(mediaId: string): boolean {
    return fs.existsSync(this.filePathFor(mediaId));
  }

  put(mediaId: string, jpegBytes: Buffer): void {
    const encrypted = encryptBuffer(jpegBytes, this.key32);
    const target = this.filePathFor(mediaId);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, encrypted, { mode: 0o600 });
    fs.renameSync(tmp, target);
    this.setMem(mediaId, jpegBytes);
  }

  get(mediaId: string): Buffer | null {
    const cached = this.memCache.get(mediaId);
    if (cached) {
      // Refresh LRU order
      this.memCache.delete(mediaId);
      this.memCache.set(mediaId, cached);
      return cached;
    }

    const target = this.filePathFor(mediaId);
    if (!fs.existsSync(target)) {
      return null;
    }

    try {
      const payload = fs.readFileSync(target);
      const plaintext = decryptBuffer(payload, this.key32);
      this.setMem(mediaId, plaintext);
      return plaintext;
    } catch (err) {
      safeLog.error('ThumbnailStore', 'Failed to decrypt thumbnail', err);
      return null;
    }
  }

  delete(mediaId: string): void {
    this.memCache.delete(mediaId);
    const target = this.filePathFor(mediaId);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }

  /**
   * Immediately purges all decrypted thumbnails from RAM (called when vault locks).
   * Returns the number of cached thumbnails evicted.
   */
  clearMemoryCache(): number {
    const evicted = this.memCache.size;
    if (evicted > 0) {
      this.memCache.clear();
      safeLog.info('ThumbnailStore', 'Purged decrypted thumbnail memory cache', { evicted });
    }
    return evicted;
  }

  private setMem(mediaId: string, data: Buffer): void {
    if (this.memCache.size >= this.maxMemItems) {
      const oldestKey = this.memCache.keys().next().value;
      if (oldestKey) {
        this.memCache.delete(oldestKey);
      }
    }
    this.memCache.set(mediaId, data);
  }
}
