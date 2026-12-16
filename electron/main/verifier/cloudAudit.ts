import fs from 'node:fs';
import path from 'node:path';
import type {
  CloudAuditCheckItem,
  CloudAuditPlan,
  CloudAuditProgress,
  CloudAuditTargetItem,
  CloudAuditVerifyResult,
  CloudDeleteAnalysisItem,
  CloudDeleteAnalysisResult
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

function filterValidSnapshotEntries(
  rawEntries: Map<string, SnapshotEntryLite>
): Map<string, SnapshotEntryLite> {
  const filtered = new Map<string, SnapshotEntryLite>();
  for (const [relPath, entry] of rawEntries.entries()) {
    if (shouldIgnoreEntry(path.posix.basename(relPath))) continue;
    filtered.set(relPath, entry);
  }
  return filtered;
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
  const entries = filterValidSnapshotEntries(db.getSnapshotEntriesMap(latest.snapshotId));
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
  const entries = filterValidSnapshotEntries(db.getSnapshotEntriesMap(latest.snapshotId));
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

/**
 * Analyzes arbitrary files/folders downloaded from Baidu Netdisk and classifies each file
 * into `keep` (strictly forbidden to delete), `safe_to_delete` (exact SHA-256 match to a
 * superseded/deleted historical cipher absent from current baseline, pending batch,
 * cloud-archived table, and local vault), or `unknown` (requires manual check).
 */
export async function analyzeDownloadedCloudFilesForDeletion(
  db: VaultDatabase,
  vaultId: string,
  sourcePaths: string[],
  options?: { concurrency?: number }
): Promise<CloudDeleteAnalysisResult> {
  const startedAt = Date.now();
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const snapshots = db.listConfirmedSnapshots(vaultId);
  const latest = snapshots[0] ?? null;
  const latestEntries = latest
    ? filterValidSnapshotEntries(db.getSnapshotEntriesMap(latest.snapshotId))
    : new Map<string, SnapshotEntryLite>();

  const pendingBatch = db
    .listChangeBatches(vaultId)
    .find((b) => b.status === 'pending_upload');
  const pendingEntries = pendingBatch
    ? filterValidSnapshotEntries(db.getSnapshotEntriesMap(pendingBatch.targetSnapshotId))
    : new Map<string, SnapshotEntryLite>();

  const offloadedMap = db.getOffloadedCiphersMap(vaultId);
  const historicalBySha = db.getHistoricalCipherLookup(vaultId);

  const isUnlocked = inspectVaultStatus(vault).lockState === 'unlocked';
  const plainNameMap = isUnlocked ? db.getCipherToPlainNameMap(vaultId) : new Map<string, string>();

  // Index latest baseline by SHA-256 and basename
  const latestBySha = new Map<string, SnapshotEntryLite[]>();
  const latestByBaseName = new Map<string, SnapshotEntryLite[]>();
  for (const [relPath, entry] of latestEntries.entries()) {
    const isMeta = entry.isCriticalMeta || isCriticalCipherMeta(relPath);
    const enriched: SnapshotEntryLite = { ...entry, isCriticalMeta: isMeta };
    const shaList = latestBySha.get(entry.cipherSha256) ?? [];
    shaList.push(enriched);
    latestBySha.set(entry.cipherSha256, shaList);

    const base = path.posix.basename(relPath);
    const nameList = latestByBaseName.get(base) ?? [];
    nameList.push(enriched);
    latestByBaseName.set(base, nameList);
  }

  // Index pending batch by SHA-256
  const pendingBySha = new Map<string, SnapshotEntryLite[]>();
  for (const [relPath, entry] of pendingEntries.entries()) {
    const isMeta = entry.isCriticalMeta || isCriticalCipherMeta(relPath);
    const shaList = pendingBySha.get(entry.cipherSha256) ?? [];
    shaList.push({ ...entry, isCriticalMeta: isMeta });
    pendingBySha.set(entry.cipherSha256, shaList);
  }

  // Index offloaded ciphers by SHA-256 as extra safety net
  const offloadedBySha = new Map<string, { cipherRelPath: string; fileSize: number }>();
  for (const [relPath, info] of offloadedMap.entries()) {
    if (info.cipherSha256) {
      offloadedBySha.set(info.cipherSha256, {
        cipherRelPath: relPath,
        fileSize: info.fileSize
      });
    }
  }

  // Collect candidate files from selected files/directories
  const rawPaths: string[] = [];
  for (const p of sourcePaths) {
    if (!fs.existsSync(p)) continue;
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      collectCloudCipherFiles(p, rawPaths);
    } else if (stat.isFile()) {
      const base = path.basename(p);
      if (!shouldIgnoreEntry(base)) {
        rawPaths.push(p);
      }
    }
  }

  const candidates: Array<{ srcPath: string; fileName: string; size: number }> = [];
  for (const srcPath of rawPaths) {
    try {
      const st = fs.statSync(srcPath);
      candidates.push({ srcPath, fileName: path.basename(srcPath), size: st.size });
    } catch {
      // Skip unreadable
    }
  }

  const pickBestMatch = (
    list: SnapshotEntryLite[] | undefined,
    actualSize: number,
    normalizedName: string
  ): SnapshotEntryLite | null => {
    if (!list || list.length === 0) return null;
    const sizeMatches = list.filter((e) => e.fileSize === actualSize);
    if (sizeMatches.length === 0) return null;
    return (
      sizeMatches.find((e) => path.posix.basename(e.cipherRelPath) === normalizedName) ??
      sizeMatches[0]
    );
  };

  const results: CloudDeleteAnalysisItem[] = new Array(candidates.length);
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 4));
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= candidates.length) break;

      const { srcPath, fileName, size } = candidates[idx];
      const normalizedName = normalizeDownloadedBaseName(fileName);
      const conflictStrippedName = normalizedName.replace(/_\d{8}_\d{6}(?=\.[^.]+$)/, '');
      const hasConflictTimestamp = conflictStrippedName !== normalizedName;

      // 0. Baidu Netdisk sync conflict timestamp copies (e.g. `xxx_20261215_143317.c9r`)
      // Cryptomator can never read files with appended `_YYYYMMDD_HHMMSS`; never mark them `keep`.
      if (hasConflictTimestamp) {
        const canonicalLatest = latestByBaseName.get(conflictStrippedName);
        if (canonicalLatest && canonicalLatest.length > 0) {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'safe_to_delete',
            matchedCipherRelPath: canonicalLatest[0].cipherRelPath,
            matchedPlainName: plainNameMap.get(canonicalLatest[0].cipherRelPath) ?? null,
            deletedInBatchNumber: null,
            reason: `百度网盘同步冲突副本（带时间戳后缀），正版密文 ${canonicalLatest[0].cipherRelPath} 已在最新基准中，Cryptomator 无法识别此副本，可安全从网盘删除`
          };
        } else {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'unknown',
            matchedCipherRelPath: null,
            matchedPlainName: null,
            deletedInBatchNumber: null,
            reason:
              '检测到百度网盘同步冲突时间戳后缀（_YYYYMMDD_HHMMSS），未在最新基准中找到对应正版文件，请核实后再决定是否删除'
          };
        }
        continue;
      }

      let actualSha: string | null = null;
      try {
        actualSha = await sha256File(srcPath);
      } catch {
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'unknown',
          matchedCipherRelPath: null,
          matchedPlainName: null,
          deletedInBatchNumber: null,
          reason: '本地文件读取失败，无法计算 SHA-256，请核实后再处理'
        };
        continue;
      }

      // 1. Check latest confirmed baseline
      const latestHit = pickBestMatch(latestBySha.get(actualSha), size, normalizedName);
      if (latestHit) {
        const isMeta = latestHit.isCriticalMeta || isCriticalCipherMeta(latestHit.cipherRelPath);
        const isOffloaded = offloadedMap.has(latestHit.cipherRelPath);
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'keep',
          keepReason: isMeta
            ? 'critical_meta'
            : isOffloaded
              ? 'cloud_archived'
              : 'active_local',
          matchedCipherRelPath: latestHit.cipherRelPath,
          matchedPlainName: plainNameMap.get(latestHit.cipherRelPath) ?? null,
          deletedInBatchNumber: null,
          reason: isMeta
            ? '关键保险库元数据（主密钥或目录树），严禁从网盘删除'
            : isOffloaded
              ? '已云端归档文件（本地空间已释放，仅云端保留原件），严禁从网盘删除'
              : '当前最新基准中的活跃文件，严禁从网盘删除'
        };
        continue;
      }

      // 2. Check active pending upload batch
      const pendingHit = pickBestMatch(pendingBySha.get(actualSha), size, normalizedName);
      if (pendingHit) {
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'keep',
          keepReason: 'pending_batch',
          matchedCipherRelPath: pendingHit.cipherRelPath,
          matchedPlainName: plainNameMap.get(pendingHit.cipherRelPath) ?? null,
          deletedInBatchNumber: null,
          reason: `属于待确认上传批次 #${pendingBatch?.batchNumber ?? ''} 的新增/修改文件，请保留`
        };
        continue;
      }

      // 3. Extra safety net: offloaded_ciphers table
      const offloadedHit = offloadedBySha.get(actualSha);
      if (offloadedHit && offloadedHit.fileSize === size) {
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'keep',
          keepReason: 'cloud_archived',
          matchedCipherRelPath: offloadedHit.cipherRelPath,
          matchedPlainName: plainNameMap.get(offloadedHit.cipherRelPath) ?? null,
          deletedInBatchNumber: null,
          reason: '已云端归档文件（本地空间已释放），严禁从网盘删除'
        };
        continue;
      }

      // 4. Check historical snapshots / deleted diffs
      const histHit = historicalBySha.get(actualSha);
      if (histHit && histHit.fileSize === size) {
        // Double-check local vault disk by exact SHA-256 (not size alone, since a modified
        // file at the same path can keep the exact same byte size)
        const localCipherFull = path.join(vault.cipherRootPath, histHit.cipherRelPath);
        let stillExistsLocally = false;
        try {
          if (fs.existsSync(localCipherFull)) {
            const localSt = fs.statSync(localCipherFull);
            if (localSt.isFile() && localSt.size === size) {
              const localSha = await sha256File(localCipherFull);
              if (localSha === actualSha) {
                stillExistsLocally = true;
              }
            }
          }
        } catch {
          // ignore fs errors
        }

        if (stillExistsLocally) {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'keep',
            keepReason: 'active_local',
            matchedCipherRelPath: histHit.cipherRelPath,
            matchedPlainName: plainNameMap.get(histHit.cipherRelPath) ?? null,
            deletedInBatchNumber: null,
            reason: '该密文与本地保险库现存文件 SHA-256 完全一致，请勿从网盘删除'
          };
          continue;
        }

        if (histHit.isCriticalMeta || isCriticalCipherMeta(histHit.cipherRelPath)) {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'unknown',
            matchedCipherRelPath: histHit.cipherRelPath,
            matchedPlainName: null,
            deletedInBatchNumber: histHit.deletedInBatchNumber,
            reason: '属于历史关键元数据旧版本，建议确认最新基准完好后再决定是否清理'
          };
          continue;
        }

        // If the same relative path still exists in the latest baseline (with a newer SHA-256),
        // this downloaded copy is an outdated version — do NOT tell the user to delete the canonical file!
        if (latestEntries.has(histHit.cipherRelPath)) {
          const isDuplicateSuffixCopy = normalizedName !== fileName;
          if (isDuplicateSuffixCopy) {
            results[idx] = {
              sourceFileName: fileName,
              actualSize: size,
              verdict: 'safe_to_delete',
              matchedCipherRelPath: histHit.cipherRelPath,
              matchedPlainName: plainNameMap.get(histHit.cipherRelPath) ?? null,
              deletedInBatchNumber: histHit.deletedInBatchNumber,
              reason: `该文件为历史旧版本的重名副本（最新正版 ${histHit.cipherRelPath} 已在基准中），可安全从网盘删除`
            };
          } else {
            results[idx] = {
              sourceFileName: fileName,
              actualSize: size,
              verdict: 'unknown',
              matchedCipherRelPath: histHit.cipherRelPath,
              matchedPlainName: plainNameMap.get(histHit.cipherRelPath) ?? null,
              deletedInBatchNumber: histHit.deletedInBatchNumber,
              reason: `网盘该文件为历史旧版本（SHA-256 与最新基准 ${histHit.cipherRelPath} 不一致），请勿直接删除，建议从本地重传并覆盖原文件`
            };
          }
          continue;
        }

        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'safe_to_delete',
          matchedCipherRelPath: histHit.cipherRelPath,
          matchedPlainName: null,
          deletedInBatchNumber: histHit.deletedInBatchNumber,
          reason: histHit.deletedInBatchNumber
            ? `已在批次 #${histHit.deletedInBatchNumber} 中删除/替换，且不在当前基准、云端归档与本地目录中，可安全从网盘删除`
            : '为历史批次中已过期/已删除的旧密文，不在当前基准、云端归档与本地目录中，可安全从网盘删除'
        };
        continue;
      }

      // 5. Same basename in latest baseline, but SHA-256 / size mismatch
      const sameNameLatest =
        latestByBaseName.get(fileName) ?? latestByBaseName.get(normalizedName);
      if (sameNameLatest && sameNameLatest.length > 0) {
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'unknown',
          matchedCipherRelPath: sameNameLatest[0].cipherRelPath,
          matchedPlainName: plainNameMap.get(sameNameLatest[0].cipherRelPath) ?? null,
          deletedInBatchNumber: null,
          reason: `文件名与当前最新基准中的 ${sameNameLatest[0].cipherRelPath} 同名，但大小或 SHA-256 不一致（可能是网盘旧版本或传输损坏，请勿盲目删除）`
        };
        continue;
      }

      // 6. Completely unknown
      results[idx] = {
        sourceFileName: fileName,
        actualSize: size,
        verdict: 'unknown',
        matchedCipherRelPath: null,
        matchedPlainName: null,
        deletedInBatchNumber: null,
        reason:
          '未在本保险库的任何历史快照或归档记录中查到该文件（可能属于其他保险库、尚未纳入批次的新文件，或非本库密文），请核实后再处理'
      };
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, candidates.length)) }, () => worker())
  );

  let keepCount = 0;
  let safeToDeleteCount = 0;
  let safeToDeleteBytes = 0;
  let unknownCount = 0;
  for (const item of results) {
    if (item.verdict === 'keep') keepCount += 1;
    else if (item.verdict === 'safe_to_delete') {
      safeToDeleteCount += 1;
      safeToDeleteBytes += item.actualSize;
    } else {
      unknownCount += 1;
    }
  }

  const rank: Record<CloudDeleteAnalysisItem['verdict'], number> = {
    safe_to_delete: 0,
    unknown: 1,
    keep: 2
  };
  results.sort((a, b) => {
    if (rank[a.verdict] !== rank[b.verdict]) return rank[a.verdict] - rank[b.verdict];
    return b.actualSize - a.actualSize;
  });

  safeLog.info('CloudAudit', 'Completed cloud deletion analysis', {
    vaultId,
    totalScanned: results.length,
    keepCount,
    safeToDeleteCount,
    unknownCount
  });

  return {
    baselineBatchNumber: latest?.batchNumber ?? null,
    totalScanned: results.length,
    keepCount,
    safeToDeleteCount,
    safeToDeleteBytes,
    unknownCount,
    durationMs: Math.max(1, Date.now() - startedAt),
    items: results,
    checkedAt: new Date().toISOString()
  };
}
