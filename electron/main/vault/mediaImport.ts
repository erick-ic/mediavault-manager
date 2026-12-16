import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ImportMediaResult } from '../../../shared/types';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { inspectVaultStatus } from './vaultManager';

interface ImportFileTask {
  srcPath: string;
  relDestPath: string;
  fileSize: number;
  atime: Date;
  mtime: Date;
}

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const c = path.resolve(candidate);
  const r = path.resolve(root);
  return c === r || c.startsWith(r + path.sep);
}

function sanitizeSubDir(subDir?: string): string {
  if (!subDir || !subDir.trim()) return '';
  const parts = subDir
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new Error('非法的目标子目录路径');
  }
  return parts.join('/');
}

async function allocateUniqueDestPath(
  destPath: string,
  srcPath: string,
  srcSize: number
): Promise<{ action: 'copy'; finalPath: string; renamed: boolean } | { action: 'skip_duplicate' }> {
  let existingStat;
  try {
    existingStat = await fs.stat(destPath);
  } catch {
    return { action: 'copy', finalPath: destPath, renamed: false };
  }

  if (existingStat.isFile() && existingStat.size === srcSize) {
    try {
      const [srcHash, destHash] = await Promise.all([sha256File(srcPath), sha256File(destPath)]);
      if (srcHash === destHash) {
        return { action: 'skip_duplicate' };
      }
    } catch {
      // Fall through to rename if hash check fails
    }
  }

  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const base = path.basename(destPath, ext);
  for (let i = 1; i <= 500; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    try {
      const candStat = await fs.stat(candidate);
      if (candStat.isFile() && candStat.size === srcSize) {
        const [srcHash, candHash] = await Promise.all([sha256File(srcPath), sha256File(candidate)]);
        if (srcHash === candHash) {
          return { action: 'skip_duplicate' };
        }
      }
    } catch {
      return { action: 'copy', finalPath: candidate, renamed: true };
    }
  }

  throw new Error(`目标文件名冲突过多，无法导入：${path.basename(destPath)}`);
}

async function collectImportTasks(
  sourcePaths: string[],
  mountRoot: string,
  cipherRoot: string
): Promise<{ tasks: ImportFileTask[]; skippedIgnoredCount: number }> {
  const tasks: ImportFileTask[] = [];
  let skippedIgnoredCount = 0;

  const walkDir = async (dirPath: string, relPrefix: string) => {
    let entries;
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (shouldIgnoreEntry(entry.name)) {
        skippedIgnoredCount += 1;
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (isPathInsideOrEqual(fullPath, mountRoot) || isPathInsideOrEqual(fullPath, cipherRoot)) {
        skippedIgnoredCount += 1;
        continue;
      }
      const nextRel = relPrefix ? path.posix.join(relPrefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walkDir(fullPath, nextRel);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(fullPath);
          tasks.push({
            srcPath: fullPath,
            relDestPath: nextRel,
            fileSize: stat.size,
            atime: stat.atime,
            mtime: stat.mtime
          });
        } catch {
          // Skip unreadable file
        }
      }
    }
  };

  for (const rawSource of sourcePaths) {
    const resolvedSrc = path.resolve(rawSource);
    // Block importing from inside the vault mount/cipher or importing an ancestor of them
    if (
      isPathInsideOrEqual(resolvedSrc, mountRoot) ||
      isPathInsideOrEqual(resolvedSrc, cipherRoot) ||
      isPathInsideOrEqual(mountRoot, resolvedSrc) ||
      isPathInsideOrEqual(cipherRoot, resolvedSrc)
    ) {
      skippedIgnoredCount += 1;
      continue;
    }

    const baseName = path.basename(resolvedSrc);
    if (shouldIgnoreEntry(baseName)) {
      skippedIgnoredCount += 1;
      continue;
    }

    let stat;
    try {
      stat = await fs.stat(resolvedSrc);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      await walkDir(resolvedSrc, baseName);
    } else if (stat.isFile()) {
      tasks.push({
        srcPath: resolvedSrc,
        relDestPath: baseName,
        fileSize: stat.size,
        atime: stat.atime,
        mtime: stat.mtime
      });
    }
  }

  return { tasks, skippedIgnoredCount };
}

/**
 * Copies user-selected files and directories directly into the unlocked writable Cryptomator
 * mount directory without opening Finder, automatically filtering macOS junk (.DS_Store / ._*)
 * and preventing silent overwrites.
 */
export async function importFilesIntoVault(
  db: VaultDatabase,
  vaultId: string,
  sourcePaths: string[],
  targetSubDir?: string
): Promise<ImportMediaResult> {
  const vault = db.getVault(vaultId);
  if (!vault) {
    throw new Error('保险库不存在');
  }

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'unlocked') {
    throw new Error('保险库当前处于锁定状态，请先在 Cryptomator 中解锁（可写模式）后再导入');
  }
  if (status.isReadOnlyMount) {
    throw new Error(
      '保险库当前为「只读挂载」模式，无法写入文件。请在 Cryptomator 中锁定后取消勾选「只读模式」再重新解锁。'
    );
  }

  const mountRoot = path.resolve(vault.mountPointPath);
  const cipherRoot = path.resolve(vault.cipherRootPath);
  const cleanSubDir = sanitizeSubDir(targetSubDir);
  const targetRoot = cleanSubDir ? path.resolve(mountRoot, cleanSubDir) : mountRoot;

  if (!isPathInsideOrEqual(targetRoot, mountRoot)) {
    throw new Error('目标路径超出保险库挂载目录范围');
  }

  const { tasks, skippedIgnoredCount } = await collectImportTasks(
    sourcePaths,
    mountRoot,
    cipherRoot
  );

  if (tasks.length === 0) {
    return {
      importedCount: 0,
      renamedCount: 0,
      skippedDuplicateCount: 0,
      skippedIgnoredCount,
      failedCount: 0,
      totalBytes: 0,
      targetSubDir: cleanSubDir
    };
  }

  await fs.mkdir(targetRoot, { recursive: true });

  let importedCount = 0;
  let renamedCount = 0;
  let skippedDuplicateCount = 0;
  let failedCount = 0;
  let firstError: string | undefined;
  let totalBytes = 0;

  let cursor = 0;
  const concurrency = Math.min(4, Math.max(1, tasks.length));

  const worker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= tasks.length) break;

      const task = tasks[idx];
      const desiredDest = path.resolve(targetRoot, task.relDestPath);
      if (!isPathInsideOrEqual(desiredDest, targetRoot)) {
        failedCount += 1;
        continue;
      }

      try {
        await fs.mkdir(path.dirname(desiredDest), { recursive: true });
        const decision = await allocateUniqueDestPath(desiredDest, task.srcPath, task.fileSize);
        if (decision.action === 'skip_duplicate') {
          skippedDuplicateCount += 1;
          continue;
        }
        // Stream copy instead of fs.copyFile so macOS xattrs (e.g. quarantine / FinderInfo on
        // HEIC photos) are never copied onto FUSE-T/WebDAV mounts (prevents EPERM & ._* sidecars).
        await pipeline(createReadStream(task.srcPath), createWriteStream(decision.finalPath));
        await fs.utimes(decision.finalPath, task.atime, task.mtime).catch(() => {});
        importedCount += 1;
        if (decision.renamed) {
          renamedCount += 1;
        }
        totalBytes += task.fileSize;
      } catch (err) {
        failedCount += 1;
        const msg = err instanceof Error ? err.message : String(err);
        if (!firstError) firstError = msg;
        safeLog.warn('MediaImport', 'Failed to import file into vault', {
          vaultId,
          relDestPath: task.relDestPath,
          error: msg
        });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  safeLog.info('MediaImport', 'Completed vault media import', {
    vaultId,
    targetSubDir: cleanSubDir,
    importedCount,
    renamedCount,
    skippedDuplicateCount,
    skippedIgnoredCount,
    failedCount,
    totalBytes
  });

  return {
    importedCount,
    renamedCount,
    skippedDuplicateCount,
    skippedIgnoredCount,
    failedCount,
    firstError,
    totalBytes,
    targetSubDir: cleanSubDir
  };
}
