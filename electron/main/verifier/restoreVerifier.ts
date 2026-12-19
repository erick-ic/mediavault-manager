import { execFile } from 'node:child_process';
import fs, { createReadStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type {
  MediaType,
  SpotCheckProgress,
  SpotCheckResult,
  VerificationIssueItem,
  VerificationMode,
  VerificationOkItem,
  VerificationProgress,
  VerificationReport
} from '../../../shared/types';
import { isCriticalCipherMeta } from '../scanner/cipherMeta';
import { runWithConcurrency } from '../scanner/concurrency';
import {
  FFPROBE_BIN,
  classifyMediaExt,
  isHeifExt,
  probeHeicDimensionsViaSips,
  shouldIgnoreEntry
} from '../scanner/mediaProcessor';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import { isPathOverlapRealSync } from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';

sharp.cache(false);

function sampleFisherYates<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  const copy = [...items];
  for (let i = 0; i < count; i += 1) {
    const j = i + Math.floor(Math.random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

/**
 * Verifies a cipher directory (either the local vault or an isolated restore staging folder)
 * against a confirmed historical CipherSnapshot.
 */
export async function verifyCipherDirectoryAgainstSnapshot(
  db: VaultDatabase,
  vaultId: string,
  snapshotId: string,
  targetDir: string,
  mode: VerificationMode,
  options?: {
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (progress: VerificationProgress) => void;
  }
): Promise<VerificationReport> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const snapshots = db.listConfirmedSnapshots(vaultId);
  const snapInfo = snapshots.find((s) => s.snapshotId === snapshotId);
  if (!snapInfo) {
    throw new Error('找不到指定的已确认历史密文快照');
  }

  const resolvedTarget = path.resolve(targetDir);
  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isDirectory()) {
    throw new Error('目标校验目录不存在或无法读取');
  }

  // Safety boundary: restore staging MUST be completely isolated from live vault cipher & mount directories
  if (mode === 'restore_staging') {
    const overlapsCipher =
      Boolean(vault.cipherRootPath) && isPathOverlapRealSync(resolvedTarget, vault.cipherRootPath);
    const overlapsMount =
      Boolean(vault.mountPointPath) && isPathOverlapRealSync(resolvedTarget, vault.mountPointPath);
    if (overlapsCipher || overlapsMount) {
      throw new Error('安全限制：恢复暂存目录必须与当前正在使用的正式保险库（密文与挂载目录）完全隔离，不允许重合');
    }
  }

  const expectedMap = db.getSnapshotEntriesMap(snapshotId);
  const offloadedMap =
    mode === 'local_check' ? db.getOffloadedCiphersMap(vaultId) : new Map();
  const noiseCipherSet =
    mode === 'local_check' ? db.getSystemNoiseCipherSet(vaultId) : new Set<string>();
  const deletedCipherSet =
    mode === 'local_check' ? db.getDeletedMediaCipherSet(vaultId) : new Set<string>();
  const actualFiles = new Map<string, { fullPath: string; fileSize: number }>();
  await walkAllFiles(resolvedTarget, resolvedTarget, actualFiles);

  const okItems: VerificationOkItem[] = [];
  const issues: VerificationIssueItem[] = [];
  let okCount = 0;
  let offloadedCount = 0;
  let systemNoiseCount = 0;
  let missingCount = 0;
  let corruptedCount = 0;
  let extraCount = 0;

  const expectedList = Array.from(expectedMap.entries()).filter(
    ([relPath]) => !shouldIgnoreEntry(path.posix.basename(relPath))
  );
  const totalFiles = expectedList.length;
  let totalBytes = 0;
  for (const [, exp] of expectedList) {
    totalBytes += exp.fileSize;
  }

  let processedFiles = 0;
  let processedBytes = 0;
  let lastEmitAt = 0;

  const emitProgress = (force = false) => {
    if (!options?.onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 120) return;
    lastEmitAt = now;
    options.onProgress({
      vaultId,
      mode,
      processedFiles,
      totalFiles,
      processedBytes: Math.min(processedBytes, totalBytes),
      totalBytes
    });
  };

  emitProgress(true);

  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 4));

  await runWithConcurrency(
    expectedList,
    concurrency,
    async ([relPath, expected]) => {
      const isMeta = expected.isCriticalMeta || isCriticalCipherMeta(relPath);
      const actual = actualFiles.get(relPath);
      let streamedBytes = 0;

      if (!actual) {
        const offEntry = mode === 'local_check' ? offloadedMap.get(relPath) : undefined;
        const offMatchesExpected =
          Boolean(offEntry) &&
          (!offEntry!.cipherSha256 || offEntry!.cipherSha256 === expected.cipherSha256);
        if (mode === 'local_check' && !isMeta && offMatchesExpected) {
          offloadedCount += 1;
        } else {
          missingCount += 1;
          const isUserDeletedPendingBatch =
            mode === 'local_check' && !isMeta && deletedCipherSet.has(relPath);
          issues.push({
            cipherRelPath: relPath,
            status: 'missing',
            isCriticalMeta: isMeta,
            expectedSize: expected.fileSize,
            actualSize: null,
            reason: isMeta
              ? '缺失关键保险库元数据文件（可能导致无法解锁）'
              : isUserDeletedPendingBatch
                ? '你已主动彻底删除该本地文件，请前往「网盘上传批次」生成新批次以同步删除云端并更新基准'
                : '文件缺失'
          });
        }
      } else if (actual.fileSize !== expected.fileSize) {
        if (mode === 'local_check' && !isMeta && noiseCipherSet.has(relPath)) {
          systemNoiseCount += 1;
        } else {
          corruptedCount += 1;
          issues.push({
            cipherRelPath: relPath,
            status: 'corrupted',
            isCriticalMeta: isMeta,
            expectedSize: expected.fileSize,
            actualSize: actual.fileSize,
            reason: `文件大小不一致（预期 ${expected.fileSize} B，实际 ${actual.fileSize} B）`
          });
        }
      } else {
        let actualSha: string | null = null;
        try {
          actualSha = await sha256File(actual.fullPath, options?.signal, (chunkLen) => {
            streamedBytes += chunkLen;
            processedBytes += chunkLen;
            emitProgress(false);
          });
        } catch (err) {
          if (options?.signal?.aborted || (err instanceof Error && err.message === 'ABORTED')) {
            return;
          }
          actualSha = null;
        }
        if (actualSha !== expected.cipherSha256) {
          if (mode === 'local_check' && !isMeta && noiseCipherSet.has(relPath)) {
            systemNoiseCount += 1;
          } else {
            corruptedCount += 1;
            issues.push({
              cipherRelPath: relPath,
              status: 'corrupted',
              isCriticalMeta: isMeta,
              expectedSize: expected.fileSize,
              actualSize: actual.fileSize,
              reason:
                actualSha === null
                  ? '文件读取失败（可能磁盘 I/O 错误或权限不足）'
                  : '密文 SHA-256 哈希不一致（文件内容已损坏或版本不匹配）'
            });
          }
        } else {
          okCount += 1;
          okItems.push({
            cipherRelPath: relPath,
            isCriticalMeta: isMeta,
            fileSize: actual.fileSize
          });
        }
      }

      processedFiles += 1;
      if (streamedBytes < expected.fileSize) {
        processedBytes += expected.fileSize - streamedBytes;
      }
      emitProgress(false);
    },
    options?.signal
  );

  emitProgress(true);

  for (const [relPath, actual] of actualFiles.entries()) {
    if (!expectedMap.has(relPath)) {
      if (mode === 'local_check' && noiseCipherSet.has(relPath)) {
        systemNoiseCount += 1;
      } else {
        extraCount += 1;
        issues.push({
          cipherRelPath: relPath,
          status: 'extra',
          isCriticalMeta: false,
          expectedSize: null,
          actualSize: actual.fileSize,
          reason: '该文件不在所选历史快照中（可能是更新批次新增的文件或多余文件）'
        });
      }
    }
  }

  okItems.sort((a, b) => {
    if (a.isCriticalMeta !== b.isCriticalMeta) return a.isCriticalMeta ? -1 : 1;
    return a.cipherRelPath.localeCompare(b.cipherRelPath);
  });

  // Sort issues: critical meta first, then missing -> corrupted -> extra
  const priority: Record<VerificationIssueItem['status'], number> = {
    missing: 0,
    corrupted: 1,
    extra: 2
  };
  issues.sort((a, b) => {
    if (a.isCriticalMeta !== b.isCriticalMeta) return a.isCriticalMeta ? -1 : 1;
    if (priority[a.status] !== priority[b.status]) return priority[a.status] - priority[b.status];
    return a.cipherRelPath.localeCompare(b.cipherRelPath);
  });

  const overallStatus = missingCount === 0 && corruptedCount === 0 ? 'ok' : 'issues_found';
  const saved = db.recordVerification({
    vaultId,
    snapshotId,
    batchNumber: snapInfo.batchNumber,
    mode,
    overallStatus,
    okCount,
    missingCount,
    corruptedCount,
    extraCount
  });

  safeLog.info('RestoreVerifier', 'Completed cipher directory verification', {
    vaultId,
    batchNumber: snapInfo.batchNumber,
    mode,
    okCount,
    missingCount,
    corruptedCount,
    extraCount
  });

  return {
    id: saved.id,
    vaultId,
    snapshotId,
    batchNumber: snapInfo.batchNumber,
    targetDir: resolvedTarget,
    mode,
    overallStatus,
    okCount,
    offloadedCount,
    systemNoiseCount,
    missingCount,
    corruptedCount,
    extraCount,
    okItems,
    issues,
    createdAt: saved.createdAt
  };
}

/**
 * Spot-checks media readability AND full-stream AES-GCM decryption inside an unlocked Cryptomator directory.
 * Always streams every sampled file end-to-end (forcing Cryptomator to decrypt & authenticate every
 * 32 KiB AES-GCM chunk), and compares SHA-256 whenever an expected hash is present.
 */
export async function spotCheckUnlockedMedia(
  unlockedDir: string,
  sampleLimit = 20,
  expectedHashByRelPath?: Map<string, string>,
  options?: {
    vaultId?: string;
    onProgress?: (progress: SpotCheckProgress) => void;
  }
): Promise<SpotCheckResult> {
  const resolved = path.resolve(unlockedDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('解锁目录不存在或无法访问');
  }

  const vaultId = options?.vaultId ?? '';
  const emitProgress = (
    phase: SpotCheckProgress['phase'],
    processedFiles: number,
    totalFiles: number,
    currentFileName: string | null
  ) => {
    options?.onProgress?.({
      vaultId,
      phase,
      processedFiles,
      totalFiles,
      currentFileName
    });
  };

  emitProgress('discovering', 0, 0, null);

  const allMedia: Array<{ fullPath: string; relPath: string; mediaType: MediaType }> = [];
  await walkMediaFiles(resolved, resolved, allMedia);

  const selected = sampleFisherYates(allMedia, sampleLimit);

  let readableCount = 0;
  let hashVerifiedCount = 0;
  const unreadablePaths: string[] = [];
  const hashMismatchPaths: string[] = [];

  for (let i = 0; i < selected.length; i += 1) {
    const item = selected[i];
    const fileName = path.posix.basename(item.relPath);
    emitProgress('checking', i, selected.length, fileName);

    const expectedSha = expectedHashByRelPath?.get(item.relPath);
    let streamReadOk = true;
    let hashOk = true;

    // Always read the full file stream end-to-end so Cryptomator verifies every 32 KiB AES-GCM chunk
    try {
      const actualSha = await sha256File(item.fullPath);
      if (expectedSha) {
        if (actualSha === expectedSha) {
          hashVerifiedCount += 1;
        } else {
          hashOk = false;
          hashMismatchPaths.push(item.relPath);
        }
      }
    } catch {
      streamReadOk = false;
      if (expectedSha) {
        hashOk = false;
        hashMismatchPaths.push(item.relPath);
      }
    }

    const decodeOk = !streamReadOk
      ? false
      : item.mediaType === 'photo'
        ? await checkPhotoReadable(item.fullPath)
        : item.mediaType === 'video'
          ? await checkVideoReadable(item.fullPath)
          : true;

    if (streamReadOk && decodeOk && hashOk) {
      readableCount += 1;
    } else {
      unreadablePaths.push(item.relPath);
    }

    emitProgress('checking', i + 1, selected.length, fileName);
  }

  safeLog.info('RestoreVerifier', 'Completed unlocked media spot check', {
    totalFound: allMedia.length,
    checkedCount: selected.length,
    readableCount,
    hashVerifiedCount,
    hashMismatchCount: hashMismatchPaths.length,
    unreadableCount: unreadablePaths.length
  });

  return {
    totalFound: allMedia.length,
    checkedCount: selected.length,
    readableCount,
    unreadableCount: unreadablePaths.length,
    unreadablePaths,
    hashVerifiedCount,
    hashMismatchPaths
  };
}

async function checkPhotoReadable(fullPath: string): Promise<boolean> {
  // Handle Apple HEIC/HEIF natively via macOS sips (prebuilt sharp/libvips lacks HEVC decoder)
  if (process.platform === 'darwin' && isHeifExt(fullPath)) {
    const dims = await probeHeicDimensionsViaSips(fullPath);
    return Boolean(dims.width && dims.height);
  }

  // Stream into sharp so we don't buffer huge photos in RAM or mmap /Volumes/* handles
  return new Promise<boolean>((resolve) => {
    const stream = createReadStream(fullPath);
    const transformer = sharp({ failOn: 'truncated' });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve(ok);
    };

    stream.on('error', () => finish(false));
    transformer.on('error', () => finish(false));
    stream.pipe(transformer);

    transformer
      .metadata()
      .then((meta) => finish(Boolean(meta.width && meta.height)))
      .catch(() => finish(false));
  });
}

async function checkVideoReadable(fullPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      FFPROBE_BIN,
      ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', path.resolve(fullPath)],
      { timeout: 15_000 },
      (err, stdout) => {
        if (err) {
          resolve(false);
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_name?: string }> };
          resolve(Boolean(parsed.streams && parsed.streams.length > 0));
        } catch {
          resolve(false);
        }
      }
    );
  });
}

async function walkAllFiles(
  rootDir: string,
  currentDir: string,
  out: Map<string, { fullPath: string; fileSize: number }>
): Promise<void> {
  let entries;
  try {
    entries = await fsPromises.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (shouldIgnoreEntry(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkAllFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      try {
        const stat = await fsPromises.stat(fullPath);
        const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
        out.set(rel, { fullPath, fileSize: stat.size });
      } catch {
        // Skip transient unreadable file instead of aborting entire verification
      }
    }
  }
}

async function walkMediaFiles(
  rootDir: string,
  currentDir: string,
  out: Array<{ fullPath: string; relPath: string; mediaType: MediaType }>
): Promise<void> {
  let entries;
  try {
    entries = await fsPromises.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (shouldIgnoreEntry(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkMediaFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const classified = classifyMediaExt(entry.name);
      if (classified) {
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
        out.push({ fullPath, relPath, mediaType: classified.mediaType });
      }
    }
  }
}
