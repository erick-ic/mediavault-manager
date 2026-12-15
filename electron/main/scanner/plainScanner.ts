import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MediaType, ScanProgress } from '../../../shared/types';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import type { UpsertMediaInput, VaultDatabase } from '../storage/database';
import type { EncryptedThumbnailStore } from '../storage/thumbnailStore';
import { inspectVaultStatus } from '../vault/vaultManager';
import { syncVaultCipherMappingsFast } from './cipherMatcher';
import { classifyMediaExt, extractMediaMetadata, shouldIgnoreEntry } from './mediaProcessor';

interface DiscoveredFile {
  fullPath: string;
  relativePath: string;
  fileName: string;
  mediaType: MediaType;
  mimeExt: string;
  fileSize: number;
  mtimeMs: number;
  createdAt: string;
  modifiedAt: string;
}

export class PlainMediaScanner {
  private readonly db: VaultDatabase;
  private readonly thumbStore: EncryptedThumbnailStore;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly progressMap = new Map<string, ScanProgress>();
  private readonly onProgress?: (progress: ScanProgress) => void;
  private concurrency: number;
  private readonly batchSize: number;

  constructor(
    db: VaultDatabase,
    thumbStore: EncryptedThumbnailStore,
    options?: {
      concurrency?: number;
      batchSize?: number;
      onProgress?: (progress: ScanProgress) => void;
    }
  ) {
    this.db = db;
    this.thumbStore = thumbStore;
    this.concurrency = options?.concurrency ?? 3;
    this.batchSize = options?.batchSize ?? 25;
    this.onProgress = options?.onProgress;
  }

  setConcurrency(value: number): void {
    this.concurrency = Math.min(6, Math.max(1, Math.round(value)));
  }

  getProgress(vaultId: string): ScanProgress {
    return (
      this.progressMap.get(vaultId) ?? {
        vaultId,
        phase: 'idle',
        totalFiles: 0,
        processedFiles: 0,
        skippedFiles: 0,
        addedFiles: 0,
        updatedFiles: 0,
        movedFiles: 0,
        missingFiles: 0,
        errorFiles: 0
      }
    );
  }

  pause(vaultId: string): void {
    const ctrl = this.activeControllers.get(vaultId);
    if (ctrl) {
      ctrl.abort();
      safeLog.info('PlainScanner', 'Scan pause requested', { vaultId });
    }
  }

  async scan(vaultId: string, forceRebuild = false): Promise<ScanProgress> {
    if (this.activeControllers.has(vaultId)) {
      return this.getProgress(vaultId);
    }

    const vault = this.db.getVault(vaultId);
    if (!vault) {
      throw new Error('Vault not found');
    }

    const status = inspectVaultStatus(vault);
    if (status.lockState !== 'unlocked') {
      const blocked: ScanProgress = {
        vaultId,
        phase: 'error',
        totalFiles: 0,
        processedFiles: 0,
        skippedFiles: 0,
        addedFiles: 0,
        updatedFiles: 0,
        movedFiles: 0,
        missingFiles: 0,
        errorFiles: 0,
        message: '保险库尚未解锁，无法扫描明文媒体目录'
      };
      this.emit(blocked);
      return blocked;
    }

    const controller = new AbortController();
    this.activeControllers.set(vaultId, controller);

    const progress: ScanProgress = {
      vaultId,
      phase: 'discovering',
      totalFiles: 0,
      processedFiles: 0,
      skippedFiles: 0,
      addedFiles: 0,
      updatedFiles: 0,
      movedFiles: 0,
      missingFiles: 0,
      errorFiles: 0,
      message: forceRebuild ? '正在全量重建媒体索引...' : '正在遍历媒体目录...'
    };
    this.emit(progress);

    try {
      const discovered: DiscoveredFile[] = [];
      await this.walkDirectory(
        vault.mountPointPath,
        vault.mountPointPath,
        discovered,
        controller.signal,
        () => {
          progress.totalFiles = discovered.length;
          if (discovered.length % 50 === 0) {
            this.emit(progress);
          }
        }
      );

      progress.totalFiles = discovered.length;
      progress.phase = 'indexing';
      progress.message = `已发现 ${discovered.length} 个媒体文件，正在增量索引...`;
      this.emit(progress);

      const existingMap = this.db.getExistingMediaMap(vaultId);
      const seenPaths = new Set<string>();
      const toIndex: DiscoveredFile[] = [];
      const toRestoreActive: string[] = [];

      // Phase 1: Fast diff by (relativePath, fileSize, mtimeMs)
      for (const file of discovered) {
        seenPaths.add(file.relativePath);
        const existing = existingMap.get(file.relativePath);
        const unchanged =
          !forceRebuild &&
          existing &&
          existing.fileSize === file.fileSize &&
          Math.abs(existing.mtimeMs - file.mtimeMs) < 2 &&
          existing.contentSha256 !== null &&
          existing.hasThumbnail &&
          this.thumbStore.has(existing.id);

        if (unchanged) {
          progress.processedFiles += 1;
          progress.skippedFiles += 1;
          if (existing.lifecycleState !== 'active' || existing.storageTier !== 'local') {
            toRestoreActive.push(existing.id);
          }
        } else {
          toIndex.push(file);
        }
      }

      if (toRestoreActive.length > 0) {
        this.db.restoreActiveState(toRestoreActive);
      }

      // Build candidate pool of vanished active paths keyed by `${fileSize}:${sha256}`
      // so moves & renames preserve media_id, tags, favorites, and backup state.
      const vanishedBySignature = new Map<
        string,
        Array<{ id: string; relativePath: string; hasThumbnail: boolean }>
      >();
      const relocatedOldPaths = new Set<string>();
      for (const [relPath, rec] of existingMap.entries()) {
        if (
          rec.lifecycleState === 'active' &&
          rec.storageTier === 'local' &&
          !seenPaths.has(relPath) &&
          rec.contentSha256
        ) {
          const sig = `${rec.fileSize}:${rec.contentSha256}`;
          const list = vanishedBySignature.get(sig) ?? [];
          list.push({ id: rec.id, relativePath: relPath, hasThumbnail: rec.hasThumbnail });
          vanishedBySignature.set(sig, list);
        }
      }

      this.emit(progress);

      // Phase 2: Bounded concurrency hashing + metadata + encrypted thumbnail generation
      // Commit in chunks so interruptions/crashes preserve all prior progress (resumable).
      let pendingBatch: UpsertMediaInput[] = [];
      let cursor = 0;

      const flushBatch = () => {
        if (pendingBatch.length === 0) return;
        const batch = pendingBatch;
        pendingBatch = [];
        const results = this.db.upsertMediaBatch(batch);
        for (const r of results) {
          if (r.isNew) progress.addedFiles += 1;
          else progress.updatedFiles += 1;
        }
        this.emit(progress);
      };

      const worker = async () => {
        while (!controller.signal.aborted) {
          const idx = cursor;
          cursor += 1;
          if (idx >= toIndex.length) break;

          const file = toIndex[idx];
          try {
            const existing = existingMap.get(file.relativePath);
            const sha256 = await sha256File(file.fullPath, controller.signal);

            // Check if this "new" path is actually a move or rename of a vanished active record
            if (!existing) {
              const sig = `${file.fileSize}:${sha256}`;
              const candidates = vanishedBySignature.get(sig);
              const matchedOld = candidates && candidates.length > 0 ? candidates.shift() : undefined;
              if (matchedOld) {
                relocatedOldPaths.add(matchedOld.relativePath);
                const oldDir = path.posix.dirname(matchedOld.relativePath);
                const newDir = path.posix.dirname(file.relativePath);
                const eventType = oldDir === newDir ? 'renamed' : 'moved';

                if (!matchedOld.hasThumbnail || !this.thumbStore.has(matchedOld.id)) {
                  const meta = await extractMediaMetadata(file.fullPath, file.mediaType);
                  if (meta.thumbnailJpeg) {
                    this.thumbStore.put(matchedOld.id, meta.thumbnailJpeg);
                  }
                }

                this.db.relocateMedia({
                  vaultId,
                  mediaId: matchedOld.id,
                  oldRelativePath: matchedOld.relativePath,
                  newRelativePath: file.relativePath,
                  newFileName: file.fileName,
                  mtimeMs: file.mtimeMs,
                  modifiedAt: file.modifiedAt,
                  eventType
                });

                progress.movedFiles += 1;
                progress.processedFiles += 1;
                this.emit(progress);
                continue;
              }
            }

            const mediaId = existing?.id ?? crypto.randomUUID();
            const meta = await extractMediaMetadata(file.fullPath, file.mediaType);

            let hasThumbnail = false;
            if (meta.thumbnailJpeg) {
              this.thumbStore.put(mediaId, meta.thumbnailJpeg);
              hasThumbnail = true;
            } else if (existing?.hasThumbnail && this.thumbStore.has(mediaId)) {
              hasThumbnail = true;
            }

            pendingBatch.push({
              id: mediaId,
              vaultId,
              relativePath: file.relativePath,
              fileName: file.fileName,
              mediaType: file.mediaType,
              mimeExt: file.mimeExt,
              fileSize: file.fileSize,
              mtimeMs: file.mtimeMs,
              contentSha256: sha256,
              width: meta.width,
              height: meta.height,
              durationSec: meta.durationSec,
              createdAt: file.createdAt,
              modifiedAt: file.modifiedAt,
              hasThumbnail
            });

            progress.processedFiles += 1;
            if (pendingBatch.length >= this.batchSize) {
              flushBatch();
            } else if (progress.processedFiles % 5 === 0) {
              this.emit(progress);
            }
          } catch (err) {
            if (err instanceof Error && err.message === 'ABORTED') {
              break;
            }
            progress.errorFiles += 1;
            progress.processedFiles += 1;
            safeLog.warn('PlainScanner', 'Skipped unreadable media file', {
              vaultId,
              reason: err instanceof Error ? err.name : 'unknown'
            });
            this.emit(progress);
          }
        }
      };

      const workers = Array.from({ length: Math.min(this.concurrency, Math.max(1, toIndex.length)) }, () =>
        worker()
      );
      await Promise.all(workers);

      // Always flush completed items even when paused so next run resumes cleanly
      flushBatch();

      if (controller.signal.aborted) {
        progress.phase = 'paused';
        progress.message = `扫描已暂停（已保存 ${progress.processedFiles}/${progress.totalFiles}，下次可断点续扫）`;
        this.emit(progress);
        return progress;
      }

      // Phase 3: Only mark missing files when a full pass finished without pause/abort
      progress.phase = 'finalizing';
      this.emit(progress);

      const missingPaths: string[] = [];
      for (const [relPath, rec] of existingMap.entries()) {
        if (
          rec.lifecycleState === 'active' &&
          rec.storageTier === 'local' &&
          !seenPaths.has(relPath) &&
          !relocatedOldPaths.has(relPath)
        ) {
          missingPaths.push(relPath);
        }
      }
      progress.missingFiles = this.db.markPathsMissing(vaultId, missingPaths);
      this.db.updateVaultPlainScanTimestamp(vaultId, new Date().toISOString());

      // Automatically refresh single-file media <-> cipher mappings (fast metadata-only pass)
      if (status.cipherRootExists) {
        try {
          await syncVaultCipherMappingsFast(this.db, vaultId);
        } catch {
          // Non-fatal: cipher mapping can be retried later
        }
      }

      progress.phase = 'completed';
      progress.message = `同步完成：新增 ${progress.addedFiles}，移动/重命名 ${progress.movedFiles}，更新 ${progress.updatedFiles}，跳过 ${progress.skippedFiles}，缺失 ${progress.missingFiles}`;
      this.emit(progress);

      safeLog.info('PlainScanner', 'Plain scan completed', {
        vaultId,
        total: progress.totalFiles,
        added: progress.addedFiles,
        moved: progress.movedFiles,
        updated: progress.updatedFiles,
        skipped: progress.skippedFiles,
        missing: progress.missingFiles,
        errors: progress.errorFiles
      });

      return progress;
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.message === 'ABORTED')) {
        progress.phase = 'paused';
        progress.message = `扫描已暂停（已保存 ${progress.processedFiles}/${progress.totalFiles}）`;
        this.emit(progress);
        return progress;
      }
      progress.phase = 'error';
      progress.message = '扫描过程中遇到错误，原有文件未受任何影响';
      safeLog.error('PlainScanner', 'Plain scan failed', err);
      this.emit(progress);
      return progress;
    } finally {
      this.activeControllers.delete(vaultId);
    }
  }

  private async walkDirectory(
    rootDir: string,
    currentDir: string,
    out: DiscoveredFile[],
    signal: AbortSignal,
    onFound: () => void
  ): Promise<void> {
    if (signal.aborted) throw new Error('ABORTED');

    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (signal.aborted) throw new Error('ABORTED');
      if (shouldIgnoreEntry(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await this.walkDirectory(rootDir, fullPath, out, signal, onFound);
      } else if (entry.isFile()) {
        const classified = classifyMediaExt(entry.name);
        if (!classified) continue;

        try {
          const stat = await fs.stat(fullPath);
          const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
          out.push({
            fullPath,
            relativePath: relPath,
            fileName: entry.name,
            mediaType: classified.mediaType,
            mimeExt: classified.ext,
            fileSize: stat.size,
            mtimeMs: Math.floor(stat.mtimeMs),
            createdAt: (stat.birthtimeMs > 0 ? stat.birthtime : stat.mtime).toISOString(),
            modifiedAt: stat.mtime.toISOString()
          });
          onFound();
        } catch {
          // Ignore transient unreadable file during walk
        }
      }
    }
  }

  private emit(progress: ScanProgress): void {
    const snapshot = { ...progress };
    this.progressMap.set(progress.vaultId, snapshot);
    this.onProgress?.(snapshot);
  }
}
