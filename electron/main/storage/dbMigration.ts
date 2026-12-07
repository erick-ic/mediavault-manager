import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decryptBuffer, encryptBuffer } from '../security/crypto';
import { safeLog } from '../security/logger';
import { VaultDatabase } from './database';

const BACKUP_MAGIC = Buffer.from('MVBK01', 'ascii'); // 6 bytes
const SALT_LENGTH = 16;

function deriveBackupKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
}

/**
 * Exports a portable, passphrase-encrypted management database backup (`.mvbackup`)
 * for migrating tags, favorites, and cipher change batches to a new Mac.
 */
export function exportPortableEncryptedBackup(
  db: VaultDatabase,
  currentDbKeyHex: string,
  destFilePath: string,
  passphrase: string
): void {
  if (!passphrase || passphrase.length < 6) {
    throw new Error('备份口令长度不能少于 6 位');
  }

  const tempPlain = path.join(os.tmpdir(), `mv-export-${crypto.randomUUID()}.sqlite`);
  try {
    db.exportUnencryptedTempCopy(tempPlain, currentDbKeyHex);
    const plainBytes = fs.readFileSync(tempPlain);
    const salt = crypto.randomBytes(SALT_LENGTH);
    const key = deriveBackupKey(passphrase, salt);
    const encryptedPayload = encryptBuffer(plainBytes, key);
    const finalBytes = Buffer.concat([BACKUP_MAGIC, salt, encryptedPayload]);

    fs.mkdirSync(path.dirname(destFilePath), { recursive: true });
    fs.writeFileSync(destFilePath, finalBytes, { mode: 0o600 });
    safeLog.info('DbMigration', 'Exported passphrase-encrypted portable database backup');
  } finally {
    if (fs.existsSync(tempPlain)) {
      fs.unlinkSync(tempPlain);
    }
  }
}

/**
 * Decrypts a `.mvbackup` archive with `passphrase` and writes a freshly re-encrypted
 * SQLCipher database protected by the local machine's Keychain-backed `targetDbKeyHex`.
 */
export function importPortableEncryptedBackup(
  srcFilePath: string,
  passphrase: string,
  targetDbPath: string,
  targetDbKeyHex: string
): void {
  if (!passphrase) {
    throw new Error('请输入备份口令');
  }
  const raw = fs.readFileSync(srcFilePath);
  if (raw.length < BACKUP_MAGIC.length + SALT_LENGTH + 28) {
    throw new Error('备份文件格式无效或已损坏');
  }
  if (!raw.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error('不是有效的 MediaVault 加密备份文件（.mvbackup）');
  }

  const salt = raw.subarray(BACKUP_MAGIC.length, BACKUP_MAGIC.length + SALT_LENGTH);
  const encryptedPayload = raw.subarray(BACKUP_MAGIC.length + SALT_LENGTH);
  const key = deriveBackupKey(passphrase, salt);

  let plainBytes: Buffer;
  try {
    plainBytes = decryptBuffer(encryptedPayload, key);
  } catch {
    throw new Error('口令错误或备份文件已损坏，无法解密');
  }

  const tempPlain = path.join(os.tmpdir(), `mv-import-${crypto.randomUUID()}.sqlite`);
  const tempEncrypted = `${targetDbPath}.importing`;
  try {
    fs.writeFileSync(tempPlain, plainBytes, { mode: 0o600 });
    VaultDatabase.importPlaintextIntoEncryptedDb(tempPlain, tempEncrypted, targetDbKeyHex);

    // Atomic swap (also clean stale WAL/SHM files from previous DB instance)
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${targetDbPath}${suffix}`)) {
        fs.unlinkSync(`${targetDbPath}${suffix}`);
      }
    }
    fs.renameSync(tempEncrypted, targetDbPath);
    safeLog.info('DbMigration', 'Imported portable encrypted database backup');
  } finally {
    if (fs.existsSync(tempPlain)) fs.unlinkSync(tempPlain);
    if (fs.existsSync(tempEncrypted)) fs.unlinkSync(tempEncrypted);
  }
}
