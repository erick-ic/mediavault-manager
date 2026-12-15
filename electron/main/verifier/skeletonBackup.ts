import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import type { SkeletonExportResult, SkeletonRestoreResult } from '../../../shared/types';
import { isCriticalCipherMeta } from '../scanner/cipherMeta';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';

const SKELETON_MAGIC = Buffer.from('MVSK01', 'ascii'); // 6 bytes

interface SkeletonEntryPayload {
  relPath: string;
  size: number;
  sha256: string;
  contentBase64: string;
}

interface SkeletonArchivePayload {
  formatVersion: 1;
  vaultName: string;
  createdAt: string;
  entries: SkeletonEntryPayload[];
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Exports all critical Cryptomator vault metadata files (`vault.cryptomator`,
 * `masterkey.cryptomator`, `dir.c9r`, `dirid.c9r`, `name.c9s`, `symlink.c9r`)
 * into a compact, integrity-verified `.mvskeleton` archive (zero plaintext).
 */
export async function exportVaultSkeletonBackup(
  db: VaultDatabase,
  vaultId: string,
  destFilePath: string
): Promise<SkeletonExportResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  if (!status.cipherRootExists) {
    throw new Error('底层密文目录不存在，请检查保险库路径配置');
  }

  const cipherRoot = path.resolve(vault.cipherRootPath);
  const metaFiles: Array<{ relPath: string; fullPath: string }> = [];
  await collectCriticalMetaFiles(cipherRoot, cipherRoot, metaFiles);

  if (metaFiles.length === 0) {
    throw new Error('未在密文目录中找到任何 Cryptomator 关键元数据文件');
  }

  metaFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const entries: SkeletonEntryPayload[] = [];
  let rawBytes = 0;

  for (const item of metaFiles) {
    const buf = await fsPromises.readFile(item.fullPath);
    rawBytes += buf.length;
    entries.push({
      relPath: item.relPath,
      size: buf.length,
      sha256: sha256Buffer(buf),
      contentBase64: buf.toString('base64')
    });
  }

  const createdAt = new Date().toISOString();
  const payload: SkeletonArchivePayload = {
    formatVersion: 1,
    vaultName: vault.name,
    createdAt,
    entries
  };

  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  const finalBytes = Buffer.concat([SKELETON_MAGIC, compressed]);

  fs.mkdirSync(path.dirname(destFilePath), { recursive: true });
  fs.writeFileSync(destFilePath, finalBytes, { mode: 0o600 });

  safeLog.info('SkeletonBackup', 'Exported vault skeleton backup', {
    vaultId,
    fileCount: entries.length,
    rawBytes,
    archiveBytes: finalBytes.length
  });

  return {
    filePath: destFilePath,
    fileCount: entries.length,
    rawBytes,
    archiveBytes: finalBytes.length,
    createdAt
  };
}

/**
 * Restores a `.mvskeleton` archive into a target cipher directory (defaults to the vault's
 * cipher root when locked, or an external isolated directory).
 * Every entry's SHA-256 is verified before writing. Existing files are skipped unless
 * `overwriteExisting` is explicitly enabled.
 */
export async function restoreVaultSkeletonBackup(
  db: VaultDatabase,
  vaultId: string,
  srcFilePath: string,
  options?: { targetDir?: string; overwriteExisting?: boolean }
): Promise<SkeletonRestoreResult> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const resolvedTarget = path.resolve(options?.targetDir || vault.cipherRootPath);
  const liveCipherRoot = path.resolve(vault.cipherRootPath);
  const restoringIntoLiveVault =
    resolvedTarget === liveCipherRoot ||
    resolvedTarget.startsWith(liveCipherRoot + path.sep) ||
    liveCipherRoot.startsWith(resolvedTarget + path.sep);

  if (restoringIntoLiveVault) {
    const status = inspectVaultStatus(vault);
    if (status.lockState !== 'locked') {
      throw new Error('安全限制：只有在保险库处于锁定（静止态）时才允许恢复骨架到当前保险库');
    }
  }

  const raw = await fsPromises.readFile(srcFilePath);
  if (raw.length <= SKELETON_MAGIC.length || !raw.subarray(0, SKELETON_MAGIC.length).equals(SKELETON_MAGIC)) {
    throw new Error('不是有效的 MediaVault 骨架急救包文件（.mvskeleton）');
  }

  let payload: SkeletonArchivePayload;
  try {
    const decompressed = zlib.gunzipSync(raw.subarray(SKELETON_MAGIC.length));
    payload = JSON.parse(decompressed.toString('utf8')) as SkeletonArchivePayload;
  } catch {
    throw new Error('骨架急救包已损坏或格式无法解析');
  }

  if (!payload || payload.formatVersion !== 1 || !Array.isArray(payload.entries)) {
    throw new Error('骨架急救包版本不受支持或内容无效');
  }

  fs.mkdirSync(resolvedTarget, { recursive: true });

  const overwriteExisting = Boolean(options?.overwriteExisting);
  let restoredCount = 0;
  let skippedExistsCount = 0;
  let overwrittenCount = 0;
  let corruptedInArchiveCount = 0;

  for (const entry of payload.entries) {
    if (!entry.relPath || typeof entry.contentBase64 !== 'string') {
      corruptedInArchiveCount += 1;
      continue;
    }

    const buf = Buffer.from(entry.contentBase64, 'base64');
    if (buf.length !== entry.size || sha256Buffer(buf) !== entry.sha256) {
      corruptedInArchiveCount += 1;
      continue;
    }

    const targetFullPath = path.resolve(resolvedTarget, entry.relPath);
    if (!targetFullPath.startsWith(resolvedTarget + path.sep)) {
      corruptedInArchiveCount += 1;
      continue;
    }

    const exists = fs.existsSync(targetFullPath);
    if (exists && !overwriteExisting) {
      skippedExistsCount += 1;
      continue;
    }

    fs.mkdirSync(path.dirname(targetFullPath), { recursive: true });
    fs.writeFileSync(targetFullPath, buf);

    if (exists) {
      overwrittenCount += 1;
    } else {
      restoredCount += 1;
    }
  }

  safeLog.info('SkeletonBackup', 'Restored vault skeleton backup', {
    vaultId,
    totalInArchive: payload.entries.length,
    restoredCount,
    skippedExistsCount,
    overwrittenCount,
    corruptedInArchiveCount
  });

  return {
    archiveVaultName: payload.vaultName || '未知保险库',
    archiveCreatedAt: payload.createdAt || '',
    totalInArchive: payload.entries.length,
    restoredCount,
    skippedExistsCount,
    overwrittenCount,
    corruptedInArchiveCount,
    targetDir: resolvedTarget
  };
}

async function collectCriticalMetaFiles(
  rootDir: string,
  currentDir: string,
  out: Array<{ relPath: string; fullPath: string }>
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
      await collectCriticalMetaFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
      if (isCriticalCipherMeta(relPath)) {
        out.push({ relPath, fullPath });
      }
    }
  }
}
