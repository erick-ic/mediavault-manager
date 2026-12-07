import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  formatCipherManifestMarkdown,
  generateCipherChangeBatch
} from '../electron/main/scanner/cipherScanner';
import { PlainMediaScanner } from '../electron/main/scanner/plainScanner';
import { VaultDatabase } from '../electron/main/storage/database';
import { EncryptedThumbnailStore } from '../electron/main/storage/thumbnailStore';

async function main() {
  const root = path.resolve(__dirname, '.tmp-vault-m3');
  fs.rmSync(root, { recursive: true, force: true });
  const cipherDir = path.join(root, 'cipher');
  const mountDir = path.join(root, 'mount');
  const dataDir = path.join(root, 'data');

  // Setup initial Cryptomator-like cipher files + unlocked mount with 2 photos
  fs.mkdirSync(path.join(cipherDir, 'd', 'AB', 'CDEF'), { recursive: true });
  fs.writeFileSync(path.join(cipherDir, 'vault.cryptomator'), 'jwt-header');
  fs.writeFileSync(path.join(cipherDir, 'masterkey.cryptomator'), 'masterkey-json');
  fs.writeFileSync(path.join(cipherDir, 'd', 'AB', 'CDEF', 'aaa.c9r'), 'cipher-bytes-1');
  fs.writeFileSync(path.join(cipherDir, 'd', 'AB', 'CDEF', 'bbb.c9r'), 'cipher-bytes-2');
  fs.writeFileSync(path.join(cipherDir, '.DS_Store'), 'ignore-me');

  fs.mkdirSync(mountDir, { recursive: true });
  await sharp({
    create: { width: 200, height: 200, channels: 3, background: { r: 10, g: 100, b: 200 } }
  })
    .jpeg()
    .toFile(path.join(mountDir, 'private-photo-1.jpg'));
  await sharp({
    create: { width: 200, height: 200, channels: 3, background: { r: 200, g: 80, b: 20 } }
  })
    .jpeg()
    .toFile(path.join(mountDir, 'private-photo-2.jpg'));

  const db = new VaultDatabase(path.join(dataDir, 'index.db'), crypto.randomBytes(32).toString('hex'));
  const thumbStore = new EncryptedThumbnailStore(path.join(dataDir, 'thumbs'), crypto.randomBytes(32));
  const plainScanner = new PlainMediaScanner(db, thumbStore, { concurrency: 2, batchSize: 10 });

  const vault = db.createVault({
    name: 'M3 Cipher Linkage Vault',
    cipherRootPath: cipherDir,
    mountPointPath: mountDir
  });

  // 1. Plain scan while unlocked
  const p1 = await plainScanner.scan(vault.id);
  assert.equal(p1.addedFiles, 2);

  // 2. Quiescent gate must block while vault is still unlocked
  const blocked = await generateCipherChangeBatch(db, vault.id, { allowUnlocked: false });
  assert.equal(blocked.blockedBecauseUnlocked, true, 'Must warn when vault is still unlocked');
  assert.equal(blocked.batch, null);

  // 3. Simulate locking Cryptomator (hide mount dir) and generate Batch #1
  const hiddenMount = path.join(root, 'mount-hidden');
  fs.renameSync(mountDir, hiddenMount);

  const b1Res = await generateCipherChangeBatch(db, vault.id);
  assert.equal(b1Res.noChanges, false);
  assert.ok(b1Res.batch);
  assert.equal(b1Res.batch.batchNumber, 1);
  assert.equal(b1Res.batch.status, 'pending_upload');
  assert.equal(b1Res.batch.cipherAddedCount, 4, '2 meta + 2 .c9r files (.DS_Store ignored)');
  assert.equal(b1Res.batch.plainCount, 2, '2 unbacked photos linked to batch #1');

  // Verify privacy: locked detail hides plaintext media; manifest markdown leaks zero plaintext names
  const detailLocked = db.getChangeBatchDetail(b1Res.batch.id, false)!;
  assert.equal(detailLocked.linkedMediaHiddenBecauseLocked, true);
  assert.equal(detailLocked.linkedMedia.length, 0);
  const manifest = formatCipherManifestMarkdown(detailLocked);
  assert.equal(manifest.includes('private-photo-1.jpg'), false, 'Manifest must never leak plaintext filenames');
  assert.equal(manifest.includes('vault.cryptomator'), true);

  // Stats show 2 items in_batch
  const statsInBatch = db.getVaultStats(vault.id);
  assert.equal(statsInBatch.inBatchCount, 2);
  assert.equal(statsInBatch.pendingBatchCount, 1);

  // 4. User confirms Batch #1 uploaded -> linked media auto-transitions to backed_up_confirmed
  const confirmed1 = db.confirmChangeBatchUploaded(b1Res.batch.id, '百度网盘 /备份/Vault');
  assert.equal(confirmed1.status, 'confirmed_uploaded');
  assert.equal(confirmed1.userNote, '百度网盘 /备份/Vault');

  const statsAfterConfirm1 = db.getVaultStats(vault.id);
  assert.equal(statsAfterConfirm1.backedUpCount, 2);
  assert.equal(statsAfterConfirm1.unbackedUpCount, 0);
  assert.equal(statsAfterConfirm1.inBatchCount, 0);

  // No changes when scanning immediately again
  const noChangeRes = await generateCipherChangeBatch(db, vault.id);
  assert.equal(noChangeRes.noChanges, true);

  // 5. Unlock -> add 1 new photo + mutate cipher dir (1 added, 1 modified, 1 deleted) -> sync -> lock
  fs.renameSync(hiddenMount, mountDir);
  await sharp({
    create: { width: 220, height: 220, channels: 3, background: { r: 60, g: 190, b: 90 } }
  })
    .jpeg()
    .toFile(path.join(mountDir, 'private-photo-3.jpg'));

  const p2 = await plainScanner.scan(vault.id);
  assert.equal(p2.addedFiles, 1);

  fs.writeFileSync(path.join(cipherDir, 'd', 'AB', 'CDEF', 'ccc.c9r'), 'cipher-bytes-3');
  fs.writeFileSync(path.join(cipherDir, 'd', 'AB', 'CDEF', 'aaa.c9r'), 'cipher-bytes-1-modified');
  fs.unlinkSync(path.join(cipherDir, 'd', 'AB', 'CDEF', 'bbb.c9r'));

  fs.renameSync(mountDir, hiddenMount);

  // Generate Batch #2 (incremental)
  const b2Res = await generateCipherChangeBatch(db, vault.id);
  assert.ok(b2Res.batch);
  assert.equal(b2Res.batch.batchNumber, 2);
  assert.equal(b2Res.batch.cipherAddedCount, 1);
  assert.equal(b2Res.batch.cipherModifiedCount, 1);
  assert.equal(b2Res.batch.cipherDeletedCount, 1);
  assert.equal(b2Res.batch.plainCount, 1, 'Only newly added photo-3 should be linked');

  // 6. Test cancelling Batch #2 -> photo-3 rolls back to unbacked_up
  const cancelled2 = db.cancelChangeBatch(b2Res.batch.id);
  assert.equal(cancelled2.status, 'cancelled');
  const statsAfterCancel = db.getVaultStats(vault.id);
  assert.equal(statsAfterCancel.unbackedUpCount, 1);
  assert.equal(statsAfterCancel.backedUpCount, 2);

  // 7. Regenerate Batch #3 and confirm -> all 3 photos backed_up_confirmed & linked to batch #3
  const b3Res = await generateCipherChangeBatch(db, vault.id);
  assert.ok(b3Res.batch);
  assert.equal(b3Res.batch.batchNumber, 3);
  db.confirmChangeBatchUploaded(b3Res.batch.id, '增量上传 #3');

  const finalStats = db.getVaultStats(vault.id);
  assert.equal(finalStats.backedUpCount, 3);
  assert.equal(finalStats.unbackedUpCount, 0);

  const mediaAll = db.queryMedia({ vaultId: vault.id });
  const photo3 = mediaAll.items.find((i) => i.fileName === 'private-photo-3.jpg')!;
  assert.equal(photo3.backupState, 'backed_up_confirmed');
  assert.equal(photo3.lastBatchNumber, 3);

  // 8. Touch mtime without changing file content -> plain rescan must preserve backed_up_confirmed
  //    and cipher scan with 0 cipher diffs must NOT create a bogus 0-byte pending batch
  fs.renameSync(hiddenMount, mountDir);
  const futureTime = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(mountDir, 'private-photo-3.jpg'), futureTime, futureTime);
  await plainScanner.scan(vault.id);
  const afterMtimeTouch = db.getVaultStats(vault.id);
  assert.equal(afterMtimeTouch.backedUpCount, 3, 'Unchanged SHA-256 must stay backed_up_confirmed');
  assert.equal(afterMtimeTouch.unbackedUpCount, 0);

  fs.renameSync(mountDir, hiddenMount);
  const noEmptyBatch = await generateCipherChangeBatch(db, vault.id);
  assert.equal(noEmptyBatch.noChanges, true);
  assert.equal(noEmptyBatch.batch, null);

  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('✅ All M3 cipher snapshot, incremental diff, batch linkage & rollback tests passed!');
}

main().catch((err) => {
  console.error('❌ M3 core test failed:', err);
  process.exit(1);
});
