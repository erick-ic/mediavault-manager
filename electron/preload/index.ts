import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  CloudAuditProgress,
  CreateVaultInput,
  MediaQueryOptions,
  MediaVaultAPI,
  OffloadQueueAction,
  ScanProgress,
  SpotCheckProgress,
  UpdateVaultInput,
  VaultWithStatus,
  VerificationProgress
} from '../../shared/types';

const api: MediaVaultAPI = {
  listVaults: () => ipcRenderer.invoke('vault:list'),
  addVault: (input: CreateVaultInput) => ipcRenderer.invoke('vault:add', input),
  updateVault: (input: UpdateVaultInput) => ipcRenderer.invoke('vault:update', input),
  removeVault: (vaultId: string) => ipcRenderer.invoke('vault:remove', vaultId),
  reorderVaults: (orderedIds: string[]) => ipcRenderer.invoke('vault:reorder', orderedIds),
  refreshVaultStatus: (vaultId: string) => ipcRenderer.invoke('vault:refresh-status', vaultId),
  getMountPrefixDefaults: () => ipcRenderer.invoke('vault:mount-prefixes'),

  pickDirectory: (title: string) => ipcRenderer.invoke('dialog:pick-directory', title),
  pickCipherFiles: (title: string) => ipcRenderer.invoke('dialog:pick-cipher-files', title),
  pickImportMediaFiles: (title: string) => ipcRenderer.invoke('dialog:pick-import-media', title),
  pickCoverImage: (title: string) => ipcRenderer.invoke('dialog:pick-cover-image', title),
  listVaultImportDirs: (vaultId: string) => ipcRenderer.invoke('vault:list-import-dirs', vaultId),
  importFilesToVault: (vaultId: string, sourcePaths: string[], targetSubDir?: string) =>
    ipcRenderer.invoke('vault:import-media', vaultId, sourcePaths, targetSubDir),
  moveMediaFiles: (vaultId: string, mediaIds: string[], targetSubDir?: string) =>
    ipcRenderer.invoke('vault:move-media', vaultId, mediaIds, targetSubDir),
  revealMediaInFinder: (vaultId: string, mediaId: string) =>
    ipcRenderer.invoke('shell:reveal-media', vaultId, mediaId),
  openMediaWithSystemPlayer: (vaultId: string, mediaId: string) =>
    ipcRenderer.invoke('shell:open-media', vaultId, mediaId),
  openExternalUrl: (url: string) => ipcRenderer.invoke('shell:open-external-url', url),
  revealCipherRootInFinder: (vaultId: string) => ipcRenderer.invoke('shell:reveal-cipher', vaultId),

  startPlainScan: (vaultId: string, forceRebuild = false) =>
    ipcRenderer.invoke('scan:start-plain', vaultId, forceRebuild),
  pausePlainScan: (vaultId: string) => ipcRenderer.invoke('scan:pause-plain', vaultId),
  getScanProgress: (vaultId: string) => ipcRenderer.invoke('scan:get-progress', vaultId),

  onScanProgress: (callback: (progress: ScanProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: ScanProgress) => callback(progress);
    ipcRenderer.on('scan:progress', handler);
    return () => ipcRenderer.removeListener('scan:progress', handler);
  },

  onVaultStatusChanged: (callback: (vault: VaultWithStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, vault: VaultWithStatus) => callback(vault);
    ipcRenderer.on('vault:status-changed', handler);
    return () => ipcRenderer.removeListener('vault:status-changed', handler);
  },

  queryMedia: (options: MediaQueryOptions) => ipcRenderer.invoke('media:query', options),
  getVaultStats: (vaultId: string) => ipcRenderer.invoke('media:stats', vaultId),

  toggleFavorite: (mediaId: string) => ipcRenderer.invoke('media:toggle-favorite', mediaId),
  updateMediaSourceUrl: (mediaId: string, sourceUrl: string | null) =>
    ipcRenderer.invoke('media:update-source-url', mediaId, sourceUrl),
  fetchMediaCoverFromSourceUrl: (mediaId: string) =>
    ipcRenderer.invoke('media:fetch-cover-from-url', mediaId),
  setMediaCustomCover: (mediaId: string, imagePath: string) =>
    ipcRenderer.invoke('media:set-custom-cover', mediaId, imagePath),
  clearMediaCustomCover: (mediaId: string) => ipcRenderer.invoke('media:clear-custom-cover', mediaId),
  listTags: (vaultId: string) => ipcRenderer.invoke('tags:list', vaultId),
  createTag: (name: string, color: string) => ipcRenderer.invoke('tags:create', name, color),
  deleteTag: (tagId: string) => ipcRenderer.invoke('tags:delete', tagId),
  setMediaTags: (mediaId: string, tagIds: string[]) =>
    ipcRenderer.invoke('media:set-tags', mediaId, tagIds),
  getDuplicateGroups: (vaultId: string) => ipcRenderer.invoke('media:duplicates', vaultId),
  deleteMediaFiles: (vaultId: string, mediaIds: string[], mode: 'trash' | 'unlink' = 'trash') =>
    ipcRenderer.invoke('media:delete-files', vaultId, mediaIds, mode),
  dismissMissingMedia: (vaultId: string, mediaIds: string[]) =>
    ipcRenderer.invoke('media:dismiss-missing', vaultId, mediaIds),

  listChangeBatches: (vaultId: string) => ipcRenderer.invoke('batch:list', vaultId),
  getChangeBatchDetail: (batchId: string) => ipcRenderer.invoke('batch:detail', batchId),
  createChangeBatch: (vaultId: string, allowUnlocked = false) =>
    ipcRenderer.invoke('batch:create', vaultId, allowUnlocked),
  confirmChangeBatchUploaded: (batchId: string, userNote?: string) =>
    ipcRenderer.invoke('batch:confirm-uploaded', batchId, userNote),
  cancelChangeBatch: (batchId: string) => ipcRenderer.invoke('batch:cancel', batchId),
  exportBatchCipherManifest: (batchId: string) =>
    ipcRenderer.invoke('batch:export-manifest', batchId),
  stageBatchUploadDir: (batchId: string) =>
    ipcRenderer.invoke('batch:stage-upload-dir', batchId),
  revealCipherFileInFinder: (vaultId: string, cipherRelPath: string) =>
    ipcRenderer.invoke('shell:reveal-cipher-file', vaultId, cipherRelPath),
  revealExportedFileInFinder: (filePath: string) =>
    ipcRenderer.invoke('shell:reveal-exported-file', filePath),

  listConfirmedSnapshots: (vaultId: string) => ipcRenderer.invoke('verify:snapshots', vaultId),
  verifyLocalCipherIntegrity: (vaultId: string, snapshotId?: string) =>
    ipcRenderer.invoke('verify:local', vaultId, snapshotId),
  verifyRestoreStagingDir: (vaultId: string, snapshotId: string, stagingDir: string) =>
    ipcRenderer.invoke('verify:restore-staging', vaultId, snapshotId, stagingDir),
  onVerificationProgress: (callback: (progress: VerificationProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: VerificationProgress) =>
      callback(progress);
    ipcRenderer.on('verify:progress', handler);
    return () => ipcRenderer.removeListener('verify:progress', handler);
  },
  inspectVaultTopology: (vaultId: string, customDir?: string) =>
    ipcRenderer.invoke('verify:topology', vaultId, customDir),
  exportVaultSkeleton: (vaultId: string) => ipcRenderer.invoke('verify:export-skeleton', vaultId),
  restoreVaultSkeleton: (
    vaultId: string,
    options?: { targetDir?: string; overwriteExisting?: boolean }
  ) => ipcRenderer.invoke('verify:restore-skeleton', vaultId, options),
  getCloudAuditPlan: (vaultId: string, sampleCount = 6) =>
    ipcRenderer.invoke('verify:cloud-audit-plan', vaultId, sampleCount),
  verifyCloudAuditDownloads: (
    vaultId: string,
    sourcePaths: string[],
    options?: { skeletonOnly?: boolean }
  ) => ipcRenderer.invoke('verify:cloud-audit-check', vaultId, sourcePaths, options),
  cancelCloudAudit: (vaultId: string) => ipcRenderer.invoke('verify:cloud-audit-cancel', vaultId),
  onCloudAuditProgress: (callback: (progress: CloudAuditProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: CloudAuditProgress) =>
      callback(progress);
    ipcRenderer.on('verify:cloud-audit-progress', handler);
    return () => ipcRenderer.removeListener('verify:cloud-audit-progress', handler);
  },
  analyzeCloudFilesForDeletion: (vaultId: string, sourcePaths: string[]) =>
    ipcRenderer.invoke('verify:cloud-delete-analyze', vaultId, sourcePaths),
  spotCheckRestoredMedia: (vaultId: string, unlockedDir: string, sampleLimit = 20) =>
    ipcRenderer.invoke('verify:spot-check', vaultId, unlockedDir, sampleLimit),
  onSpotCheckProgress: (callback: (progress: SpotCheckProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: SpotCheckProgress) =>
      callback(progress);
    ipcRenderer.on('verify:spot-check-progress', handler);
    return () => ipcRenderer.removeListener('verify:spot-check-progress', handler);
  },
  listVerificationHistory: (vaultId: string) => ipcRenderer.invoke('verify:history', vaultId),
  autoPlaceDownloadedCiphers: (vaultId: string, sourcePaths: string[]) =>
    ipcRenderer.invoke('verify:auto-place-ciphers', vaultId, sourcePaths),
  exportEncryptedDbBackup: (passphrase: string) =>
    ipcRenderer.invoke('db:export-backup', passphrase),
  importEncryptedDbBackup: (passphrase: string) =>
    ipcRenderer.invoke('db:import-backup', passphrase),

  syncMediaCipherMappings: (vaultId: string) => ipcRenderer.invoke('mapping:sync', vaultId),
  getOnDemandDownloadGuide: (vaultId: string, mediaId: string) =>
    ipcRenderer.invoke('mapping:download-guide', vaultId, mediaId),
  getBatchOnDemandDownloadGuide: (vaultId: string, mediaIds?: string[]) =>
    ipcRenderer.invoke('mapping:batch-download-guide', vaultId, mediaIds),

  getOffloadQueueActions: (vaultId: string) => ipcRenderer.invoke('offload:queue-actions', vaultId),
  getOffloadQueueDetail: (vaultId: string) => ipcRenderer.invoke('offload:queue-detail', vaultId),
  addToOffloadQueue: (
    vaultId: string,
    mediaIds: string[],
    action: OffloadQueueAction = 'offload'
  ) => ipcRenderer.invoke('offload:queue-add', vaultId, mediaIds, action),
  removeFromOffloadQueue: (vaultId: string, mediaIds: string[]) =>
    ipcRenderer.invoke('offload:queue-remove', vaultId, mediaIds),
  clearOffloadQueue: (vaultId: string) => ipcRenderer.invoke('offload:queue-clear', vaultId),
  executeOffloadQueue: (vaultId: string) => ipcRenderer.invoke('offload:queue-execute', vaultId),
  requestOffloadQueueReveal: (vaultId: string) =>
    ipcRenderer.invoke('offload:queue-request-reveal', vaultId),
  revokeOffloadQueueReveal: (vaultId: string) =>
    ipcRenderer.invoke('offload:queue-revoke-reveal', vaultId),
  previewOffloadMedia: (vaultId: string, mediaIds: string[]) =>
    ipcRenderer.invoke('offload:preview', vaultId, mediaIds),
  offloadMediaToCloud: (vaultId: string, mediaIds: string[]) =>
    ipcRenderer.invoke('offload:execute', vaultId, mediaIds),
  permanentlyDeleteCloudOrMissingMedia: (vaultId: string, mediaIds: string[]) =>
    ipcRenderer.invoke('media:delete-cloud-or-missing', vaultId, mediaIds),
  getRetainedManifestSummary: (vaultId: string) =>
    ipcRenderer.invoke('manifest:retained-summary', vaultId),
  exportRetainedManifest: (vaultId: string) =>
    ipcRenderer.invoke('manifest:export-retained', vaultId),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke('settings:update', patch),
  clearThumbnailMemoryCache: () => ipcRenderer.invoke('app:clear-thumb-cache'),
  openAppDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
  getAppInfo: () => ipcRenderer.invoke('app:info')
};

contextBridge.exposeInMainWorld('mediaVault', api);
