import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PlainMediaScanner } from '../electron/main/scanner/plainScanner';
import { VaultDatabase } from '../electron/main/storage/database';
import { EncryptedThumbnailStore } from '../electron/main/storage/thumbnailStore';
import { safeDeleteMediaFiles } from '../electron/main/vault/mediaDeletion';

async function main() {
  const root = path.resolve(__dirname, '.tmp-vault-m2');
  fs.rmSync(root, { recursive: true, force: true });
  const cipherDir = path.join(root, 'cipher');
  const mountDir = path.join(root, 'mount');
  const dataDir = path.join(root, 'data');
  const mockTrashDir = path.join(root, 'mock-trash');

  fs.mkdirSync(cipherDir, { recursive: true });
  fs.writeFileSync(path.join(cipherDir, 'vault.cryptomator'), 'jwt');
  fs.mkdirSync(path.join(mountDir, 'albumA'), { recursive: true });
  fs.mkdirSync(path.join(mountDir, 'albumB'), { recursive: true });
  fs.mkdirSync(mockTrashDir, { recursive: true });

  // Create 2 distinct photos + 1 exact duplicate of photo1 in another folder
  const imgA = path.join(mountDir, 'albumA', 'photo-one.jpg');
  const imgADup = path.join(mountDir, 'albumB', 'photo-one-copy.jpg');
  const imgB = path.join(mountDir, 'albumA', 'photo-two.png');

  const bufA = await sharp({
    create: { width: 400, height: 300, channels: 3, background: { r: 20, g: 180, b: 120 } }
  })
    .jpeg()
    .toBuffer();
  fs.writeFileSync(imgA, bufA);
  fs.writeFileSync(imgADup, bufA);

  await sharp({
    create: { width: 500, height: 400, channels: 4, background: { r: 240, g: 120, b: 40, alpha: 1 } }
  })
    .png()
    .toFile(imgB);

  const db = new VaultDatabase(path.join(dataDir, 'index.db'), crypto.randomBytes(32).toString('hex'));
  const thumbStore = new EncryptedThumbnailStore(path.join(dataDir, 'thumbs'), crypto.randomBytes(32));
  const scanner = new PlainMediaScanner(db, thumbStore, { concurrency: 2, batchSize: 10 });

  const vault = db.createVault({
    name: 'M2 Test Vault',
    cipherRootPath: cipherDir,
    mountPointPath: mountDir
  });

  // 1. Initial scan
  const s1 = await scanner.scan(vault.id);
  assert.equal(s1.addedFiles, 3);

  // 2. Test favorites & tags
  const all1 = db.queryMedia({ vaultId: vault.id });
  const itemB = all1.items.find((i) => i.fileName === 'photo-two.png')!;
  assert.ok(itemB);
  const favAfter = db.toggleFavorite(itemB.id);
  assert.equal(favAfter, true);

  const tagTravel = db.createTag('旅行', '#3b82f6');
  const tagFamily = db.createTag('家人', '#10b981');
  db.setMediaTags(itemB.id, [tagTravel.id, tagFamily.id]);

  const byTag = db.queryMedia({ vaultId: vault.id, tagId: tagTravel.id });
  assert.equal(byTag.total, 1);
  assert.equal(byTag.items[0].id, itemB.id);
  assert.equal(byTag.items[0].tags.length, 2);

  // 3. Test rename (same folder) -> must preserve media_id, favorite, tags & log 'renamed'
  const imgBRenamed = path.join(mountDir, 'albumA', 'photo-two-renamed.png');
  fs.renameSync(imgB, imgBRenamed);
  const s2 = await scanner.scan(vault.id);
  assert.equal(s2.movedFiles, 1, 'Rename should be recognized as relocation');
  assert.equal(s2.addedFiles, 0);
  assert.equal(s2.missingFiles, 0);

  const afterRename = db.getMediaById(itemB.id)!;
  assert.equal(afterRename.fileName, 'photo-two-renamed.png');
  assert.equal(afterRename.isFavorite, true, 'Favorite must survive rename');
  assert.equal(afterRename.tags.length, 2, 'Tags must survive rename');
  const eventsAfterRename = db.getMediaEvents(itemB.id);
  assert.equal(eventsAfterRename[eventsAfterRename.length - 1].eventType, 'renamed');

  // 4. Test cross-folder move -> must preserve media_id & log 'moved'
  const imgBMoved = path.join(mountDir, 'albumB', 'photo-two-renamed.png');
  fs.renameSync(imgBRenamed, imgBMoved);
  const s3 = await scanner.scan(vault.id);
  assert.equal(s3.movedFiles, 1, 'Cross-folder move should be recognized');
  assert.equal(s3.missingFiles, 0);
  const eventsAfterMove = db.getMediaEvents(itemB.id);
  assert.equal(eventsAfterMove[eventsAfterMove.length - 1].eventType, 'moved');

  // 5. Test exact duplicate detection
  const dupGroups = db.getDuplicateGroups(vault.id);
  assert.equal(dupGroups.length, 1, 'Should detect 1 exact duplicate group');
  assert.equal(dupGroups[0].items.length, 2);
  const statsBeforeDel = db.getVaultStats(vault.id);
  assert.equal(statsBeforeDel.duplicateGroupCount, 1);

  // 6. Test safe trash delete of 1 duplicate copy
  const toDelete = dupGroups[0].items.find((i) => i.fileName === 'photo-one-copy.jpg')!;
  const delRes = await safeDeleteMediaFiles(db, thumbStore, vault.id, [toDelete.id], async (fp) => {
    fs.renameSync(fp, path.join(mockTrashDir, path.basename(fp)));
  });
  assert.deepEqual(delRes.deletedIds, [toDelete.id]);
  assert.equal(delRes.failedIds.length, 0);
  assert.equal(fs.existsSync(imgADup), false, 'Deleted duplicate should be moved out of vault');
  assert.equal(fs.existsSync(imgA), true, 'Retained original must remain untouched');
  assert.equal(db.getDuplicateGroups(vault.id).length, 0, 'Duplicate group should clear after deleting copy');

  // 7. Test forceRebuild index preserves tags & favorites
  const s4 = await scanner.scan(vault.id, true);
  assert.equal(s4.phase, 'completed');
  const afterRebuild = db.getMediaById(itemB.id)!;
  assert.equal(afterRebuild.isFavorite, true);
  assert.equal(afterRebuild.tags.length, 2);

  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('✅ All M2 tags, favorites, rename/move tracking, duplicate detection & safe delete tests passed!');
}

main().catch((err) => {
  console.error('❌ M2 core test failed:', err);
  process.exit(1);
});
