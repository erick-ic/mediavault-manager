import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  CreateVaultInput,
  MediaQueryOptions,
  MediaVaultAPI,
  ScanProgress,
  UpdateVaultInput,
  VaultWithStatus
} from '../../shared/types';

const api: MediaVaultAPI = {
  listVaults: () => ipcRenderer.invoke('vault:list'),
  addVault: (input: CreateVaultInput) => ipcRenderer.invoke('vault:add', input),
  updateVault: (input: UpdateVaultInput) => ipcRenderer.invoke('vault:update', input),
  removeVault: (vaultId: string) => ipcRenderer.invoke('vault:remove', vaultId),
  reorderVaults: (orderedIds: string[]) => ipcRenderer.invoke('vault:reorder', orderedIds),
  refreshVaultStatus: (vaultId: string) => ipcRenderer.invoke('vault:refresh-status', vaultId),

  pickDirectory: (title: string) => ipcRenderer.invoke('dialog:pick-directory', title),
  pickCipherFiles: (title: string) => ipcRenderer.invoke('dialog:pick-cipher-files', title),
  revealMediaInFinder: (vaultId: string, mediaId: string) =>
    ipcRenderer.invoke('shell:reveal-media', vaultId, mediaId),
  openMediaWithSystemPlayer: (vaultId: string, mediaId: string) =>
    ipcRenderer.invoke('shell:open-media', vaultId, mediaId),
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
  revealCipherFileInFinder: (vaultId: string, cipherRelPath: string) =>
    ipcRenderer.invoke('shell:reveal-cipher-file', vaultId, cipherRelPath),
  revealExportedFileInFinder: (filePath: string) =>
    ipcRenderer.invoke('shell:reveal-exported-file', filePath),

  listConfirmedSnapshots: (vaultId: string) => ipcRenderer.invoke('verify:snapshots', vaultId),
  verifyLocalCipherIntegrity: (vaultId: string, snapshotId?: string) =>
    ipcRenderer.invoke('verify:local', vaultId, snapshotId),
  verifyRestoreStagingDir: (vaultId: string, snapshotId: string, stagingDir: string) =>
    ipcRenderer.invoke('verify:restore-staging', vaultId, snapshotId, stagingDir),
  spotCheckRestoredMedia: (unlockedDir: string, sampleLimit = 20) =>
    ipcRenderer.invoke('verify:spot-check', unlockedDir, sampleLimit),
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

  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke('settings:update', patch),
  clearThumbnailMemoryCache: () => ipcRenderer.invoke('app:clear-thumb-cache'),
  openAppDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
  getAppInfo: () => ipcRenderer.invoke('app:info')
};

contextBridge.exposeInMainWorld('mediaVault', api);
