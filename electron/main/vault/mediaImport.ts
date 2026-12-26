import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type {
  ImportMediaResult,
  MoveMediaResult,
  VaultImportDirInfo
} from '../../../shared/types';
import { sha256File } from '../security/crypto';
import { safeLog } from '../security/logger';
import {
  isPathInsideOrEqualRealSync,
  isPathOverlapRealSync,
  normalizePathForCompare,
  resolveContainedRealPathSync
} from '../security/pathGuard';
import type { VaultDatabase } from '../storage/database';
import { runWithConcurrency } from '../scanner/concurrency';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { inspectVaultStatus } from './vaultManager';

interface ImportFileTask {
  srcPath: string;
  relDestPath: string;
  fileSize: number;
  atime: Date;
  mtime: Date;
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

/**
 * Reserves a unique destination path safely across concurrent import workers:
 * - Caches `srcPath` SHA-256 at most once across collision retries
 * - Distinguishes `ENOENT` from `sha256File` errors (never silently overwrites existing files!)
 * - Uses `reservedPaths` to prevent concurrent workers from claiming the same target path
 */
async function allocateUniqueDestPath(
  destPath: string,
  srcPath: string,
  srcSize: number,
  reservedPaths: Set<string>
): Promise<{ action: 'copy'; finalPath: string; renamed: boolean } | { action: 'skip_duplicate' }> {
  let cachedSrcHash: string | null = null;
  const getSrcHash = async (): Promise<string> => {
    if (!cachedSrcHash) {
      cachedSrcHash = await sha256File(srcPath);
    }
    return cachedSrcHash;
  };

  const tryClaimCandidate = async (
    candidate: string,
    renamed: boolean
  ): Promise<
    { status: 'claimed'; finalPath: string; renamed: boolean } | { status: 'duplicate' } | { status: 'occupied' }
  > => {
    const cmpKey = normalizePathForCompare(candidate);
    if (reservedPaths.has(cmpKey)) {
      return { status: 'occupied' };
    }

    let existingStat;
    try {
      existingStat = await fs.stat(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        reservedPaths.add(cmpKey);
        return { status: 'claimed', finalPath: candidate, renamed };
      }
      throw err;
    }

    if (existingStat.isFile() && existingStat.size === srcSize) {
      try {
        const [srcHash, destHash] = await Promise.all([getSrcHash(), sha256File(candidate)]);
        if (srcHash === destHash) {
          return { status: 'duplicate' };
        }
      } catch {
        // Unable to verify equality; treat as occupied and move to next suffix
      }
    }
    return { status: 'occupied' };
  };

  const initial = await tryClaimCandidate(destPath, false);
  if (initial.status === 'claimed') {
    return { action: 'copy', finalPath: initial.finalPath, renamed: false };
  }
  if (initial.status === 'duplicate') {
    return { action: 'skip_duplicate' };
  }

  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const base = path.basename(destPath, ext);
  for (let i = 1; i <= 500; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    const attempt = await tryClaimCandidate(candidate, true);
    if (attempt.status === 'claimed') {
      return { action: 'copy', finalPath: attempt.finalPath, renamed: true };
    }
    if (attempt.status === 'duplicate') {
      return { action: 'skip_duplicate' };
    }
  }

  throw new Error('目标文件名冲突过多，无法导入');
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
      if (entry.isSymbolicLink()) {
        skippedIgnoredCount += 1;
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      if (isPathOverlapRealSync(fullPath, mountRoot) || isPathOverlapRealSync(fullPath, cipherRoot)) {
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
    // Block importing from inside the vault mount/cipher or importing an ancestor of them (realpath + case-insensitive)
    if (
      isPathOverlapRealSync(resolvedSrc, mountRoot) ||
      isPathOverlapRealSync(resolvedSrc, cipherRoot)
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
 * Verifies the Cryptomator virtual mount is still actively mounted on the same device ID
 * before writing any plaintext bytes, preventing unencrypted writes to local APFS if the vault locks mid-import.
 */
async function assertMountStillMounted(mountRoot: string, expectedDev: number): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(mountRoot);
  } catch {
    throw new Error('保险库挂载点已断开，已立即中止导入以防明文落盘');
  }
  if (!stat.isDirectory() || stat.dev !== expectedDev) {
    throw new Error('保险库在导入中途已锁定或卸载，已立即中止以防明文写入本地磁盘');
  }
}

/**
 * Creates subdirectories strictly inside an already-mounted `mountRoot` without ever
 * recreating `mountRoot` itself on the underlying local disk.
 */
async function ensureSubdirInsideMount(
  mountRoot: string,
  targetDir: string,
  expectedDev: number
): Promise<void> {
  await assertMountStillMounted(mountRoot, expectedDev);
  const rel = path.relative(mountRoot, targetDir);
  if (!rel || rel === '.') return;
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('目标路径超出保险库挂载目录范围');
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = mountRoot;
  for (const part of parts) {
    await assertMountStillMounted(mountRoot, expectedDev);
    cur = path.join(cur, part);
    try {
      await fs.mkdir(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }
    }
  }
}

const NESTED_VAULT_MARKERS = ['vault.cryptomator', 'masterkey.cryptomator'];

async function isCryptomatorVaultDir(dirPath: string): Promise<boolean> {
  for (const marker of NESTED_VAULT_MARKERS) {
    try {
      const st = await fs.lstat(path.join(dirPath, marker));
      if (st.isFile()) return true;
    } catch {
      // not present
    }
  }
  return false;
}

/**
 * Checks whether `targetRoot` or any ancestor between `mountRoot` and `targetRoot`
 * is a nested Cryptomator vault directory (`vault.cryptomator` / `masterkey.cryptomator`).
 */
async function assertNotInsideNestedVault(mountRoot: string, targetRoot: string): Promise<void> {
  const rel = path.relative(mountRoot, targetRoot);
  if (!rel || rel === '.') return;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = mountRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (await isCryptomatorVaultDir(cur)) {
      const relNested = path.relative(mountRoot, cur).split(path.sep).join('/');
      throw new Error(
        `安全拦截：目标目录位于嵌套子保险库「/${relNested}」内（检测到 vault.cryptomator / masterkey.cryptomator），禁止直接写入明文。请将该子保险库单独添加到左侧列表，解锁后切换到子保险库再导入。`
      );
    }
  }
}

/**
 * Lists existing subdirectories inside an unlocked vault's mount point for target-folder selection,
 * flagging nested Cryptomator vault directories and never descending into their ciphertext internals.
 */
export async function listVaultImportDirectories(
  db: VaultDatabase,
  vaultId: string
): Promise<VaultImportDirInfo[]> {
  const vault = db.getVault(vaultId);
  if (!vault) throw new Error('保险库不存在');

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'unlocked') {
    return [];
  }

  const mountRoot = path.resolve(vault.mountPointPath);
  const dirs: VaultImportDirInfo[] = [];
  const MAX_DIRS = 500;
  const MAX_DEPTH = 6;

  const walk = async (currentDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DEPTH || dirs.length >= MAX_DIRS) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (dirs.length >= MAX_DIRS) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (shouldIgnoreEntry(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const isNestedVault = await isCryptomatorVaultDir(fullPath);
      dirs.push({ relPath: nextRel, isNestedVault });

      // Never descend into nested Cryptomator vault internals (`d/XX/...`)
      if (!isNestedVault) {
        await walk(fullPath, nextRel, depth + 1);
      }
    }
  };

  await walk(mountRoot, '', 1);
  dirs.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN'));
  return dirs;
}

/**
 * Copies user-selected files and directories directly into the unlocked writable Cryptomator
 * mount directory without opening Finder, automatically filtering macOS junk (.DS_Store / ._*)
 * and preventing silent overwrites or mid-import unmount plaintext leaks.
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
  const initialMountStat = await fs.stat(mountRoot);
  if (!initialMountStat.isDirectory()) {
    throw new Error('保险库挂载点不可用');
  }
  const expectedMountDev = initialMountStat.dev;

  const cleanSubDir = sanitizeSubDir(targetSubDir);
  const targetRoot = cleanSubDir ? path.resolve(mountRoot, cleanSubDir) : mountRoot;

  if (!isPathInsideOrEqualRealSync(targetRoot, mountRoot)) {
    throw new Error('目标路径超出保险库挂载目录范围');
  }

  await assertNotInsideNestedVault(mountRoot, targetRoot);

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

  await ensureSubdirInsideMount(mountRoot, targetRoot, expectedMountDev);

  let importedCount = 0;
  let renamedCount = 0;
  let skippedDuplicateCount = 0;
  let failedCount = 0;
  let firstError: string | undefined;
  let totalBytes = 0;

  const reservedPaths = new Set<string>();
  const abortController = new AbortController();
  const concurrency = Math.min(4, Math.max(1, tasks.length));

  await runWithConcurrency(
    tasks,
    concurrency,
    async (task) => {
      const desiredDest = path.resolve(targetRoot, task.relDestPath);
      if (!isPathInsideOrEqualRealSync(desiredDest, targetRoot)) {
        failedCount += 1;
        return;
      }

      let claimedPath: string | null = null;
      try {
        await assertMountStillMounted(mountRoot, expectedMountDev);
        await ensureSubdirInsideMount(mountRoot, path.dirname(desiredDest), expectedMountDev);
        const decision = await allocateUniqueDestPath(
          desiredDest,
          task.srcPath,
          task.fileSize,
          reservedPaths
        );
        if (decision.action === 'skip_duplicate') {
          skippedDuplicateCount += 1;
          return;
        }
        claimedPath = decision.finalPath;
        await assertMountStillMounted(mountRoot, expectedMountDev);

        // Stream copy with exclusive create ('wx') so we never overwrite an existing file
        // and never copy macOS xattrs (prevents EPERM & ._* sidecars on FUSE-T/WebDAV).
        await pipeline(
          createReadStream(task.srcPath),
          createWriteStream(decision.finalPath, { flags: 'wx' })
        );
        await fs.utimes(decision.finalPath, task.atime, task.mtime).catch(() => {});
        importedCount += 1;
        if (decision.renamed) {
          renamedCount += 1;
        }
        totalBytes += task.fileSize;
      } catch (err) {
        failedCount += 1;
        if (claimedPath) {
          // Clean up any partial file left by an aborted/failed stream
          await fs.unlink(claimedPath).catch(() => {});
        }
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : undefined;
        const msg = err instanceof Error ? err.message : '导入失败';
        if (!firstError) firstError = msg;
        if (msg.includes('锁定或卸载') || msg.includes('挂载点已断开')) {
          abortController.abort();
        }
        // Privacy-safe logging: never log plaintext file paths or raw OS error strings containing paths
        safeLog.warn('MediaImport', 'Failed to import file into vault', {
          vaultId,
          errorCode: code ?? 'UNKNOWN'
        });
      } finally {
        if (claimedPath) {
          reservedPaths.delete(normalizePathForCompare(claimedPath));
        }
      }
    },
    abortController.signal
  );

  safeLog.info('MediaImport', 'Completed vault media import', {
    vaultId,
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

async function allocateUniqueMoveDestPath(
  desiredDest: string,
  reservedPaths: Set<string>
): Promise<{ finalPath: string; renamed: boolean }> {
  const tryClaim = async (candidate: string): Promise<boolean> => {
    const cmpKey = normalizePathForCompare(candidate);
    if (reservedPaths.has(cmpKey)) return false;
    try {
      await fs.lstat(candidate);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        reservedPaths.add(cmpKey);
        return true;
      }
      throw err;
    }
  };

  if (await tryClaim(desiredDest)) {
    return { finalPath: desiredDest, renamed: false };
  }

  const dir = path.dirname(desiredDest);
  const ext = path.extname(desiredDest);
  const base = path.basename(desiredDest, ext);
  for (let i = 1; i <= 500; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (await tryClaim(candidate)) {
      return { finalPath: candidate, renamed: true };
    }
  }
  throw new Error('目标目录存在过多同名文件，无法移动');
}

/**
 * Moves selected local active media files to another folder within the same unlocked writable
 * Cryptomator mount, preserving media IDs, tags, favorites, custom covers, and source URLs.
 */
export async function moveMediaFilesInVault(
  db: VaultDatabase,
  vaultId: string,
  mediaIds: string[],
  targetSubDir?: string
): Promise<MoveMediaResult> {
  const vault = db.getVault(vaultId);
  if (!vault) {
    throw new Error('保险库不存在');
  }

  const status = inspectVaultStatus(vault);
  if (status.lockState !== 'unlocked') {
    throw new Error('保险库当前处于锁定状态，请先在 Cryptomator 中解锁（可写模式）后再移动文件');
  }
  if (status.isReadOnlyMount) {
    throw new Error(
      '保险库当前为「只读挂载」模式，无法移动文件。请在 Cryptomator 中锁定后取消勾选「只读模式」再重新解锁。'
    );
  }

  const mountRoot = path.resolve(vault.mountPointPath);
  const initialMountStat = await fs.stat(mountRoot);
  if (!initialMountStat.isDirectory()) {
    throw new Error('保险库挂载点不可用');
  }
  const expectedMountDev = initialMountStat.dev;

  const cleanSubDir = sanitizeSubDir(targetSubDir);
  const targetRoot = cleanSubDir ? path.resolve(mountRoot, cleanSubDir) : mountRoot;

  if (!isPathInsideOrEqualRealSync(targetRoot, mountRoot)) {
    throw new Error('目标路径超出保险库挂载目录范围');
  }

  await assertNotInsideNestedVault(mountRoot, targetRoot);

  const uniqueIds = Array.from(new Set(mediaIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return {
      movedCount: 0,
      renamedCount: 0,
      skippedSameDirCount: 0,
      skippedIneligibleCount: 0,
      failedCount: 0,
      targetSubDir: cleanSubDir,
      movedIds: []
    };
  }

  await ensureSubdirInsideMount(mountRoot, targetRoot, expectedMountDev);

  let movedCount = 0;
  let renamedCount = 0;
  let skippedSameDirCount = 0;
  let skippedIneligibleCount = 0;
  let failedCount = 0;
  let firstError: string | undefined;
  const movedIds: string[] = [];
  const reservedPaths = new Set<string>();

  for (const mediaId of uniqueIds) {
    const item = db.getMediaItemById(mediaId);
    if (
      !item ||
      item.vaultId !== vaultId ||
      item.lifecycleState !== 'active' ||
      item.storageTier !== 'local'
    ) {
      skippedIneligibleCount += 1;
      continue;
    }

    const srcDirRaw = path.posix.dirname(item.relativePath);
    const srcSubDir = srcDirRaw === '.' ? '' : srcDirRaw;
    if (srcSubDir === cleanSubDir) {
      skippedSameDirCount += 1;
      continue;
    }

    const srcFullPath = resolveContainedRealPathSync(mountRoot, item.relativePath, {
      requireExists: true,
      rejectSymlink: true
    });
    if (!srcFullPath) {
      failedCount += 1;
      if (!firstError) firstError = '源文件不存在或已被移动';
      continue;
    }

    let claimedPath: string | null = null;
    try {
      await assertMountStillMounted(mountRoot, expectedMountDev);
      const desiredDest = path.resolve(targetRoot, item.fileName);
      if (!isPathInsideOrEqualRealSync(desiredDest, targetRoot)) {
        failedCount += 1;
        continue;
      }

      const { finalPath, renamed } = await allocateUniqueMoveDestPath(desiredDest, reservedPaths);
      claimedPath = finalPath;

      await assertMountStillMounted(mountRoot, expectedMountDev);
      await fs.rename(srcFullPath, finalPath);

      const newStat = await fs.stat(finalPath);
      const newRelPath = path.relative(mountRoot, finalPath).split(path.sep).join('/');
      const newFileName = path.basename(finalPath);

      db.relocateMedia({
        vaultId,
        mediaId: item.id,
        oldRelativePath: item.relativePath,
        newRelativePath: newRelPath,
        newFileName,
        mtimeMs: Math.floor(newStat.mtimeMs),
        modifiedAt: newStat.mtime.toISOString(),
        eventType: 'moved'
      });

      movedCount += 1;
      if (renamed) renamedCount += 1;
      movedIds.push(item.id);
    } catch (err) {
      failedCount += 1;
      const msg = err instanceof Error ? err.message : '移动文件失败';
      if (!firstError) firstError = msg;
      safeLog.warn('MediaMove', 'Failed to move media file inside vault', {
        vaultId,
        reason: err instanceof Error ? err.name : 'unknown'
      });
      if (msg.includes('锁定或卸载') || msg.includes('挂载点已断开')) {
        break;
      }
    } finally {
      if (claimedPath) {
        reservedPaths.delete(normalizePathForCompare(claimedPath));
      }
    }
  }

  safeLog.info('MediaMove', 'Completed vault media move', {
    vaultId,
    movedCount,
    renamedCount,
    skippedSameDirCount,
    skippedIneligibleCount,
    failedCount
  });

  return {
    movedCount,
    renamedCount,
    skippedSameDirCount,
    skippedIneligibleCount,
    failedCount,
    firstError,
    targetSubDir: cleanSubDir,
    movedIds
  };
}
