import fs from 'node:fs';
import path from 'node:path';
import type { VaultLockState, VaultRecord, VaultWithStatus } from '../../../shared/types';
import { safeStatSync } from '../security/crypto';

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

  const lockState = detectMountLockState(vault.mountPointPath);
  const isReadOnlyMount =
    lockState === 'unlocked' ? detectMountReadOnly(vault.mountPointPath) : false;

  return {
    ...vault,
    lockState,
    isReadOnlyMount,
    cipherRootExists,
    hasVaultConfigFile
  };
}

function isActiveMountPoint(dirPath: string): boolean {
  const stat = safeStatSync(dirPath);
  if (!stat || !stat.isDirectory()) {
    return false;
  }
  const parentDir = path.dirname(dirPath);
  if (parentDir === dirPath) {
    return false;
  }
  const parentStat = safeStatSync(parentDir);
  if (!parentStat) {
    return false;
  }
  // An active virtual filesystem mount (FUSE-T / macFUSE / WebDAV) always has a different
  // device ID (st_dev) from its parent directory. An unmounted leftover empty directory
  // (common with FUSE-T and custom mount points) shares the parent's st_dev.
  return stat.dev !== parentStat.dev;
}

export function detectMountLockState(mountPointPath: string): VaultLockState {
  if (!mountPointPath || !mountPointPath.trim()) {
    return 'path_missing';
  }
  const normalized = path.resolve(mountPointPath);

  // On macOS /Volumes/<name>, check parent /Volumes directory first without touching
  // an unmounted path.
  if (normalized.startsWith('/Volumes/')) {
    const rest = normalized.slice('/Volumes/'.length);
    const volName = rest.split(path.sep)[0];
    try {
      const mountedNames = fs.readdirSync('/Volumes');
      if (!mountedNames.includes(volName)) {
        return 'locked';
      }
      const volRoot = path.join('/Volumes', volName);
      if (!isActiveMountPoint(volRoot)) {
        return 'locked';
      }
      if (rest === volName) {
        return 'unlocked';
      }
      const subStat = safeStatSync(normalized);
      return subStat && subStat.isDirectory() ? 'unlocked' : 'locked';
    } catch {
      return 'locked';
    }
  }

  // Direct mount point check (covers FUSE-T ~/Library/Application Support/Cryptomator/mnt/<name>,
  // macFUSE, and custom user-selected mount directories).
  if (isActiveMountPoint(normalized)) {
    return 'unlocked';
  }

  // Handle optional subfolder inside Cryptomator's FUSE-T mount root: .../Cryptomator/mnt/<vault>/<sub...>
  const cryptomatorMntMarker = `${path.sep}Cryptomator${path.sep}mnt${path.sep}`;
  const markerIdx = normalized.indexOf(cryptomatorMntMarker);
  if (markerIdx >= 0) {
    const afterMarker = normalized.slice(markerIdx + cryptomatorMntMarker.length);
    const vaultMountName = afterMarker.split(path.sep)[0];
    if (vaultMountName && afterMarker !== vaultMountName) {
      const vaultMountRoot = normalized.slice(0, markerIdx + cryptomatorMntMarker.length) + vaultMountName;
      if (isActiveMountPoint(vaultMountRoot)) {
        const subStat = safeStatSync(normalized);
        if (subStat && subStat.isDirectory()) {
          return 'unlocked';
        }
      }
    }
  }

  return 'locked';
}

/**
 * Detects whether an unlocked mount point is mounted read-only (e.g. Cryptomator FUSE-T
 * Read-Only mode) using a zero-write VFS permission check.
 */
export function detectMountReadOnly(mountPointPath: string): boolean {
  if (!mountPointPath || !mountPointPath.trim()) {
    return false;
  }
  const normalized = path.resolve(mountPointPath);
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
