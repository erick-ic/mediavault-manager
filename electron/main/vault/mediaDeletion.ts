import fs from 'node:fs';
import path from 'node:path';
import type { DeleteMediaResult } from '../../../shared/types';
import { safeLog } from '../security/logger';
import type { VaultDatabase } from '../storage/database';
import type { EncryptedThumbnailStore } from '../storage/thumbnailStore';
import { inspectVaultStatus } from './vaultManager';

/**
 * Safely deletes user-confirmed media files by moving them to Trash (via injected trashFn).
 * Never auto-deletes; always verifies vault is unlocked and path stays strictly inside mountPointPath.
 */
export async function safeDeleteMediaFiles(
  db: VaultDatabase,
  thumbStore: EncryptedThumbnailStore,
  vaultId: string,
  mediaIds: string[],
  trashFn: (fullPath: string) => Promise<void>
): Promise<DeleteMediaResult> {
  const vault = db.getVault(vaultId);
  if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') {
    throw new Error('保险库未解锁，无法执行删除操作');
  }

  const mountRoot = path.resolve(vault.mountPointPath);
  const deletedIds: string[] = [];
  const failedIds: string[] = [];

  for (const mediaId of mediaIds) {
    const item = db.getMediaById(mediaId);
    if (!item || item.vaultId !== vaultId || item.lifecycleState !== 'active') {
      failedIds.push(mediaId);
      continue;
    }

    const fullPath = path.resolve(mountRoot, item.relativePath);
    if (!fullPath.startsWith(mountRoot + path.sep)) {
      failedIds.push(mediaId);
      continue;
    }

    try {
      if (fs.existsSync(fullPath)) {
        await trashFn(fullPath);
      }
      deletedIds.push(mediaId);
      thumbStore.delete(mediaId);
    } catch (err) {
      failedIds.push(mediaId);
      safeLog.error('MediaDeletion', 'Failed to trash media item', err);
    }
  }

  if (deletedIds.length > 0) {
    db.markMediaDeleted(vaultId, deletedIds);
    safeLog.info('MediaDeletion', 'Moved user-confirmed media files to Trash', {
      vaultId,
      deletedCount: deletedIds.length,
      failedCount: failedIds.length
    });
  }

  return { deletedIds, failedIds };
}
