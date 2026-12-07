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

  return {
    ...vault,
    lockState,
    cipherRootExists,
    hasVaultConfigFile
  };
}

export function detectMountLockState(mountPointPath: string): VaultLockState {
  if (!mountPointPath || !mountPointPath.trim()) {
    return 'path_missing';
  }
  const normalized = path.resolve(mountPointPath);

  // On macOS /Volumes/<name>, check parent /Volumes directory first without opening
  // a handle on the virtual mount itself (prevents blocking Cryptomator lock/unmount).
  if (normalized.startsWith('/Volumes/')) {
    const rest = normalized.slice('/Volumes/'.length);
    const volName = rest.split(path.sep)[0];
    try {
      const mountedNames = fs.readdirSync('/Volumes');
      if (!mountedNames.includes(volName)) {
        return 'locked';
      }
      // Exact /Volumes/<volName> match: mount entry exists in /Volumes, no need to stat the mount itself
      if (rest === volName) {
        return 'unlocked';
      }
    } catch {
      return 'locked';
    }
  }

  const stat = safeStatSync(normalized);
  if (!stat || !stat.isDirectory()) {
    return 'locked';
  }
  return 'unlocked';
}
