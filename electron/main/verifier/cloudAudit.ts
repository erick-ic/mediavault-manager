import fsPromises from 'node:fs/promises';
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
import { runWithConcurrency } from '../scanner/concurrency';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import { normalizePathForCompare, resolveContainedRealPathSync } from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';
import { normalizeDownloadedBaseName } from './cipherPlacer';

interface SnapshotEntryLite {
  cipherRelPath: string;
  fileSize: number;
  mtimeMs: number;
  cipherSha256: string;
  isCriticalMeta: boolean;
}

function shuffleFisherYates<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function isCloudAuditCandidateFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.c9r') ||
    lower.endsWith('.c9s') ||
    lower.endsWith('.cryptomator') ||
    lower.endsWith('.bkup')
  );
}

async function collectCloudCipherFilesAsync(
  dir: string,
  pushUnique: (fp: string) => void,
  extraKnownNames?: Set<string>
): Promise<void> {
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
      await collectCloudCipherFilesAsync(full, pushUnique, extraKnownNames);
    } else if (
      e.isFile() &&
      (isCloudAuditCandidateFile(e.name) ||
        Boolean(
          extraKnownNames &&
            (extraKnownNames.has(e.name) ||
              extraKnownNames.has(normalizeDownloadedBaseName(e.name)))
        ))
    ) {
      pushUnique(full);
    }
  }
}

async function expandSourcePathsAsync(
  sourcePaths: string[],
  options?: { allowAnySingleFile?: boolean; extraKnownNames?: Set<string> }
): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushUnique = (fp: string) => {
    const key = normalizePathForCompare(fp);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(fp);
  };

  for (const sp of sourcePaths) {
    let stat;
    try {
      stat = await fsPromises.stat(sp);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      await collectCloudCipherFilesAsync(sp, pushUnique, options?.extraKnownNames);
    } else if (stat.isFile()) {
      const base = path.basename(sp);
      if (shouldIgnoreEntry(base)) continue;
      if (
        options?.allowAnySingleFile ||
        isCloudAuditCandidateFile(base) ||
        Boolean(
          options?.extraKnownNames &&
            (options.extraKnownNames.has(base) ||
              options.extraKnownNames.has(normalizeDownloadedBaseName(base)))
        )
      ) {
        pushUnique(sp);
      }
    }
  }
  return out;
}

function mergeByBaseNameCandidates(
  byBaseName: Map<string, SnapshotEntryLite[]>,
  fileName: string,
  normalizedName: string
): SnapshotEntryLite[] {
  const keys = normalizedName !== fileName ? [fileName, normalizedName] : [fileName];
  const merged: SnapshotEntryLite[] = [];
  const seen = new Set<string>();
  for (const k of keys) {
    const list = byBaseName.get(k);
    if (!list) continue;
    for (const entry of list) {
      if (!seen.has(entry.cipherRelPath)) {
        seen.add(entry.cipherRelPath);
        merged.push(entry);
      }
    }
  }
  return merged;
}

function filterValidSnapshotEntries(
  rawEntries: Map<string, SnapshotEntryLite>,
  noiseCipherSet?: Set<string>
): Map<string, SnapshotEntryLite> {
  const filtered = new Map<string, SnapshotEntryLite>();
  for (const [relPath, entry] of rawEntries.entries()) {
    if (shouldIgnoreEntry(path.posix.basename(relPath))) continue;
    if (
      noiseCipherSet &&
      noiseCipherSet.has(relPath) &&
      !(entry.isCriticalMeta || isCriticalCipherMeta(relPath))
    ) {
      continue;
    }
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
 * Uses lightweight DB queries (never triggers synchronous filesystem walks) and unbiased Fisher-Yates sampling.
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
  const noiseCipherSet = db.getSystemNoiseCipherSet(vaultId);
  const entries = filterValidSnapshotEntries(
    db.getSnapshotEntriesMap(latest.snapshotId),
    noiseCipherSet
  );
  const auditMap = db.getCloudAuditMap(vaultId);
  const stats = computeCoverageStats(entries, auditMap);

  const isUnlocked = inspectVaultStatus(vault).lockState === 'unlocked';
  const plainNameMap = isUnlocked ? db.getCipherToPlainNameMap(vaultId) : new Map<string, string>();

  // Lightweight query: read only added/modified paths from batch_cipher_diffs
  const newestBatchPathSet = db.getBatchChangedCipherPaths(latest.batchId);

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
    const base = path.posix.basename(relPath);
    // For long-filename contents.c9r, expose the uniquely searchable parent `.c9s` directory name as search keyword
    const displayFileName =
      base === 'contents.c9r' ? path.posix.basename(path.posix.dirname(relPath)) : base;
    targets.push({
      cipherRelPath: relPath,
      fileName: displayFileName,
      fileSize: entry.fileSize,
      isCriticalMeta: entry.isCriticalMeta || isCriticalCipherMeta(relPath),
      lastVerifiedAt: validAudit ? validAudit.lastVerifiedAt : null,
      verifyCount: validAudit ? validAudit.verifyCount : 0,
      matchedPlainName: plainNameMap.get(relPath) ?? null,
      reasonTag
    });
  };

  // Both short-name `*.c9r` and long-filename `<hash>.c9s/contents.c9r` are searchable via unique names
  const isAuditableMedia = (relPath: string, entry: SnapshotEntryLite): boolean => {
    if (entry.isCriticalMeta || isCriticalCipherMeta(relPath)) return false;
    const base = path.posix.basename(relPath);
    return base.endsWith('.c9r');
  };

  // 1. Prioritize unverified critical metadata (root keys first, then unverified dirid/dir/name.c9s)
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
    if (!entry || !isAuditableMedia(relPath, entry)) continue;
    const audit = auditMap.get(relPath);
    if (!audit || audit.lastVerifiedSha256 !== entry.cipherSha256) {
      newestCandidates.push([relPath, entry]);
    }
  }
  shuffleFisherYates(newestCandidates);
  for (const [relPath, entry] of newestCandidates.slice(0, Math.min(2, limit - targets.length))) {
    pushTarget(relPath, entry, 'newest_batch');
  }

  // 3. Fill remaining slots with never-verified media files first, then oldest-verified files
  const neverVerified: Array<[string, SnapshotEntryLite]> = [];
  const previouslyVerified: Array<[string, SnapshotEntryLite, string]> = [];

  for (const [relPath, entry] of entries.entries()) {
    if (selectedPaths.has(relPath)) continue;
    if (!isAuditableMedia(relPath, entry)) continue;
    const audit = auditMap.get(relPath);
    if (!audit || audit.lastVerifiedSha256 !== entry.cipherSha256) {
      neverVerified.push([relPath, entry]);
    } else {
      previouslyVerified.push([relPath, entry, audit.lastVerifiedAt]);
    }
  }

  shuffleFisherYates(neverVerified);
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

  // Build complete list of all critical metadata files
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
 * supporting responsive cancellation via AbortSignal and deduplicating repeated local downloads.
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
  const noiseCipherSet = db.getSystemNoiseCipherSet(vaultId);
  const entries = filterValidSnapshotEntries(
    db.getSnapshotEntriesMap(latest.snapshotId),
    noiseCipherSet
  );
  const skeletonOnly = Boolean(options?.skeletonOnly);

  const noiseBaseNames = new Set<string>();
  for (const relPath of noiseCipherSet) {
    if (!isCriticalCipherMeta(relPath)) {
      noiseBaseNames.add(path.posix.basename(relPath));
    }
  }

  const isUnlocked = inspectVaultStatus(vault).lockState === 'unlocked';
  const plainNameMap = isUnlocked ? db.getCipherToPlainNameMap(vaultId) : new Map<string, string>();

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

  const rawPaths = await expandSourcePathsAsync(sourcePaths, {
    allowAnySingleFile: true,
    extraKnownNames: new Set(byBaseName.keys())
  });
  const candidateFiles: Array<{ srcPath: string; fileName: string; size: number }> = [];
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
      const st = await fsPromises.stat(srcPath);
      candidateFiles.push({ srcPath, fileName, size: st.size });
      totalBytes += st.size;
    } catch {
      // Ignore unreadable file
    }
  }

  const items: CloudAuditCheckItem[] = [];
  const verifiedRecordsMap = new Map<string, string>();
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
      processedBytes: Math.min(totalCheckedBytes, totalBytes),
      totalBytes
    });
  };

  emitProgress(true);

  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? 4));

  await runWithConcurrency(
    candidateFiles,
    concurrency,
    async ({ srcPath, fileName, size }) => {
      if (options?.signal?.aborted) {
        cancelled = true;
        return;
      }

      const normalizedName = normalizeDownloadedBaseName(fileName);
      const candidates = mergeByBaseNameCandidates(byBaseName, fileName, normalizedName);

      if (candidates.length === 0) {
        // Silently skip recognized macOS system noise ciphers (e.g. encrypted .DS_Store)
        // which are intentionally ignored by change batches so they never cause false corruption alerts
        if (noiseBaseNames.has(fileName) || noiseBaseNames.has(normalizedName)) {
          processedFiles += 1;
          emitProgress(false);
          return;
        }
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
        return;
      }

      let srcSha: string;
      let streamedBytes = 0;
      try {
        srcSha = await sha256File(srcPath, options?.signal, (chunkLen) => {
          streamedBytes += chunkLen;
          totalCheckedBytes += chunkLen;
          emitProgress(false);
        });
      } catch (err) {
        if (options?.signal?.aborted || (err instanceof Error && err.message === 'ABORTED')) {
          cancelled = true;
          return;
        }
        if (streamedBytes < size) totalCheckedBytes += size - streamedBytes;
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
        return;
      }

      if (options?.signal?.aborted) {
        cancelled = true;
        return;
      }

      if (streamedBytes < size) {
        totalCheckedBytes += size - streamedBytes;
      }
      const normalizedSrcPath = srcPath.split(path.sep).join('/');

      const exactMatches = candidates.filter(
        (c) => c.fileSize === size && c.cipherSha256 === srcSha
      );

      let chosen: SnapshotEntryLite | undefined;
      if (exactMatches.length > 0) {
        // Prefer exact relative-path suffix match first (never reassign a path-matched duplicate to another sibling)
        const pathMatched = exactMatches.find((c) => normalizedSrcPath.endsWith(`/${c.cipherRelPath}`));
        if (pathMatched) {
          chosen = pathMatched;
        } else {
          // If the download has a local duplicate suffix `(1)` and an exact match is already verified, reuse it rather than falsely verifying a sibling path
          const isDuplicateLocalCopy = normalizedName !== fileName;
          const alreadyVerified = exactMatches.find((c) => verifiedRelPaths.has(c.cipherRelPath));
          chosen =
            (isDuplicateLocalCopy && alreadyVerified) ||
            exactMatches.find((c) => !verifiedRelPaths.has(c.cipherRelPath)) ||
            exactMatches[0];
        }
      }

      if (chosen) {
        if (!verifiedRelPaths.has(chosen.cipherRelPath)) {
          verifiedCount += 1;
          verifiedRelPaths.add(chosen.cipherRelPath);
          verifiedRecordsMap.set(chosen.cipherRelPath, srcSha);
        }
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
    },
    options?.signal
  );

  if (options?.signal?.aborted) {
    cancelled = true;
  }

  emitProgress(true);

  const verifiedRecords = Array.from(verifiedRecordsMap.entries()).map(([cipherRelPath, sha256]) => ({
    cipherRelPath,
    sha256
  }));
  if (verifiedRecords.length > 0) {
    db.upsertCloudAuditRecords(vaultId, verifiedRecords);
  }

  const updatedAuditMap = db.getCloudAuditMap(vaultId);
  const updatedStats = computeCoverageStats(entries, updatedAuditMap);

  // Do NOT report unvisited skeleton paths as missing if the audit was cancelled mid-way
  const skeletonMissingPaths: string[] = [];
  if (skeletonOnly && !cancelled) {
    for (const metaPath of expectedSkeletonPaths) {
      if (!verifiedRelPaths.has(metaPath)) {
        skeletonMissingPaths.push(metaPath);
      }
    }
    skeletonMissingPaths.sort();
  }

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
    cancelled,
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
 * into `keep`, `safe_to_delete`, or `unknown`.
 * Always computes exact SHA-256 BEFORE emitting any `safe_to_delete` verdict so newer or unique
 * cloud copies (even with sync-conflict timestamps or local `(1)` suffixes) are never blindly flagged for deletion.
 */
export async function analyzeDownloadedCloudFilesForDeletion(
  db: VaultDatabase,
  vaultId: string,
  sourcePaths: string[],
  options?: { concurrency?: number; signal?: AbortSignal }
): Promise<CloudDeleteAnalysisResult> {
  const startedAt = Date.now();
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const noiseCipherSet = db.getSystemNoiseCipherSet(vaultId);
  const noiseBaseNameToRel = new Map<string, string>();
  for (const relPath of noiseCipherSet) {
    if (!isCriticalCipherMeta(relPath)) {
      noiseBaseNameToRel.set(path.posix.basename(relPath), relPath);
    }
  }

  const snapshots = db.listConfirmedSnapshots(vaultId);
  const latest = snapshots[0] ?? null;
  const latestEntries = latest
    ? filterValidSnapshotEntries(db.getSnapshotEntriesMap(latest.snapshotId), noiseCipherSet)
    : new Map<string, SnapshotEntryLite>();

  const pendingBatch = db
    .listChangeBatches(vaultId)
    .find((b) => b.status === 'pending_upload');
  const pendingEntries = pendingBatch
    ? filterValidSnapshotEntries(
        db.getSnapshotEntriesMap(pendingBatch.targetSnapshotId),
        noiseCipherSet
      )
    : new Map<string, SnapshotEntryLite>();

  const offloadedMap = db.getOffloadedCiphersMap(vaultId);
  const historicalBySha = db.getHistoricalCipherLookup(vaultId);

  const isUnlocked = inspectVaultStatus(vault).lockState === 'unlocked';
  const plainNameMap = isUnlocked ? db.getCipherToPlainNameMap(vaultId) : new Map<string, string>();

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

  const pendingBySha = new Map<string, SnapshotEntryLite[]>();
  for (const [relPath, entry] of pendingEntries.entries()) {
    const isMeta = entry.isCriticalMeta || isCriticalCipherMeta(relPath);
    const shaList = pendingBySha.get(entry.cipherSha256) ?? [];
    shaList.push({ ...entry, isCriticalMeta: isMeta });
    pendingBySha.set(entry.cipherSha256, shaList);
  }

  const offloadedBySha = new Map<string, { cipherRelPath: string; fileSize: number }>();
  for (const [relPath, info] of offloadedMap.entries()) {
    if (info.cipherSha256) {
      offloadedBySha.set(info.cipherSha256, {
        cipherRelPath: relPath,
        fileSize: info.fileSize
      });
    }
  }

  const rawPaths = await expandSourcePathsAsync(sourcePaths, { allowAnySingleFile: true });
  const candidates: Array<{ srcPath: string; fileName: string; size: number }> = [];
  for (const srcPath of rawPaths) {
    try {
      const st = await fsPromises.stat(srcPath);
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
  const cipherRoot = path.resolve(vault.cipherRootPath);

  await runWithConcurrency(
    candidates,
    concurrency,
    async ({ srcPath, fileName, size }, idx) => {
      const normalizedName = normalizeDownloadedBaseName(fileName);
      const conflictStrippedName = normalizedName.replace(/_\d{8}_\d{6}(?=\.[^.]+$)/, '');
      const hasConflictTimestamp = conflictStrippedName !== normalizedName;

      // Always compute SHA-256 first before issuing ANY deletion verdict
      let actualSha: string | null = null;
      try {
        actualSha = await sha256File(srcPath, options?.signal);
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
        return;
      }

      // Check latest confirmed baseline, pending batch, and offloaded ciphers by exact SHA-256
      const latestHit = pickBestMatch(
        latestBySha.get(actualSha),
        size,
        hasConflictTimestamp ? conflictStrippedName : normalizedName
      );
      const pendingHit = pickBestMatch(
        pendingBySha.get(actualSha),
        size,
        hasConflictTimestamp ? conflictStrippedName : normalizedName
      );
      const offloadedHit = offloadedBySha.get(actualSha);

      // 0. Baidu Netdisk sync conflict timestamp copies (`xxx_YYYYMMDD_HHMMSS.c9r`)
      if (hasConflictTimestamp) {
        if (latestHit || pendingHit || (offloadedHit && offloadedHit.fileSize === size)) {
          const hitRel =
            latestHit?.cipherRelPath ??
            pendingHit?.cipherRelPath ??
            offloadedHit?.cipherRelPath ??
            null;
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'unknown',
            matchedCipherRelPath: hitRel,
            matchedPlainName: hitRel ? plainNameMap.get(hitRel) ?? null : null,
            deletedInBatchNumber: null,
            reason:
              '该冲突时间戳副本的 SHA-256 与最新基准/归档文件完全一致！请先确认网盘中的无后缀正版文件同样完整（而非旧版本），再决定是否删除此冲突副本'
          };
          return;
        }

        const histForConflict = historicalBySha.get(actualSha);
        const canonicalLatest = latestByBaseName.get(conflictStrippedName);
        if (
          histForConflict &&
          histForConflict.fileSize === size &&
          !histForConflict.isCriticalMeta &&
          canonicalLatest &&
          canonicalLatest.length > 0
        ) {
          const matchedRel =
            canonicalLatest.length === 1
              ? canonicalLatest[0].cipherRelPath
              : histForConflict.cipherRelPath;
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'safe_to_delete',
            matchedCipherRelPath: matchedRel,
            matchedPlainName: plainNameMap.get(matchedRel) ?? null,
            deletedInBatchNumber: histForConflict.deletedInBatchNumber,
            reason: `经 SHA-256 核验为已过期旧版本的网盘同步冲突副本（最新基准已包含正版 ${matchedRel}），可安全从网盘删除`
          };
        } else {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'unknown',
            matchedCipherRelPath:
              canonicalLatest && canonicalLatest.length === 1
                ? canonicalLatest[0].cipherRelPath
                : null,
            matchedPlainName:
              canonicalLatest && canonicalLatest.length === 1
                ? plainNameMap.get(canonicalLatest[0].cipherRelPath) ?? null
                : null,
            deletedInBatchNumber: null,
            reason:
              '检测到百度网盘同步冲突时间戳后缀（_YYYYMMDD_HHMMSS），但其哈希未匹配到已知过期旧版本，请人工核实正版文件完整性后再决定是否删除'
          };
        }
        return;
      }

      // 0b. Recognized macOS system noise ciphers (e.g. encrypted .DS_Store)
      const noiseRel =
        noiseBaseNameToRel.get(fileName) ??
        noiseBaseNameToRel.get(normalizedName) ??
        (hasConflictTimestamp ? noiseBaseNameToRel.get(conflictStrippedName) : undefined);
      if (noiseRel && !latestHit && !pendingHit && !offloadedHit) {
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'safe_to_delete',
          matchedCipherRelPath: noiseRel,
          matchedPlainName: '.DS_Store（macOS 系统缓存）',
          deletedInBatchNumber: null,
          reason:
            '已识别为 macOS 系统缓存文件（如 .DS_Store）对应的密文，已从变更批次中自动忽略，可安全删除（不影响任何媒体文件与保险库解锁）'
        };
        return;
      }

      // 1. Check latest confirmed baseline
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
        return;
      }

      // 2. Check active pending upload batch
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
        return;
      }

      // 3. Extra safety net: offloaded_ciphers table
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
        return;
      }

      // 4. Check historical snapshots / deleted diffs
      const histHit = historicalBySha.get(actualSha);
      if (histHit && histHit.fileSize === size) {
        // Check local vault disk across ALL historical relative paths that ever held this SHA-256
        let localMatchPath: string | null = null;
        for (const relPath of histHit.allRelPaths) {
          const localCipherFull = resolveContainedRealPathSync(cipherRoot, relPath, {
            requireExists: true,
            rejectSymlink: true
          });
          if (!localCipherFull) continue;
          try {
            const localSt = await fsPromises.stat(localCipherFull);
            if (localSt.isFile() && localSt.size === size) {
              const localSha = await sha256File(localCipherFull, options?.signal);
              if (localSha === actualSha) {
                localMatchPath = relPath;
                break;
              }
            }
          } catch {
            // ignore fs errors
          }
        }

        if (localMatchPath) {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'keep',
            keepReason: 'active_local',
            matchedCipherRelPath: localMatchPath,
            matchedPlainName: plainNameMap.get(localMatchPath) ?? null,
            deletedInBatchNumber: null,
            reason: '该密文与本地保险库现存文件 SHA-256 完全一致，请勿从网盘删除'
          };
          return;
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
          return;
        }

        // If any path still exists in the latest baseline or active pending batch (with a newer SHA-256),
        // never blindly assume a local `(1)` download suffix means it's a cloud duplicate — require manual overwrite!
        const activeConflictPath = histHit.allRelPaths.find(
          (p) => latestEntries.has(p) || pendingEntries.has(p)
        );
        if (activeConflictPath) {
          results[idx] = {
            sourceFileName: fileName,
            actualSize: size,
            verdict: 'unknown',
            matchedCipherRelPath: activeConflictPath,
            matchedPlainName: plainNameMap.get(activeConflictPath) ?? null,
            deletedInBatchNumber: histHit.deletedInBatchNumber,
            reason: `该文件为历史旧版本（SHA-256 与当前基准/待传批次中的 ${activeConflictPath} 不一致）。请确认网盘是否存在新版文件，切勿误删唯一正版，建议从本地重传覆盖`
          };
          return;
        }

        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'safe_to_delete',
          matchedCipherRelPath: histHit.cipherRelPath,
          matchedPlainName: null,
          deletedInBatchNumber: histHit.deletedInBatchNumber,
          reason: histHit.deletedInBatchNumber
            ? `已在批次 #${histHit.deletedInBatchNumber} 中删除/替换，且不在当前基准、待上传批次、云端归档与本地目录中，可安全从网盘删除`
            : '为历史批次中已过期/已删除的旧密文，不在当前基准、待上传批次、云端归档与本地目录中，可安全从网盘删除'
        };
        return;
      }

      // 5. Same basename in latest baseline, but SHA-256 / size mismatch
      const sameNameLatest = mergeByBaseNameCandidates(latestByBaseName, fileName, normalizedName);
      if (sameNameLatest.length > 0) {
        const displayRel = sameNameLatest.length === 1 ? sameNameLatest[0].cipherRelPath : null;
        results[idx] = {
          sourceFileName: fileName,
          actualSize: size,
          verdict: 'unknown',
          matchedCipherRelPath: displayRel,
          matchedPlainName: displayRel ? plainNameMap.get(displayRel) ?? null : null,
          deletedInBatchNumber: null,
          reason: displayRel
            ? `文件名与当前最新基准中的 ${displayRel} 同名，但大小或 SHA-256 不一致（可能是网盘旧版本或传输损坏，请勿盲目删除）`
            : '文件名与当前最新基准中的多个文件同名，但大小或 SHA-256 均不一致，请人工核实后再处理'
        };
        return;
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
    },
    options?.signal
  );

  const finalizedResults = results.filter(Boolean);
  let keepCount = 0;
  let safeToDeleteCount = 0;
  let safeToDeleteBytes = 0;
  let unknownCount = 0;
  for (const item of finalizedResults) {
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
  finalizedResults.sort((a, b) => {
    if (rank[a.verdict] !== rank[b.verdict]) return rank[a.verdict] - rank[b.verdict];
    return b.actualSize - a.actualSize;
  });

  safeLog.info('CloudAudit', 'Completed cloud deletion analysis', {
    vaultId,
    totalScanned: finalizedResults.length,
    keepCount,
    safeToDeleteCount,
    unknownCount
  });

  return {
    baselineBatchNumber: latest?.batchNumber ?? null,
    totalScanned: finalizedResults.length,
    keepCount,
    safeToDeleteCount,
    safeToDeleteBytes,
    unknownCount,
    durationMs: Math.max(1, Date.now() - startedAt),
    items: finalizedResults,
    checkedAt: new Date().toISOString()
  };
}
