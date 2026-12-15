import fs from 'node:fs';
import path from 'node:path';
import type {
  CloudAuditCheckItem,
  CloudAuditPlan,
  CloudAuditProgress,
  CloudAuditTargetItem,
  CloudAuditVerifyResult
} from '../../../shared/types';
import { isCriticalCipherMeta } from '../scanner/cipherMeta';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';

interface SnapshotEntryLite {
  cipherRelPath: string;
  fileSize: number;
  mtimeMs: number;
  cipherSha256: string;
  isCriticalMeta: boolean;
}

/**
 * Normalizes OS / Baidu Netdisk duplicate-download filename suffixes like
 * `name(1).c9s`, `name (2).c9s`, `dir(1).c9r`, `contents(3).c9r` back to their
 * canonical basename so multiple same-name files downloaded to one temp folder
 * can still be matched by exact fileSize + SHA-256.
 */
function normalizeDownloadedBaseName(fileName: string): string {
  return fileName.replace(/\s*\(\d+\)(?=\.[^.]+$)/, '');
}

function isCloudAuditCandidateFile(fileName: string): boolean {
  return (
    fileName.endsWith('.c9r') ||
    fileName.endsWith('.c9s') ||
    fileName.endsWith('.cryptomator') ||
    fileName.endsWith('.bkup')
  );
}

function collectCloudCipherFiles(dir: string, out: string[]): void {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (shouldIgnoreEntry(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectCloudCipherFiles(full, out);
    } else if (e.isFile() && isCloudAuditCandidateFile(e.name)) {
      out.push(full);
    }
  }
}

function computeCoverageStats(
  entries: Map<string, SnapshotEntryLite>,
  auditMap: Map<string, { lastVerifiedSha256: string; lastVerifiedAt: string; verifyCount: number }>
): {
  totalCipherFiles: number;
  verifiedCipherFiles: number;
  coveragePercent: number;
  totalCriticalMeta: number;
  verifiedCriticalMeta: number;
  lastAuditAt: string | null;
} {
  let totalCipherFiles = 0;
  let verifiedCipherFiles = 0;
  let totalCriticalMeta = 0;
  let verifiedCriticalMeta = 0;
  let lastAuditAt: string | null = null;

  for (const [relPath, entry] of entries.entries()) {
    totalCipherFiles += 1;
    const isMeta = entry.isCriticalMeta || isCriticalCipherMeta(relPath);
    if (isMeta) totalCriticalMeta += 1;

    const audit = auditMap.get(relPath);
    if (audit && audit.lastVerifiedSha256 === entry.cipherSha256) {
      verifiedCipherFiles += 1;
      if (isMeta) verifiedCriticalMeta += 1;
      if (!lastAuditAt || audit.lastVerifiedAt > lastAuditAt) {
        lastAuditAt = audit.lastVerifiedAt;
      }
    }
  }

  const coveragePercent =
    totalCipherFiles === 0 ? 0 : Math.round((verifiedCipherFiles / totalCipherFiles) * 1000) / 10;

  return {
    totalCipherFiles,
    verifiedCipherFiles,
    coveragePercent,
    totalCriticalMeta,
    verifiedCriticalMeta,
    lastAuditAt
  };
}

/**
 * Generates a simple, ready-to-use rolling cloud audit plan tailored for official cloud drive clients.
 * Users simply copy the `.c9r` filename, paste it into the Baidu Netdisk search box, download, and verify.
 */
export function generateCloudAuditPlan(
  db: VaultDatabase,
  vaultId: string,
  sampleCount = 6
): CloudAuditPlan {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const snapshots = db.listConfirmedSnapshots(vaultId);
  if (snapshots.length === 0) {
    return {
      hasSnapshot: false,
      snapshotId: null,
      batchNumber: null,
      totalCipherFiles: 0,
      verifiedCipherFiles: 0,
      coveragePercent: 0,
      totalCriticalMeta: 0,
      verifiedCriticalMeta: 0,
      lastAuditAt: null,
      targets: []
    };
  }

  const latest = snapshots[0];
  const entries = db.getSnapshotEntriesMap(latest.snapshotId);
  const auditMap = db.getCloudAuditMap(vaultId);
  const stats = computeCoverageStats(entries, auditMap);

  const isUnlocked = inspectVaultStatus(vault).lockState === 'unlocked';
  const plainNameMap = isUnlocked ? db.getCipherToPlainNameMap(vaultId) : new Map<string, string>();

  // Identify newly added/modified files in the latest confirmed batch
  const latestBatchDetail = db.getChangeBatchDetail(latest.batchId, false);
  const newestBatchPathSet = new Set<string>();
  if (latestBatchDetail) {
    for (const d of latestBatchDetail.cipherDiffs) {
      if (d.diffType === 'added' || d.diffType === 'modified') {
        newestBatchPathSet.add(d.cipherRelPath);
      }
    }
  }

  const limit = Math.max(1, Math.min(20, sampleCount));
  const selectedPaths = new Set<string>();
  const targets: CloudAuditTargetItem[] = [];

  const pushTarget = (
    relPath: string,
    entry: SnapshotEntryLite,
    reasonTag: CloudAuditTargetItem['reasonTag']
  ) => {
    if (selectedPaths.has(relPath)) return;
    selectedPaths.add(relPath);
    const audit = auditMap.get(relPath);
    const validAudit = audit && audit.lastVerifiedSha256 === entry.cipherSha256 ? audit : null;
    targets.push({
      cipherRelPath: relPath,
      fileName: path.posix.basename(relPath),
      fileSize: entry.fileSize,
      isCriticalMeta: entry.isCriticalMeta || isCriticalCipherMeta(relPath),
      lastVerifiedAt: validAudit ? validAudit.lastVerifiedAt : null,
      verifyCount: validAudit ? validAudit.verifyCount : 0,
      matchedPlainName: plainNameMap.get(relPath) ?? null,
      reasonTag
    });
  };

  // Helper to check if filename is uniquely searchable in Baidu Netdisk (avoid picking generic `dir.c9r` for random search unless root config)
  const isSearchFriendlyMedia = (relPath: string, entry: SnapshotEntryLite): boolean => {
    if (entry.isCriticalMeta || isCriticalCipherMeta(relPath)) return false;
    const base = path.posix.basename(relPath);
    return base.endsWith('.c9r') && base !== 'contents.c9r';
  };

  // 1. Prioritize ALL unverified critical metadata (root keys first, then unverified dirid/dir/name.c9s)
  for (const rootMeta of ['masterkey.cryptomator', 'vault.cryptomator']) {
    if (targets.length >= limit) break;
    const entry = entries.get(rootMeta);
    if (!entry) continue;
    const audit = auditMap.get(rootMeta);
    if (!audit || audit.lastVerifiedSha256 !== entry.cipherSha256) {
      pushTarget(rootMeta, entry, 'critical_meta');
    }
  }
  const unverifiedTreeMeta: Array<[string, SnapshotEntryLite]> = [];
  for (const [relPath, entry] of entries.entries()) {
    if (selectedPaths.has(relPath)) continue;
    if (!(entry.isCriticalMeta || isCriticalCipherMeta(relPath))) continue;
    const audit = auditMap.get(relPath);
    if (!audit || audit.lastVerifiedSha256 !== entry.cipherSha256) {
      unverifiedTreeMeta.push([relPath, entry]);
    }
  }
  unverifiedTreeMeta.sort((a, b) => a[0].localeCompare(b[0]));
  for (const [relPath, entry] of unverifiedTreeMeta) {
    if (targets.length >= limit) break;
    pushTarget(relPath, entry, 'critical_meta');
  }

  // 2. Pick up to 2 media files from the latest confirmed batch (prefer unverified)
  const newestCandidates: Array<[string, SnapshotEntryLite]> = [];
  for (const relPath of newestBatchPathSet) {
    const entry = entries.get(relPath);
    if (!entry || !isSearchFriendlyMedia(relPath, entry)) continue;
    const audit = auditMap.get(relPath);
    if (!audit || audit.lastVerifiedSha256 !== entry.cipherSha256) {
      newestCandidates.push([relPath, entry]);
    }
  }
  newestCandidates.sort(() => Math.random() - 0.5);
  for (const [relPath, entry] of newestCandidates.slice(0, Math.min(2, limit - targets.length))) {
    pushTarget(relPath, entry, 'newest_batch');
  }

  // 3. Fill remaining slots with never-verified media files first, then oldest-verified files
  const neverVerified: Array<[string, SnapshotEntryLite]> = [];
  const previouslyVerified: Array<[string, SnapshotEntryLite, string]> = [];

  for (const [relPath, entry] of entries.entries()) {
    if (selectedPaths.has(relPath)) continue;
    if (!isSearchFriendlyMedia(relPath, entry)) continue;
    const audit = auditMap.get(relPath);
    if (!audit || audit.lastVerifiedSha256 !== entry.cipherSha256) {
      neverVerified.push([relPath, entry]);
    } else {
      previouslyVerified.push([relPath, entry, audit.lastVerifiedAt]);
    }
  }

  neverVerified.sort(() => Math.random() - 0.5);
  for (const [relPath, entry] of neverVerified) {
    if (targets.length >= limit) break;
    pushTarget(relPath, entry, 'never_verified');
  }

  if (targets.length < limit) {
    previouslyVerified.sort((a, b) => a[2].localeCompare(b[2]));
    for (const [relPath, entry] of previouslyVerified) {
      if (targets.length >= limit) break;
      pushTarget(relPath, entry, 'oldest_verified');
    }
  }

  // Fallback: if vault only has `contents.c9r` or metadata files, include remaining unverified entries
  if (targets.length < limit) {
    for (const [relPath, entry] of entries.entries()) {
      if (targets.length >= limit) break;
      if (selectedPaths.has(relPath)) continue;
      const audit = auditMap.get(relPath);
      const reason =
        entry.isCriticalMeta || isCriticalCipherMeta(relPath)
          ? 'critical_meta'
          : !audit || audit.lastVerifiedSha256 !== entry.cipherSha256
            ? 'never_verified'
            : 'oldest_verified';
      pushTarget(relPath, entry, reason);
    }
  }

  // Build complete list of all critical metadata files (root keys + dir.c9r / dirid.c9r / name.c9s)
  const criticalMetaTargets: CloudAuditTargetItem[] = [];
  for (const [relPath, entry] of entries.entries()) {
    const isMeta = entry.isCriticalMeta || isCriticalCipherMeta(relPath);
    if (!isMeta) continue;
    const audit = auditMap.get(relPath);
    const validAudit = audit && audit.lastVerifiedSha256 === entry.cipherSha256 ? audit : null;
    criticalMetaTargets.push({
      cipherRelPath: relPath,
      fileName: path.posix.basename(relPath),
      fileSize: entry.fileSize,
      isCriticalMeta: true,
      lastVerifiedAt: validAudit ? validAudit.lastVerifiedAt : null,
      verifyCount: validAudit ? validAudit.verifyCount : 0,
      matchedPlainName: plainNameMap.get(relPath) ?? null,
      reasonTag: 'critical_meta'
    });
  }
  criticalMetaTargets.sort((a, b) => {
    // Root vault configs first, then unverified before verified, then path order
    const aRoot = a.cipherRelPath.includes('/') ? 1 : 0;
    const bRoot = b.cipherRelPath.includes('/') ? 1 : 0;
    if (aRoot !== bRoot) return aRoot - bRoot;
    const aVer = a.lastVerifiedAt ? 1 : 0;
    const bVer = b.lastVerifiedAt ? 1 : 0;
    if (aVer !== bVer) return aVer - bVer;
    return a.cipherRelPath.localeCompare(b.cipherRelPath);
  });

  return {
    hasSnapshot: true,
    snapshotId: latest.snapshotId,
    batchNumber: latest.batchNumber,
    ...stats,
    targets,
    criticalMetaTargets
  };
}

/**
 * Verifies files/folders downloaded from cloud storage against the latest confirmed snapshot,
 * without requiring the user to recreate the original directory hierarchy.
 * When `skeletonOnly` is true, also computes missing critical metadata files against the full vault skeleton.
 */
export async function verifyDownloadedCloudSamples(
  db: VaultDatabase,
  vaultId: string,
  sourcePaths: string[],
  options?: {
    skeletonOnly?: boolean;
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (progress: CloudAuditProgress) => void;
  }
): Promise<CloudAuditVerifyResult> {
  const startedAt = Date.now();
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const snapshots = db.listConfirmedSnapshots(vaultId);
  if (snapshots.length === 0) {
    throw new Error('尚无已确认上传的历史基准快照，请先在「网盘上传批次」中完成至少一次上传确认');
  }

  const latest = snapshots[0];
  const entries = db.getSnapshotEntriesMap(latest.snapshotId);
  const skeletonOnly = Boolean(options?.skeletonOnly);

  const isUnlocked = inspectVaultStatus(vault).lockState === 'unlocked';
  const plainNameMap = isUnlocked ? db.getCipherToPlainNameMap(vaultId) : new Map<string, string>();

  // Build basename -> snapshot entries index
  const byBaseName = new Map<string, SnapshotEntryLite[]>();
  const expectedSkeletonPaths = new Set<string>();

  for (const [relPath, entry] of entries.entries()) {
    const isMeta = entry.isCriticalMeta || isCriticalCipherMeta(relPath);
    if (isMeta) expectedSkeletonPaths.add(relPath);
    if (skeletonOnly && !isMeta) continue;

    const base = path.posix.basename(relPath);
    const list = byBaseName.get(base) ?? [];
    list.push({ ...entry, isCriticalMeta: isMeta });
    byBaseName.set(base, list);
  }

  // Expand user-selected files or directories
  const candidateFiles: Array<{ srcPath: string; fileName: string; size: number }> = [];
  const rawPaths: string[] = [];
  for (const sp of sourcePaths) {
    if (!fs.existsSync(sp)) continue;
    const stat = fs.statSync(sp);
    if (stat.isFile()) {
      rawPaths.push(sp);
    } else if (stat.isDirectory()) {
      collectCloudCipherFiles(sp, rawPaths);
    }
  }

  let totalBytes = 0;
  for (const srcPath of rawPaths) {
    const fileName = path.basename(srcPath);
    const normalizedName = normalizeDownloadedBaseName(fileName);
    if (
      skeletonOnly &&
      !byBaseName.has(fileName) &&
      !byBaseName.has(normalizedName) &&
      !isCriticalCipherMeta(normalizedName)
    ) {
      continue;
    }
    try {
      const st = fs.statSync(srcPath);
      candidateFiles.push({ srcPath, fileName, size: st.size });
      totalBytes += st.size;
    } catch {
      // Ignore unreadable file
    }
  }

  const items: CloudAuditCheckItem[] = [];
  const verifiedRecords: Array<{ cipherRelPath: string; sha256: string }> = [];
  const verifiedRelPaths = new Set<string>();

  let verifiedCount = 0;
  let corruptedCount = 0;
  let unmatchedCount = 0;
  let totalCheckedBytes = 0;
  let processedFiles = 0;
  let cancelled = false;
  let lastEmitAt = 0;

  const emitProgress = (force = false) => {
    if (!options?.onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 80) return;
    lastEmitAt = now;
    options.onProgress({
      vaultId,
      processedFiles,
      totalFiles: candidateFiles.length,
      processedBytes: totalCheckedBytes,
      totalBytes
    });
  };

  emitProgress(true);

  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 4));
  let cursor = 0;

  const worker = async () => {
    while (true) {
      if (options?.signal?.aborted) {
        cancelled = true;
        break;
      }
      const idx = cursor;
      cursor += 1;
      if (idx >= candidateFiles.length) break;

      const { srcPath, fileName, size } = candidateFiles[idx];
      const normalizedName = normalizeDownloadedBaseName(fileName);
      const candidates = byBaseName.get(fileName) ?? byBaseName.get(normalizedName);

      if (!candidates || candidates.length === 0) {
        totalCheckedBytes += size;
        unmatchedCount += 1;
        items.push({
          sourceFileName: fileName,
          matchedCipherRelPath: null,
          matchedPlainName: null,
          isCriticalMeta: isCriticalCipherMeta(fileName),
          status: 'unmatched',
          expectedSize: null,
          actualSize: size,
          reason: '在最新已确认基准快照中未找到同名密文（可能是旧批次已删除文件、冲突副本或非本保险库文件）'
        });
        processedFiles += 1;
        emitProgress(false);
        continue;
      }

      let srcSha: string;
      try {
        srcSha = await sha256File(srcPath);
      } catch {
        totalCheckedBytes += size;
        corruptedCount += 1;
        items.push({
          sourceFileName: fileName,
          matchedCipherRelPath: candidates.length === 1 ? candidates[0].cipherRelPath : null,
          matchedPlainName:
            candidates.length === 1 ? plainNameMap.get(candidates[0].cipherRelPath) ?? null : null,
          isCriticalMeta: isCriticalCipherMeta(fileName),
          status: 'corrupted',
          expectedSize: candidates.length === 1 ? candidates[0].fileSize : null,
          actualSize: size,
          reason: '读取文件失败，无法计算 SHA-256'
        });
        processedFiles += 1;
        emitProgress(false);
        continue;
      }

      if (options?.signal?.aborted) {
        cancelled = true;
        break;
      }

      totalCheckedBytes += size;
      const normalizedSrcPath = srcPath.split(path.sep).join('/');

      const exactMatches = candidates.filter(
        (c) => c.fileSize === size && c.cipherSha256 === srcSha
      );

      let chosen: SnapshotEntryLite | undefined;
      if (exactMatches.length > 0) {
        chosen =
          exactMatches.find(
            (c) =>
              !verifiedRelPaths.has(c.cipherRelPath) &&
              normalizedSrcPath.endsWith(`/${c.cipherRelPath}`)
          ) ??
          exactMatches.find((c) => !verifiedRelPaths.has(c.cipherRelPath)) ??
          exactMatches[0];
      }

      if (chosen) {
        verifiedCount += 1;
        verifiedRelPaths.add(chosen.cipherRelPath);
        verifiedRecords.push({ cipherRelPath: chosen.cipherRelPath, sha256: srcSha });
        items.push({
          sourceFileName: fileName,
          matchedCipherRelPath: chosen.cipherRelPath,
          matchedPlainName: plainNameMap.get(chosen.cipherRelPath) ?? null,
          isCriticalMeta: chosen.isCriticalMeta,
          status: 'verified',
          expectedSize: chosen.fileSize,
          actualSize: size,
          reason: 'SHA-256 与最新云端基准完全一致，云端存储完好'
        });
      } else {
        corruptedCount += 1;
        const likelyTarget =
          candidates.find((c) => normalizedSrcPath.endsWith(`/${c.cipherRelPath}`)) ??
          (candidates.length === 1 ? candidates[0] : null);

        items.push({
          sourceFileName: fileName,
          matchedCipherRelPath: likelyTarget?.cipherRelPath ?? null,
          matchedPlainName: likelyTarget ? plainNameMap.get(likelyTarget.cipherRelPath) ?? null : null,
          isCriticalMeta: likelyTarget?.isCriticalMeta ?? isCriticalCipherMeta(fileName),
          status: 'corrupted',
          expectedSize: likelyTarget?.fileSize ?? null,
          actualSize: size,
          reason:
            likelyTarget && likelyTarget.fileSize !== size
              ? `文件大小不一致（预期 ${likelyTarget.fileSize} B，实际 ${size} B），建议从本地重新上传覆盖`
              : 'SHA-256 哈希不一致（云端文件可能损坏、截断或版本过旧），建议核对后从本地重传覆盖'
        });
      }

      processedFiles += 1;
      emitProgress(false);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, candidateFiles.length)) }, () => worker())
  );

  emitProgress(true);

  db.upsertCloudAuditRecords(vaultId, verifiedRecords);

  const updatedAuditMap = db.getCloudAuditMap(vaultId);
  const updatedStats = computeCoverageStats(entries, updatedAuditMap);

  const skeletonMissingPaths: string[] = [];
  if (skeletonOnly) {
    for (const metaPath of expectedSkeletonPaths) {
      if (!verifiedRelPaths.has(metaPath)) {
        skeletonMissingPaths.push(metaPath);
      }
    }
    skeletonMissingPaths.sort();
  }

  // Sort items: corrupted first -> unmatched -> verified
  const rank: Record<CloudAuditCheckItem['status'], number> = {
    corrupted: 0,
    unmatched: 1,
    verified: 2
  };
  items.sort((a, b) => {
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    if (a.isCriticalMeta !== b.isCriticalMeta) return a.isCriticalMeta ? -1 : 1;
    return a.sourceFileName.localeCompare(b.sourceFileName);
  });

  safeLog.info('CloudAudit', 'Completed cloud sample verification', {
    vaultId,
    mode: skeletonOnly ? 'skeleton_only' : 'samples',
    verifiedCount,
    corruptedCount,
    unmatchedCount,
    updatedCoveragePercent: updatedStats.coveragePercent
  });

  return {
    mode: skeletonOnly ? 'skeleton_only' : 'samples',
    batchNumber: latest.batchNumber,
    verifiedCount,
    corruptedCount,
    unmatchedCount,
    totalCheckedBytes,
    durationMs: Math.max(1, Date.now() - startedAt),
    cancelled,
    skeletonTotalExpected: skeletonOnly ? expectedSkeletonPaths.size : null,
    skeletonMissingPaths,
    items,
    updatedCoveragePercent: updatedStats.coveragePercent,
    checkedAt: new Date().toISOString()
  };
}
