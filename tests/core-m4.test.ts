import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { generateCipherChangeBatch } from '../electron/main/scanner/cipherScanner';
import { PlainMediaScanner } from '../electron/main/scanner/plainScanner';
import { VaultDatabase } from '../electron/main/storage/database';
import {
  exportPortableEncryptedBackup,
  importPortableEncryptedBackup
} from '../electron/main/storage/dbMigration';
import { EncryptedThumbnailStore } from '../electron/main/storage/thumbnailStore';
import {
  spotCheckUnlockedMedia,
  verifyCipherDirectoryAgainstSnapshot
} from '../electron/main/verifier/restoreVerifier';

async function main() {
  const root = path.resolve(__dirname, '.tmp-vault-m4');
  fs.rmSync(root, { recursive: true, force: true });
  const cipherDir = path.join(root, 'live-cipher');
  const mountDir = path.join(root, 'live-mount');
  const stagingDir = path.join(root, 'restore-staging');
  const unlockedRestoreDir = path.join(root, 'restore-unlocked');
  const dataDir = path.join(root, 'data');

  fs.mkdirSync(path.join(cipherDir, 'd', 'XY'), { recursive: true });
  fs.writeFileSync(path.join(cipherDir, 'vault.cryptomator'), 'jwt-v1');
  fs.writeFileSync(path.join(cipherDir, 'masterkey.cryptomator'), 'key-v1');
  fs.writeFileSync(path.join(cipherDir, 'd', 'XY', 'file1.c9r'), 'ciphertext-111');
  fs.writeFileSync(path.join(cipherDir, 'd', 'XY', 'file2.c9r'), 'ciphertext-222');

  fs.mkdirSync(mountDir, { recursive: true });
  await sharp({
    create: { width: 160, height: 120, channels: 3, background: { r: 80, g: 140, b: 220 } }
  })
    .jpeg()
    .toFile(path.join(mountDir, 'keep-me.jpg'));

  const keyA = crypto.randomBytes(32).toString('hex');
  const dbPathA = path.join(dataDir, 'index-a.db');
  const db = new VaultDatabase(dbPathA, keyA);
  const thumbStore = new EncryptedThumbnailStore(path.join(dataDir, 'thumbs'), crypto.randomBytes(32));
  const plainScanner = new PlainMediaScanner(db, thumbStore, { concurrency: 2, batchSize: 10 });

  const vault = db.createVault({
    name: 'M4 Restore Test Vault',
    cipherRootPath: cipherDir,
    mountPointPath: mountDir
  });

  // Scan plain, favorite & tag, then lock & confirm Batch #1
  await plainScanner.scan(vault.id);
  const mediaItem = db.queryMedia({ vaultId: vault.id }).items[0];
  db.toggleFavorite(mediaItem.id);
  const tag = db.createTag('重要档案', '#ef4444');
  db.setMediaTags(mediaItem.id, [tag.id]);

  fs.rmSync(mountDir, { recursive: true, force: true }); // simulate lock
  const b1 = await generateCipherChangeBatch(db, vault.id);
  assert.ok(b1.batch);
  db.confirmChangeBatchUploaded(b1.batch.id, '云端完整基线');

  const snaps = db.listConfirmedSnapshots(vault.id);
  assert.equal(snaps.length, 1);
  const snapId = snaps[0].snapshotId;

  // 1. Safety boundary: restore_staging MUST reject pointing at live cipherDir
  await assert.rejects(
    () => verifyCipherDirectoryAgainstSnapshot(db, vault.id, snapId, cipherDir, 'restore_staging'),
    /必须与当前正在使用的正式保险库完全隔离/
  );

  // 2. Copy cipherDir to isolated stagingDir -> verification must pass 100%
  fs.cpSync(cipherDir, stagingDir, { recursive: true });
  const okReport = await verifyCipherDirectoryAgainstSnapshot(
    db,
    vault.id,
    snapId,
    stagingDir,
    'restore_staging'
  );
  assert.equal(okReport.overallStatus, 'ok');
  assert.equal(okReport.okCount, 4);
  assert.equal(okReport.missingCount, 0);
  assert.equal(okReport.corruptedCount, 0);
  assert.equal(okReport.extraCount, 0);

  // 3. Mutate stagingDir: delete 1 file, corrupt 1 file, add 1 extra file
  fs.unlinkSync(path.join(stagingDir, 'd', 'XY', 'file1.c9r'));
  fs.writeFileSync(path.join(stagingDir, 'd', 'XY', 'file2.c9r'), 'tampered-bytes!');
  fs.writeFileSync(path.join(stagingDir, 'd', 'XY', 'stray.c9r'), 'unexpected');

  const badReport = await verifyCipherDirectoryAgainstSnapshot(
    db,
    vault.id,
    snapId,
    stagingDir,
    'restore_staging'
  );
  assert.equal(badReport.overallStatus, 'issues_found');
  assert.equal(badReport.okCount, 2);
  assert.equal(badReport.missingCount, 1);
  assert.equal(badReport.corruptedCount, 1);
  assert.equal(badReport.extraCount, 1);
  assert.equal(db.listVerificationHistory(vault.id).length, 2);

  // 4. Spot-check unlocked media readability (1 valid photo + 1 corrupted fake jpg)
  fs.mkdirSync(unlockedRestoreDir, { recursive: true });
  await sharp({
    create: { width: 100, height: 100, channels: 3, background: { r: 20, g: 200, b: 80 } }
  })
    .jpeg()
    .toFile(path.join(unlockedRestoreDir, 'good.jpg'));
  fs.writeFileSync(path.join(unlockedRestoreDir, 'broken.jpg'), 'not-a-real-jpeg');

  const spot = await spotCheckUnlockedMedia(unlockedRestoreDir, 10);
  assert.equal(spot.totalFound, 2);
  assert.equal(spot.checkedCount, 2);
  assert.equal(spot.readableCount, 1);
  assert.equal(spot.unreadableCount, 1);
  assert.deepEqual(spot.unreadablePaths, ['broken.jpg']);

  // 5. Portable passphrase-encrypted DB backup & cross-machine restore with a brand-new Keychain key
  const backupFile = path.join(root, 'migration.mvbackup');
  exportPortableEncryptedBackup(db, keyA, backupFile, 'MyStrongPassphrase123!');
  assert.equal(
    fs.readFileSync(backupFile).includes(Buffer.from('keep-me.jpg')),
    false,
    'Portable backup must NOT leak plaintext filenames'
  );

  const keyNewMac = crypto.randomBytes(32).toString('hex');
  const dbPathNewMac = path.join(dataDir, 'index-new-mac.db');

  // Wrong passphrase must fail cleanly
  assert.throws(() => {
    importPortableEncryptedBackup(backupFile, 'WrongPass', dbPathNewMac, keyNewMac);
  }, /口令错误/);

  // Correct passphrase restores full DB under new Mac's Keychain key
  importPortableEncryptedBackup(backupFile, 'MyStrongPassphrase123!', dbPathNewMac, keyNewMac);
  const restoredDb = new VaultDatabase(dbPathNewMac, keyNewMac);
  const restoredMedia = restoredDb.getMediaById(mediaItem.id)!;
  assert.equal(restoredMedia.fileName, 'keep-me.jpg');
  assert.equal(restoredMedia.isFavorite, true, 'Favorite must survive cross-Mac migration');
  assert.equal(restoredMedia.tags.length, 1);
  assert.equal(restoredMedia.tags[0].name, '重要档案');
  assert.equal(restoredMedia.backupState, 'backed_up_confirmed');
  assert.equal(restoredDb.listConfirmedSnapshots(vault.id).length, 1);

  db.close();
  restoredDb.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('✅ All M4 restore verification, media spot-check & encrypted DB migration tests passed!');
}

main().catch((err) => {
  console.error('❌ M4 core test failed:', err);
  process.exit(1);
});
