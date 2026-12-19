import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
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
    // Sanitize to prevent path traversal and reject empty IDs
    const safeId = mediaId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) {
      throw new Error('Invalid thumbnail mediaId');
    }
    return path.join(this.dirPath, `${safeId}.enc`);
  }

  has(mediaId: string): boolean {
    try {
      return fs.existsSync(this.filePathFor(mediaId));
    } catch {
      return false;
    }
  }

  async listStoredMediaIdsAsync(): Promise<Set<string>> {
    const ids = new Set<string>();
    try {
      const entries = await fsPromises.readdir(this.dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.enc')) {
          ids.add(entry.name.slice(0, -4));
        }
      }
    } catch {
      // Directory missing or unreadable
    }
    return ids;
  }

  put(mediaId: string, jpegBytes: Buffer): void {
    const encrypted = encryptBuffer(jpegBytes, this.key32);
    const target = this.filePathFor(mediaId);
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, encrypted, { mode: 0o600 });
      fs.renameSync(tmp, target);
      this.setMem(mediaId, jpegBytes);
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
    }
  }

  async putAsync(mediaId: string, jpegBytes: Buffer): Promise<void> {
    const encrypted = encryptBuffer(jpegBytes, this.key32);
    const target = this.filePathFor(mediaId);
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fsPromises.writeFile(tmp, encrypted, { mode: 0o600 });
      await fsPromises.rename(tmp, target);
      this.setMem(mediaId, jpegBytes);
    } finally {
      try {
        await fsPromises.unlink(tmp);
      } catch {
        // ignore if already renamed or not created
      }
    }
  }

  get(mediaId: string): Buffer | null {
    const cached = this.memCache.get(mediaId);
    if (cached) {
      // Refresh LRU order
      this.memCache.delete(mediaId);
      this.memCache.set(mediaId, cached);
      return cached;
    }

    let target: string;
    try {
      target = this.filePathFor(mediaId);
    } catch {
      return null;
    }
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

  async getAsync(mediaId: string): Promise<Buffer | null> {
    const cached = this.memCache.get(mediaId);
    if (cached) {
      this.memCache.delete(mediaId);
      this.memCache.set(mediaId, cached);
      return cached;
    }

    let target: string;
    try {
      target = this.filePathFor(mediaId);
    } catch {
      return null;
    }

    try {
      const payload = await fsPromises.readFile(target);
      const plaintext = decryptBuffer(payload, this.key32);
      this.setMem(mediaId, plaintext);
      return plaintext;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      safeLog.error('ThumbnailStore', 'Failed to decrypt thumbnail', err);
      return null;
    }
  }

  delete(mediaId: string): boolean {
    this.memCache.delete(mediaId);
    let target: string;
    try {
      target = this.filePathFor(mediaId);
    } catch {
      return false;
    }
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      return true;
    }
    return false;
  }

  deleteMany(mediaIds: Iterable<string>): number {
    let deleted = 0;
    for (const id of mediaIds) {
      try {
        if (this.delete(id)) {
          deleted += 1;
        }
      } catch (err) {
        safeLog.error('ThumbnailStore', 'Failed to delete thumbnail file', err);
      }
    }
    return deleted;
  }

  async deleteManyAsync(mediaIds: Iterable<string>): Promise<number> {
    let deleted = 0;
    for (const id of mediaIds) {
      this.memCache.delete(id);
      try {
        const target = this.filePathFor(id);
        await fsPromises.unlink(target);
        deleted += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          safeLog.error('ThumbnailStore', 'Failed to delete thumbnail file', err);
        }
      }
    }
    return deleted;
  }

  /**
   * Removes orphaned encrypted thumbnail files (`.enc` / `*.tmp`) whose media IDs
   * no longer exist in the database.
   */
  pruneOrphans(validMediaIds: Set<string>): number {
    if (!fs.existsSync(this.dirPath)) return 0;
    let removed = 0;
    try {
      const entries = fs.readdirSync(this.dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (name.endsWith('.tmp')) {
          try {
            fs.unlinkSync(path.join(this.dirPath, name));
            removed += 1;
          } catch {
            // Ignore transient unlink errors
          }
          continue;
        }
        if (!name.endsWith('.enc')) continue;
        const mediaId = name.slice(0, -4);
        if (!validMediaIds.has(mediaId)) {
          this.memCache.delete(mediaId);
          try {
            fs.unlinkSync(path.join(this.dirPath, name));
            removed += 1;
          } catch (err) {
            safeLog.error('ThumbnailStore', 'Failed to remove orphaned thumbnail', err);
          }
        }
      }
      if (removed > 0) {
        safeLog.info('ThumbnailStore', 'Pruned orphaned encrypted thumbnails', { removed });
      }
    } catch (err) {
      safeLog.error('ThumbnailStore', 'Failed to scan thumbnail directory for orphans', err);
    }
    return removed;
  }

  async pruneOrphansAsync(validMediaIds: Set<string>): Promise<number> {
    let removed = 0;
    try {
      const entries = await fsPromises.readdir(this.dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (name.endsWith('.tmp')) {
          try {
            await fsPromises.unlink(path.join(this.dirPath, name));
            removed += 1;
          } catch {
            // ignore
          }
          continue;
        }
        if (!name.endsWith('.enc')) continue;
        const mediaId = name.slice(0, -4);
        if (!validMediaIds.has(mediaId)) {
          this.memCache.delete(mediaId);
          try {
            await fsPromises.unlink(path.join(this.dirPath, name));
            removed += 1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              safeLog.error('ThumbnailStore', 'Failed to remove orphaned thumbnail', err);
            }
          }
        }
      }
      if (removed > 0) {
        safeLog.info('ThumbnailStore', 'Pruned orphaned encrypted thumbnails', { removed });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        safeLog.error('ThumbnailStore', 'Failed to scan thumbnail directory for orphans', err);
      }
    }
    return removed;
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
