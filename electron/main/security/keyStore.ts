import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deriveSubKey } from './crypto';
import { safeLog } from './logger';
import { assertHexKey32 } from './pathGuard';

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface KeyBundle {
  dbKeyHex: string;
  thumbnailKey: Buffer;
}

/**
 * Manages the app's master key using Electron safeStorage (macOS Keychain under the hood).
 * Never writes plaintext keys to disk when OS Keychain encryption is available.
 */
export class KeyStore {
  private readonly keyFilePath: string;
  private readonly adapter: SafeStorageAdapter | null;

  constructor(dataDir: string, adapter: SafeStorageAdapter | null) {
    this.keyFilePath = path.join(dataDir, 'master.key.enc');
    this.adapter = adapter;
  }

  getOrCreateKeys(explicitMasterKeyHex?: string): KeyBundle {
    let masterKey: Buffer;

    if (explicitMasterKeyHex) {
      assertHexKey32(explicitMasterKeyHex, 'explicit master key');
      masterKey = Buffer.from(explicitMasterKeyHex, 'hex');
    } else if (this.adapter && this.adapter.isEncryptionAvailable()) {
      masterKey = this.loadOrCreateWithSafeStorage(this.adapter);
    } else {
      throw new Error('macOS Keychain (safeStorage) is unavailable; refusing to store unencrypted master key.');
    }

    try {
      if (masterKey.length !== 32) {
        throw new Error('Invalid master key length; expected 32 bytes.');
      }

      const dbKey = deriveSubKey(masterKey, 'mediavault-sqlite-v1');
      const thumbnailKey = deriveSubKey(masterKey, 'mediavault-thumb-v1');
      try {
        return {
          dbKeyHex: dbKey.toString('hex'),
          thumbnailKey
        };
      } finally {
        dbKey.fill(0);
      }
    } finally {
      masterKey.fill(0);
    }
  }

  private loadOrCreateWithSafeStorage(adapter: SafeStorageAdapter): Buffer {
    fs.mkdirSync(path.dirname(this.keyFilePath), { recursive: true, mode: 0o700 });

    if (fs.existsSync(this.keyFilePath)) {
      const encrypted = fs.readFileSync(this.keyFilePath);
      const hex = adapter.decryptString(encrypted).trim();
      assertHexKey32(hex, 'Keychain master key');
      safeLog.info('KeyStore', 'Loaded encrypted master key via macOS Keychain');
      return Buffer.from(hex, 'hex');
    }

    const raw = crypto.randomBytes(32);
    const encrypted = adapter.encryptString(raw.toString('hex'));
    try {
      // Atomic exclusive create prevents concurrent first-launch overwrite races
      fs.writeFileSync(this.keyFilePath, encrypted, { mode: 0o600, flag: 'wx' });
      safeLog.info('KeyStore', 'Generated and stored new master key via macOS Keychain');
      return raw;
    } catch (err) {
      raw.fill(0);
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        const existingEnc = fs.readFileSync(this.keyFilePath);
        const existingHex = adapter.decryptString(existingEnc).trim();
        assertHexKey32(existingHex, 'Keychain master key');
        return Buffer.from(existingHex, 'hex');
      }
      throw err;
    }
  }
}
