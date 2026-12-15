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
import { isCriticalCipherMeta } from './cipherMeta';
import { shouldIgnoreEntry } from './mediaProcessor';

// Cryptomator Vault Format 8 (AES-GCM, default since Cryptomator 1.6+)
const FORMAT8_HEADER_SIZE = 68; // 12B GCM nonce + 40B payload + 16B GCM tag
const FORMAT8_CHUNK_OVERHEAD = 28; // 12B GCM nonce + 16B GCM tag

// Legacy Cryptomator Vault Format 6/7 (AES-CTR + HMAC-SHA256)
const FORMAT7_HEADER_SIZE = 88; // 16B IV + 40B payload + 32B HMAC
const FORMAT7_CHUNK_OVERHEAD = 48; // 16B IV + 32B HMAC

const CRYPTOMATOR_CHUNK_PAYLOAD = 32_768;

const NON_MEDIA_CIPHER_NAMES = new Set([
  'vault.cryptomator',
  'masterkey.cryptomator',
  'dir.c9r',
  'dirid.c9r',
  'name.c9s',
  'symlink.c9r'
]);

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

function isMediaCipherCandidate(relPath: string, fileSize: number): boolean {
  if (fileSize < FORMAT8_HEADER_SIZE) return false;
  const base = path.posix.basename(relPath);
  if (NON_MEDIA_CIPHER_NAMES.has(base)) return false;
  if (base.endsWith('.cryptomator')) return false;
  return base.endsWith('.c9r');
}

function isRequiredVaultMeta(relPath: string): boolean {
  return isCriticalCipherMeta(relPath);
}

/**
 * Matches active plaintext media records against cipher files using the exact
 * Cryptomator Format 8 ciphertext size formula + closest modification time tie-breaker.
 * Never fabricates exact matches when multiple files share the exact same byte size.
 */
export function matchAndSaveCipherMappings(
  db: VaultDatabase,
  vaultId: string,
  cipherFiles: CipherFileCandidate[]
): MappingSyncResult {
  const mediaList = db.getActiveMediaForMapping(vaultId);

  const cipherBySize = new Map<number, CipherFileCandidate[]>();
  for (const cf of cipherFiles) {
    if (!isMediaCipherCandidate(cf.cipherRelPath, cf.fileSize)) continue;
    const list = cipherBySize.get(cf.fileSize) ?? [];
    list.push(cf);
    cipherBySize.set(cf.fileSize, list);
  }

  // Auto-select Format 8 (default) vs legacy Format 7 per media based on exact byte match
  const mediaByExpectedSize = new Map<number, Array<{ id: string; fileSize: number; mtimeMs: number }>>();
  for (const m of mediaList) {
    const exp8 = expectedCryptomatorCipherSize(m.fileSize);
    const exp7 = expectedCryptomatorLegacyCipherSize(m.fileSize);
    const chosenExp = cipherBySize.has(exp8) ? exp8 : cipherBySize.has(exp7) ? exp7 : exp8;
    const list = mediaByExpectedSize.get(chosenExp) ?? [];
    list.push(m);
    mediaByExpectedSize.set(chosenExp, list);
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

    // Multiple same-size files: assign greedily by closest mtime, honestly marked as 'candidate'
    const remaining = [...candidates];
    const sortedMedias = [...medias].sort((a, b) => a.mtimeMs - b.mtimeMs);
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
  backfillMissingMediaMappingsFromSnapshots(db, vaultId);

  safeLog.info('CipherMatcher', 'Updated single-file media-cipher mappings', {
    vaultId,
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
 */
export function backfillMissingMediaMappingsFromSnapshots(
  db: VaultDatabase,
  vaultId: string
): number {
  const missingList = db.getMissingMediaWithoutMapping(vaultId);
  if (missingList.length === 0) return 0;

  const snapshots = db.listConfirmedSnapshots(vaultId);
  if (snapshots.length === 0) return 0;

  const recovered: Array<{
    mediaId: string;
    cipherRelPath: string;
    cipherFileSize: number;
    cipherSha256: string | null;
    confidence: CipherMatchConfidence;
    candidateCount: number;
  }> = [];

  for (const m of missingList) {
    const exp8 = expectedCryptomatorCipherSize(m.fileSize);
    const exp7 = expectedCryptomatorLegacyCipherSize(m.fileSize);

    // Prefer the batch snapshot this media was uploaded in, then fall back to newest confirmed snapshots
    const orderedSnaps = [...snapshots].sort((a, b) => {
      if (m.lastBatchId && a.batchId === m.lastBatchId) return -1;
      if (m.lastBatchId && b.batchId === m.lastBatchId) return 1;
      return b.batchNumber - a.batchNumber;
    });

    for (const snap of orderedSnaps) {
      const entries = db.getSnapshotEntriesMap(snap.snapshotId);
      const matches: Array<{
        cipherRelPath: string;
        fileSize: number;
        mtimeMs: number;
        cipherSha256: string;
      }> = [];

      for (const e of entries.values()) {
        if (!isMediaCipherCandidate(e.cipherRelPath, e.fileSize)) continue;
        if (e.fileSize === exp8 || e.fileSize === exp7) {
          matches.push(e);
        }
      }

      if (matches.length > 0) {
        matches.sort((a, b) => Math.abs(a.mtimeMs - m.mtimeMs) - Math.abs(b.mtimeMs - m.mtimeMs));
        const chosen = matches[0];
        recovered.push({
          mediaId: m.id,
          cipherRelPath: chosen.cipherRelPath,
          cipherFileSize: chosen.fileSize,
          cipherSha256: chosen.cipherSha256,
          confidence: matches.length === 1 ? 'exact' : 'candidate',
          candidateCount: matches.length
        });
        break;
      }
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
 * matching their exact Cryptomator ciphertext sizes against unmapped `.c9r` files so future
 * integrity checks and batch scans won't falsely alarm on benign Finder cache rewrites.
 */
export async function detectAndSaveSystemNoiseCiphers(
  db: VaultDatabase,
  vaultId: string,
  preScannedCiphers?: CipherFileCandidate[]
): Promise<number> {
  const vault = db.getVault(vaultId);
  if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') return 0;

  const noiseFiles: Array<{ fileSize: number; mtimeMs: number; kind: 'ds_store' | 'apple_double' }> =
    [];
  await walkSystemNoisePlainFiles(vault.mountPointPath, noiseFiles);
  if (noiseFiles.length === 0) return 0;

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
    const exp8 = expectedCryptomatorCipherSize(nf.fileSize);
    const exp7 = expectedCryptomatorLegacyCipherSize(nf.fileSize);
    const pool = (candidatesBySize.get(exp8) ?? candidatesBySize.get(exp7) ?? []).filter(
      (c) => !usedPaths.has(c.cipherRelPath)
    );
    if (pool.length === 0) continue;

    // Pick closest mtime candidate
    let best = pool[0];
    let bestDelta = Math.abs(best.mtimeMs - nf.mtimeMs);
    for (let i = 1; i < pool.length; i++) {
      const delta = Math.abs(pool[i].mtimeMs - nf.mtimeMs);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = pool[i];
      }
    }
    usedPaths.add(best.cipherRelPath);
    detected.push({ cipherRelPath: best.cipherRelPath, noiseKind: nf.kind });
  }

  if (detected.length > 0) {
    db.upsertSystemNoiseCiphers(vaultId, detected);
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

  // Collect all tiny vault/directory metadata files (usually a few KB total)
  const metaPaths: string[] = [];
  const latestSnap = db.getLatestConfirmedSnapshot(vaultId);
  if (latestSnap) {
    const entries = db.getSnapshotEntriesMap(latestSnap.id);
    for (const relPath of entries.keys()) {
      if (isRequiredVaultMeta(relPath)) {
        metaPaths.push(relPath);
      }
    }
  } else {
    const scanned: CipherFileCandidate[] = [];
    await walkCipherSizes(vault.cipherRootPath, vault.cipherRootPath, scanned);
    for (const f of scanned) {
      if (isRequiredVaultMeta(f.cipherRelPath)) {
        metaPaths.push(f.cipherRelPath);
      }
    }
  }

  // Also include sibling name.c9s if target is a long-filename contents.c9r
  const targetPath = item.cipherMapping.cipherRelPath;
  if (path.posix.basename(targetPath) === 'contents.c9r') {
    const siblingName = path.posix.join(path.posix.dirname(targetPath), 'name.c9s');
    if (!metaPaths.includes(siblingName)) {
      metaPaths.push(siblingName);
    }
  }

  metaPaths.sort();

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
 * After downloading the listed `.c9r` files from Baidu Netdisk, users can drop them into
 * "本机快速恢复" (autoPlaceDownloadedCipherFiles) to verify SHA-256 and restore them locally.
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
    await walkCipherSizes(vault.cipherRootPath, vault.cipherRootPath, scanned);
    for (const f of scanned) {
      if (isRequiredVaultMeta(f.cipherRelPath)) {
        metaPathsSet.add(f.cipherRelPath);
      }
    }
  }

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
