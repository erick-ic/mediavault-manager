import path from 'node:path';

/**
 * Cryptomator Vault Format 8 minimum ciphertext size (68B AES-GCM header).
 * Any regular encrypted file (*.c9r, contents.c9r, dirid.c9r, symlink.c9r) smaller than this is truncated/corrupted.
 */
export const CRYPTOMATOR_FORMAT8_MIN_FILE_BYTES = 68;

export const CRITICAL_META_NAMES = new Set([
  'vault.cryptomator',
  'masterkey.cryptomator',
  'dir.c9r',
  'dirid.c9r',
  'name.c9s',
  'symlink.c9r'
]);

/**
 * Small unencrypted structural metadata files whose legitimate size can be smaller than 68 bytes:
 * - `dir.c9r` stores a 36-byte plaintext directory UUID
 * - `name.c9s` stores the Base64URL-encoded encrypted long filename (can be shorter than 68 bytes)
 * Note: `dirid.c9r` and `symlink.c9r` are AES-GCM encrypted files (>= 68 bytes) and are NOT exempt.
 */
export const SMALL_STRUCTURAL_META_NAMES = new Set([
  'dir.c9r',
  'name.c9s'
]);

/**
 * Matches common cloud-sync conflict copy suffixes (Baidu Netdisk `_YYYYMMDD_HHMMSS`,
 * macOS/Finder/cloud `(1)`, ` 副本`, `conflict`, etc.).
 */
export const CONFLICT_COPY_NAME_RE =
  /(\s*\(\d+\)|\s+copy(\s+\d+)?|\s+副本(\s*\d+)?|_conflict|conflict|冲突|_\d{8}_\d{6})(?=\.[^.]+$|$)/i;

/**
 * Returns true if the filename looks like a Cryptomator masterkey automatic backup
 * (e.g. `masterkey.cryptomator.A1B2C3D4.bkup`) without conflict suffixes.
 */
export function isCryptomatorMasterkeyBackup(baseName: string): boolean {
  return /^(masterkey|vault)\.cryptomator\.[0-9A-Fa-f]{4,16}\.bkup$/.test(baseName);
}

/**
 * Returns true if the relative path points to a critical Cryptomator vault/directory metadata file.
 * Excludes cloud conflict copies (e.g. `masterkey (1).cryptomator`) so conflict duplicates
 * are never mistakenly treated as authoritative vault metadata or exported into skeleton backups.
 */
export function isCriticalCipherMeta(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (CRITICAL_META_NAMES.has(base)) return true;
  if (isCryptomatorMasterkeyBackup(base)) return true;
  if (base.endsWith('.cryptomator') && !CONFLICT_COPY_NAME_RE.test(base)) return true;
  return false;
}
