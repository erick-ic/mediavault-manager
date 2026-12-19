import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Validates that a key string is strictly 64 hexadecimal characters (32 bytes).
 */
export function assertHexKey32(hex: string, label = 'key'): string {
  if (typeof hex !== 'string' || !HEX_64_RE.test(hex)) {
    throw new Error(`Invalid ${label}: expected 64-character hex string.`);
  }
  return hex;
}

/**
 * Normalizes a path for prefix comparisons on case-insensitive filesystems (macOS/Windows).
 */
export function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Best-effort realpath that resolves symlinks on existing paths or their nearest existing ancestor.
 */
export function resolveRealPathBestEffortSync(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Walk upward until an existing ancestor is found, then re-join trailing segments
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = fs.realpathSync(current);
        return path.join(realParent, ...trailing);
      } catch {
        // keep walking up
      }
    }
  }
}

/**
 * Async variant of resolveRealPathBestEffortSync.
 */
export async function resolveRealPathBestEffort(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fsPromises.realpath(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = await fsPromises.realpath(current);
        return path.join(realParent, ...trailing);
      } catch {
        // keep walking up
      }
    }
  }
}

/**
 * Returns true if `candidate` equals or lies inside `rootDir` (resolving symlinks best-effort).
 */
export function isPathInsideOrEqualRealSync(candidate: string, rootDir: string): boolean {
  if (!candidate || !rootDir) return false;
  const c = normalizePathForCompare(resolveRealPathBestEffortSync(candidate));
  const r = normalizePathForCompare(resolveRealPathBestEffortSync(rootDir));
  return c === r || c.startsWith(r + path.sep);
}

/**
 * Returns true if either path equals or lies inside the other (bidirectional overlap check).
 */
export function isPathOverlapRealSync(pathA: string, pathB: string): boolean {
  if (!pathA || !pathB) return false;
  return isPathInsideOrEqualRealSync(pathA, pathB) || isPathInsideOrEqualRealSync(pathB, pathA);
}

/**
 * Resolves `relPath` inside `rootDir`, ensuring:
 * 1. `relPath` has no null bytes or absolute escape,
 * 2. Both lexical and symlink-resolved (`realpath`) targets stay strictly within `rootDir`,
 * 3. Optional symlink rejection on the target itself (including dangling symlinks via `lstatSync`).
 * Returns the resolved path if valid, or `null` if rejected.
 */
export function resolveContainedRealPathSync(
  rootDir: string,
  relPath: string,
  options?: { requireExists?: boolean; rejectSymlink?: boolean }
): string | null {
  if (!rootDir || typeof relPath !== 'string' || !relPath || relPath.includes('\0')) {
    return null;
  }
  const normalizedRoot = path.resolve(rootDir);
  const candidate = path.resolve(normalizedRoot, relPath);
  const cmpRoot = normalizePathForCompare(normalizedRoot);
  const cmpCand = normalizePathForCompare(candidate);
  if (!cmpCand.startsWith(cmpRoot + path.sep)) {
    return null;
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(normalizedRoot);
  } catch {
    return null;
  }

  if (options?.rejectSymlink) {
    // Check lstat on target (catches dangling symlinks too)
    try {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink()) return null;
    } catch {
      // ENOENT is okay unless requireExists is true
    }
    // Check intermediate existing components for symlinks escaping realRoot
    const relFromRoot = path.relative(normalizedRoot, candidate);
    const parts = relFromRoot.split(path.sep);
    let cur = normalizedRoot;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = path.join(cur, parts[i]);
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) return null;
      } catch {
        break;
      }
    }
  }

  let realCandidate: string;
  if (options?.requireExists) {
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      return null;
    }
  } else {
    realCandidate = resolveRealPathBestEffortSync(candidate);
  }

  const cmpRealRoot = normalizePathForCompare(realRoot);
  const cmpRealCand = normalizePathForCompare(realCandidate);
  if (!cmpRealCand.startsWith(cmpRealRoot + path.sep)) {
    return null;
  }

  return options?.requireExists ? realCandidate : candidate;
}

/**
 * Atomically writes a file using a unique sibling temporary file + rename,
 * cleaning up the temporary file if any error occurs.
 */
export function writeFileAtomicSync(
  targetPath: string,
  data: Buffer | string,
  options?: { mode?: number }
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.mvtmp`;
  try {
    fs.writeFileSync(tmpPath, data, options?.mode !== undefined ? { mode: options.mode } : undefined);
    fs.renameSync(tmpPath, targetPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Async variant of writeFileAtomicSync.
 */
export async function writeFileAtomicAsync(
  targetPath: string,
  data: Buffer | string,
  options?: { mode?: number }
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fsPromises.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.mvtmp`;
  try {
    await fsPromises.writeFile(
      tmpPath,
      data,
      options?.mode !== undefined ? { mode: options.mode } : undefined
    );
    await fsPromises.rename(tmpPath, targetPath);
  } finally {
    try {
      await fsPromises.unlink(tmpPath);
    } catch {
      // ignore if already renamed or not created
    }
  }
}

/**
 * Copies a source file to `targetPath` atomically via a unique temp file + rename.
 * When `failIfExists` is true, refuses to overwrite an existing file.
 */
export async function copyFileAtomicAsync(
  srcPath: string,
  targetPath: string,
  options?: { failIfExists?: boolean }
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fsPromises.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.mvtmp`;
  try {
    await fsPromises.copyFile(srcPath, tmpPath);
    if (options?.failIfExists) {
      // link + unlink guarantees atomic no-overwrite semantics on POSIX filesystems
      try {
        await fsPromises.link(tmpPath, targetPath);
        await fsPromises.unlink(tmpPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          throw err;
        }
        // Fallback for filesystems that do not support hard links (e.g. exFAT / WebDAV)
        try {
          await fsPromises.lstat(targetPath);
          const existsErr = new Error('Destination already exists') as NodeJS.ErrnoException;
          existsErr.code = 'EEXIST';
          throw existsErr;
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw statErr;
          }
        }
      }
    }
    await fsPromises.rename(tmpPath, targetPath);
  } finally {
    try {
      await fsPromises.unlink(tmpPath);
    } catch {
      // ignore
    }
  }
}
