import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type {
  SpotCheckResult,
  VerificationIssueItem,
  VerificationMode,
  VerificationOkItem,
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
  mode: VerificationMode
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
  const actualFiles = new Map<string, { fullPath: string; fileSize: number }>();
  await walkAllFiles(resolvedTarget, resolvedTarget, actualFiles);

  const okItems: VerificationOkItem[] = [];
  const issues: VerificationIssueItem[] = [];
  let okCount = 0;
  let missingCount = 0;
  let corruptedCount = 0;
  let extraCount = 0;

  for (const [relPath, expected] of expectedMap.entries()) {
    const actual = actualFiles.get(relPath);
    if (!actual) {
      missingCount += 1;
      issues.push({
        cipherRelPath: relPath,
        status: 'missing',
        isCriticalMeta: expected.isCriticalMeta,
        expectedSize: expected.fileSize,
        actualSize: null,
        reason: expected.isCriticalMeta ? '缺失关键保险库元数据文件（可能导致无法解锁）' : '文件缺失'
      });
      continue;
    }

    if (actual.fileSize !== expected.fileSize) {
      corruptedCount += 1;
      issues.push({
        cipherRelPath: relPath,
        status: 'corrupted',
        isCriticalMeta: expected.isCriticalMeta,
        expectedSize: expected.fileSize,
        actualSize: actual.fileSize,
        reason: `文件大小不一致（预期 ${expected.fileSize} B，实际 ${actual.fileSize} B）`
      });
      continue;
    }

    const actualSha = await sha256File(actual.fullPath);
    if (actualSha !== expected.cipherSha256) {
      corruptedCount += 1;
      issues.push({
        cipherRelPath: relPath,
        status: 'corrupted',
        isCriticalMeta: expected.isCriticalMeta,
        expectedSize: expected.fileSize,
        actualSize: actual.fileSize,
        reason: '密文 SHA-256 哈希不一致（文件内容已损坏或版本不匹配）'
      });
      continue;
    }

    okCount += 1;
    okItems.push({
      cipherRelPath: relPath,
      isCriticalMeta: expected.isCriticalMeta,
      fileSize: actual.fileSize
    });
  }

  for (const [relPath, actual] of actualFiles.entries()) {
    if (!expectedMap.has(relPath)) {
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
    missingCount,
    corruptedCount,
    extraCount,
    okItems,
    issues,
    createdAt: saved.createdAt
  };
}

/**
 * Spot-checks media readability inside a restored & unlocked Cryptomator directory.
 */
export async function spotCheckUnlockedMedia(
  unlockedDir: string,
  sampleLimit = 20
): Promise<SpotCheckResult> {
  const resolved = path.resolve(unlockedDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('解锁目录不存在或无法访问');
  }

  const allMedia: Array<{ fullPath: string; relPath: string; mediaType: 'photo' | 'video' }> = [];
  await walkMediaFiles(resolved, resolved, allMedia);

  const selected =
    allMedia.length <= sampleLimit
      ? allMedia
      : allMedia
          .slice()
          .sort(() => Math.random() - 0.5)
          .slice(0, sampleLimit);

  let readableCount = 0;
  const unreadablePaths: string[] = [];

  for (const item of selected) {
    const ok =
      item.mediaType === 'photo'
        ? await checkPhotoReadable(item.fullPath)
        : await checkVideoReadable(item.fullPath);
    if (ok) {
      readableCount += 1;
    } else {
      unreadablePaths.push(item.relPath);
    }
  }

  safeLog.info('RestoreVerifier', 'Completed unlocked media spot check', {
    totalFound: allMedia.length,
    checkedCount: selected.length,
    readableCount,
    unreadableCount: unreadablePaths.length
  });

  return {
    totalFound: allMedia.length,
    checkedCount: selected.length,
    readableCount,
    unreadableCount: unreadablePaths.length,
    unreadablePaths
  };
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
  out: Array<{ fullPath: string; relPath: string; mediaType: 'photo' | 'video' }>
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
