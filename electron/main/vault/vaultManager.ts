import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { VaultLockState, VaultRecord, VaultWithStatus } from '../../../shared/types';
import { safeStatSync } from '../security/crypto';
import { normalizePathForCompare, resolveRealPathBestEffortSync } from '../security/pathGuard';

interface MountEntry {
  source: string;
  mountPoint: string;
  mountPointCmp: string;
  fsType: string;
  flags: Set<string>;
}

const PHYSICAL_FS_TYPES = new Set([
  'apfs',
  'hfs',
  'exfat',
  'msdos',
  'ntfs',
  'udf',
  'cd9660',
  'devfs',
  'autofs'
]);

const VIRTUAL_VAULT_FS_TYPES = new Set([
  'nfs',
  'webdav',
  'smbfs',
  'macfuse',
  'osxfuse',
  'fuse',
  'fusefs',
  'fuse-t',
  'afpfs'
]);

const MOUNT_LINE_RE = /^(.+?)\s+on\s+(.+?)\s+\(([^)]+)\)$/;

let mountTableCache: { entries: MountEntry[]; fetchedAt: number } | null = null;
const MOUNT_CACHE_TTL_MS = 1000;

const statusCache = new Map<string, { status: VaultWithStatus; fetchedAt: number }>();
const STATUS_CACHE_TTL_MS = 800;

export function invalidateVaultStatusCache(vaultId?: string): void {
  mountTableCache = null;
  if (vaultId) {
    statusCache.delete(vaultId);
  } else {
    statusCache.clear();
  }
}

function parseMountOutput(stdout: string): MountEntry[] {
  const entries: MountEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = MOUNT_LINE_RE.exec(line);
    if (!m) continue;
    const source = m[1].trim();
    const mountPoint = path.resolve(m[2].trim());
    const parts = m[3]
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const fsType = parts[0] ?? '';
    const flags = new Set(parts.slice(1));
    entries.push({
      source,
      mountPoint,
      mountPointCmp: normalizePathForCompare(mountPoint),
      fsType,
      flags
    });
  }
  // Sort longest mountPoint first for longest-prefix matching
  entries.sort((a, b) => b.mountPointCmp.length - a.mountPointCmp.length);
  return entries;
}

function getMountTableSync(): MountEntry[] | null {
  if (process.platform !== 'darwin') return null;
  const now = Date.now();
  if (mountTableCache && now - mountTableCache.fetchedAt < MOUNT_CACHE_TTL_MS) {
    return mountTableCache.entries;
  }
  try {
    const out = execFileSync('/sbin/mount', [], { encoding: 'utf8', timeout: 2500 });
    const entries = parseMountOutput(out);
    mountTableCache = { entries, fetchedAt: now };
    return entries;
  } catch {
    return mountTableCache?.entries ?? null;
  }
}

async function getMountTableAsync(): Promise<MountEntry[] | null> {
  if (process.platform !== 'darwin') return null;
  const now = Date.now();
  if (mountTableCache && now - mountTableCache.fetchedAt < MOUNT_CACHE_TTL_MS) {
    return mountTableCache.entries;
  }
  return new Promise((resolve) => {
    execFile('/sbin/mount', [], { encoding: 'utf8', timeout: 3000 }, (err, stdout) => {
      if (err || typeof stdout !== 'string') {
        resolve(mountTableCache?.entries ?? null);
        return;
      }
      const entries = parseMountOutput(stdout);
      mountTableCache = { entries, fetchedAt: Date.now() };
      resolve(entries);
    });
  });
}

function isVirtualVaultMount(entry: MountEntry): boolean {
  if (VIRTUAL_VAULT_FS_TYPES.has(entry.fsType)) return true;
  if (entry.fsType.includes('fuse')) return true;
  const lowerSrc = entry.source.toLowerCase();
  if (lowerSrc.includes('cryptomator') || lowerSrc.includes('fuse-t') || lowerSrc.includes('webdav')) {
    return true;
  }
  return false;
}

function matchMountEntry(targetPath: string, entries: MountEntry[]): MountEntry | null {
  const realTarget = resolveRealPathBestEffortSync(targetPath);
  const cmpTarget = normalizePathForCompare(realTarget);
  for (const entry of entries) {
    if (
      cmpTarget === entry.mountPointCmp ||
      (entry.mountPointCmp !== '/' && cmpTarget.startsWith(entry.mountPointCmp + path.sep))
    ) {
      return entry;
    }
  }
  return null;
}

function isSymlinkSync(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function isActiveMountPointSync(dirPath: string): boolean {
  if (isSymlinkSync(dirPath)) return false;
  const stat = safeStatSync(dirPath);
  if (!stat || !stat.isDirectory()) return false;
  const parentDir = path.dirname(dirPath);
  if (parentDir === dirPath) return false;
  const parentStat = safeStatSync(parentDir);
  if (!parentStat) return false;
  return stat.dev !== parentStat.dev;
}

function evaluateLockStateFromMountTable(
  mountPointPath: string,
  entries: MountEntry[] | null
): { lockState: VaultLockState; matchedMount: MountEntry | null } {
  if (!mountPointPath || !mountPointPath.trim()) {
    return { lockState: 'path_missing', matchedMount: null };
  }
  const normalized = path.resolve(mountPointPath);
  if (isSymlinkSync(normalized)) {
    return { lockState: 'locked', matchedMount: null };
  }

  if (entries && entries.length > 0) {
    const matched = matchMountEntry(normalized, entries);
    if (matched) {
      // Root or system volumes are never an unlocked vault mount
      if (
        matched.mountPoint === '/' ||
        matched.mountPoint.startsWith('/System/Volumes/') ||
        matched.fsType === 'devfs' ||
        matched.fsType === 'autofs'
      ) {
        return { lockState: 'locked', matchedMount: null };
      }

      if (isVirtualVaultMount(matched)) {
        const stat = safeStatSync(normalized);
        if (stat && stat.isDirectory()) {
          return { lockState: 'unlocked', matchedMount: matched };
        }
        return { lockState: 'locked', matchedMount: null };
      }

      // Physical/external drive (APFS/exFAT/HFS): never treat a subfolder on an external disk
      // as an unlocked Cryptomator vault!
      if (PHYSICAL_FS_TYPES.has(matched.fsType)) {
        return { lockState: 'locked', matchedMount: null };
      }
    }
  }

  // Fallback for non-macOS or if /sbin/mount was unavailable
  if (normalized.startsWith('/Volumes/')) {
    const rest = normalized.slice('/Volumes/'.length);
    const volName = rest.split(path.sep)[0];
    try {
      const mountedNames = fs.readdirSync('/Volumes');
      if (!mountedNames.includes(volName)) {
        return { lockState: 'locked', matchedMount: null };
      }
      const volRoot = path.join('/Volumes', volName);
      if (!isActiveMountPointSync(volRoot)) {
        return { lockState: 'locked', matchedMount: null };
      }
      if (rest === volName) {
        return { lockState: 'unlocked', matchedMount: null };
      }
      return { lockState: 'locked', matchedMount: null };
    } catch {
      return { lockState: 'locked', matchedMount: null };
    }
  }

  if (isActiveMountPointSync(normalized)) {
    return { lockState: 'unlocked', matchedMount: null };
  }

  return { lockState: 'locked', matchedMount: null };
}

/**
 * Inspects a Cryptomator vault's cipher directory and unlocked mount point
 * without ever modifying vault files or touching master keys.
 */
export function inspectVaultStatus(vault: VaultRecord): VaultWithStatus {
  const cipherStat = safeStatSync(vault.cipherRootPath);
  const cipherRootExists = Boolean(cipherStat && cipherStat.isDirectory());

  const hasVaultConfigFile =
    cipherRootExists &&
    (fs.existsSync(path.join(vault.cipherRootPath, 'vault.cryptomator')) ||
      fs.existsSync(path.join(vault.cipherRootPath, 'masterkey.cryptomator')));

  const entries = getMountTableSync();
  const { lockState, matchedMount } = evaluateLockStateFromMountTable(vault.mountPointPath, entries);
  const isReadOnlyMount =
    lockState === 'unlocked'
      ? Boolean(matchedMount?.flags.has('read-only')) || detectMountReadOnly(vault.mountPointPath)
      : false;

  const status: VaultWithStatus = {
    ...vault,
    lockState,
    isReadOnlyMount,
    cipherRootExists,
    hasVaultConfigFile
  };
  statusCache.set(vault.id, { status, fetchedAt: Date.now() });
  return status;
}

/**
 * Non-blocking async variant of inspectVaultStatus for periodic polling and hot protocol handlers.
 * Uses a short-TTL cache (800ms) when `useCache` is true to prevent saturating FUSE/WebDAV mounts.
 */
export async function inspectVaultStatusAsync(
  vault: VaultRecord,
  options?: { useCache?: boolean }
): Promise<VaultWithStatus> {
  if (options?.useCache) {
    const cached = statusCache.get(vault.id);
    if (cached && Date.now() - cached.fetchedAt < STATUS_CACHE_TTL_MS) {
      return cached.status;
    }
  }

  let cipherRootExists = false;
  let hasVaultConfigFile = false;
  try {
    const cipherStat = await fsPromises.stat(vault.cipherRootPath);
    cipherRootExists = cipherStat.isDirectory();
  } catch {
    cipherRootExists = false;
  }

  if (cipherRootExists) {
    const [hasVault, hasMaster] = await Promise.all([
      fsPromises
        .access(path.join(vault.cipherRootPath, 'vault.cryptomator'))
        .then(() => true)
        .catch(() => false),
      fsPromises
        .access(path.join(vault.cipherRootPath, 'masterkey.cryptomator'))
        .then(() => true)
        .catch(() => false)
    ]);
    hasVaultConfigFile = hasVault || hasMaster;
  }

  const entries = await getMountTableAsync();
  const { lockState, matchedMount } = evaluateLockStateFromMountTable(vault.mountPointPath, entries);
  let isReadOnlyMount = false;
  if (lockState === 'unlocked') {
    if (matchedMount?.flags.has('read-only')) {
      isReadOnlyMount = true;
    } else {
      isReadOnlyMount = await detectMountReadOnlyAsync(vault.mountPointPath);
    }
  }

  const status: VaultWithStatus = {
    ...vault,
    lockState,
    isReadOnlyMount,
    cipherRootExists,
    hasVaultConfigFile
  };
  statusCache.set(vault.id, { status, fetchedAt: Date.now() });
  return status;
}

export function detectMountLockState(mountPointPath: string): VaultLockState {
  const entries = getMountTableSync();
  return evaluateLockStateFromMountTable(mountPointPath, entries).lockState;
}

/**
 * Detects whether an unlocked mount point is mounted read-only (e.g. Cryptomator FUSE-T
 * Read-Only mode) using mount flags + zero-write VFS permission check.
 */
export function detectMountReadOnly(mountPointPath: string): boolean {
  if (!mountPointPath || !mountPointPath.trim()) {
    return false;
  }
  const normalized = path.resolve(mountPointPath);
  const entries = getMountTableSync();
  const matched = entries ? matchMountEntry(normalized, entries) : null;
  if (matched?.flags.has('read-only')) {
    return true;
  }
  try {
    fs.accessSync(normalized, fs.constants.W_OK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
      return true;
    }
  }
  const stat = safeStatSync(normalized);
  if (stat && (stat.mode & 0o222) === 0) {
    return true;
  }
  return false;
}

async function detectMountReadOnlyAsync(mountPointPath: string): Promise<boolean> {
  if (!mountPointPath || !mountPointPath.trim()) {
    return false;
  }
  const normalized = path.resolve(mountPointPath);
  try {
    await fsPromises.access(normalized, fs.constants.W_OK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
      return true;
    }
  }
  try {
    const stat = await fsPromises.stat(normalized);
    if ((stat.mode & 0o222) === 0) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}
