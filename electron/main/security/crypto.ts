import crypto from 'node:crypto';
import fs from 'node:fs';
import { createReadStream } from 'node:fs';

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function assertKey32(key32: Buffer): void {
  if (!Buffer.isBuffer(key32) || key32.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte key');
  }
}

export function encryptBuffer(plaintext: Buffer, key32: Buffer, aad?: Buffer): Buffer {
  assertKey32(key32);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key32, iv);
  if (aad && aad.length > 0) {
    cipher.setAAD(aad);
  }
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Layout: [12-byte IV][16-byte AuthTag][Ciphertext]
  return Buffer.concat([iv, authTag, encrypted]);
}

export function decryptBuffer(payload: Buffer, key32: Buffer, aad?: Buffer): Buffer {
  assertKey32(key32);
  if (payload.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error('Encrypted payload is truncated');
  }
  const iv = payload.subarray(0, IV_LENGTH);
  const authTag = payload.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = payload.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key32, iv);
  if (aad && aad.length > 0) {
    decipher.setAAD(aad);
  }
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function deriveSubKey(masterKey32: Buffer, context: string): Buffer {
  assertKey32(masterKey32);
  return Buffer.from(crypto.hkdfSync('sha256', masterKey32, Buffer.alloc(0), Buffer.from(context, 'utf8'), 32));
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(
  filePath: string,
  signal?: AbortSignal,
  onBytes?: (chunkLength: number) => void
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 });

    const onAbort = () => {
      stream.destroy();
      reject(new Error('ABORTED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    stream.on('data', (chunk) => {
      hash.update(chunk);
      if (onBytes) {
        onBytes(typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length);
      }
    });
    stream.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    stream.on('end', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(hash.digest('hex'));
    });
  });
}

export function safeStatSync(targetPath: string): fs.Stats | null {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}
