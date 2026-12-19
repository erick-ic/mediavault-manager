import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BatchUploadStagingResult,
  ChangeBatchDetail,
  CipherDiffType,
  CreateChangeBatchResult
} from '../../../shared/types';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import { normalizePathForCompare, resolveContainedRealPathSync } from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';
import { matchAndSaveCipherMappings } from './cipherMatcher';
import { isCriticalCipherMeta } from './cipherMeta';
import { runWithConcurrency, withVaultLock } from './concurrency';
import { shouldIgnoreEntry } from './mediaProcessor';

interface ScannedCipherFile {
  fullPath: string;
  cipherRelPath: string;
  fileSize: number;
  mtimeMs: number;
  isCriticalMeta: boolean;
}

export async function generateCipherChangeBatch(
  db: VaultDatabase,
  vaultId: string,
  options?: { allowUnlocked?: boolean; concurrency?: number }
): Promise<CreateChangeBatchResult> {
  return withVaultLock(vaultId, async () => {
    const vault = db.getVault(vaultId);
    if (!vault) {
      throw new Error('保险库不存在');
    }

    const status = inspectVaultStatus(vault);
    if (!status.cipherRootExists) {
      throw new Error('找不到底层加密仓库目录，请检查保险库路径配置');
    }

    // Quiescent gate: enforce locked state by default so cipher files are consistent
    if (status.lockState === 'unlocked' && !options?.allowUnlocked) {
      return {
        batch: null,
        noChanges: false,
        blockedBecauseUnlocked: true,
        message:
          '保险库当前处于解锁状态。为避免写入未落盘导致密文不一致，建议先在 Cryptomator 中锁定保险库后再生成加密变更批次。'
      };
    }

    const discovered: ScannedCipherFile[] = [];
    const folderCounter = { total: 0, insideD: 0 };
    await walkCipherDir(vault.cipherRootPath, vault.cipherRootPath, discovered, folderCounter);

    const baseSnap = db.getLatestConfirmedSnapshot(vaultId);
    const baseMap = baseSnap ? db.getSnapshotEntriesMap(baseSnap.id) : new Map();

    // Compute hashes with bounded concurrency; reuse baseline SHA-256 when (size, mtime) unchanged
    const concurrency = options?.concurrency ?? 4;
    const entries: Array<{
      cipherRelPath: string;
      fileSize: number;
      mtimeMs: number;
      cipherSha256: string;
      isCriticalMeta: boolean;
    }> = new Array(discovered.length);

    await runWithConcurrency(discovered, concurrency, async (file, idx) => {
      const baseEntry = baseMap.get(file.cipherRelPath);
      let cipherSha256: string;

      if (
        baseEntry &&
        baseEntry.fileSize === file.fileSize &&
        Math.abs(baseEntry.mtimeMs - file.mtimeMs) < 2
      ) {
        cipherSha256 = baseEntry.cipherSha256;
      } else {
        cipherSha256 = await sha256File(file.fullPath);
      }

      entries[idx] = {
        cipherRelPath: file.cipherRelPath,
        fileSize: file.fileSize,
        mtimeMs: file.mtimeMs,
        cipherSha256,
        isCriticalMeta: file.isCriticalMeta
      };
    });

    // Re-verify quiescent locked state after potentially long hashing pass
    if (!options?.allowUnlocked && inspectVaultStatus(vault).lockState === 'unlocked') {
      return {
        batch: null,
        noChanges: false,
        blockedBecauseUnlocked: true,
        message:
          '检测到保险库在扫描密文期间被解锁，已中止生成变更批次以避免记录不一致的密文快照。请重新锁定后再试。'
      };
    }

    // Compute cipher diffs relative to last confirmed baseline.
    const offloadedMap = db.getOffloadedCiphersMap(vaultId);
    const restoredFromOffload: string[] = [];

    const diffs: Array<{
      cipherRelPath: string;
      diffType: CipherDiffType;
      fileSize: number;
      cipherSha256: string | null;
      isCriticalMeta: boolean;
    }> = [];

    const currentPathSet = new Set<string>();
    for (const e of entries) {
      currentPathSet.add(e.cipherRelPath);
      const offEntry = offloadedMap.get(e.cipherRelPath);
      if (offEntry) {
        // Only treat an offloaded ciphertext as restored when its size & SHA-256 match the authoritative offloaded record
        const sizeOk = e.fileSize === offEntry.fileSize;
        const shaOk = !offEntry.cipherSha256 || e.cipherSha256 === offEntry.cipherSha256;
        if (sizeOk && shaOk) {
          restoredFromOffload.push(e.cipherRelPath);
        } else {
          throw new Error(
            `安全拦截：已云端归档的密文 ${e.cipherRelPath} 在本地出现同名文件，但其大小或 SHA-256 与云端归档记录不一致，可能是损坏或不完整的下载文件。请先移除该异常文件后再扫描。`
          );
        }
      }
      const prev = baseMap.get(e.cipherRelPath);
      if (!prev) {
        diffs.push({
          cipherRelPath: e.cipherRelPath,
          diffType: 'added',
          fileSize: e.fileSize,
          cipherSha256: e.cipherSha256,
          isCriticalMeta: e.isCriticalMeta
        });
      } else if (prev.cipherSha256 !== e.cipherSha256 || prev.fileSize !== e.fileSize) {
        diffs.push({
          cipherRelPath: e.cipherRelPath,
          diffType: 'modified',
          fileSize: e.fileSize,
          cipherSha256: e.cipherSha256,
          isCriticalMeta: e.isCriticalMeta
        });
      }
    }

    // Carry forward offloaded entries into the snapshot entries list while emitting real deletes
    const snapshotEntries = [...entries];
    for (const [relPath, prev] of baseMap.entries()) {
      if (shouldIgnoreEntry(path.posix.basename(relPath))) {
        continue;
      }
      if (!currentPathSet.has(relPath)) {
        if (offloadedMap.has(relPath)) {
          snapshotEntries.push({
            cipherRelPath: relPath,
            fileSize: prev.fileSize,
            mtimeMs: prev.mtimeMs,
            cipherSha256: prev.cipherSha256,
            isCriticalMeta: prev.isCriticalMeta
          });
        } else {
          diffs.push({
            cipherRelPath: relPath,
            diffType: 'deleted',
            fileSize: prev.fileSize,
            cipherSha256: prev.cipherSha256,
            isCriticalMeta: prev.isCriticalMeta
          });
        }
      }
    }

    // Check pending batch gate BEFORE mutating offloaded_ciphers or media_cipher_mappings
    const existingPending = db
      .listChangeBatches(vaultId)
      .find((b) => b.status === 'pending_upload');
    if (existingPending) {
      const pendingMap = db.getSnapshotEntriesMap(existingPending.targetSnapshotId);
      let identicalToPending = pendingMap.size === snapshotEntries.length;
      if (identicalToPending) {
        for (const e of snapshotEntries) {
          const p = pendingMap.get(e.cipherRelPath);
          if (!p || p.fileSize !== e.fileSize || p.cipherSha256 !== e.cipherSha256) {
            identicalToPending = false;
            break;
          }
        }
      }

      if (identicalToPending) {
        return {
          batch: null,
          noChanges: true,
          blockedBecausePending: true,
          existingPendingBatchId: existingPending.id,
          message: `已存在待上传批次 #${existingPending.batchNumber}，本地密文较该批次无任何新增变化，无需重复生成。`
        };
      }

      return {
        batch: null,
        noChanges: false,
        blockedBecausePending: true,
        existingPendingBatchId: existingPending.id,
        message: `当前已存在待上传批次 #${existingPending.batchNumber}，且本地密文又有新变动。为避免重复批次导致明文关联遗漏，请先确认上传或作废批次 #${existingPending.batchNumber} 后再重新扫描。`
      };
    }

    if (restoredFromOffload.length > 0) {
      db.restoreOffloadedByCipherPaths(vaultId, restoredFromOffload);
    }

    // Refresh single-file media <-> cipher mappings with verified SHA-256s
    matchAndSaveCipherMappings(
      db,
      vaultId,
      entries.map((e) => ({
        cipherRelPath: e.cipherRelPath,
        fileSize: e.fileSize,
        mtimeMs: e.mtimeMs,
        cipherSha256: e.cipherSha256
      }))
    );

    const unbackedMediaIds = db.getUnbackedActiveMediaIds(vaultId);
    const noiseCipherSet = db.getSystemNoiseCipherSet(vaultId);

    if (
      diffs.length > 0 &&
      unbackedMediaIds.length === 0 &&
      diffs.every((d) => !d.isCriticalMeta && noiseCipherSet.has(d.cipherRelPath))
    ) {
      return {
        batch: null,
        noChanges: true,
        message: `仅检测到 ${diffs.length} 个 macOS 系统缓存文件（如 .DS_Store）发生变动，无实际媒体或关键目录骨架变化，已自动忽略，无需创建上传批次。`
      };
    }

    if (diffs.length === 0) {
      if (baseSnap && unbackedMediaIds.length > 0) {
        const reconciled = db.reconcileUnbackedMediaToLatestConfirmedBatch(vaultId);
        return {
          batch: null,
          noChanges: true,
          message: `底层密文目录与上次已确认基线完全一致（无新增/修改/删除），已自动校准 ${reconciled} 项媒体的已上传状态，无需创建新批次。`
        };
      }
      return {
        batch: null,
        noChanges: true,
        message: '底层密文目录与上次已确认基线完全一致（无任何密文变动），无需创建新批次。'
      };
    }

    // Only link unbacked media items into the batch when the batch actually uploads new/modified files
    const hasUploadDiffs = diffs.some((d) => d.diffType === 'added' || d.diffType === 'modified');
    const linkedMediaIds = hasUploadDiffs ? unbackedMediaIds : [];

    const batch = db.createCipherChangeBatch({
      vaultId,
      baseSnapshotId: baseSnap?.id ?? null,
      entries: snapshotEntries,
      diffs,
      linkedMediaIds,
      totalFolders: folderCounter.total,
      dFolders: folderCounter.insideD
    });

    safeLog.info('CipherScanner', 'Generated cipher change batch', {
      vaultId,
      batchNumber: batch.batchNumber,
      added: batch.cipherAddedCount,
      modified: batch.cipherModifiedCount,
      deleted: batch.cipherDeletedCount,
      linkedPlainCount: batch.plainCount
    });

    return {
      batch,
      noChanges: false,
      message: `已生成批次 #${batch.batchNumber}：密文新增 ${batch.cipherAddedCount}、修改 ${batch.cipherModifiedCount}、删除 ${batch.cipherDeletedCount}，关联明文媒体 ${batch.plainCount} 项。`
    };
  });
}

/**
 * Exports a strictly privacy-safe cipher-only manifest (zero plaintext filenames or paths).
 */
export function formatCipherManifestMarkdown(detail: ChangeBatchDetail): string {
  const { batch, cipherDiffs } = detail;
  const lines: string[] = [
    `# MediaVault 加密变更清单 — 批次 #${batch.batchNumber}`,
    '',
    `- **生成时间**：${batch.createdAt}`,
    `- **状态**：${batch.status}`,
    `- **关联明文媒体数量**：${batch.plainCount} 项（明文信息已脱敏，不写入此清单）`,
    `- **密文变更统计**：新增 ${batch.cipherAddedCount} / 修改 ${batch.cipherModifiedCount} / 删除 ${batch.cipherDeletedCount}`,
    `- **预计上传密文总字节**：${batch.cipherUploadBytes} bytes`,
    ''
  ];

  if (batch.userNote) {
    lines.push(`- **备注**：${batch.userNote}`, '');
  }

  lines.push('| 变更类型 | 关键元数据 | 密文相对路径 | 大小 (Bytes) | 密文 SHA-256 |');
  lines.push('|---|---|---|---|---|');
  for (const d of cipherDiffs) {
    lines.push(
      `| ${d.diffType} | ${d.isCriticalMeta ? '是' : '否'} | \`${d.cipherRelPath}\` | ${d.fileSize} | \`${d.cipherSha256 ?? '-'}\` |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function formatLocalTimestampForFolder(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function allocateUniqueDir(parentDir: string, baseName: string): Promise<string> {
  await fs.mkdir(parentDir, { recursive: true });
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = path.join(parentDir, suffix === 0 ? baseName : `${baseName}-${suffix}`);
    try {
      await fs.mkdir(candidate);
      return candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error('无法在下载目录创建唯一的增量上传文件夹，请稍后重试');
}

/**
 * Stages all added and modified ciphertext files from a batch into a pure-ciphertext
 * directory tree under baseDir (e.g. ~/Downloads), preserving exact Cryptomator relative paths.
 * Verifies vault lock state, source file sizes against the batch snapshot, and critical metadata presence.
 */
export async function stageBatchUploadDirectory(
  db: VaultDatabase,
  batchId: string,
  baseDir: string,
  assertPathSafe?: (targetPath: string) => void
): Promise<BatchUploadStagingResult> {
  const detail = db.getChangeBatchDetail(batchId, false);
  if (!detail) {
    throw new Error('未找到对应的上传批次');
  }

  const vault = db.getVault(detail.batch.vaultId);
  if (!vault) {
    throw new Error('未找到对应的保险库配置');
  }

  const status = inspectVaultStatus(vault);
  if (status.lockState === 'unlocked') {
    throw new Error('安全限制：打包增量上传目录前请先在 Cryptomator 中锁定保险库，防止密文在复制中途发生变动');
  }

  const uploadDiffs = detail.cipherDiffs.filter(
    (d) => d.diffType === 'added' || d.diffType === 'modified'
  );
  const hasAdded = uploadDiffs.some((d) => d.diffType === 'added');
  const hasModified = uploadDiffs.some((d) => d.diffType === 'modified');
  const deletedCount = detail.cipherDiffs.filter((d) => d.diffType === 'deleted').length;

  if (uploadDiffs.length === 0) {
    throw new Error('本批次没有需要上传的新增或修改密文文件（仅包含删除项）');
  }

  const cipherRoot = path.resolve(vault.cipherRootPath);
  try {
    const stat = await fs.stat(cipherRoot);
    if (!stat.isDirectory()) {
      throw new Error('底层加密仓库目录不存在');
    }
  } catch {
    throw new Error('找不到底层加密仓库目录，请检查保险库路径配置');
  }

  const splitByDiffType = hasModified;
  const addedDirName = splitByDiffType && hasAdded ? '1-直接上传-新增密文' : null;
  const modifiedDirName = splitByDiffType
    ? hasAdded
      ? '2-先删网盘旧文件再传-修改密文'
      : '先删网盘旧文件再传-修改密文'
    : null;

  const folderName = `MediaVault-Upload-Batch-${detail.batch.batchNumber}-${formatLocalTimestampForFolder(new Date())}`;
  const candidateCheck = path.join(baseDir, folderName);
  assertPathSafe?.(candidateCheck);

  const stagingDir = await allocateUniqueDir(baseDir, folderName);
  const resolvedStaging = path.resolve(stagingDir);

  let clonedCount = 0;
  let copiedCount = 0;
  let addedStagedCount = 0;
  let modifiedStagedCount = 0;
  let missingCount = 0;
  let totalBytes = 0;
  const missingCriticalMeta: string[] = [];

  const concurrency = Math.min(8, Math.max(1, uploadDiffs.length));

  try {
    await runWithConcurrency(uploadDiffs, concurrency, async (diff) => {
      const src = resolveContainedRealPathSync(cipherRoot, diff.cipherRelPath, {
        requireExists: true,
        rejectSymlink: true
      });
      const bucketDir =
        diff.diffType === 'modified'
          ? modifiedDirName
            ? path.join(resolvedStaging, modifiedDirName)
            : resolvedStaging
          : addedDirName
            ? path.join(resolvedStaging, addedDirName)
            : resolvedStaging;
      const dest = path.resolve(bucketDir, diff.cipherRelPath);
      const cmpBucket = normalizePathForCompare(bucketDir);
      const cmpDest = normalizePathForCompare(dest);

      if (!src || !cmpDest.startsWith(cmpBucket + path.sep)) {
        missingCount += 1;
        if (diff.isCriticalMeta) missingCriticalMeta.push(diff.cipherRelPath);
        return;
      }

      let srcStat;
      try {
        srcStat = await fs.stat(src);
        if (!srcStat.isFile()) {
          missingCount += 1;
          if (diff.isCriticalMeta) missingCriticalMeta.push(diff.cipherRelPath);
          return;
        }
      } catch {
        missingCount += 1;
        if (diff.isCriticalMeta) missingCriticalMeta.push(diff.cipherRelPath);
        return;
      }

      if (srcStat.size !== diff.fileSize) {
        throw new Error(
          `安全拦截：本地密文 ${diff.cipherRelPath} 的大小（${srcStat.size} B）与批次记录（${diff.fileSize} B）不一致，说明保险库在建批后发生了变动。请先作废旧批次后重新扫描生成。`
        );
      }

      await fs.mkdir(path.dirname(dest), { recursive: true });

      try {
        await fs.copyFile(src, dest, fsConstants.COPYFILE_FICLONE_FORCE);
        clonedCount += 1;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          code === 'ENOTSUP' ||
          code === 'EXDEV' ||
          code === 'EINVAL' ||
          code === 'ENOSYS' ||
          code === 'EOPNOTSUPP' ||
          code === 'EPERM'
        ) {
          await fs.copyFile(src, dest);
          copiedCount += 1;
        } else {
          throw err;
        }
      }

      if (diff.diffType === 'modified') {
        modifiedStagedCount += 1;
      } else {
        addedStagedCount += 1;
      }
      totalBytes += srcStat.size;
    });

    if (missingCriticalMeta.length > 0) {
      throw new Error(
        `安全拦截：本批次包含的 ${missingCriticalMeta.length} 个关键元数据文件在本地缺失（如 ${missingCriticalMeta[0]}），打包结果将不完整，已中止导出。`
      );
    }
  } catch (err) {
    await fs.rm(resolvedStaging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const stagedCount = clonedCount + copiedCount;
  if (stagedCount === 0) {
    await fs.rm(resolvedStaging, { recursive: true, force: true }).catch(() => {});
    throw new Error('本地保险库中未找到本批次对应的密文文件，无法生成增量上传目录');
  }

  safeLog.info('CipherScanner', 'Staged incremental upload directory', {
    vaultId: vault.id,
    batchNumber: detail.batch.batchNumber,
    stagedCount,
    addedStagedCount,
    modifiedStagedCount,
    splitByDiffType,
    clonedCount,
    copiedCount,
    missingCount,
    deletedCount,
    totalBytes
  });

  return {
    stagingDir: resolvedStaging,
    batchNumber: detail.batch.batchNumber,
    stagedCount,
    addedStagedCount,
    modifiedStagedCount,
    splitByDiffType,
    addedDirName: addedStagedCount > 0 ? addedDirName : null,
    modifiedDirName: modifiedStagedCount > 0 ? modifiedDirName : null,
    clonedCount,
    copiedCount,
    missingCount,
    deletedCount,
    totalBytes
  };
}

async function walkCipherDir(
  rootDir: string,
  currentDir: string,
  out: ScannedCipherFile[],
  folderCounter: { total: number; insideD: number }
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'IO_ERROR';
    // Never swallow directory read errors during cipher batch scanning:
    // treating an unreadable subtree as empty would emit false `deleted` diffs!
    throw new Error(`底层加密目录读取失败（${code}），已中止扫描以防误判删除`);
  }

  for (const entry of entries) {
    if (shouldIgnoreEntry(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      folderCounter.total += 1;
      const relDir = path.relative(rootDir, fullPath).split(path.sep).join('/');
      if (relDir.startsWith('d/')) {
        folderCounter.insideD += 1;
      }
      await walkCipherDir(rootDir, fullPath, out, folderCounter);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(fullPath);
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
        out.push({
          fullPath,
          cipherRelPath: relPath,
          fileSize: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
          isCriticalMeta: isCriticalCipherMeta(relPath)
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? 'IO_ERROR';
        throw new Error(`密文文件读取失败（${code}），已中止扫描以确保快照完整`);
      }
    }
  }
}
