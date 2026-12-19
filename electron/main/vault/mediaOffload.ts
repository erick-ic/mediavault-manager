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
import { withVaultLock } from '../scanner/concurrency';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import { resolveContainedRealPathSync } from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';
import { syncRetainedManifestFile } from '../storage/retainedManifest';
import type { EncryptedThumbnailStore } from '../storage/thumbnailStore';
import { inspectVaultStatus } from './vaultManager';

function redactNameIfLocked(
  fileName: string,
  cipherRelPath: string | null,
  revealPlain: boolean
): string {
  if (revealPlain) return fileName;
  if (cipherRelPath) return path.posix.basename(cipherRelPath);
  return '已锁定加密文件';
}

/**
 * Dry-run preflight check for offloading confirmed backed-up media to cloud-archived state.
 * Enforces all safety gates:
 * - active + local storage tier
 * - backup_state === 'backed_up_confirmed'
 * - exact 1-to-1 cipher mapping (never candidate/ambiguous)
 * - never critical Cryptomator metadata
 * - present in the latest confirmed cloud snapshot with matching size
 * - local .c9r file exists on disk with matching size (and is not a symlink)
 */
export function previewOffloadMedia(
  db: VaultDatabase,
  vaultId: string,
  mediaIds: string[],
  preloadedConfirmedEntries?: Map<
    string,
    { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }
  >
): OffloadPreviewResult {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  const pendingBatch = db
    .listChangeBatches(vaultId)
    .find((b) => b.status === 'pending_upload');

  const confirmedEntries =
    preloadedConfirmedEntries ??
    (() => {
      const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
      return latestSnap
        ? db.getSnapshotEntriesMap(latestSnap.id)
        : new Map<string, { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }>();
    })();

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

    const fullCipherPath = resolveContainedRealPathSync(cipherRoot, mapping.cipherRelPath, {
      requireExists: true,
      rejectSymlink: true
    });
    if (!fullCipherPath) {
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

    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullCipherPath);
    } catch {
      skippedCount += 1;
      items.push({
        mediaId: media.id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        cipherRelPath: mapping.cipherRelPath,
        cipherFileSize: mapping.cipherFileSize,
        eligible: false,
        skipReason: 'local_cipher_missing',
        skipMessage: '无法读取本地密文文件状态'
      });
      continue;
    }

    if (!stat.isFile() || stat.size !== snapEntry.fileSize) {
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
 * Internal offload implementation (must be called under `withVaultLock(vaultId)`).
 * Uses write-ahead DB persistence per item so a mid-loop error or crash NEVER leaves
 * an unlinked `.c9r` untracked as `local` (which would otherwise cause false cloud deletions).
 */
async function offloadMediaToCloudUnlocked(
  db: VaultDatabase,
  appDataDir: string,
  vaultId: string,
  mediaIds: string[],
  options?: {
    syncManifest?: boolean;
    confirmedEntries?: Map<string, { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }>;
    revealPlainInSkipped?: boolean;
  }
): Promise<OffloadExecuteResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'locked') {
    throw new Error('安全限制：释放本地密文前，请先在 Cryptomator 中锁定保险库');
  }

  const confirmedEntries =
    options?.confirmedEntries ??
    (() => {
      const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
      return latestSnap
        ? db.getSnapshotEntriesMap(latestSnap.id)
        : new Map<string, { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }>();
    })();

  const preview = previewOffloadMedia(db, vaultId, mediaIds, confirmedEntries);
  if (preview.hasPendingBatch) {
    throw new Error(
      `安全限制：当前存在待上传批次 #${preview.pendingBatchNumber}，请先确认上传或作废该批次后再执行云端冷归档`
    );
  }

  const cipherRoot = path.resolve(vault.cipherRootPath);
  const revealPlain = Boolean(options?.revealPlainInSkipped);

  const skipped: Array<{ mediaId: string; fileName: string; reason: string }> = [];
  const offloadedIds: string[] = [];
  let reclaimedBytes = 0;

  for (const item of preview.items) {
    const displayName = redactNameIfLocked(item.fileName, item.cipherRelPath, revealPlain);

    if (!item.eligible || !item.cipherRelPath || !item.cipherFileSize) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: item.skipMessage ?? '不符合释放条件'
      });
      continue;
    }

    if (isCriticalCipherMeta(item.cipherRelPath)) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '命中关键元数据保护规则，已拦截'
      });
      continue;
    }

    // Re-check vault lock state immediately before touching each ciphertext file
    if (inspectVaultStatus(vault).lockState !== 'locked') {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '检测到保险库在执行中途被解锁，已中止剩余释放操作'
      });
      break;
    }

    const fullCipherPath = resolveContainedRealPathSync(cipherRoot, item.cipherRelPath, {
      requireExists: true,
      rejectSymlink: true
    });
    if (!fullCipherPath) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '本地密文文件已不存在'
      });
      continue;
    }

    const snapEntry = confirmedEntries.get(item.cipherRelPath);
    if (!snapEntry) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '最新已确认快照中未找到该密文'
      });
      continue;
    }

    // Strict pre-delete SHA-256 verification against confirmed cloud snapshot
    let actualSha: string;
    try {
      actualSha = await sha256File(fullCipherPath);
    } catch {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '读取本地密文计算校验和失败，为防误删已跳过'
      });
      continue;
    }

    if (actualSha !== snapEntry.cipherSha256) {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '本地密文 SHA-256 与已确认云端快照不一致，为防数据丢失已拦截'
      });
      continue;
    }

    // Re-verify lock state after potentially long SHA-256 read
    if (inspectVaultStatus(vault).lockState !== 'locked') {
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '检测到保险库在校验中途被解锁，已中止剩余释放操作'
      });
      break;
    }

    // Write-ahead DB persistence: record offloaded state BEFORE unlinking disk file;
    // roll back DB record if unlink fails.
    db.markMediaOffloaded(vaultId, [
      {
        mediaId: item.mediaId,
        cipherRelPath: item.cipherRelPath,
        cipherFileSize: snapEntry.fileSize,
        cipherSha256: snapEntry.cipherSha256
      }
    ]);

    try {
      fs.unlinkSync(fullCipherPath);
      offloadedIds.push(item.mediaId);
      reclaimedBytes += snapEntry.fileSize;
    } catch {
      db.rollbackMediaOffload(vaultId, item.mediaId, item.cipherRelPath);
      skipped.push({
        mediaId: item.mediaId,
        fileName: displayName,
        reason: '删除本地密文失败，已自动回滚归档记录'
      });
    }
  }

  let retainedManifestPath: string | null = null;
  if (options?.syncManifest !== false) {
    const manifest = syncRetainedManifestFile(db, appDataDir, vaultId);
    retainedManifestPath = manifest.manifestFilePath;
  }

  safeLog.info('MediaOffload', 'Completed cloud archive offload', {
    vaultId,
    offloadedCount: offloadedIds.length,
    reclaimedBytes,
    skippedCount: skipped.length
  });

  return {
    offloadedIds,
    reclaimedBytes,
    skipped,
    retainedManifestPath
  };
}

/**
 * Executes Cloud Archive (Offload):
 * Serialized per vault with write-ahead persistence and strict SHA-256 verification.
 */
export async function offloadMediaToCloud(
  db: VaultDatabase,
  appDataDir: string,
  vaultId: string,
  mediaIds: string[]
): Promise<OffloadExecuteResult> {
  return withVaultLock(vaultId, () =>
    offloadMediaToCloudUnlocked(db, appDataDir, vaultId, mediaIds, { syncManifest: true })
  );
}

/**
 * Returns full details of the persisted operation queue (both Cloud Archive offload & Permanent Delete)
 * for a vault.
 */
export function getOffloadQueueDetail(
  db: VaultDatabase,
  vaultId: string,
  options?: {
    allowLockedPlainReveal?: boolean;
    preloadedConfirmedEntries?: Map<
      string,
      { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }
    >;
  }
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
  const offloadPreview = previewOffloadMedia(
    db,
    vaultId,
    offloadIds,
    options?.preloadedConfirmedEntries
  );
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
        media.contentSha256,
        mapping.candidateCount
      )
    ) {
      eligible = false;
      skipReason = 'ambiguous_mapping';
      skipMessage = `存在 ${mapping.candidateCount} 个同体积候选密文（含不同内容或未索引文件），为防误删已自动跳过`;
    } else if (isCriticalCipherMeta(mapping.cipherRelPath)) {
      eligible = false;
      skipReason = 'critical_meta';
      skipMessage = '命中关键元数据保护规则，禁止删除';
    } else {
      const fullCipherPath = resolveContainedRealPathSync(cipherRoot, mapping.cipherRelPath, {
        requireExists: true,
        rejectSymlink: true
      });
      if (!fullCipherPath) {
        eligible = false;
        skipReason = 'local_cipher_missing';
        skipMessage = '本地密文文件不存在，请先刷新图库索引';
      } else {
        try {
          const stat = fs.statSync(fullCipherPath);
          if (!stat.isFile() || stat.size !== mapping.cipherFileSize) {
            eligible = false;
            skipReason = 'size_mismatch';
            skipMessage = '本地密文大小与索引映射不一致，为防误删已跳过';
          } else {
            actualCipherSize = stat.size;
          }
        } catch {
          eligible = false;
          skipReason = 'local_cipher_missing';
          skipMessage = '无法读取本地密文文件状态';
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
  vaultId: string,
  options?: { allowLockedPlainReveal?: boolean }
): Promise<OffloadExecuteResult> {
  return withVaultLock(vaultId, async () => {
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('保险库不存在');

    const status = inspectVaultStatus(vault);
    if (status.lockState !== 'locked') {
      throw new Error('安全限制：只有在保险库锁定（静止态）时才允许对密文目录执行写操作');
    }

    const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
    const confirmedEntries = latestSnap
      ? db.getSnapshotEntriesMap(latestSnap.id)
      : new Map<string, { fileSize: number; cipherSha256: string; isCriticalMeta: boolean }>();

    const queueDetail = getOffloadQueueDetail(db, vaultId, {
      allowLockedPlainReveal: options?.allowLockedPlainReveal,
      preloadedConfirmedEntries: confirmedEntries
    });
    if (queueDetail.hasPendingBatch) {
      throw new Error(
        `安全限制：当前存在待上传批次 #${queueDetail.pendingBatchNumber}，请先确认上传或作废该批次后再执行队列`
      );
    }

    const revealPlain = Boolean(options?.allowLockedPlainReveal);
    const offloadIds = queueDetail.items
      .filter((i) => i.action === 'offload')
      .map((i) => i.mediaId);
    const deleteItems = queueDetail.items.filter((i) => i.action === 'delete');

    let offloadedIds: string[] = [];
    let reclaimedBytes = 0;
    const skipped: Array<{ mediaId: string; fileName: string; reason: string }> = [];

    if (offloadIds.length > 0) {
      const offloadRes = await offloadMediaToCloudUnlocked(db, appDataDir, vaultId, offloadIds, {
        syncManifest: false,
        confirmedEntries,
        revealPlainInSkipped: revealPlain
      });
      offloadedIds = offloadRes.offloadedIds;
      reclaimedBytes += offloadRes.reclaimedBytes;
      skipped.push(...offloadRes.skipped);
    }

    const cipherRoot = path.resolve(vault.cipherRootPath);
    const deletedIds: string[] = [];
    let deletedBytes = 0;
    let pendingCloudDeleteCipherCount = 0;

    for (const item of deleteItems) {
      const media = db.getMediaById(item.mediaId);
      if (!media || media.lifecycleState === 'deleted') continue;

      const displayName = redactNameIfLocked(media.fileName, item.cipherRelPath, revealPlain);

      if (!item.eligible) {
        skipped.push({
          mediaId: item.mediaId,
          fileName: displayName,
          reason: item.skipMessage ?? '不符合安全删除条件'
        });
        continue;
      }

      // Re-verify lock state before each permanent delete (offload step may have taken minutes)
      if (inspectVaultStatus(vault).lockState !== 'locked') {
        skipped.push({
          mediaId: item.mediaId,
          fileName: displayName,
          reason: '检测到保险库已被解锁，已中止剩余永久删除操作'
        });
        break;
      }

      const isLocalFile = media.lifecycleState === 'active' && media.storageTier === 'local';
      if (isLocalFile) {
        if (!item.cipherRelPath || isCriticalCipherMeta(item.cipherRelPath)) {
          skipped.push({
            mediaId: item.mediaId,
            fileName: displayName,
            reason: '密文路径无效或命中关键元数据保护规则'
          });
          continue;
        }
        const fullCipherPath = resolveContainedRealPathSync(cipherRoot, item.cipherRelPath, {
          requireExists: true,
          rejectSymlink: true
        });
        if (!fullCipherPath) {
          skipped.push({
            mediaId: item.mediaId,
            fileName: displayName,
            reason: '本地密文文件已不存在'
          });
          continue;
        }

        try {
          const stat = fs.statSync(fullCipherPath);
          if (!stat.isFile() || (item.cipherFileSize !== null && stat.size !== item.cipherFileSize)) {
            skipped.push({
              mediaId: item.mediaId,
              fileName: displayName,
              reason: '本地密文体积在执行前发生变化，为防误删已拦截'
            });
            continue;
          }

          // Verify SHA-256 whenever we have an authoritative expected cipher hash
          const expectedSha =
            media.cipherMapping?.cipherSha256 ??
            confirmedEntries.get(item.cipherRelPath)?.cipherSha256 ??
            null;
          if (expectedSha) {
            const actualSha = await sha256File(fullCipherPath);
            if (actualSha !== expectedSha) {
              skipped.push({
                mediaId: item.mediaId,
                fileName: displayName,
                reason: '本地密文 SHA-256 与索引记录不一致，为防误删已拦截'
              });
              continue;
            }
          }

          if (inspectVaultStatus(vault).lockState !== 'locked') {
            skipped.push({
              mediaId: item.mediaId,
              fileName: displayName,
              reason: '检测到保险库在校验期间被解锁，已中止剩余删除操作'
            });
            break;
          }

          fs.unlinkSync(fullCipherPath);
          // If this was a Cryptomator long-filename file (`<hash>.c9s/contents.c9r`),
          // also clean up sibling `name.c9s` and the now-empty `.c9s` directory so Cryptomator
          // never retains a ghost entry when unlocked.
          if (path.basename(fullCipherPath) === 'contents.c9r') {
            const parentDir = path.dirname(fullCipherPath);
            if (
              parentDir !== cipherRoot &&
              parentDir.startsWith(cipherRoot + path.sep) &&
              path.basename(parentDir).endsWith('.c9s')
            ) {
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
          }
          deletedBytes += stat.size;
          reclaimedBytes += stat.size;
        } catch {
          skipped.push({
            mediaId: item.mediaId,
            fileName: displayName,
            reason: '删除本地密文失败'
          });
          continue;
        }
      }

      if (item.cipherRelPath && confirmedEntries.has(item.cipherRelPath)) {
        pendingCloudDeleteCipherCount += 1;
      }

      // Commit DB state immediately per item BEFORE deleting encrypted thumbnail
      db.markMediaDeleted(vaultId, [item.mediaId]);
      thumbStore.delete(item.mediaId);
      deletedIds.push(item.mediaId);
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
  });
}

/**
 * Permanently deletes cloud-archived or missing media records from the authoritative retained set.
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

  const pendingBatch = db
    .listChangeBatches(vaultId)
    .find((b) => b.status === 'pending_upload');
  if (pendingBatch) {
    throw new Error(
      `安全限制：当前存在待上传批次 #${pendingBatch.batchNumber}，请先确认上传或作废该批次后再执行永久移除`
    );
  }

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

    if (item.lifecycleState === 'active' && item.storageTier !== 'cloud_archived') {
      failedIds.push(mediaId);
      continue;
    }

    if (item.cipherMapping && confirmedEntries.has(item.cipherMapping.cipherRelPath)) {
      pendingCloudDeleteCipherCount += 1;
    }

    deletedIds.push(mediaId);
  }

  // Commit DB state BEFORE deleting encrypted thumbnails
  if (deletedIds.length > 0) {
    db.markMediaDeleted(vaultId, deletedIds);
    thumbStore.deleteMany(deletedIds);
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
