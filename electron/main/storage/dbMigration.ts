import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decryptBuffer, deriveSubKey, encryptBuffer } from '../security/crypto';
import { safeLog } from '../security/logger';
import { assertHexKey32, writeFileAtomicAsync } from '../security/pathGuard';
import { VaultDatabase } from './database';

const BACKUP_MAGIC_V1 = Buffer.from('MVBK01', 'ascii'); // Legacy v1: scrypt N=16384, no AAD, plaintext SQLite payload
const BACKUP_MAGIC_V2 = Buffer.from('MVBK02', 'ascii'); // V2: scrypt N=65536, GCM AAD, SQLCipher-encrypted payload (zero plaintext on disk)
const SALT_LENGTH = 16;

function deriveKeyAsync(
  passphrase: string,
  salt: Buffer,
  costN: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      passphrase,
      salt,
      32,
      { N: costN, r: 8, p: 1, maxmem: costN * 8 * 128 * 2 },
      (err, derived) => {
        if (err) reject(err);
        else resolve(derived);
      }
    );
  });
}

function secureWipeAndUnlinkSync(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024 * 1024) {
      const fd = fs.openSync(filePath, 'r+');
      try {
        const zeroChunk = Buffer.alloc(Math.min(stat.size, 65536), 0);
        let offset = 0;
        while (offset < stat.size) {
          const len = Math.min(zeroChunk.length, stat.size - offset);
          fs.writeSync(fd, zeroChunk, 0, len, offset);
          offset += len;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // ignore wipe failure
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore unlink failure
  }
}

/**
 * Exports a portable, passphrase-encrypted management database backup (`.mvbackup`, MVBK02).
 * Uses SQLCipher-to-SQLCipher direct rekey so ZERO plaintext SQLite bytes ever touch disk.
 */
export async function exportPortableEncryptedBackup(
  db: VaultDatabase,
  currentDbKeyHex: string,
  destFilePath: string,
  passphrase: string
): Promise<void> {
  if (!passphrase || passphrase.length < 6) {
    throw new Error('备份口令长度不能少于 6 位');
  }
  assertHexKey32(currentDbKeyHex, 'currentDbKeyHex');

  const salt = crypto.randomBytes(SALT_LENGTH);
  const masterBackupKey = await deriveKeyAsync(passphrase, salt, 65536);
  const sqlKey = deriveSubKey(masterBackupKey, 'mediavault-mvbk02-sqlcipher');
  const gcmKey = deriveSubKey(masterBackupKey, 'mediavault-mvbk02-gcm');
  const sqlKeyHex = sqlKey.toString('hex');

  const tempEncrypted = path.join(os.tmpdir(), `mv-export-${crypto.randomUUID()}.sqlc`);
  try {
    // VACUUM INTO keeps SQLCipher encryption, then rekey directly to backup sqlKeyHex
    db.exportEncryptedCopyWithKey(tempEncrypted, currentDbKeyHex, sqlKeyHex);

    const encryptedSqlBytes = await fsPromises.readFile(tempEncrypted);
    const header = Buffer.concat([BACKUP_MAGIC_V2, salt]);
    const encryptedPayload = encryptBuffer(encryptedSqlBytes, gcmKey, header);
    const finalBytes = Buffer.concat([header, encryptedPayload]);

    await writeFileAtomicAsync(destFilePath, finalBytes, { mode: 0o600 });
    safeLog.info('DbMigration', 'Exported zero-plaintext MVBK02 encrypted database backup');
  } finally {
    masterBackupKey.fill(0);
    sqlKey.fill(0);
    gcmKey.fill(0);
    try {
      await fsPromises.unlink(tempEncrypted);
    } catch {
      // ignore if already removed
    }
  }
}

/**
 * Decrypts a `.mvbackup` archive (supports both MVBK02 zero-plaintext and legacy MVBK01)
 * and atomically writes a freshly re-encrypted SQLCipher database protected by `targetDbKeyHex`.
 */
export async function importPortableEncryptedBackup(
  srcFilePath: string,
  passphrase: string,
  targetDbPath: string,
  targetDbKeyHex: string
): Promise<void> {
  if (!passphrase) {
    throw new Error('请输入备份口令');
  }
  assertHexKey32(targetDbKeyHex, 'targetDbKeyHex');

  const raw = await fsPromises.readFile(srcFilePath);
  if (raw.length < BACKUP_MAGIC_V2.length + SALT_LENGTH + 28) {
    throw new Error('备份文件格式无效或已损坏');
  }

  const magic = raw.subarray(0, 6);
  const isV2 = magic.equals(BACKUP_MAGIC_V2);
  const isV1 = magic.equals(BACKUP_MAGIC_V1);
  if (!isV2 && !isV1) {
    throw new Error('不是有效的 MediaVault 加密备份文件（.mvbackup）');
  }

  const salt = raw.subarray(6, 6 + SALT_LENGTH);
  const encryptedPayload = raw.subarray(6 + SALT_LENGTH);
  const tempEncrypted = `${targetDbPath}.${crypto.randomUUID()}.importing`;

  if (isV2) {
    const masterBackupKey = await deriveKeyAsync(passphrase, salt, 65536);
    const sqlKey = deriveSubKey(masterBackupKey, 'mediavault-mvbk02-sqlcipher');
    const gcmKey = deriveSubKey(masterBackupKey, 'mediavault-mvbk02-gcm');
    const sqlKeyHex = sqlKey.toString('hex');
    const header = raw.subarray(0, 6 + SALT_LENGTH);

    let sqlcipherBytes: Buffer | null = null;
    try {
      try {
        sqlcipherBytes = decryptBuffer(encryptedPayload, gcmKey, header);
      } catch {
        throw new Error('口令错误或备份文件已损坏，无法解密');
      }

      // Write SQLCipher-encrypted bytes directly (zero plaintext on disk) and rekey in-place
      await fsPromises.writeFile(tempEncrypted, sqlcipherBytes, { mode: 0o600 });
      VaultDatabase.rekeyEncryptedDb(tempEncrypted, sqlKeyHex, targetDbKeyHex);

      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(`${targetDbPath}${suffix}`)) {
          fs.unlinkSync(`${targetDbPath}${suffix}`);
        }
      }
      fs.renameSync(tempEncrypted, targetDbPath);
      safeLog.info('DbMigration', 'Imported MVBK02 portable encrypted database backup');
    } finally {
      masterBackupKey.fill(0);
      sqlKey.fill(0);
      gcmKey.fill(0);
      if (sqlcipherBytes) sqlcipherBytes.fill(0);
      if (fs.existsSync(tempEncrypted)) {
        try {
          fs.unlinkSync(tempEncrypted);
        } catch {
          // ignore
        }
      }
    }
    return;
  }

  // Legacy MVBK01 import compatibility
  const keyV1 = await deriveKeyAsync(passphrase, salt, 16384);
  let plainBytes: Buffer | null = null;
  const tempPlain = `${targetDbPath}.${crypto.randomUUID()}.v1tmp`;
  try {
    try {
      plainBytes = decryptBuffer(encryptedPayload, keyV1);
    } catch {
      throw new Error('口令错误或备份文件已损坏，无法解密');
    }

    await fsPromises.writeFile(tempPlain, plainBytes, { mode: 0o600 });
    VaultDatabase.importPlaintextIntoEncryptedDb(tempPlain, tempEncrypted, targetDbKeyHex);

    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${targetDbPath}${suffix}`)) {
        fs.unlinkSync(`${targetDbPath}${suffix}`);
      }
    }
    fs.renameSync(tempEncrypted, targetDbPath);
    safeLog.info('DbMigration', 'Imported legacy MVBK01 portable encrypted database backup');
  } finally {
    keyV1.fill(0);
    if (plainBytes) plainBytes.fill(0);
    secureWipeAndUnlinkSync(tempPlain);
    if (fs.existsSync(tempEncrypted)) {
      try {
        fs.unlinkSync(tempEncrypted);
      } catch {
        // ignore
      }
    }
  }
}
