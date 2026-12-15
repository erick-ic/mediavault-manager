import path from 'node:path';

/**
 * Cryptomator Vault Format 8 minimum ciphertext size (68B AES-GCM header).
 * Any regular encrypted media file (*.c9r or contents.c9r) smaller than this is truncated/corrupted.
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
 * Small structural metadata files whose legitimate size can be smaller than 68 bytes
 * (for example, `dir.c9r` typically stores a 36-byte directory UUID, and `name.c9s` stores an encrypted long name).
 */
export const SMALL_STRUCTURAL_META_NAMES = new Set([
  'dir.c9r',
  'dirid.c9r',
  'name.c9s',
  'symlink.c9r'
]);

/**
 * Returns true if the relative path points to a critical Cryptomator vault/directory metadata file.
 * Losing or corrupting these files can prevent unlocking the vault or break entire directory subtrees.
 */
export function isCriticalCipherMeta(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (CRITICAL_META_NAMES.has(base)) return true;
  if (base.endsWith('.cryptomator')) return true;
  return false;
}
