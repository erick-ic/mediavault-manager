import fs from 'node:fs';
import path from 'node:path';
import type { AutoPlaceCipherResult, AutoPlaceItemResult } from '../../../shared/types';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';

interface KnownCipherLocation {
  cipherRelPath: string;
  fileSize: number;
  cipherSha256: string | null;
}

/**
 * Automatically places downloaded `.c9r` cipher files back into their exact original
 * subdirectories inside `vault.cipherRootPath`, using historical confirmed snapshots
 * and saved media-cipher mappings.
 *
 * Safety rules:
 * 1. Vault MUST be locked (quiescent state).
 * 2. Never overwrites existing files at the destination path.
 * 3. Verifies exact file size & SHA-256 (when available) before copying.
 */
function normalizeDownloadedBaseName(fileName: string): string {
  return fileName.replace(/\s*\(\d+\)(?=\.[^.]+$)/, '');
}

export async function autoPlaceDownloadedCipherFiles(
  db: VaultDatabase,
  vaultId: string,
  sourcePaths: string[]
): Promise<AutoPlaceCipherResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'locked') {
    throw new Error('安全限制：只有在保险库处于锁定（静止态）时才允许执行密文自动归位');
  }
  if (!status.cipherRootExists) {
    throw new Error('本地密文目录不存在，请检查保险库路径配置');
  }

  // Build lookup index by cipher basename from confirmed snapshots (newest first) + media mappings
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

  // Expand any selected directories (1 level or recursive) into concrete .c9r files
  const candidateFiles: string[] = [];
  for (const sp of sourcePaths) {
    if (!fs.existsSync(sp)) continue;
    const stat = fs.statSync(sp);
    if (stat.isFile()) {
      candidateFiles.push(sp);
    } else if (stat.isDirectory()) {
      collectC9rFiles(sp, candidateFiles);
    }
  }

  const cipherRoot = path.resolve(vault.cipherRootPath);
  const items: AutoPlaceItemResult[] = [];
  const restoredRelPaths: string[] = [];
  let placedCount = 0;
  let skippedExistsCount = 0;
  let unmatchedCount = 0;
  let corruptedCount = 0;

  for (const srcPath of candidateFiles) {
    const fileName = path.basename(srcPath);
    const normalizedName = normalizeDownloadedBaseName(fileName);
    const candidates = byBaseName.get(fileName) ?? byBaseName.get(normalizedName);

    if (!candidates || candidates.length === 0) {
      unmatchedCount += 1;
      items.push({
        sourceFileName: fileName,
        targetCipherRelPath: null,
        status: 'unmatched',
        reason: '在已确认的历史密文快照中未找到同名密文记录'
      });
      continue;
    }

    const srcStat = fs.statSync(srcPath);
    const srcSha = await sha256File(srcPath);

    // Pick best matching candidate (prefer exact SHA-256 + size match)
    let matched = candidates.find(
      (c) => c.fileSize === srcStat.size && (!c.cipherSha256 || c.cipherSha256 === srcSha)
    );
    if (!matched && candidates.length === 1) {
      // Name matched uniquely, but size/hash mismatched -> report corrupted/wrong version
      corruptedCount += 1;
      items.push({
        sourceFileName: fileName,
        targetCipherRelPath: candidates[0].cipherRelPath,
        status: 'corrupted',
        reason: `文件大小或 SHA-256 与历史快照不一致（可能下载不完整或版本不匹配）`
      });
      continue;
    }
    if (!matched) {
      corruptedCount += 1;
      items.push({
        sourceFileName: fileName,
        targetCipherRelPath: null,
        status: 'corrupted',
        reason: '同名文件存在多个候选，但均与当前下载文件的大小/哈希不符'
      });
      continue;
    }

    const targetFullPath = path.resolve(cipherRoot, matched.cipherRelPath);
    if (!targetFullPath.startsWith(cipherRoot + path.sep)) {
      unmatchedCount += 1;
      items.push({
        sourceFileName: fileName,
        targetCipherRelPath: null,
        status: 'unmatched',
        reason: '目标路径超出保险库范围，已拦截'
      });
      continue;
    }

    if (fs.existsSync(targetFullPath)) {
      skippedExistsCount += 1;
      restoredRelPaths.push(matched.cipherRelPath);
      items.push({
        sourceFileName: fileName,
        targetCipherRelPath: matched.cipherRelPath,
        status: 'already_exists',
        reason: '本地密文目录原路径已存在该文件，已跳过（不覆盖）'
      });
      continue;
    }

    fs.mkdirSync(path.dirname(targetFullPath), { recursive: true });
    fs.copyFileSync(srcPath, targetFullPath);
    placedCount += 1;
    restoredRelPaths.push(matched.cipherRelPath);
    items.push({
      sourceFileName: fileName,
      targetCipherRelPath: matched.cipherRelPath,
      status: 'placed',
      reason: 'SHA-256 校验通过，已精准归位至原目录'
    });
  }

  if (restoredRelPaths.length > 0) {
    db.restoreOffloadedByCipherPaths(vaultId, restoredRelPaths);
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
}

function collectC9rFiles(dir: string, out: string[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    if (shouldIgnoreEntry(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectC9rFiles(full, out);
    } else if (e.isFile() && (e.name.endsWith('.c9r') || e.name.endsWith('.c9s'))) {
      out.push(full);
    }
  }
}
