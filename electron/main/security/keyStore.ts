import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deriveSubKey } from './crypto';
import { safeLog } from './logger';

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
      masterKey = Buffer.from(explicitMasterKeyHex, 'hex');
    } else if (this.adapter && this.adapter.isEncryptionAvailable()) {
      masterKey = this.loadOrCreateWithSafeStorage(this.adapter);
    } else {
      throw new Error('macOS Keychain (safeStorage) is unavailable; refusing to store unencrypted master key.');
    }

    if (masterKey.length !== 32) {
      throw new Error('Invalid master key length; expected 32 bytes.');
    }

    const dbKey = deriveSubKey(masterKey, 'mediavault-sqlite-v1');
    const thumbnailKey = deriveSubKey(masterKey, 'mediavault-thumb-v1');

    return {
      dbKeyHex: dbKey.toString('hex'),
      thumbnailKey
    };
  }

  private loadOrCreateWithSafeStorage(adapter: SafeStorageAdapter): Buffer {
    fs.mkdirSync(path.dirname(this.keyFilePath), { recursive: true, mode: 0o700 });

    if (fs.existsSync(this.keyFilePath)) {
      const encrypted = fs.readFileSync(this.keyFilePath);
      const hex = adapter.decryptString(encrypted);
      safeLog.info('KeyStore', 'Loaded encrypted master key via macOS Keychain');
      return Buffer.from(hex, 'hex');
    }

    const raw = crypto.randomBytes(32);
    const encrypted = adapter.encryptString(raw.toString('hex'));
    fs.writeFileSync(this.keyFilePath, encrypted, { mode: 0o600 });
    safeLog.info('KeyStore', 'Generated and stored new master key via macOS Keychain');
    return raw;
  }
}
