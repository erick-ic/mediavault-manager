import fs from 'node:fs';
import path from 'node:path';
import type { RetainedManifestEntry, RetainedManifestSummary } from '../../../shared/types';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from './database';

export interface RetainedManifestDocument {
  formatVersion: 1;
  privacyNote: 'Zero-plaintext authoritative retained assets manifest (excludes all permanently deleted items)';
  vaultId: string;
  vaultName: string;
  updatedAt: string;
  latestConfirmedBatchNumber: number | null;
  summary: {
    totalRetainedCount: number;
    totalRetainedBytes: number;
    localActiveCount: number;
    localActiveBytes: number;
    cloudArchivedCount: number;
    cloudArchivedBytes: number;
    missingCount: number;
    missingBytes: number;
    excludedDeletedCount: number;
  };
  entries: RetainedManifestEntry[];
}

export function getRetainedManifestPath(appDataDir: string, vaultId: string): string {
  const safeVaultId = vaultId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(appDataDir, 'retained-manifests', `${safeVaultId}.retained.json`);
}

function buildRetainedManifestDocument(
  db: VaultDatabase,
  vaultId: string
): RetainedManifestDocument {
  const vault = db.getVault(vaultId);
  if (!vault) {
    throw new Error('保险库不存在');
  }

  const { entries, excludedDeletedCount } = db.listRetainedMediaForManifest(vaultId);
  const confirmedSnapshots = db.listConfirmedSnapshots(vaultId);
  const latestConfirmedBatchNumber =
    confirmedSnapshots.length > 0 ? confirmedSnapshots[0].batchNumber : null;

  let localActiveCount = 0;
  let localActiveBytes = 0;
  let cloudArchivedCount = 0;
  let cloudArchivedBytes = 0;
  let missingCount = 0;
  let missingBytes = 0;

  for (const e of entries) {
    if (e.lifecycleState === 'missing') {
      missingCount += 1;
      missingBytes += e.fileSize;
    } else if (e.storageTier === 'cloud_archived') {
      cloudArchivedCount += 1;
      cloudArchivedBytes += e.fileSize;
    } else {
      localActiveCount += 1;
      localActiveBytes += e.fileSize;
    }
  }

  const totalRetainedCount = entries.length;
  const totalRetainedBytes = localActiveBytes + cloudArchivedBytes + missingBytes;

  return {
    formatVersion: 1,
    privacyNote:
      'Zero-plaintext authoritative retained assets manifest (excludes all permanently deleted items)',
    vaultId: vault.id,
    vaultName: vault.name,
    updatedAt: new Date().toISOString(),
    latestConfirmedBatchNumber,
    summary: {
      totalRetainedCount,
      totalRetainedBytes,
      localActiveCount,
      localActiveBytes,
      cloudArchivedCount,
      cloudArchivedBytes,
      missingCount,
      missingBytes,
      excludedDeletedCount
    },
    entries
  };
}

/**
 * Atomically persists the authoritative zero-plaintext retained manifest file inside appDataDir.
 * Includes active local files, cloud-archived files, and un-dismissed missing files,
 * while strictly excluding all permanently deleted items.
 */
export function syncRetainedManifestFile(
  db: VaultDatabase,
  appDataDir: string,
  vaultId: string
): RetainedManifestSummary {
  const doc = buildRetainedManifestDocument(db, vaultId);
  const filePath = getRetainedManifestPath(appDataDir, vaultId);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);

  safeLog.info('RetainedManifest', 'Synced authoritative retained assets manifest', {
    vaultId,
    totalRetained: doc.summary.totalRetainedCount,
    localActive: doc.summary.localActiveCount,
    cloudArchived: doc.summary.cloudArchivedCount,
    missing: doc.summary.missingCount,
    excludedDeleted: doc.summary.excludedDeletedCount
  });

  return {
    vaultId: doc.vaultId,
    vaultName: doc.vaultName,
    updatedAt: doc.updatedAt,
    manifestFilePath: filePath,
    ...doc.summary,
    latestConfirmedBatchNumber: doc.latestConfirmedBatchNumber
  };
}

export function exportRetainedManifestToPath(
  db: VaultDatabase,
  appDataDir: string,
  vaultId: string,
  destPath: string
): RetainedManifestSummary {
  const summary = syncRetainedManifestFile(db, appDataDir, vaultId);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(summary.manifestFilePath, destPath);
  return summary;
}

export function removeRetainedManifestFile(appDataDir: string, vaultId: string): void {
  const filePath = getRetainedManifestPath(appDataDir, vaultId);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore cleanup error
    }
  }
}
