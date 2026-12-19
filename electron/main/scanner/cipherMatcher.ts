import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BatchDownloadGuideItem,
  BatchOnDemandDownloadGuide,
  CipherMatchConfidence,
  MappingSyncResult,
  OnDemandDownloadGuide
} from '../../../shared/types';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';
import {
  CRITICAL_META_NAMES,
  CRYPTOMATOR_FORMAT8_MIN_FILE_BYTES,
  isCriticalCipherMeta
} from './cipherMeta';
import { shouldIgnoreEntry } from './mediaProcessor';

// Cryptomator Vault Format 8 (AES-GCM, default since Cryptomator 1.6+)
const FORMAT8_HEADER_SIZE = CRYPTOMATOR_FORMAT8_MIN_FILE_BYTES; // 68B: 12B nonce + 40B payload + 16B tag
const FORMAT8_CHUNK_OVERHEAD = 28; // 12B GCM nonce + 16B GCM tag

// Legacy Cryptomator Vault Format 6/7 (AES-CTR + HMAC-SHA256)
const FORMAT7_HEADER_SIZE = 88; // 16B IV + 40B payload + 32B HMAC
const FORMAT7_CHUNK_OVERHEAD = 48; // 16B IV + 32B HMAC

const CRYPTOMATOR_CHUNK_PAYLOAD = 32_768;

// Strict mtime tolerance (5s) for associating unmapped .c9r files with .DS_Store / ._* system noise
const SYSTEM_NOISE_MAX_MTIME_DELTA_MS = 5_000;

export type CryptomatorVaultFormat = 7 | 8;

export interface CipherFileCandidate {
  cipherRelPath: string;
  fileSize: number;
  mtimeMs: number;
  cipherSha256: string | null;
}

/**
 * Exact Cryptomator Vault Format 8 ciphertext size formula (zero-byte tolerance).
 * Format 8 uses AES-GCM: 68B header + 28B overhead per 32 KiB chunk.
 */
export function expectedCryptomatorCipherSize(plainBytes: number): number {
  if (plainBytes <= 0) return FORMAT8_HEADER_SIZE;
  const chunks = Math.ceil(plainBytes / CRYPTOMATOR_CHUNK_PAYLOAD);
  return FORMAT8_HEADER_SIZE + plainBytes + chunks * FORMAT8_CHUNK_OVERHEAD;
}

/**
 * Legacy Cryptomator Vault Format 6/7 ciphertext size formula (88B header + 48B per 32 KiB chunk).
 */
export function expectedCryptomatorLegacyCipherSize(plainBytes: number): number {
  if (plainBytes <= 0) return FORMAT7_HEADER_SIZE;
  const chunks = Math.ceil(plainBytes / CRYPTOMATOR_CHUNK_PAYLOAD);
  return FORMAT7_HEADER_SIZE + plainBytes + chunks * FORMAT7_CHUNK_OVERHEAD;
}

/**
 * Detects whether a Cryptomator vault uses Format 8 (AES-GCM, `vault.cryptomator` JWT `format: 8`)
 * or legacy Format 6/7 (`masterkey.cryptomator`-only or JWT `format <= 7`) once per vault.
 */
export function detectVaultCipherFormat(cipherRootPath: string): CryptomatorVaultFormat {
  try {
    const vaultCfgPath = path.join(cipherRootPath, 'vault.cryptomator');
    if (fsSync.existsSync(vaultCfgPath)) {
      const token = fsSync.readFileSync(vaultCfgPath, 'utf8').trim();
      const parts = token.split('.');
      if (parts.length >= 2) {
        const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
        const payload = JSON.parse(payloadJson) as { format?: number };
        if (typeof payload.format === 'number' && payload.format <= 7) {
          return 7;
        }
      }
      return 8;
    }
    const masterkeyPath = path.join(cipherRootPath, 'masterkey.cryptomator');
    if (fsSync.existsSync(masterkeyPath)) {
      const parsed = JSON.parse(fsSync.readFileSync(masterkeyPath, 'utf8')) as { version?: number };
      if (typeof parsed.version === 'number' && parsed.version <= 7) {
        return 7;
      }
    }
  } catch {
    // Default to Format 8 if config cannot be parsed
  }
  return 8;
}

function expectedSizeForFormat(plainBytes: number, format: CryptomatorVaultFormat): number {
  return format === 7
    ? expectedCryptomatorLegacyCipherSize(plainBytes)
    : expectedCryptomatorCipherSize(plainBytes);
}

function isMediaCipherCandidate(relPath: string, fileSize: number): boolean {
  if (!relPath.startsWith('d/')) return false;
  if (fileSize < FORMAT8_HEADER_SIZE) return false;
  const base = path.posix.basename(relPath);
  if (CRITICAL_META_NAMES.has(base)) return false;
  if (base.endsWith('.cryptomator')) return false;
  return base.endsWith('.c9r');
}

function isRequiredVaultMeta(relPath: string): boolean {
  return isCriticalCipherMeta(relPath);
}

/**
 * Matches active plaintext media records against cipher files using the vault's exact
 * Cryptomator ciphertext size formula (determined once per vault) + closest modification time tie-breaker.
 * Never fabricates exact matches when multiple files share the exact same byte size.
 */
export function matchAndSaveCipherMappings(
  db: VaultDatabase,
  vaultId: string,
  cipherFiles: CipherFileCandidate[]
): MappingSyncResult {
  const vault = db.getVault(vaultId);
  const vaultFormat = vault ? detectVaultCipherFormat(vault.cipherRootPath) : 8;
  const mediaList = db.getActiveMediaForMapping(vaultId);

  const cipherBySize = new Map<number, CipherFileCandidate[]>();
  for (const cf of cipherFiles) {
    if (!isMediaCipherCandidate(cf.cipherRelPath, cf.fileSize)) continue;
    const list = cipherBySize.get(cf.fileSize) ?? [];
    list.push(cf);
    cipherBySize.set(cf.fileSize, list);
  }

  const mediaByExpectedSize = new Map<number, Array<{ id: string; fileSize: number; mtimeMs: number }>>();
  for (const m of mediaList) {
    const exp = expectedSizeForFormat(m.fileSize, vaultFormat);
    const list = mediaByExpectedSize.get(exp) ?? [];
    list.push(m);
    mediaByExpectedSize.set(exp, list);
  }

  const mappings: Array<{
    mediaId: string;
    cipherRelPath: string;
    cipherFileSize: number;
    cipherSha256: string | null;
    confidence: CipherMatchConfidence;
    candidateCount: number;
  }> = [];

  let matchedExact = 0;
  let matchedCandidate = 0;
  let unmatched = 0;

  for (const [expectedSize, medias] of mediaByExpectedSize.entries()) {
    const candidates = cipherBySize.get(expectedSize);
    if (!candidates || candidates.length === 0) {
      unmatched += medias.length;
      continue;
    }

    if (medias.length === 1 && candidates.length === 1) {
      const m = medias[0];
      const c = candidates[0];
      mappings.push({
        mediaId: m.id,
        cipherRelPath: c.cipherRelPath,
        cipherFileSize: c.fileSize,
        cipherSha256: c.cipherSha256,
        confidence: 'exact',
        candidateCount: 1
      });
      matchedExact += 1;
      continue;
    }

    // Multiple same-size files: pair sorted by mtime (optimal 1D assignment when counts match),
    // honestly marked as 'candidate'
    const sortedMedias = [...medias].sort((a, b) => a.mtimeMs - b.mtimeMs);
    const sortedCandidates = [...candidates].sort((a, b) => a.mtimeMs - b.mtimeMs);

    if (sortedMedias.length === sortedCandidates.length) {
      for (let i = 0; i < sortedMedias.length; i += 1) {
        const m = sortedMedias[i];
        const chosen = sortedCandidates[i];
        mappings.push({
          mediaId: m.id,
          cipherRelPath: chosen.cipherRelPath,
          cipherFileSize: chosen.fileSize,
          cipherSha256: chosen.cipherSha256,
          confidence: 'candidate',
          candidateCount: candidates.length
        });
        matchedCandidate += 1;
      }
      continue;
    }

    const remaining = [...sortedCandidates];
    for (const m of sortedMedias) {
      if (remaining.length === 0) {
        unmatched += 1;
        continue;
      }
      let bestIdx = 0;
      let bestDelta = Math.abs(remaining[0].mtimeMs - m.mtimeMs);
      for (let i = 1; i < remaining.length; i++) {
        const delta = Math.abs(remaining[i].mtimeMs - m.mtimeMs);
        if (delta < bestDelta) {
          bestDelta = delta;
          bestIdx = i;
        }
      }
      const chosen = remaining.splice(bestIdx, 1)[0];
      mappings.push({
        mediaId: m.id,
        cipherRelPath: chosen.cipherRelPath,
        cipherFileSize: chosen.fileSize,
        cipherSha256: chosen.cipherSha256,
        confidence: 'candidate',
        candidateCount: candidates.length
      });
      matchedCandidate += 1;
    }
  }

  db.replaceActiveVaultCipherMappings(vaultId, mappings);

  // Backfill any missing media items that lack a mapping using confirmed historical snapshots
  backfillMissingMediaMappingsFromSnapshots(db, vaultId, vaultFormat);

  safeLog.info('CipherMatcher', 'Updated single-file media-cipher mappings', {
    vaultId,
    vaultFormat,
    totalActiveMedia: mediaList.length,
    matchedExact,
    matchedCandidate,
    unmatched
  });

  return {
    totalActiveMedia: mediaList.length,
    matchedExact,
    matchedCandidate,
    unmatched
  };
}

/**
 * Recovers historical cipher paths for locally-deleted (`missing`) media items
 * by matching their exact Cryptomator ciphertext size against confirmed historical snapshots.
 * Caches snapshot size buckets lazily (O(snapshots + missing)) and tracks used paths
 * so two missing files never collide onto the same cipher path.
 */
export function backfillMissingMediaMappingsFromSnapshots(
  db: VaultDatabase,
  vaultId: string,
  vaultFormat?: CryptomatorVaultFormat
): number {
  const missingList = db.getMissingMediaWithoutMapping(vaultId);
  if (missingList.length === 0) return 0;

  const snapshots = db.listConfirmedSnapshots(vaultId);
  if (snapshots.length === 0) return 0;

  const format =
    vaultFormat ??
    (() => {
      const vault = db.getVault(vaultId);
      return vault ? detectVaultCipherFormat(vault.cipherRootPath) : 8;
    })();

  type SnapBucketEntry = {
    cipherRelPath: string;
    fileSize: number;
    mtimeMs: number;
    cipherSha256: string;
  };
  const snapSizeCache = new Map<string, Map<number, SnapBucketEntry[]>>();

  const getSizeBuckets = (snapshotId: string): Map<number, SnapBucketEntry[]> => {
    let bySize = snapSizeCache.get(snapshotId);
    if (!bySize) {
      bySize = new Map();
      const entries = db.getSnapshotEntriesMap(snapshotId);
      for (const e of entries.values()) {
        if (!isMediaCipherCandidate(e.cipherRelPath, e.fileSize)) continue;
        const list = bySize.get(e.fileSize) ?? [];
        list.push(e);
        bySize.set(e.fileSize, list);
      }
      snapSizeCache.set(snapshotId, bySize);
    }
    return bySize;
  };

  // Count missing items competing for the same expected ciphertext size
  const missingCountByExpSize = new Map<number, number>();
  for (const m of missingList) {
    const exp = expectedSizeForFormat(m.fileSize, format);
    missingCountByExpSize.set(exp, (missingCountByExpSize.get(exp) ?? 0) + 1);
  }

  const usedPaths = new Set<string>();
  const recovered: Array<{
    mediaId: string;
    cipherRelPath: string;
    cipherFileSize: number;
    cipherSha256: string | null;
    confidence: CipherMatchConfidence;
    candidateCount: number;
  }> = [];

  for (const m of missingList) {
    const exp = expectedSizeForFormat(m.fileSize, format);
    const competingMissing = missingCountByExpSize.get(exp) ?? 1;

    const orderedSnaps = [...snapshots].sort((a, b) => {
      if (m.lastBatchId && a.batchId === m.lastBatchId) return -1;
      if (m.lastBatchId && b.batchId === m.lastBatchId) return 1;
      return b.batchNumber - a.batchNumber;
    });

    for (const snap of orderedSnaps) {
      const buckets = getSizeBuckets(snap.snapshotId);
      const rawMatches = buckets.get(exp);
      if (!rawMatches || rawMatches.length === 0) continue;

      const available = rawMatches.filter((e) => !usedPaths.has(e.cipherRelPath));
      if (available.length === 0) continue;

      available.sort((a, b) => Math.abs(a.mtimeMs - m.mtimeMs) - Math.abs(b.mtimeMs - m.mtimeMs));
      const chosen = available[0];
      usedPaths.add(chosen.cipherRelPath);

      recovered.push({
        mediaId: m.id,
        cipherRelPath: chosen.cipherRelPath,
        cipherFileSize: chosen.fileSize,
        cipherSha256: chosen.cipherSha256,
        confidence: rawMatches.length === 1 && competingMissing === 1 ? 'exact' : 'candidate',
        candidateCount: Math.max(rawMatches.length, competingMissing)
      });
      break;
    }
  }

  if (recovered.length > 0) {
    db.upsertCipherMappings(vaultId, recovered);
  }
  return recovered.length;
}

/**
 * Lightweight read-only scan of the cipher directory (metadata only, no SHA-256 hashing)
 * to refresh single-file media <-> cipher mappings on demand.
 */
export async function syncVaultCipherMappingsFast(
  db: VaultDatabase,
  vaultId: string
): Promise<MappingSyncResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const files: CipherFileCandidate[] = [];
  await walkCipherSizes(vault.cipherRootPath, vault.cipherRootPath, files);
  const result = matchAndSaveCipherMappings(db, vaultId, files);

  // Opportunistically identify macOS hidden system noise (.DS_Store / ._*) cipher paths when unlocked (strictly read-only)
  try {
    await detectAndSaveSystemNoiseCiphers(db, vaultId, files);
  } catch {
    // non-fatal
  }

  return result;
}

/**
 * Strictly read-only detection of macOS hidden system files (.DS_Store / ._*) inside an unlocked mount,
 * matching their exact Cryptomator ciphertext sizes AND tight mtime delta (<= 5s, unambiguous candidate)
 * so real unindexed user files are never misclassified as system noise.
 */
export async function detectAndSaveSystemNoiseCiphers(
  db: VaultDatabase,
  vaultId: string,
  preScannedCiphers?: CipherFileCandidate[]
): Promise<number> {
  const vault = db.getVault(vaultId);
  if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') return 0;

  const vaultFormat = detectVaultCipherFormat(vault.cipherRootPath);
  const noiseFiles: Array<{ fileSize: number; mtimeMs: number; kind: 'ds_store' | 'apple_double' }> =
    [];
  await walkSystemNoisePlainFiles(vault.mountPointPath, noiseFiles);

  if (noiseFiles.length === 0) {
    // Clear stale noise entries when the unlocked vault has no .DS_Store / ._* files
    db.replaceSystemNoiseCiphers(vaultId, []);
    return 0;
  }

  let cipherFiles = preScannedCiphers;
  if (!cipherFiles) {
    cipherFiles = [];
    await walkCipherSizes(vault.cipherRootPath, vault.cipherRootPath, cipherFiles);
  }

  // Exclude all cipher paths mapped to real media files or critical Cryptomator metadata
  const mappedCipherPaths = new Set(db.getCipherToPlainNameMap(vaultId).keys());
  const candidatesBySize = new Map<number, CipherFileCandidate[]>();
  for (const cf of cipherFiles) {
    if (!isMediaCipherCandidate(cf.cipherRelPath, cf.fileSize)) continue;
    if (isCriticalCipherMeta(cf.cipherRelPath)) continue;
    if (mappedCipherPaths.has(cf.cipherRelPath)) continue;
    const list = candidatesBySize.get(cf.fileSize) ?? [];
    list.push(cf);
    candidatesBySize.set(cf.fileSize, list);
  }

  const detected: Array<{ cipherRelPath: string; noiseKind: 'ds_store' | 'apple_double' }> = [];
  const usedPaths = new Set<string>();

  for (const nf of noiseFiles) {
    const exp = expectedSizeForFormat(nf.fileSize, vaultFormat);
    const pool = (candidatesBySize.get(exp) ?? []).filter(
      (c) => !usedPaths.has(c.cipherRelPath) && Math.abs(c.mtimeMs - nf.mtimeMs) <= SYSTEM_NOISE_MAX_MTIME_DELTA_MS
    );
    // Only record unambiguous matches within tight mtime tolerance to prevent muting real files
    if (pool.length !== 1) continue;

    usedPaths.add(pool[0].cipherRelPath);
    detected.push({ cipherRelPath: pool[0].cipherRelPath, noiseKind: nf.kind });
  }

  db.replaceSystemNoiseCiphers(vaultId, detected);
  if (detected.length > 0) {
    safeLog.info('CipherMatcher', 'Identified macOS system noise cipher files (.DS_Store / ._*)', {
      vaultId,
      detectedCount: detected.length
    });
  }
  return detected.length;
}

async function walkSystemNoisePlainFiles(
  currentDir: string,
  out: Array<{ fileSize: number; mtimeMs: number; kind: 'ds_store' | 'apple_double' }>
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (shouldIgnoreEntry(entry.name)) continue;
      await walkSystemNoisePlainFiles(fullPath, out);
    } else if (entry.isFile()) {
      if (entry.name === '.DS_Store' || entry.name.startsWith('._')) {
        try {
          const stat = await fs.stat(fullPath);
          out.push({
            fileSize: stat.size,
            mtimeMs: Math.floor(stat.mtimeMs),
            kind: entry.name === '.DS_Store' ? 'ds_store' : 'apple_double'
          });
        } catch {
          // ignore transient unreadable file
        }
      }
    }
  }
}

async function collectRequiredVaultMetaPaths(
  db: VaultDatabase,
  vaultId: string,
  cipherRootPath: string
): Promise<Set<string>> {
  const metaPathsSet = new Set<string>();
  const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
  if (latestSnap) {
    const entries = db.getSnapshotEntriesMap(latestSnap.id);
    for (const relPath of entries.keys()) {
      if (isRequiredVaultMeta(relPath)) {
        metaPathsSet.add(relPath);
      }
    }
  } else {
    const scanned: CipherFileCandidate[] = [];
    await walkCipherSizes(cipherRootPath, cipherRootPath, scanned);
    for (const f of scanned) {
      if (isRequiredVaultMeta(f.cipherRelPath)) {
        metaPathsSet.add(f.cipherRelPath);
      }
    }
  }
  return metaPathsSet;
}

/**
 * Builds the minimal download list for restoring a single media file from cloud storage
 * without downloading the entire multi-hundred-GB vault.
 */
export async function buildOnDemandDownloadGuide(
  db: VaultDatabase,
  vaultId: string,
  mediaId: string
): Promise<OnDemandDownloadGuide | null> {
  const vault = db.getVault(vaultId);
  const item = db.getMediaById(mediaId);
  if (!vault || !item || item.vaultId !== vaultId || !item.cipherMapping) {
    return null;
  }

  const metaPathsSet = await collectRequiredVaultMetaPaths(db, vaultId, vault.cipherRootPath);

  // Also include sibling name.c9s if target is a long-filename contents.c9r
  const targetPath = item.cipherMapping.cipherRelPath;
  if (path.posix.basename(targetPath) === 'contents.c9r') {
    metaPathsSet.add(path.posix.join(path.posix.dirname(targetPath), 'name.c9s'));
  }

  const metaPaths = Array.from(metaPathsSet).sort();

  const lines = [
    `# 按需异地下载清单（单文件独立还原）`,
    ``,
    `1. 从百度网盘下载以下【目标密文文件】（按原相对路径存放到独立恢复目录）：`,
    `   - ${targetPath} (${item.cipherMapping.cipherFileSize} bytes)`,
    ``,
    `2. 同时下载以下【必备保险库元数据文件】（体积仅几 KB，用于让 Cryptomator 识别目录结构并解锁）：`,
    ...metaPaths.map((p) => `   - ${p}`),
    ``,
    `3. 使用 Cryptomator 打开该独立恢复目录并输入密码解锁，即可直接取出该文件（无需下载整个保险库）。`
  ];

  return {
    mediaFileName: item.fileName,
    targetCipherPath: targetPath,
    targetCipherSize: item.cipherMapping.cipherFileSize,
    confidence: item.cipherMapping.confidence,
    candidateCount: item.cipherMapping.candidateCount,
    requiredMetaPaths: metaPaths,
    copyableText: lines.join('\n')
  };
}

/**
 * Builds a batch on-demand download guide for multiple cloud-archived or missing media files
 * (defaults to all cloud-archived + missing items in the vault when `mediaIds` is omitted).
 */
export async function buildBatchOnDemandDownloadGuide(
  db: VaultDatabase,
  vaultId: string,
  mediaIds?: string[]
): Promise<BatchOnDemandDownloadGuide> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const targetIds =
    mediaIds && mediaIds.length > 0
      ? Array.from(new Set(mediaIds))
      : db.listCloudOrMissingMediaIds(vaultId);

  const metaPathsSet = await collectRequiredVaultMetaPaths(db, vaultId, vault.cipherRootPath);

  const items: BatchDownloadGuideItem[] = [];
  let unresolvableCount = 0;
  let totalCipherBytes = 0;

  for (const id of targetIds) {
    const media = db.getMediaById(id);
    if (!media || media.vaultId !== vaultId || media.lifecycleState === 'deleted') continue;
    if (!media.cipherMapping) {
      unresolvableCount += 1;
      continue;
    }

    const targetPath = media.cipherMapping.cipherRelPath;
    if (path.posix.basename(targetPath) === 'contents.c9r') {
      metaPathsSet.add(path.posix.join(path.posix.dirname(targetPath), 'name.c9s'));
    }

    totalCipherBytes += media.cipherMapping.cipherFileSize;
    items.push({
      mediaId: media.id,
      mediaFileName: media.fileName,
      storageTier: media.storageTier,
      lifecycleState: media.lifecycleState,
      targetCipherPath: targetPath,
      targetCipherSize: media.cipherMapping.cipherFileSize,
      cipherSha256: media.cipherMapping.cipherSha256,
      confidence: media.cipherMapping.confidence
    });
  }

  const requiredMetaPaths = Array.from(metaPathsSet).sort();

  const lines: string[] = [
    `# 云盘批量取回清单（共 ${items.length} 个密文文件，总计 ${totalCipherBytes} bytes）`,
    ``,
    `1. 从百度网盘下载以下【目标密文文件】（下载后任意存放到一个临时文件夹即可）：`,
    ...items.map(
      (it, idx) =>
        `   ${idx + 1}. ${it.targetCipherPath} (${it.targetCipherSize} bytes)${
          it.cipherSha256 ? ` [SHA-256: ${it.cipherSha256.slice(0, 12)}…]` : ''
        }`
    ),
    ``,
    `2. 归位方式（推荐）：`,
    `   - 锁定保险库后，在 MediaVault「恢复与校验中心 → 本机快速恢复」中直接选中下载好的 .c9r 文件或文件夹；`,
    `   - 软件会自动校验 SHA-256 并精准放回原始子目录，同时将状态自动恢复为「本地活跃」。`,
    ``,
    `3. 如需在异地独立恢复（非本机原库），请同时下载以下【必备保险库骨架元数据】：`,
    ...requiredMetaPaths.map((p) => `   - ${p}`)
  ];

  return {
    totalRequested: targetIds.length,
    resolvableCount: items.length,
    unresolvableCount,
    totalCipherBytes,
    items,
    requiredMetaPaths,
    copyableText: lines.join('\n')
  };
}

async function walkCipherSizes(
  rootDir: string,
  currentDir: string,
  out: CipherFileCandidate[]
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (shouldIgnoreEntry(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkCipherSizes(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(fullPath);
        const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
        out.push({
          cipherRelPath: rel,
          fileSize: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
          cipherSha256: null
        });
      } catch {
        // Ignore transient unreadable file
      }
    }
  }
}
