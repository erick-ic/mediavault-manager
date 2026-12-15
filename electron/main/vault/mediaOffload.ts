import fs from 'node:fs';
import path from 'node:path';
import type {
  OffloadExecuteResult,
  OffloadPreviewItem,
  OffloadPreviewResult,
  OffloadQueueDetail,
  OffloadQueueItem,
  PermanentDeleteCloudResult
} from '../../../shared/types';
import { isCriticalCipherMeta } from '../scanner/cipherMeta';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import { syncRetainedManifestFile } from '../storage/retainedManifest';
import type { EncryptedThumbnailStore } from '../storage/thumbnailStore';
import { inspectVaultStatus } from './vaultManager';

/**
 * Dry-run preflight check for offloading confirmed backed-up media to cloud-archived state.
 * Enforces all safety gates:
 * - active + local storage tier
 * - backup_state === 'backed_up_confirmed'
 * - exact 1-to-1 cipher mapping (never candidate/ambiguous)
 * - never critical Cryptomator metadata
 * - present in the latest confirmed cloud snapshot with matching size
 * - local .c9r file exists on disk with matching size
 */
export function previewOffloadMedia(
  db: VaultDatabase,
  vaultId: string,
  mediaIds: string[]
): OffloadPreviewResult {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  const pendingBatch = db
    .listChangeBatches(vaultId)
    .find((b) => b.status === 'pending_upload');

  const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
  const confirmedEntries = latestSnap
    ? db.getSnapshotEntriesMap(latestSnap.id)
    : new Map<string, { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }>();

  const cipherRoot = path.resolve(vault.cipherRootPath);
  const uniqueIds = Array.from(new Set(mediaIds));
  const items: OffloadPreviewItem[] = [];
  let eligibleCount = 0;
  let reclaimableBytes = 0;
  let skippedCount = 0;

  for (const mediaId of uniqueIds) {
    const media = db.getMediaById(mediaId);
    if (!media || media.vaultId !== vaultId) continue;

    if (media.lifecycleState !== 'active') {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: media.cipherMapping?.cipherRelPath ?? null,
        cipherFileSize: media.cipherMapping?.cipherFileSize ?? null,
        eligible: false,
        skipReason: 'not_active',
        skipMessage: '文件不是本地活跃状态，无法归档释放'
      });
      continue;
    }

    if (media.storageTier === 'cloud_archived') {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: media.cipherMapping?.cipherRelPath ?? null,
        cipherFileSize: media.cipherMapping?.cipherFileSize ?? null,
        eligible: false,
        skipReason: 'already_archived',
        skipMessage: '该文件已完成云端冷归档，本地无占用'
      });
      continue;
    }

    if (media.backupState !== 'backed_up_confirmed') {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: media.cipherMapping?.cipherRelPath ?? null,
        cipherFileSize: media.cipherMapping?.cipherFileSize ?? null,
        eligible: false,
        skipReason: 'not_backed_up',
        skipMessage: '尚未确认上传至百度网盘，禁止释放本地原件'
      });
      continue;
    }

    const mapping = media.cipherMapping;
    if (!mapping) {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: null,
        cipherFileSize: null,
        eligible: false,
        skipReason: 'missing_mapping',
        skipMessage: '缺少单文件密文映射，请先刷新密文映射后再试'
      });
      continue;
    }

    if (mapping.confidence !== 'exact') {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: mapping.cipherRelPath,
        cipherFileSize: mapping.cipherFileSize,
        eligible: false,
        skipReason: 'ambiguous_mapping',
        skipMessage: `存在 ${mapping.candidateCount} 个同体积候选密文，为防误删已自动跳过`
      });
      continue;
    }

    if (isCriticalCipherMeta(mapping.cipherRelPath)) {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: mapping.cipherRelPath,
        cipherFileSize: mapping.cipherFileSize,
        eligible: false,
        skipReason: 'critical_meta',
        skipMessage: '命中保险库关键元数据保护规则，禁止删除'
      });
      continue;
    }

    const snapEntry = confirmedEntries.get(mapping.cipherRelPath);
    if (!snapEntry || snapEntry.fileSize !== mapping.cipherFileSize) {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: mapping.cipherRelPath,
        cipherFileSize: mapping.cipherFileSize,
        eligible: false,
        skipReason: 'not_in_confirmed_snapshot',
        skipMessage: '最新已确认云端快照中未找到一致的密文记录，请先确认上传'
      });
      continue;
    }

    const fullCipherPath = path.resolve(cipherRoot, mapping.cipherRelPath);
    if (!fullCipherPath.startsWith(cipherRoot + path.sep) || !fs.existsSync(fullCipherPath)) {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: mapping.cipherRelPath,
        cipherFileSize: mapping.cipherFileSize,
        eligible: false,
        skipReason: 'local_cipher_missing',
        skipMessage: '本地密文文件不存在，可能已被移动或释放'
      });
      continue;
    }

    const stat = fs.statSync(fullCipherPath);
    if (stat.size !== snapEntry.fileSize) {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: mapping.cipherRelPath,
        cipherFileSize: mapping.cipherFileSize,
        eligible: false,
        skipReason: 'size_mismatch',
        skipMessage: '本地密文体积与已确认快照不一致，已拦截'
      });
      continue;
    }

    eligibleCount += 1;
    reclaimableBytes += stat.size;
    items.push({
      mediaId: media.id,
      fileName: media.fileName,
      fileSize: media.fileSize,
      cipherRelPath: mapping.cipherRelPath,
      cipherFileSize: stat.size,
      eligible: true
    });
  }

  return {
    vaultId,
    isLocked: status.lockState === 'locked',
    hasPendingBatch: Boolean(pendingBatch),
    pendingBatchNumber: pendingBatch?.batchNumber ?? null,
    eligibleCount,
    reclaimableBytes,
    skippedCount,
    items
  };
}

/**
 * Executes Cloud Archive (Offload):
 * Verifies vault is locked, no pending batch exists, and each local `.c9r` matches
 * the latest confirmed snapshot's exact size & SHA-256 before unlinking the local `.c9r`.
 * Marks media as `cloud_archived` (keeping thumbnails, tags, favorites, SHA-256 & mappings)
 * and updates the authoritative retained manifest.
 */
export async function offloadMediaToCloud(
  db: VaultDatabase,
  appDataDir: string,
  vaultId: string,
  mediaIds: string[]
): Promise<OffloadExecuteResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'locked') {
    throw new Error('安全限制：释放本地密文前，请先在 Cryptomator 中锁定保险库');
  }

  const preview = previewOffloadMedia(db, vaultId, mediaIds);
  if (preview.hasPendingBatch) {
    throw new Error(
      `安全限制：当前存在待上传批次 #${preview.pendingBatchNumber}，请先确认上传或作废该批次后再执行云端冷归档`
    );
  }

  const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
  const confirmedEntries = latestSnap ? db.getSnapshotEntriesMap(latestSnap.id) : new Map();
  const cipherRoot = path.resolve(vault.cipherRootPath);

  const skipped: Array<{ mediaId: string; fileName: string; reason: string }> = [];
  const offloadedEntries: Array<{
    mediaId: string;
    cipherRelPath: string;
    cipherFileSize: number;
    cipherSha256: string | null;
  }> = [];
  let reclaimedBytes = 0;

  for (const item of preview.items) {
    if (!item.eligible || !item.cipherRelPath || !item.cipherFileSize) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: item.fileName,
        reason: item.skipMessage ?? '不符合释放条件'
      });
      continue;
    }

    if (isCriticalCipherMeta(item.cipherRelPath)) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: item.fileName,
        reason: '命中关键元数据保护规则，已拦截'
      });
      continue;
    }

    const fullCipherPath = path.resolve(cipherRoot, item.cipherRelPath);
    if (!fullCipherPath.startsWith(cipherRoot + path.sep) || !fs.existsSync(fullCipherPath)) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: item.fileName,
        reason: '本地密文文件已不存在'
      });
      continue;
    }

    const snapEntry = confirmedEntries.get(item.cipherRelPath);
    if (!snapEntry) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: item.fileName,
        reason: '最新已确认快照中未找到该密文'
      });
      continue;
    }

    // Strict pre-delete SHA-256 verification against confirmed cloud snapshot
    const actualSha = await sha256File(fullCipherPath);
    if (actualSha !== snapEntry.cipherSha256) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: item.fileName,
        reason: '本地密文 SHA-256 与已确认云端快照不一致，为防数据丢失已拦截'
      });
      continue;
    }

    try {
      fs.unlinkSync(fullCipherPath);
      offloadedEntries.push({
        mediaId: item.mediaId,
        cipherRelPath: item.cipherRelPath,
        cipherFileSize: snapEntry.fileSize,
        cipherSha256: snapEntry.cipherSha256
      });
      reclaimedBytes += snapEntry.fileSize;
    } catch (err) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: item.fileName,
        reason: err instanceof Error ? err.message : '删除本地密文失败'
      });
    }
  }

  if (offloadedEntries.length > 0) {
    db.markMediaOffloaded(vaultId, offloadedEntries);
  }

  const manifest = syncRetainedManifestFile(db, appDataDir, vaultId);

  safeLog.info('MediaOffload', 'Completed cloud archive offload', {
    vaultId,
    offloadedCount: offloadedEntries.length,
    reclaimedBytes,
    skippedCount: skipped.length
  });

  return {
    offloadedIds: offloadedEntries.map((e) => e.mediaId),
    reclaimedBytes,
    skipped,
    retainedManifestPath: manifest.manifestFilePath
  };
}

/**
 * Returns full details of the persisted operation queue (both Cloud Archive offload & Permanent Delete)
 * for a vault.
 * - When unlocked: strictly read-only on the vault; shows plaintext fileName, relativePath & thumbnails
 *   for visual verification before locking Cryptomator.
 * - When locked: strictly hides plaintext fileName/relativePath (zero-leak privacy) while keeping
 *   cipher paths, sizes, eligibility counts, and one-click execution ready.
 */
export function getOffloadQueueDetail(
  db: VaultDatabase,
  vaultId: string,
  options?: { allowLockedPlainReveal?: boolean }
): OffloadQueueDetail {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  const unlocked = status.lockState === 'unlocked';
  const revealPlain = unlocked || Boolean(options?.allowLockedPlainReveal);
  const pendingBatch = db
    .listChangeBatches(vaultId)
    .find((b) => b.status === 'pending_upload');
  const queueEntries = db.listOffloadQueueEntries(vaultId);

  const offloadIds = queueEntries.filter((q) => q.action === 'offload').map((q) => q.mediaId);
  const offloadPreview = previewOffloadMedia(db, vaultId, offloadIds);
  const offloadPreviewMap = new Map(offloadPreview.items.map((it) => [it.mediaId, it]));

  const cipherRoot = path.resolve(vault.cipherRootPath);
  const items: OffloadQueueItem[] = [];
  let offloadQueuedCount = 0;
  let deleteQueuedCount = 0;
  let eligibleCount = 0;
  let reclaimableBytes = 0;
  let skippedCount = 0;

  for (const entry of queueEntries) {
    const media = db.getMediaById(entry.mediaId);
    if (!media || media.lifecycleState === 'deleted') continue;

    if (entry.action === 'offload') {
      offloadQueuedCount += 1;
      const p = offloadPreviewMap.get(entry.mediaId);
      if (!p) continue;
      if (p.eligible) {
        eligibleCount += 1;
        reclaimableBytes += p.cipherFileSize ?? media.fileSize;
      } else {
        skippedCount += 1;
      }
      items.push({
        mediaId: media.id,
        action: 'offload',
        queuedAt: entry.queuedAt,
        fileName: revealPlain ? media.fileName : null,
        relativePath: revealPlain ? media.relativePath : null,
        mediaType: media.mediaType,
        mimeExt: media.mimeExt,
        fileSize: media.fileSize,
        hasThumbnail: revealPlain && media.hasThumbnail,
        cipherRelPath: p.cipherRelPath,
        cipherFileSize: p.cipherFileSize,
        eligible: p.eligible,
        skipReason: p.skipReason,
        skipMessage: p.skipMessage
      });
      continue;
    }

    // action === 'delete' (Permanent delete, executed only when vault is locked)
    deleteQueuedCount += 1;
    const isLocalFile = media.lifecycleState === 'active' && media.storageTier === 'local';
    if (!isLocalFile) {
      // Cloud-archived or missing: no local .c9r to delete, always eligible to remove from retained set
      eligibleCount += 1;
      items.push({
        mediaId: media.id,
        action: 'delete',
        queuedAt: entry.queuedAt,
        fileName: revealPlain ? media.fileName : null,
        relativePath: revealPlain ? media.relativePath : null,
        mediaType: media.mediaType,
        mimeExt: media.mimeExt,
        fileSize: media.fileSize,
        hasThumbnail: revealPlain && media.hasThumbnail,
        cipherRelPath: media.cipherMapping?.cipherRelPath ?? null,
        cipherFileSize: media.cipherMapping?.cipherFileSize ?? null,
        eligible: true
      });
      continue;
    }

    const mapping = media.cipherMapping;
    let eligible = true;
    let skipReason: OffloadQueueItem['skipReason'];
    let skipMessage: string | undefined;
    let actualCipherSize: number | null = mapping?.cipherFileSize ?? null;

    if (!mapping) {
      eligible = false;
      skipReason = 'missing_mapping';
      skipMessage = '缺少单文件密文映射，请先在图库刷新密文映射后再试';
    } else if (
      mapping.confidence !== 'exact' &&
      !db.hasIdenticalContentForSameCipherSize(
        vaultId,
        mapping.cipherFileSize,
        media.contentSha256
      )
    ) {
      eligible = false;
      skipReason = 'ambiguous_mapping';
      skipMessage = `存在 ${mapping.candidateCount} 个同体积不同内容的候选密文，为防误删已自动跳过`;
    } else if (isCriticalCipherMeta(mapping.cipherRelPath)) {
      eligible = false;
      skipReason = 'critical_meta';
      skipMessage = '命中关键元数据保护规则，禁止删除';
    } else {
      const fullCipherPath = path.resolve(cipherRoot, mapping.cipherRelPath);
      if (!fullCipherPath.startsWith(cipherRoot + path.sep) || !fs.existsSync(fullCipherPath)) {
        eligible = false;
        skipReason = 'local_cipher_missing';
        skipMessage = '本地密文文件不存在，请先刷新图库索引';
      } else {
        const stat = fs.statSync(fullCipherPath);
        if (stat.size !== mapping.cipherFileSize) {
          eligible = false;
          skipReason = 'size_mismatch';
          skipMessage = '本地密文大小与索引映射不一致，为防误删已跳过';
        } else {
          actualCipherSize = stat.size;
        }
      }
    }

    if (eligible) {
      eligibleCount += 1;
      reclaimableBytes += actualCipherSize ?? media.fileSize;
    } else {
      skippedCount += 1;
    }

    items.push({
      mediaId: media.id,
      action: 'delete',
      queuedAt: entry.queuedAt,
      fileName: revealPlain ? media.fileName : null,
      relativePath: revealPlain ? media.relativePath : null,
      mediaType: media.mediaType,
      mimeExt: media.mimeExt,
      fileSize: media.fileSize,
      hasThumbnail: revealPlain && media.hasThumbnail,
      cipherRelPath: mapping?.cipherRelPath ?? null,
      cipherFileSize: actualCipherSize,
      eligible,
      skipReason,
      skipMessage
    });
  }

  return {
    vaultId,
    isLocked: status.lockState === 'locked',
    plainHiddenBecauseLocked: !revealPlain,
    hasPendingBatch: Boolean(pendingBatch),
    pendingBatchNumber: pendingBatch?.batchNumber ?? null,
    totalQueuedCount: items.length,
    offloadQueuedCount,
    deleteQueuedCount,
    eligibleCount,
    reclaimableBytes,
    skippedCount,
    items
  };
}

/**
 * Executes all eligible items in the operation queue (both Cloud Archive offload & Permanent Delete).
 * Strictly requires vault to be in LOCKED quiescent state before touching any `.c9r` file.
 */
export async function executeOffloadQueue(
  db: VaultDatabase,
  thumbStore: EncryptedThumbnailStore,
  appDataDir: string,
  vaultId: string
): Promise<OffloadExecuteResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'locked') {
    throw new Error('安全限制：只有在保险库锁定（静止态）时才允许对密文目录执行写操作');
  }

  const queueDetail = getOffloadQueueDetail(db, vaultId);
  if (queueDetail.hasPendingBatch) {
    throw new Error(
      `安全限制：当前存在待上传批次 #${queueDetail.pendingBatchNumber}，请先确认上传或作废该批次后再执行队列`
    );
  }

  const offloadIds = queueDetail.items
    .filter((i) => i.action === 'offload')
    .map((i) => i.mediaId);
  const deleteItems = queueDetail.items.filter((i) => i.action === 'delete');

  let offloadedIds: string[] = [];
  let reclaimedBytes = 0;
  const skipped: Array<{ mediaId: string; fileName: string; reason: string }> = [];

  if (offloadIds.length > 0) {
    const offloadRes = await offloadMediaToCloud(db, appDataDir, vaultId, offloadIds);
    offloadedIds = offloadRes.offloadedIds;
    reclaimedBytes += offloadRes.reclaimedBytes;
    skipped.push(...offloadRes.skipped);
  }

  const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
  const confirmedEntries = latestSnap ? db.getSnapshotEntriesMap(latestSnap.id) : new Map();
  const cipherRoot = path.resolve(vault.cipherRootPath);

  const deletedIds: string[] = [];
  let deletedBytes = 0;
  let pendingCloudDeleteCipherCount = 0;

  for (const item of deleteItems) {
    const media = db.getMediaById(item.mediaId);
    if (!media || media.lifecycleState === 'deleted') continue;

    if (!item.eligible) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: media.fileName,
        reason: item.skipMessage ?? '不符合安全删除条件'
      });
      continue;
    }

    const isLocalFile = media.lifecycleState === 'active' && media.storageTier === 'local';
    if (isLocalFile) {
      if (!item.cipherRelPath || isCriticalCipherMeta(item.cipherRelPath)) {
        skipped.push({
          mediaId: item.mediaId,
          fileName: media.fileName,
          reason: '密文路径无效或命中关键元数据保护规则'
        });
        continue;
      }
      const fullCipherPath = path.resolve(cipherRoot, item.cipherRelPath);
      if (!fullCipherPath.startsWith(cipherRoot + path.sep) || !fs.existsSync(fullCipherPath)) {
        skipped.push({
          mediaId: item.mediaId,
          fileName: media.fileName,
          reason: '本地密文文件已不存在'
        });
        continue;
      }
      try {
        const stat = fs.statSync(fullCipherPath);
        fs.unlinkSync(fullCipherPath);
        // If this was a Cryptomator long-filename file (`<hash>.c9r/contents.c9r`),
        // also clean up sibling `name.c9s` and the now-empty `.c9r` directory on permanent delete
        // so Cryptomator never retains a ghost entry when unlocked.
        if (path.basename(fullCipherPath) === 'contents.c9r') {
          const parentDir = path.dirname(fullCipherPath);
          const siblingName = path.join(parentDir, 'name.c9s');
          if (fs.existsSync(siblingName)) {
            fs.unlinkSync(siblingName);
          }
          try {
            if (fs.readdirSync(parentDir).length === 0) {
              fs.rmdirSync(parentDir);
            }
          } catch {
            // ignore if directory still has other files
          }
        }
        deletedBytes += stat.size;
        reclaimedBytes += stat.size;
      } catch (err) {
        skipped.push({
          mediaId: item.mediaId,
          fileName: media.fileName,
          reason: err instanceof Error ? err.message : '删除本地密文失败'
        });
        continue;
      }
    }

    if (item.cipherRelPath && confirmedEntries.has(item.cipherRelPath)) {
      pendingCloudDeleteCipherCount += 1;
    }
    deletedIds.push(item.mediaId);
    thumbStore.delete(item.mediaId);
  }

  if (deletedIds.length > 0) {
    db.markMediaDeleted(vaultId, deletedIds);
  }

  const manifest = syncRetainedManifestFile(db, appDataDir, vaultId);

  safeLog.info('MediaOffload', 'Executed locked operation queue', {
    vaultId,
    offloadedCount: offloadedIds.length,
    deletedCount: deletedIds.length,
    reclaimedBytes,
    pendingCloudDeleteCipherCount,
    skippedCount: skipped.length
  });

  return {
    offloadedIds,
    deletedIds,
    reclaimedBytes,
    deletedBytes,
    pendingCloudDeleteCipherCount,
    skipped,
    retainedManifestPath: manifest.manifestFilePath
  };
}

/**
 * Permanently deletes cloud-archived or missing media records from the authoritative retained set.
 * - Marks `lifecycle_state = 'deleted'` and removes thumbnails.
 * - Removes their entries from `offloaded_ciphers` so the next cipher batch scan will emit
 *   `diffType = 'deleted'` for any `.c9r` still present in the confirmed cloud snapshot,
 *   prompting the user to delete them from Baidu Netdisk as well.
 * - Immediately updates the authoritative retained manifest (excluding deleted items).
 */
export function permanentlyDeleteCloudOrMissingMedia(
  db: VaultDatabase,
  thumbStore: EncryptedThumbnailStore,
  appDataDir: string,
  vaultId: string,
  mediaIds: string[]
): PermanentDeleteCloudResult {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
  const confirmedEntries = latestSnap ? db.getSnapshotEntriesMap(latestSnap.id) : new Map();

  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  let pendingCloudDeleteCipherCount = 0;

  for (const mediaId of Array.from(new Set(mediaIds))) {
    const item = db.getMediaById(mediaId);
    if (!item || item.vaultId !== vaultId || item.lifecycleState === 'deleted') {
      failedIds.push(mediaId);
      continue;
    }

    // Only cloud_archived or missing items should use this path; active local items must use safeDeleteMediaFiles
    if (item.lifecycleState === 'active' && item.storageTier !== 'cloud_archived') {
      failedIds.push(mediaId);
      continue;
    }

    if (item.cipherMapping && confirmedEntries.has(item.cipherMapping.cipherRelPath)) {
      pendingCloudDeleteCipherCount += 1;
    }

    deletedIds.push(mediaId);
    thumbStore.delete(mediaId);
  }

  if (deletedIds.length > 0) {
    db.markMediaDeleted(vaultId, deletedIds);
  }

  const manifest = syncRetainedManifestFile(db, appDataDir, vaultId);

  safeLog.info('MediaOffload', 'Permanently deleted cloud-archived or missing media records', {
    vaultId,
    deletedCount: deletedIds.length,
    pendingCloudDeleteCipherCount
  });

  return {
    deletedIds,
    failedIds,
    pendingCloudDeleteCipherCount,
    retainedManifestPath: manifest.manifestFilePath
  };
}
