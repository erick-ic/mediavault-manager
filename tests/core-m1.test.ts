import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PlainMediaScanner } from '../electron/main/scanner/plainScanner';
import { VaultDatabase } from '../electron/main/storage/database';
import { EncryptedThumbnailStore } from '../electron/main/storage/thumbnailStore';
import { inspectVaultStatus } from '../electron/main/vault/vaultManager';

async function main() {
  const root = path.resolve(__dirname, '.tmp-vault');
  fs.rmSync(root, { recursive: true, force: true });
  const cipherDir = path.join(root, 'cipher-vault');
  const mountDir = path.join(root, 'unlocked-mount');
  const dataDir = path.join(root, 'app-data');

  fs.mkdirSync(path.join(cipherDir, 'd', 'AB'), { recursive: true });
  fs.writeFileSync(path.join(cipherDir, 'vault.cryptomator'), 'mock-jwt');
  fs.mkdirSync(path.join(mountDir, '2026', 'trips'), { recursive: true });

  // 1. Create real test media + macOS noise files
  const img1 = path.join(mountDir, '2026', 'secret-vacation-beach.jpg');
  const img2 = path.join(mountDir, '2026', 'trips', 'mountain-view.png');
  const vid1 = path.join(mountDir, '2026', 'clip-sunset.mp4');
  fs.writeFileSync(path.join(mountDir, '.DS_Store'), 'macOS metadata');
  fs.writeFileSync(path.join(mountDir, '._secret-vacation-beach.jpg'), 'appledouble');

  await sharp({
    create: { width: 640, height: 480, channels: 3, background: { r: 30, g: 120, b: 220 } }
  })
    .jpeg()
    .toFile(img1);

  await sharp({
    create: { width: 800, height: 600, channels: 4, background: { r: 220, g: 90, b: 60, alpha: 1 } }
  })
    .png()
    .toFile(img2);

  execFileSync('/opt/homebrew/bin/ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=320x240:d=1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    vid1
  ], { stdio: 'ignore' });

  // 2. Initialize encrypted SQLite & encrypted thumbnail store
  const dbKeyHex = crypto.randomBytes(32).toString('hex');
  const thumbKey = crypto.randomBytes(32);
  const dbPath = path.join(dataDir, 'index.db');
  const thumbDir = path.join(dataDir, 'thumbs');

  const db = new VaultDatabase(dbPath, dbKeyHex);
  const thumbStore = new EncryptedThumbnailStore(thumbDir, thumbKey);
  const scanner = new PlainMediaScanner(db, thumbStore, { concurrency: 2, batchSize: 2 });

  const vault = db.createVault({
    name: 'Isolated Test Vault',
    cipherRootPath: cipherDir,
    mountPointPath: mountDir
  });

  const statusUnlocked = inspectVaultStatus(vault);
  assert.equal(statusUnlocked.lockState, 'unlocked', 'Mount dir should be detected as unlocked');
  assert.equal(statusUnlocked.hasVaultConfigFile, true, 'vault.cryptomator should be detected');

  // 3. Initial full scan
  const scan1 = await scanner.scan(vault.id);
  assert.equal(scan1.phase, 'completed');
  assert.equal(scan1.totalFiles, 3, 'Should find exactly 2 photos + 1 video and ignore .DS_Store / ._*');
  assert.equal(scan1.addedFiles, 3);
  assert.equal(scan1.errorFiles, 0);

  const stats1 = db.getVaultStats(vault.id);
  assert.equal(stats1.photoCount, 2);
  assert.equal(stats1.videoCount, 1);
  assert.equal(stats1.unbackedUpCount, 3);

  const queryRes = db.queryMedia({ vaultId: vault.id, category: 'all' });
  assert.equal(queryRes.total, 3);
  for (const item of queryRes.items) {
    assert.ok(item.contentSha256 && item.contentSha256.length === 64, 'SHA-256 must be computed');
    assert.equal(item.hasThumbnail, true, 'Encrypted thumbnail must be generated');
    const decrypted = thumbStore.get(item.id);
    assert.ok(decrypted && decrypted[0] === 0xff && decrypted[1] === 0xd8, 'Decrypted thumbnail must be valid JPEG');
  }

  // 4. Privacy verification on disk (no plaintext filenames in DB, no plaintext JPEG headers in thumbs)
  db.close();
  const rawDbBytes = fs.readFileSync(dbPath);
  assert.equal(
    rawDbBytes.includes(Buffer.from('secret-vacation-beach.jpg')),
    false,
    'Encrypted SQLite file must NOT leak plaintext filenames'
  );
  assert.throws(() => {
    const wrongKeyDb = new VaultDatabase(dbPath, crypto.randomBytes(32).toString('hex'));
    wrongKeyDb.listVaults();
  }, 'Opening encrypted SQLite with wrong key must fail');

  const thumbFiles = fs.readdirSync(thumbDir);
  assert.equal(thumbFiles.length, 3);
  for (const tf of thumbFiles) {
    assert.ok(tf.endsWith('.enc'));
    const rawThumb = fs.readFileSync(path.join(thumbDir, tf));
    assert.equal(
      rawThumb[0] === 0xff && rawThumb[1] === 0xd8,
      false,
      'Encrypted thumbnail on disk must NOT have plaintext JPEG magic bytes'
    );
  }

  // 5. Reopen DB & verify incremental scan skips unchanged files
  const db2 = new VaultDatabase(dbPath, dbKeyHex);
  const scanner2 = new PlainMediaScanner(db2, thumbStore, { concurrency: 2, batchSize: 2 });
  const scan2 = await scanner2.scan(vault.id);
  assert.equal(scan2.phase, 'completed');
  assert.equal(scan2.skippedFiles, 3, 'Unchanged files should be skipped in incremental scan');
  assert.equal(scan2.addedFiles, 0);

  // 6. Remove one file & verify missing detection
  fs.unlinkSync(img2);
  const scan3 = await scanner2.scan(vault.id);
  assert.equal(scan3.missingFiles, 1, 'Removed file should be marked missing');
  const stats3 = db2.getVaultStats(vault.id);
  assert.equal(stats3.totalCount, 2);
  assert.equal(stats3.missingCount, 1);

  // 7. Lock simulation (mount point disappears)
  fs.rmSync(mountDir, { recursive: true, force: true });
  const statusLocked = inspectVaultStatus(vault);
  assert.equal(statusLocked.lockState, 'locked', 'Missing mount point must be detected as locked');

  thumbStore.clearMemoryCache();
  db2.close();
  fs.rmSync(root, { recursive: true, force: true });

  console.log('✅ All M1 core security, encryption, scanning, and lock-detection tests passed!');
}

main().catch((err) => {
  console.error('❌ M1 core test failed:', err);
  process.exit(1);
});
