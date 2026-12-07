import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  buildOnDemandDownloadGuide,
  expectedCryptomatorCipherSize,
  syncVaultCipherMappingsFast
} from '../electron/main/scanner/cipherMatcher';
import { generateCipherChangeBatch } from '../electron/main/scanner/cipherScanner';
import { PlainMediaScanner } from '../electron/main/scanner/plainScanner';
import { VaultDatabase } from '../electron/main/storage/database';
import { EncryptedThumbnailStore } from '../electron/main/storage/thumbnailStore';
import { autoPlaceDownloadedCipherFiles } from '../electron/main/verifier/cipherPlacer';

async function main() {
  // 1. Unit-verify Cryptomator Format 8 (AES-GCM: 68B header + 28B/32KiB) size formula boundaries
  assert.equal(expectedCryptomatorCipherSize(0), 68);
  assert.equal(expectedCryptomatorCipherSize(1), 68 + 1 + 28);
  assert.equal(expectedCryptomatorCipherSize(32768), 68 + 32768 + 28);
  assert.equal(expectedCryptomatorCipherSize(32769), 68 + 32769 + 56);

  const root = path.resolve(__dirname, '.tmp-vault-m5');
  fs.rmSync(root, { recursive: true, force: true });
  const cipherDir = path.join(root, 'cipher');
  const mountDir = path.join(root, 'mount');
  const dataDir = path.join(root, 'data');

  fs.mkdirSync(path.join(cipherDir, 'd', 'AA', 'ROOTDIR'), { recursive: true });
  fs.mkdirSync(path.join(cipherDir, 'd', 'BB', 'SUBDIR'), { recursive: true });
  fs.writeFileSync(path.join(cipherDir, 'vault.cryptomator'), 'jwt-meta');
  fs.writeFileSync(path.join(cipherDir, 'masterkey.cryptomator'), 'masterkey-meta');
  fs.writeFileSync(path.join(cipherDir, 'd', 'AA', 'ROOTDIR', 'dir.c9r'), 'dir-uuid');

  fs.mkdirSync(mountDir, { recursive: true });

  // Create 1 unique-size photo + 2 identical-size duplicate photos
  const uniqueBuf = await sharp({
    create: { width: 512, height: 384, channels: 3, background: { r: 15, g: 95, b: 210 } }
  })
    .jpeg({ quality: 92 })
    .toBuffer();

  const dupBuf = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 210, g: 60, b: 60 } }
  })
    .jpeg({ quality: 85 })
    .toBuffer();

  assert.notEqual(uniqueBuf.length, dupBuf.length);

  fs.writeFileSync(path.join(mountDir, 'unique-hero.jpg'), uniqueBuf);
  fs.writeFileSync(path.join(mountDir, 'dup-a.jpg'), dupBuf);
  fs.writeFileSync(path.join(mountDir, 'dup-b.jpg'), dupBuf);

  // Create matching Cryptomator-sized .c9r files
  const uniqueCipherSize = expectedCryptomatorCipherSize(uniqueBuf.length);
  const dupCipherSize = expectedCryptomatorCipherSize(dupBuf.length);

  const uniqueCipherPath = 'd/BB/SUBDIR/ENC_UNIQUE_HERO.c9r';
  fs.writeFileSync(path.join(cipherDir, uniqueCipherPath), Buffer.alloc(uniqueCipherSize, 0xaa));
  fs.writeFileSync(
    path.join(cipherDir, 'd/BB/SUBDIR/ENC_DUP_1.c9r'),
    Buffer.alloc(dupCipherSize, 0xbb)
  );
  fs.writeFileSync(
    path.join(cipherDir, 'd/BB/SUBDIR/ENC_DUP_2.c9r'),
    Buffer.alloc(dupCipherSize, 0xcc)
  );

  const db = new VaultDatabase(path.join(dataDir, 'index.db'), crypto.randomBytes(32).toString('hex'));
  const thumbStore = new EncryptedThumbnailStore(path.join(dataDir, 'thumbs'), crypto.randomBytes(32));
  const plainScanner = new PlainMediaScanner(db, thumbStore, { concurrency: 2, batchSize: 10 });

  const vault = db.createVault({
    name: 'M5 Mapping Vault',
    cipherRootPath: cipherDir,
    mountPointPath: mountDir
  });

  // 2. Plain scan auto-triggers fast single-file cipher mapping
  await plainScanner.scan(vault.id);
  const queried = db.queryMedia({ vaultId: vault.id });
  assert.equal(queried.total, 3);

  const hero = queried.items.find((i) => i.fileName === 'unique-hero.jpg')!;
  const dupA = queried.items.find((i) => i.fileName === 'dup-a.jpg')!;
  const dupB = queried.items.find((i) => i.fileName === 'dup-b.jpg')!;

  assert.ok(hero.cipherMapping, 'Unique photo must be mapped automatically');
  assert.equal(hero.cipherMapping.cipherRelPath, uniqueCipherPath);
  assert.equal(hero.cipherMapping.confidence, 'exact');
  assert.equal(hero.cipherMapping.candidateCount, 1);

  assert.ok(dupA.cipherMapping && dupB.cipherMapping);
  assert.equal(dupA.cipherMapping.confidence, 'candidate', 'Same-size files must be marked candidate');
  assert.equal(dupA.cipherMapping.candidateCount, 2);
  assert.notEqual(dupA.cipherMapping.cipherRelPath, dupB.cipherMapping.cipherRelPath);

  // 3. Verify explicit syncVaultCipherMappingsFast counts
  const syncRes = await syncVaultCipherMappingsFast(db, vault.id);
  assert.equal(syncRes.matchedExact, 1);
  assert.equal(syncRes.matchedCandidate, 2);
  assert.equal(syncRes.unmatched, 0);

  // 4. Verify on-demand download guide contains target .c9r + essential vault metadata
  const guide = await buildOnDemandDownloadGuide(db, vault.id, hero.id);
  assert.ok(guide);
  assert.equal(guide.targetCipherPath, uniqueCipherPath);
  assert.ok(guide.requiredMetaPaths.includes('vault.cryptomator'));
  assert.ok(guide.requiredMetaPaths.includes('masterkey.cryptomator'));
  assert.ok(guide.requiredMetaPaths.includes('d/AA/ROOTDIR/dir.c9r'));

  // 5. Verify ChangeBatch reverse lookup: shows matchedPlainName when unlocked, hides when locked
  const hiddenMount = path.join(root, 'mount-hidden');
  fs.renameSync(mountDir, hiddenMount);
  const batchRes = await generateCipherChangeBatch(db, vault.id);
  assert.ok(batchRes.batch);

  const detailUnlocked = db.getChangeBatchDetail(batchRes.batch.id, true)!;
  const heroDiffUnlocked = detailUnlocked.cipherDiffs.find((d) => d.cipherRelPath === uniqueCipherPath)!;
  assert.equal(heroDiffUnlocked.matchedPlainName, 'unique-hero.jpg');
  assert.equal(heroDiffUnlocked.matchedConfidence, 'exact');

  const detailLocked = db.getChangeBatchDetail(batchRes.batch.id, false)!;
  const heroDiffLocked = detailLocked.cipherDiffs.find((d) => d.cipherRelPath === uniqueCipherPath)!;
  assert.equal(heroDiffLocked.matchedPlainName, null, 'Plaintext name must be hidden when locked');

  // 6. Verify autoPlaceDownloadedCipherFiles (lock gate, exact placement, no-overwrite, corrupted, unmatched)
  db.confirmChangeBatchUploaded(batchRes.batch.id, '云端完整基线');
  const downloadsDir = path.join(root, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });

  // Save a cloud copy of uniqueCipherPath, then delete it from local cipherDir
  const heroOriginalBuf = fs.readFileSync(path.join(cipherDir, uniqueCipherPath));
  fs.writeFileSync(path.join(downloadsDir, 'ENC_UNIQUE_HERO.c9r'), heroOriginalBuf);
  fs.rmSync(path.join(cipherDir, uniqueCipherPath));
  assert.equal(fs.existsSync(path.join(cipherDir, uniqueCipherPath)), false);

  // Copy ENC_DUP_1.c9r (already exists locally -> should be skipped without overwriting)
  fs.copyFileSync(
    path.join(cipherDir, 'd/BB/SUBDIR/ENC_DUP_1.c9r'),
    path.join(downloadsDir, 'ENC_DUP_1.c9r')
  );
  // Write a corrupted ENC_DUP_2.c9r (wrong content/size -> should be flagged corrupted)
  fs.writeFileSync(path.join(downloadsDir, 'ENC_DUP_2.c9r'), Buffer.from('truncated-bad-data'));
  // Write an unknown .c9r file (-> should be flagged unmatched)
  fs.writeFileSync(path.join(downloadsDir, 'UNKNOWN_XYZ.c9r'), Buffer.from('mystery'));

  // 6a. Must refuse when vault is unlocked
  fs.renameSync(hiddenMount, mountDir);
  await assert.rejects(
    () => autoPlaceDownloadedCipherFiles(db, vault.id, [downloadsDir]),
    /锁定保险库/
  );

  // 6b. Lock vault and run auto-place
  fs.renameSync(mountDir, hiddenMount);
  const placeRes = await autoPlaceDownloadedCipherFiles(db, vault.id, [downloadsDir]);
  assert.equal(placeRes.placedCount, 1);
  assert.equal(placeRes.skippedExistsCount, 1);
  assert.equal(placeRes.corruptedCount, 1);
  assert.equal(placeRes.unmatchedCount, 1);
  assert.equal(fs.existsSync(path.join(cipherDir, uniqueCipherPath)), true);
  assert.deepEqual(fs.readFileSync(path.join(cipherDir, uniqueCipherPath)), heroOriginalBuf);

  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('✅ All M5 single-file Cryptomator mapping, download guide & auto-place tests passed!');
}

main().catch((err) => {
  console.error('❌ M5 mapping test failed:', err);
  process.exit(1);
});
