export type VaultLockState = 'unlocked' | 'locked' | 'path_missing';

export type MediaType = 'photo' | 'video';

export type MediaLifecycleState = 'active' | 'missing' | 'deleted';

export type MediaBackupState = 'unbacked_up' | 'in_batch' | 'backed_up_confirmed';

export interface VaultRecord {
  id: string;
  name: string;
  cipherRootPath: string;
  mountPointPath: string;
  lastPlainScanAt: string | null;
  lastCipherScanAt: string | null;
  createdAt: string;
}

export interface VaultWithStatus extends VaultRecord {
  lockState: VaultLockState;
  cipherRootExists: boolean;
  hasVaultConfigFile: boolean;
}

export interface CreateVaultInput {
  name: string;
  cipherRootPath: string;
  mountPointPath: string;
}

export interface UpdateVaultInput {
  id: string;
  name: string;
  cipherRootPath: string;
  mountPointPath: string;
}

export interface TagRecord {
  id: string;
  name: string;
  color: string;
  mediaCount: number;
}

export type CipherMatchConfidence = 'exact' | 'candidate';

export interface MediaCipherMapping {
  mediaId: string;
  cipherRelPath: string;
  cipherFileSize: number;
  cipherSha256: string | null;
  confidence: CipherMatchConfidence;
  candidateCount: number;
  updatedAt: string;
}

export interface MappingSyncResult {
  totalActiveMedia: number;
  matchedExact: number;
  matchedCandidate: number;
  unmatched: number;
}

export interface OnDemandDownloadGuide {
  mediaFileName: string;
  targetCipherPath: string;
  targetCipherSize: number;
  confidence: CipherMatchConfidence;
  candidateCount: number;
  requiredMetaPaths: string[];
  copyableText: string;
}

export interface MediaItem {
  id: string;
  vaultId: string;
  relativePath: string;
  fileName: string;
  mediaType: MediaType;
  mimeExt: string;
  fileSize: number;
  mtimeMs: number;
  contentSha256: string | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  createdAt: string;
  modifiedAt: string;
  firstSeenAt: string;
  isFavorite: boolean;
  lifecycleState: MediaLifecycleState;
  backupState: MediaBackupState;
  lastBatchId: string | null;
  lastBatchNumber: number | null;
  hasThumbnail: boolean;
  tags: TagRecord[];
  cipherMapping: MediaCipherMapping | null;
}

export type MediaFilterCategory =
  | 'all'
  | 'photos'
  | 'videos'
  | 'favorites'
  | 'recent'
  | 'unbacked_up'
  | 'missing';

export type MediaSortBy = 'modifiedAt' | 'createdAt' | 'fileSize' | 'fileName' | 'format';
export type SortOrder = 'asc' | 'desc';

export interface MediaQueryOptions {
  vaultId: string;
  category?: MediaFilterCategory;
  tagId?: string | null;
  search?: string;
  sortBy?: MediaSortBy;
  sortOrder?: SortOrder;
  limit?: number;
  offset?: number;
}

export interface MediaQueryResult {
  items: MediaItem[];
  total: number;
}

export interface DuplicateGroup {
  contentSha256: string;
  fileSize: number;
  reclaimableBytes: number;
  items: MediaItem[];
}

export interface DeleteMediaResult {
  deletedIds: string[];
  failedIds: string[];
}

export interface VaultStats {
  totalCount: number;
  photoCount: number;
  videoCount: number;
  totalBytes: number;
  unbackedUpCount: number;
  unbackedUpBytes: number;
  inBatchCount: number;
  backedUpCount: number;
  missingCount: number;
  favoriteCount: number;
  duplicateGroupCount: number;
  pendingBatchCount: number;
  lastConfirmedUploadAt: string | null;
}

export type ChangeBatchStatus = 'pending_upload' | 'confirmed_uploaded' | 'cancelled';
export type CipherDiffType = 'added' | 'modified' | 'deleted';

export interface ChangeBatchSummary {
  id: string;
  vaultId: string;
  batchNumber: number;
  baseSnapshotId: string | null;
  targetSnapshotId: string;
  status: ChangeBatchStatus;
  plainCount: number;
  cipherAddedCount: number;
  cipherModifiedCount: number;
  cipherDeletedCount: number;
  cipherUploadBytes: number;
  userNote: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

export interface BatchCipherDiffItem {
  id: string;
  batchId: string;
  cipherRelPath: string;
  diffType: CipherDiffType;
  fileSize: number;
  cipherSha256: string | null;
  isCriticalMeta: boolean;
  matchedPlainName?: string | null;
  matchedMediaId?: string | null;
  matchedConfidence?: CipherMatchConfidence | null;
}

export interface ChangeBatchDetail {
  batch: ChangeBatchSummary;
  cipherDiffs: BatchCipherDiffItem[];
  linkedMedia: MediaItem[];
  linkedMediaHiddenBecauseLocked: boolean;
}

export interface CreateChangeBatchResult {
  batch: ChangeBatchSummary | null;
  noChanges: boolean;
  blockedBecauseUnlocked?: boolean;
  blockedBecausePending?: boolean;
  existingPendingBatchId?: string;
  message: string;
}

export interface ConfirmedSnapshotInfo {
  snapshotId: string;
  batchId: string;
  batchNumber: number;
  totalFiles: number;
  totalBytes: number;
  confirmedAt: string;
  userNote: string | null;
}

export type VerificationItemStatus = 'ok' | 'missing' | 'corrupted' | 'extra';
export type VerificationMode = 'local_check' | 'restore_staging';

export interface VerificationIssueItem {
  cipherRelPath: string;
  status: Exclude<VerificationItemStatus, 'ok'>;
  isCriticalMeta: boolean;
  expectedSize: number | null;
  actualSize: number | null;
  reason: string;
}

export interface VerificationOkItem {
  cipherRelPath: string;
  isCriticalMeta: boolean;
  fileSize: number;
}

export interface VerificationReport {
  id: string;
  vaultId: string;
  snapshotId: string;
  batchNumber: number;
  targetDir: string;
  mode: VerificationMode;
  overallStatus: 'ok' | 'issues_found';
  okCount: number;
  missingCount: number;
  corruptedCount: number;
  extraCount: number;
  okItems: VerificationOkItem[];
  issues: VerificationIssueItem[];
  createdAt: string;
}

export interface VerificationHistoryRecord {
  id: string;
  vaultId: string;
  snapshotId: string;
  batchNumber: number;
  mode: VerificationMode;
  overallStatus: 'ok' | 'issues_found';
  okCount: number;
  missingCount: number;
  corruptedCount: number;
  extraCount: number;
  createdAt: string;
}

export interface SpotCheckResult {
  totalFound: number;
  checkedCount: number;
  readableCount: number;
  unreadableCount: number;
  unreadablePaths: string[];
}

export type AutoPlaceItemStatus = 'placed' | 'already_exists' | 'unmatched' | 'corrupted';

export interface AutoPlaceItemResult {
  sourceFileName: string;
  targetCipherRelPath: string | null;
  status: AutoPlaceItemStatus;
  reason: string;
}

export interface AutoPlaceCipherResult {
  placedCount: number;
  skippedExistsCount: number;
  unmatchedCount: number;
  corruptedCount: number;
  items: AutoPlaceItemResult[];
}

export type ScanPhase =
  | 'idle'
  | 'discovering'
  | 'indexing'
  | 'finalizing'
  | 'paused'
  | 'completed'
  | 'error';

export interface ScanProgress {
  vaultId: string;
  phase: ScanPhase;
  totalFiles: number;
  processedFiles: number;
  skippedFiles: number;
  addedFiles: number;
  updatedFiles: number;
  movedFiles: number;
  missingFiles: number;
  errorFiles: number;
  message?: string;
}

export type ThemeMode = 'system' | 'light' | 'dark';

export type AccentColorKey =
  | 'ink'
  | 'blue'
  | 'indigo'
  | 'violet'
  | 'klein'
  | 'emerald'
  | 'cyan'
  | 'orange'
  | 'pink'
  | 'rose'
  | 'slate'
  | 'custom';

export type GlassPreset = 'minimal' | 'subtle' | 'standard' | 'crystal' | 'custom';

export interface LiquidGlassSettings {
  preset: GlassPreset;
  blurPx: number;
  opacity: number;
  saturation: number;
  specular: number;
}

export interface StatusDotColors {
  missing: string;
  unbackedUp: string;
  inBatch: string;
  backedUp: string;
}

export interface AppSettings {
  themeMode: ThemeMode;
  accentColor: AccentColorKey;
  customAccentHex: string;
  liquidGlass: LiquidGlassSettings;
  scanConcurrency: number;
  unbackedReminderDays: number;
  spotCheckSampleLimit: number;
  splashDurationMs: number;
  dotColors: StatusDotColors;
}

export interface AppRuntimeInfo {
  appVersion: string;
  dataDir: string;
  platform: string;
}

export interface MediaVaultAPI {
  // Vault management
  listVaults: () => Promise<VaultWithStatus[]>;
  addVault: (input: CreateVaultInput) => Promise<VaultWithStatus>;
  updateVault: (input: UpdateVaultInput) => Promise<VaultWithStatus>;
  removeVault: (vaultId: string) => Promise<void>;
  reorderVaults: (orderedIds: string[]) => Promise<void>;
  refreshVaultStatus: (vaultId: string) => Promise<VaultWithStatus>;

  // Directory picker & Finder integration
  pickDirectory: (title: string) => Promise<string | null>;
  pickCipherFiles: (title: string) => Promise<string[]>;
  revealMediaInFinder: (vaultId: string, mediaId: string) => Promise<boolean>;
  openMediaWithSystemPlayer: (vaultId: string, mediaId: string) => Promise<boolean>;
  revealCipherRootInFinder: (vaultId: string) => Promise<boolean>;

  // Media scanning
  startPlainScan: (vaultId: string, forceRebuild?: boolean) => Promise<ScanProgress>;
  pausePlainScan: (vaultId: string) => Promise<void>;
  getScanProgress: (vaultId: string) => Promise<ScanProgress>;
  onScanProgress: (callback: (progress: ScanProgress) => void) => () => void;
  onVaultStatusChanged: (callback: (vault: VaultWithStatus) => void) => () => void;

  // Media querying & stats
  queryMedia: (options: MediaQueryOptions) => Promise<MediaQueryResult>;
  getVaultStats: (vaultId: string) => Promise<VaultStats>;

  // M2: Favorites, Tags & Duplicates
  toggleFavorite: (mediaId: string) => Promise<boolean>;
  listTags: (vaultId: string) => Promise<TagRecord[]>;
  createTag: (name: string, color: string) => Promise<TagRecord>;
  deleteTag: (tagId: string) => Promise<void>;
  setMediaTags: (mediaId: string, tagIds: string[]) => Promise<TagRecord[]>;
  getDuplicateGroups: (vaultId: string) => Promise<DuplicateGroup[]>;
  deleteMediaFiles: (
    vaultId: string,
    mediaIds: string[],
    mode?: 'trash' | 'unlink'
  ) => Promise<DeleteMediaResult>;
  dismissMissingMedia: (vaultId: string, mediaIds: string[]) => Promise<number>;

  // M3: Cipher Change Batches & Index Linkage
  listChangeBatches: (vaultId: string) => Promise<ChangeBatchSummary[]>;
  getChangeBatchDetail: (batchId: string) => Promise<ChangeBatchDetail | null>;
  createChangeBatch: (vaultId: string, allowUnlocked?: boolean) => Promise<CreateChangeBatchResult>;
  confirmChangeBatchUploaded: (batchId: string, userNote?: string) => Promise<ChangeBatchSummary>;
  cancelChangeBatch: (batchId: string) => Promise<ChangeBatchSummary>;
  exportBatchCipherManifest: (batchId: string) => Promise<string | null>;
  revealCipherFileInFinder: (vaultId: string, cipherRelPath: string) => Promise<boolean>;
  revealExportedFileInFinder: (filePath: string) => Promise<boolean>;

  // M4: Restore Verification, Spot Check & Encrypted DB Migration
  listConfirmedSnapshots: (vaultId: string) => Promise<ConfirmedSnapshotInfo[]>;
  verifyLocalCipherIntegrity: (vaultId: string, snapshotId?: string) => Promise<VerificationReport>;
  verifyRestoreStagingDir: (
    vaultId: string,
    snapshotId: string,
    stagingDir: string
  ) => Promise<VerificationReport>;
  spotCheckRestoredMedia: (unlockedDir: string, sampleLimit?: number) => Promise<SpotCheckResult>;
  listVerificationHistory: (vaultId: string) => Promise<VerificationHistoryRecord[]>;
  autoPlaceDownloadedCiphers: (
    vaultId: string,
    sourcePaths: string[]
  ) => Promise<AutoPlaceCipherResult>;
  exportEncryptedDbBackup: (passphrase: string) => Promise<string | null>;
  importEncryptedDbBackup: (passphrase: string) => Promise<boolean>;

  // Single-file media <-> cipher mapping & on-demand download guide
  syncMediaCipherMappings: (vaultId: string) => Promise<MappingSyncResult>;
  getOnDemandDownloadGuide: (
    vaultId: string,
    mediaId: string
  ) => Promise<OnDemandDownloadGuide | null>;

  // App Settings & Maintenance
  getSettings: () => Promise<AppSettings>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  clearThumbnailMemoryCache: () => Promise<number>;
  openAppDataDir: () => Promise<boolean>;
  getAppInfo: () => Promise<AppRuntimeInfo>;
}

declare global {
  interface Window {
    mediaVault: MediaVaultAPI;
  }
}
