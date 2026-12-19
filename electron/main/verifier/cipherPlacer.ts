import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { AutoPlaceCipherResult, AutoPlaceItemResult } from '../../../shared/types';
import { runWithConcurrency, withVaultLock } from '../scanner/concurrency';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import {
  copyFileAtomicAsync,
  normalizePathForCompare,
  resolveContainedRealPathSync
} from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';

interface KnownCipherLocation {
  cipherRelPath: string;
  fileSize: number;
  cipherSha256: string | null;
}

export function normalizeDownloadedBaseName(fileName: string): string {
  return fileName.replace(/\s*\(\d+\)(?=\.[^.]+$)/, '');
}

function scorePathSuffixHint(srcPath: string, cipherRelPath: string): number {
  const srcParts = srcPath.replace(/\\/g, '/').split('/').filter(Boolean);
  const relParts = cipherRelPath.split('/').filter(Boolean);
  // Compare parent directory segments right-to-left (skipping basename)
  let score = 0;
  let si = srcParts.length - 2;
  let ri = relParts.length - 2;
  while (si >= 0 && ri >= 0 && srcParts[si] === relParts[ri]) {
    score += 1;
    si -= 1;
    ri -= 1;
  }
  return score;
}

/**
 * Automatically places downloaded `.c9r` / `.c9s` / `.cryptomator` cipher files back into
 * their exact original subdirectories inside `vault.cipherRootPath`, using historical confirmed snapshots.
 *
 * Safety rules:
 * 1. Vault MUST be locked (quiescent state), serialized per vault.
 * 2. Never overwrites existing files; verifies existing file's SHA-256 before marking as restored.
 * 3. Rejects symlinks & dangling symlinks via `resolveContainedRealPathSync`.
 * 4. Requires non-empty SHA-256 + exact size match before placing atomically.
 */
export async function autoPlaceDownloadedCipherFiles(
  db: VaultDatabase,
  vaultId: string,
  sourcePaths: string[]
): Promise<AutoPlaceCipherResult> {
  return withVaultLock(vaultId, async () => {
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('保险库不存在');

    const status = inspectVaultStatus(vault);
    if (status.lockState !== 'locked') {
      throw new Error('安全限制：只有在保险库处于锁定（静止态）时才允许执行密文自动归位');
    }
    if (!status.cipherRootExists) {
      throw new Error('本地密文目录不存在，请检查保险库路径配置');
    }

    // Build lookup index by cipher basename from confirmed snapshots (newest first)
    const byBaseName = new Map<string, KnownCipherLocation[]>();
    const seenRelPaths = new Set<string>();

    const register = (loc: KnownCipherLocation) => {
      if (seenRelPaths.has(loc.cipherRelPath)) return;
      seenRelPaths.add(loc.cipherRelPath);
      const base = path.posix.basename(loc.cipherRelPath);
      const list = byBaseName.get(base) ?? [];
      list.push(loc);
      byBaseName.set(base, list);
    };

    const snapshots = db.listConfirmedSnapshots(vaultId);
    for (const snap of snapshots) {
      const entries = db.getSnapshotEntriesMap(snap.snapshotId);
      for (const e of entries.values()) {
        register({
          cipherRelPath: e.cipherRelPath,
          fileSize: e.fileSize,
          cipherSha256: e.cipherSha256
        });
      }
    }

    // Expand & deduplicate selected files/directories asynchronously
    const seenSourceFiles = new Set<string>();
    const candidateFiles: string[] = [];
    const pushUniqueFile = (fp: string) => {
      const key = normalizePathForCompare(fp);
      if (seenSourceFiles.has(key)) return;
      seenSourceFiles.add(key);
      candidateFiles.push(fp);
    };

    for (const sp of sourcePaths) {
      let stat;
      try {
        stat = await fsPromises.stat(sp);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        if (!shouldIgnoreEntry(path.basename(sp))) {
          pushUniqueFile(sp);
        }
      } else if (stat.isDirectory()) {
        await collectCipherFilesAsync(sp, pushUniqueFile);
      }
    }

    const cipherRoot = path.resolve(vault.cipherRootPath);
    const items: AutoPlaceItemResult[] = new Array(candidateFiles.length);
    const restoredRelPaths = new Set<string>();
    const claimedTargets = new Set<string>();
    let placedCount = 0;
    let skippedExistsCount = 0;
    let unmatchedCount = 0;
    let corruptedCount = 0;

    await runWithConcurrency(candidateFiles, 4, async (srcPath, idx) => {
      const fileName = path.basename(srcPath);
      const normalizedName = normalizeDownloadedBaseName(fileName);

      // Merge both exact basename and normalized basename pools when they differ
      const mergedCandidates: KnownCipherLocation[] = [];
      const seenCandPaths = new Set<string>();
      for (const key of normalizedName !== fileName ? [fileName, normalizedName] : [fileName]) {
        const list = byBaseName.get(key);
        if (!list) continue;
        for (const c of list) {
          if (!seenCandPaths.has(c.cipherRelPath)) {
            seenCandPaths.add(c.cipherRelPath);
            mergedCandidates.push(c);
          }
        }
      }

      if (mergedCandidates.length === 0) {
        unmatchedCount += 1;
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath: null,
          status: 'unmatched',
          reason: '在已确认的历史密文快照中未找到同名密文记录'
        };
        return;
      }

      let srcStat;
      let srcSha: string;
      try {
        srcStat = await fsPromises.stat(srcPath);
        srcSha = await sha256File(srcPath);
      } catch {
        corruptedCount += 1;
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath: null,
          status: 'corrupted',
          reason: '无法读取待归位源文件或计算 SHA-256'
        };
        return;
      }

      // Require exact size AND non-empty matching SHA-256
      const exactMatches = mergedCandidates.filter(
        (c) => c.fileSize === srcStat.size && Boolean(c.cipherSha256) && c.cipherSha256 === srcSha
      );

      if (exactMatches.length === 0) {
        corruptedCount += 1;
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath:
            mergedCandidates.length === 1 ? mergedCandidates[0].cipherRelPath : null,
          status: 'corrupted',
          reason:
            mergedCandidates.length === 1
              ? '文件大小或 SHA-256 与历史快照不一致（可能下载不完整或版本不匹配）'
              : '同名文件存在多个候选，但均与当前下载文件的大小/SHA-256 不符'
        };
        return;
      }

      // Rank exact matches: prefer higher parent-path hint, then missing-on-disk targets not yet claimed
      const ranked = exactMatches
        .map((c) => {
          const safeTarget = resolveContainedRealPathSync(cipherRoot, c.cipherRelPath, {
            rejectSymlink: true
          });
          const existsOnDisk = safeTarget ? fs.existsSync(safeTarget) : false;
          const alreadyClaimed = claimedTargets.has(c.cipherRelPath);
          return {
            loc: c,
            safeTarget,
            pathScore: scorePathSuffixHint(srcPath, c.cipherRelPath),
            needsPlacement: !existsOnDisk && !alreadyClaimed
          };
        })
        .sort((a, b) => {
          if (a.pathScore !== b.pathScore) return b.pathScore - a.pathScore;
          if (a.needsPlacement !== b.needsPlacement) return a.needsPlacement ? -1 : 1;
          return a.loc.cipherRelPath.localeCompare(b.loc.cipherRelPath);
        });

      const chosen = ranked[0];
      const matched = chosen.loc;
      const targetFullPath = chosen.safeTarget;

      if (!targetFullPath) {
        unmatchedCount += 1;
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath: null,
          status: 'unmatched',
          reason: '目标路径超出保险库范围或存在非法符号链接，已拦截'
        };
        return;
      }

      // Check existing destination (using lstat to catch symlinks / directories)
      let existingLstat: fs.Stats | null = null;
      try {
        existingLstat = await fsPromises.lstat(targetFullPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          corruptedCount += 1;
          items[idx] = {
            sourceFileName: fileName,
            targetCipherRelPath: matched.cipherRelPath,
            status: 'corrupted',
            reason: '无法检查目标路径状态'
          };
          return;
        }
      }

      if (existingLstat) {
        if (existingLstat.isSymbolicLink() || !existingLstat.isFile()) {
          corruptedCount += 1;
          items[idx] = {
            sourceFileName: fileName,
            targetCipherRelPath: matched.cipherRelPath,
            status: 'corrupted',
            reason: '目标位置存在非常规文件或符号链接，拒绝覆盖也未标记恢复'
          };
          return;
        }
        // Verify existing file actually matches expected size & SHA-256 before treating as restored!
        let existingValid = existingLstat.size === matched.fileSize;
        if (existingValid && matched.cipherSha256) {
          try {
            const existingSha = await sha256File(targetFullPath);
            existingValid = existingSha === matched.cipherSha256;
          } catch {
            existingValid = false;
          }
        }
        if (!existingValid) {
          corruptedCount += 1;
          items[idx] = {
            sourceFileName: fileName,
            targetCipherRelPath: matched.cipherRelPath,
            status: 'corrupted',
            reason: '本地原路径已存在同名文件，但其大小或 SHA-256 已损坏，未自动覆盖也未标记恢复，请手动核查'
          };
          return;
        }

        skippedExistsCount += 1;
        restoredRelPaths.add(matched.cipherRelPath);
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath: matched.cipherRelPath,
          status: 'already_exists',
          reason: '本地原路径已存在且 SHA-256 校验完整，已跳过复制并同步恢复状态'
        };
        return;
      }

      // Re-verify vault lock state before atomic write
      if (inspectVaultStatus(vault).lockState !== 'locked') {
        corruptedCount += 1;
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath: matched.cipherRelPath,
          status: 'corrupted',
          reason: '检测到保险库在归位中途被解锁，已中止写入'
        };
        return;
      }

      claimedTargets.add(matched.cipherRelPath);
      try {
        await copyFileAtomicAsync(srcPath, targetFullPath, { failIfExists: true });
        placedCount += 1;
        restoredRelPaths.add(matched.cipherRelPath);
        items[idx] = {
          sourceFileName: fileName,
          targetCipherRelPath: matched.cipherRelPath,
          status: 'placed',
          reason: 'SHA-256 校验通过，已原子写入并精准归位至原目录'
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          skippedExistsCount += 1;
          items[idx] = {
            sourceFileName: fileName,
            targetCipherRelPath: matched.cipherRelPath,
            status: 'already_exists',
            reason: '目标文件在并发归位期间已存在，已跳过（不覆盖）'
          };
        } else {
          corruptedCount += 1;
          items[idx] = {
            sourceFileName: fileName,
            targetCipherRelPath: matched.cipherRelPath,
            status: 'corrupted',
            reason: '写入目标密文文件失败'
          };
        }
      }
    });

    if (restoredRelPaths.size > 0) {
      db.restoreOffloadedByCipherPaths(vaultId, Array.from(restoredRelPaths));
    }

    safeLog.info('CipherPlacer', 'Completed auto-placing downloaded cipher files', {
      vaultId,
      placedCount,
      skippedExistsCount,
      unmatchedCount,
      corruptedCount
    });

    return {
      placedCount,
      skippedExistsCount,
      unmatchedCount,
      corruptedCount,
      items
    };
  });
}

async function collectCipherFilesAsync(dir: string, pushFile: (fp: string) => void): Promise<void> {
  let entries;
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (shouldIgnoreEntry(e.name)) continue;
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await collectCipherFilesAsync(full, pushFile);
    } else if (
      e.isFile() &&
      (e.name.endsWith('.c9r') ||
        e.name.endsWith('.c9s') ||
        e.name.endsWith('.cryptomator') ||
        e.name.endsWith('.bkup'))
    ) {
      pushFile(full);
    }
  }
}
