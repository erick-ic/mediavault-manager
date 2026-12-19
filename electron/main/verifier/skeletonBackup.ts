import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { SkeletonExportResult, SkeletonRestoreResult } from '../../../shared/types';
import { isCriticalCipherMeta } from '../scanner/cipherMeta';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { sha256Buffer } from '../security/crypto';
import { safeLog } from '../security/logger';
import {
  isPathOverlapRealSync,
  resolveContainedRealPathSync,
  writeFileAtomicAsync
} from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';
import { inspectVaultStatus } from '../vault/vaultManager';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const SKELETON_MAGIC = Buffer.from('MVSK01', 'ascii'); // 6 bytes
const MAX_SKELETON_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MB compressed cap
const MAX_SKELETON_DECOMPRESSED_BYTES = 200 * 1024 * 1024; // 200 MB decompressed cap (prevents gzip bomb)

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

/**
 * Exports all critical Cryptomator vault metadata files (`vault.cryptomator`,
 * `masterkey.cryptomator`, `masterkey.cryptomator.*.bkup`, `dir.c9r`, `dirid.c9r`,
 * `name.c9s`, `symlink.c9r`) into a compact, integrity-verified `.mvskeleton` archive (zero plaintext).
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

  const compressed = await gzipAsync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 });
  const finalBytes = Buffer.concat([SKELETON_MAGIC, compressed]);

  await writeFileAtomicAsync(destFilePath, finalBytes, { mode: 0o600 });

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
 * Enforces:
 * - Gzip bomb protection (size cap + maxOutputLength)
 * - Strict `isCriticalCipherMeta(entry.relPath)` allowlist (cannot write arbitrary non-meta files)
 * - Symlink & dangling-symlink rejection via `resolveContainedRealPathSync`
 * - Atomic per-file writes via `writeFileAtomicAsync`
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

  // Check overlap against ALL registered vaults' cipher roots and mount points
  for (const v of db.listVaults()) {
    if (v.mountPointPath && isPathOverlapRealSync(resolvedTarget, v.mountPointPath)) {
      throw new Error('安全限制：不允许将骨架急救包直接恢复到保险库的明文挂载目录');
    }
    if (v.cipherRootPath && isPathOverlapRealSync(resolvedTarget, v.cipherRootPath)) {
      const vStatus = inspectVaultStatus(v);
      if (vStatus.lockState !== 'locked') {
        throw new Error(
          `安全限制：目标路径与保险库「${v.name}」密文目录重叠，只有在保险库处于锁定（静止态）时才允许恢复`
        );
      }
    }
  }

  const srcStat = await fsPromises.stat(srcFilePath);
  if (!srcStat.isFile() || srcStat.size > MAX_SKELETON_ARCHIVE_BYTES) {
    throw new Error('骨架急救包文件过大或不是常规文件，已拒绝解析');
  }

  const raw = await fsPromises.readFile(srcFilePath);
  if (
    raw.length <= SKELETON_MAGIC.length ||
    !raw.subarray(0, SKELETON_MAGIC.length).equals(SKELETON_MAGIC)
  ) {
    throw new Error('不是有效的 MediaVault 骨架急救包文件（.mvskeleton）');
  }

  let payload: SkeletonArchivePayload;
  try {
    const decompressed = await gunzipAsync(raw.subarray(SKELETON_MAGIC.length), {
      maxOutputLength: MAX_SKELETON_DECOMPRESSED_BYTES
    });
    payload = JSON.parse(decompressed.toString('utf8')) as SkeletonArchivePayload;
  } catch {
    throw new Error('骨架急救包已损坏、体积超限或格式无法解析');
  }

  if (!payload || payload.formatVersion !== 1 || !Array.isArray(payload.entries)) {
    throw new Error('骨架急救包版本不受支持或内容无效');
  }

  await fsPromises.mkdir(resolvedTarget, { recursive: true });

  const overwriteExisting = Boolean(options?.overwriteExisting);
  let restoredCount = 0;
  let skippedExistsCount = 0;
  let overwrittenCount = 0;
  let corruptedInArchiveCount = 0;

  for (const entry of payload.entries) {
    if (
      !entry ||
      typeof entry.relPath !== 'string' ||
      !entry.relPath ||
      entry.relPath.includes('\0') ||
      entry.relPath.includes('\\') ||
      entry.relPath.split('/').some((seg) => seg === '..' || seg === '.') ||
      typeof entry.contentBase64 !== 'string' ||
      typeof entry.size !== 'number' ||
      typeof entry.sha256 !== 'string'
    ) {
      corruptedInArchiveCount += 1;
      continue;
    }

    // Strict allowlist: skeleton restore may ONLY restore genuine Cryptomator critical metadata files
    if (!isCriticalCipherMeta(entry.relPath)) {
      corruptedInArchiveCount += 1;
      continue;
    }

    const buf = Buffer.from(entry.contentBase64, 'base64');
    if (buf.length !== entry.size || sha256Buffer(buf) !== entry.sha256) {
      corruptedInArchiveCount += 1;
      continue;
    }

    // Realpath + symlink / dangling-symlink rejection
    const targetFullPath = resolveContainedRealPathSync(resolvedTarget, entry.relPath, {
      rejectSymlink: true
    });
    if (!targetFullPath) {
      corruptedInArchiveCount += 1;
      continue;
    }

    let exists = false;
    try {
      const lst = await fsPromises.lstat(targetFullPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        corruptedInArchiveCount += 1;
        continue;
      }
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        corruptedInArchiveCount += 1;
        continue;
      }
    }

    if (exists && !overwriteExisting) {
      skippedExistsCount += 1;
      continue;
    }

    await writeFileAtomicAsync(targetFullPath, buf);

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
    if (entry.isSymbolicLink()) continue;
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
