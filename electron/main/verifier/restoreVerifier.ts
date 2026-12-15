import { execFile } from 'node:child_process';
import fs from 'node:fs';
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
import { classifyMediaExt, shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';

sharp.cache(false);

function resolveFfprobe(): string {
  const candidates = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffprobe';
}

const FFPROBE_BIN = resolveFfprobe();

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

  // Safety boundary: restore staging MUST be an isolated directory, never the live vault
  if (mode === 'restore_staging') {
    const liveCipher = path.resolve(vault.cipherRootPath);
    const liveMount = path.resolve(vault.mountPointPath);
    if (
      resolvedTarget === liveCipher ||
      resolvedTarget === liveMount ||
      resolvedTarget.startsWith(liveCipher + path.sep) ||
      liveCipher.startsWith(resolvedTarget + path.sep)
    ) {
      throw new Error('安全限制：恢复暂存目录必须与当前正在使用的正式保险库完全隔离，不允许重合');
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
      processedBytes,
      totalBytes
    });
  };

  emitProgress(true);

  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 4));
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= expectedList.length) break;

      const [relPath, expected] = expectedList[idx];
      const actual = actualFiles.get(relPath);

      if (!actual) {
        if (mode === 'local_check' && !expected.isCriticalMeta && offloadedMap.has(relPath)) {
          offloadedCount += 1;
        } else {
          missingCount += 1;
          const isUserDeletedPendingBatch =
            mode === 'local_check' && !expected.isCriticalMeta && deletedCipherSet.has(relPath);
          issues.push({
            cipherRelPath: relPath,
            status: 'missing',
            isCriticalMeta: expected.isCriticalMeta,
            expectedSize: expected.fileSize,
            actualSize: null,
            reason: expected.isCriticalMeta
              ? '缺失关键保险库元数据文件（可能导致无法解锁）'
              : isUserDeletedPendingBatch
                ? '你已主动彻底删除该本地文件，请前往「网盘上传批次」生成新批次以同步删除云端并更新基准'
                : '文件缺失'
          });
        }
      } else if (actual.fileSize !== expected.fileSize) {
        if (mode === 'local_check' && !expected.isCriticalMeta && noiseCipherSet.has(relPath)) {
          systemNoiseCount += 1;
        } else {
          corruptedCount += 1;
          issues.push({
            cipherRelPath: relPath,
            status: 'corrupted',
            isCriticalMeta: expected.isCriticalMeta,
            expectedSize: expected.fileSize,
            actualSize: actual.fileSize,
            reason: `文件大小不一致（预期 ${expected.fileSize} B，实际 ${actual.fileSize} B）`
          });
        }
      } else {
        let actualSha: string | null = null;
        try {
          actualSha = await sha256File(actual.fullPath);
        } catch {
          actualSha = null;
        }
        if (actualSha !== expected.cipherSha256) {
          if (mode === 'local_check' && !expected.isCriticalMeta && noiseCipherSet.has(relPath)) {
            systemNoiseCount += 1;
          } else {
            corruptedCount += 1;
            issues.push({
              cipherRelPath: relPath,
              status: 'corrupted',
              isCriticalMeta: expected.isCriticalMeta,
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
            isCriticalMeta: expected.isCriticalMeta,
            fileSize: actual.fileSize
          });
        }
      }

      processedFiles += 1;
      processedBytes += expected.fileSize;
      emitProgress(false);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, totalFiles)) }, () => worker())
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
 * Spot-checks media readability AND full-content SHA-256 integrity inside an unlocked Cryptomator directory.
 * Reading the full file stream for SHA-256 forces Cryptomator to decrypt and verify every 32 KiB AES-GCM chunk,
 * catching mid-file corruption that header-only checks (sharp.metadata / ffprobe) would miss.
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

  const selected =
    allMedia.length <= sampleLimit
      ? allMedia
      : allMedia
          .slice()
          .sort(() => Math.random() - 0.5)
          .slice(0, sampleLimit);

  let readableCount = 0;
  let hashVerifiedCount = 0;
  const unreadablePaths: string[] = [];
  const hashMismatchPaths: string[] = [];

  for (let i = 0; i < selected.length; i += 1) {
    const item = selected[i];
    const fileName = path.posix.basename(item.relPath);
    emitProgress('checking', i, selected.length, fileName);

    const expectedSha = expectedHashByRelPath?.get(item.relPath);
    let hashOk = true;

    if (expectedSha) {
      try {
        const actualSha = await sha256File(item.fullPath);
        if (actualSha === expectedSha) {
          hashVerifiedCount += 1;
        } else {
          hashOk = false;
          hashMismatchPaths.push(item.relPath);
        }
      } catch {
        hashOk = false;
        hashMismatchPaths.push(item.relPath);
      }
    }

    const decodeOk =
      item.mediaType === 'photo'
        ? await checkPhotoReadable(item.fullPath)
        : item.mediaType === 'video'
          ? await checkVideoReadable(item.fullPath)
          : await checkFileReadable(item.fullPath);

    if (decodeOk && hashOk) {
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

async function checkFileReadable(fullPath: string): Promise<boolean> {
  let handle: fsPromises.FileHandle | null = null;
  try {
    handle = await fsPromises.open(fullPath, 'r');
    const buf = Buffer.alloc(64);
    await handle.read(buf, 0, buf.length, 0);
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function checkPhotoReadable(fullPath: string): Promise<boolean> {
  try {
    const inputBuf = await fsPromises.readFile(fullPath);
    const meta = await sharp(inputBuf, { failOn: 'error' }).metadata();
    return Boolean(meta.width && meta.height);
  } catch {
    return false;
  }
}

async function checkVideoReadable(fullPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      FFPROBE_BIN,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'json', fullPath],
      { timeout: 10_000 },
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
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkAllFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const stat = await fsPromises.stat(fullPath);
      const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
      out.set(rel, { fullPath, fileSize: stat.size });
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
