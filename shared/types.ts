export type VaultLockState = 'unlocked' | 'locked' | 'path_missing';

export type MediaType = 'photo' | 'video' | 'audio' | 'file';

export type MediaLifecycleState = 'active' | 'missing' | 'deleted';

export type MediaStorageTier = 'local' | 'cloud_archived';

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
  isReadOnlyMount?: boolean;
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

export interface MountPrefixDefaults {
  fuseTPrefix: string;
  webdavPrefix: string;
  defaultPrefix: string;
  fuseTInstalled: boolean;
}

export interface VaultImportDirInfo {
  relPath: string;
  isNestedVault: boolean;
}

export interface ImportMediaResult {
  importedCount: number;
  renamedCount: number;
  skippedDuplicateCount: number;
  skippedIgnoredCount: number;
  failedCount: number;
  firstError?: string;
  totalBytes: number;
  targetSubDir: string;
}

export interface MoveMediaResult {
  movedCount: number;
  renamedCount: number;
  skippedSameDirCount: number;
  skippedIneligibleCount: number;
  failedCount: number;
  firstError?: string;
  targetSubDir: string;
  movedIds: string[];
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

export interface BatchDownloadGuideItem {
  mediaId: string;
  mediaFileName: string;
  storageTier: MediaStorageTier;
  lifecycleState: MediaLifecycleState;
  targetCipherPath: string;
  targetCipherSize: number;
  cipherSha256: string | null;
  confidence: CipherMatchConfidence;
}

export interface BatchOnDemandDownloadGuide {
  totalRequested: number;
  resolvableCount: number;
  unresolvableCount: number;
  totalCipherBytes: number;
  items: BatchDownloadGuideItem[];
  requiredMetaPaths: string[];
  copyableText: string;
}

export type OffloadSkipReason =
  | 'already_archived'
  | 'not_active'
  | 'not_backed_up'
  | 'missing_mapping'
  | 'ambiguous_mapping'
  | 'critical_meta'
  | 'not_in_confirmed_snapshot'
  | 'local_cipher_missing'
  | 'size_mismatch'
  | 'hash_mismatch';

export interface OffloadPreviewItem {
  mediaId: string;
  fileName: string;
  fileSize: number;
  cipherRelPath: string | null;
  cipherFileSize: number | null;
  eligible: boolean;
  skipReason?: OffloadSkipReason;
  skipMessage?: string;
}

export interface OffloadPreviewResult {
  vaultId: string;
  isLocked: boolean;
  hasPendingBatch: boolean;
  pendingBatchNumber: number | null;
  eligibleCount: number;
  reclaimableBytes: number;
  skippedCount: number;
  items: OffloadPreviewItem[];
}

export type OffloadQueueAction = 'offload' | 'delete';

export interface OffloadQueueItem {
  mediaId: string;
  action: OffloadQueueAction;
  queuedAt: string;
  fileName: string | null;
  relativePath: string | null;
  mediaType: MediaType;
  mimeExt: string;
  fileSize: number;
  hasThumbnail: boolean;
  cipherRelPath: string | null;
  cipherFileSize: number | null;
  eligible: boolean;
  skipReason?: OffloadSkipReason;
  skipMessage?: string;
}

export interface OffloadQueueDetail {
  vaultId: string;
  isLocked: boolean;
  plainHiddenBecauseLocked: boolean;
  hasPendingBatch: boolean;
  pendingBatchNumber: number | null;
  totalQueuedCount: number;
  offloadQueuedCount: number;
  deleteQueuedCount: number;
  eligibleCount: number;
  reclaimableBytes: number;
  skippedCount: number;
  items: OffloadQueueItem[];
}

export interface OffloadQueueRevealResult {
  granted: boolean;
  touchIdUnavailable?: boolean;
  reason?: string;
}

export interface OffloadExecuteResult {
  offloadedIds: string[];
  deletedIds?: string[];
  reclaimedBytes: number;
  deletedBytes?: number;
  pendingCloudDeleteCipherCount?: number;
  skipped: Array<{ mediaId: string; fileName: string; reason: string }>;
  retainedManifestPath: string | null;
}

export interface PermanentDeleteCloudResult {
  deletedIds: string[];
  failedIds: string[];
  pendingCloudDeleteCipherCount: number;
  retainedManifestPath: string | null;
}

export interface RetainedManifestEntry {
  mediaId: string;
  cipherRelPath: string | null;
  cipherFileSize: number | null;
  cipherSha256: string | null;
  contentSha256: string | null;
  fileSize: number;
  mediaType: MediaType;
  storageTier: MediaStorageTier;
  lifecycleState: Exclude<MediaLifecycleState, 'deleted'>;
  backupState: MediaBackupState;
  offloadedAt: string | null;
}

export interface RetainedManifestSummary {
  vaultId: string;
  vaultName: string;
  updatedAt: string;
  manifestFilePath: string;
  totalRetainedCount: number;
  totalRetainedBytes: number;
  localActiveCount: number;
  localActiveBytes: number;
  cloudArchivedCount: number;
  cloudArchivedBytes: number;
  missingCount: number;
  missingBytes: number;
  excludedDeletedCount: number;
  latestConfirmedBatchNumber: number | null;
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
  storageTier: MediaStorageTier;
  offloadedAt: string | null;
  backupState: MediaBackupState;
  lastBatchId: string | null;
  lastBatchNumber: number | null;
  hasThumbnail: boolean;
  hasCustomThumbnail: boolean;
  sourceUrl: string | null;
  tags: TagRecord[];
  cipherMapping: MediaCipherMapping | null;
}

export type MediaFilterCategory =
  | 'all'
  | 'photos'
  | 'videos'
  | 'audio'
  | 'files'
  | 'favorites'
  | 'recent'
  | 'unbacked_up'
  | 'cloud_archived'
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

export interface UpdateMediaSourceUrlResult {
  item: MediaItem | null;
  coverStatus: 'fetched' | 'kept_custom' | 'failed' | 'skipped';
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
  audioCount: number;
  fileCount: number;
  totalBytes: number;
  localActiveCount: number;
  localActiveBytes: number;
  cloudArchivedCount: number;
  cloudArchivedBytes: number;
  offloadQueueCount: number;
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

export interface SnapshotFolderSummary {
  totalFiles: number;
  totalBytes: number;
  folderCount: number;
  dFolderFiles: number;
  dFolderFolders: number;
  nonDFiles: Array<{ cipherRelPath: string; fileSize: number }>;
}

export interface ChangeBatchDetail {
  batch: ChangeBatchSummary;
  cipherDiffs: BatchCipherDiffItem[];
  linkedMedia: MediaItem[];
  linkedMediaHiddenBecauseLocked: boolean;
  snapshotSummary?: SnapshotFolderSummary;
}

export interface CreateChangeBatchResult {
  batch: ChangeBatchSummary | null;
  noChanges: boolean;
  blockedBecauseUnlocked?: boolean;
  blockedBecausePending?: boolean;
  existingPendingBatchId?: string;
  message: string;
}

export interface BatchUploadStagingResult {
  stagingDir: string;
  batchNumber: number;
  stagedCount: number;
  addedStagedCount: number;
  modifiedStagedCount: number;
  splitByDiffType: boolean;
  addedDirName: string | null;
  modifiedDirName: string | null;
  clonedCount: number;
  copiedCount: number;
  missingCount: number;
  deletedCount: number;
  totalBytes: number;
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
  offloadedCount?: number;
  systemNoiseCount?: number;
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
  offloadedCount?: number;
  systemNoiseCount?: number;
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
  hashVerifiedCount: number;
  hashMismatchPaths: string[];
}

export interface VerificationProgress {
  vaultId: string;
  mode: VerificationMode;
  processedFiles: number;
  totalFiles: number;
  processedBytes: number;
  totalBytes: number;
}

export type TopologyIssueSeverity = 'critical' | 'warning';

export type TopologyIssueCode =
  | 'missing_vault_config'
  | 'conflict_copy'
  | 'truncated_cipher'
  | 'orphan_long_name'
  | 'missing_dirid';

export interface VaultTopologyIssue {
  code: TopologyIssueCode;
  severity: TopologyIssueSeverity;
  cipherRelPath: string;
  reason: string;
}

export interface VaultTopologyReport {
  targetDir: string;
  scannedFiles: number;
  criticalMetaCount: number;
  criticalMetaBytes: number;
  status: 'healthy' | 'warnings' | 'critical';
  criticalCount: number;
  warningCount: number;
  issues: VaultTopologyIssue[];
  checkedAt: string;
}

export interface SkeletonExportResult {
  filePath: string;
  fileCount: number;
  rawBytes: number;
  archiveBytes: number;
  createdAt: string;
}

export interface SkeletonRestoreResult {
  archiveVaultName: string;
  archiveCreatedAt: string;
  totalInArchive: number;
  restoredCount: number;
  skippedExistsCount: number;
  overwrittenCount: number;
  corruptedInArchiveCount: number;
  targetDir: string;
}

export interface CloudAuditTargetItem {
  cipherRelPath: string;
  fileName: string;
  fileSize: number;
  isCriticalMeta: boolean;
  lastVerifiedAt: string | null;
  verifyCount: number;
  matchedPlainName: string | null;
  reasonTag: 'critical_meta' | 'newest_batch' | 'never_verified' | 'oldest_verified';
}

export interface CloudAuditPlan {
  hasSnapshot: boolean;
  snapshotId: string | null;
  batchNumber: number | null;
  totalCipherFiles: number;
  verifiedCipherFiles: number;
  coveragePercent: number;
  totalCriticalMeta: number;
  verifiedCriticalMeta: number;
  lastAuditAt: string | null;
  targets: CloudAuditTargetItem[];
  criticalMetaTargets?: CloudAuditTargetItem[];
}

export type CloudAuditCheckStatus = 'verified' | 'corrupted' | 'unmatched';

export interface CloudAuditCheckItem {
  sourceFileName: string;
  matchedCipherRelPath: string | null;
  matchedPlainName: string | null;
  isCriticalMeta: boolean;
  status: CloudAuditCheckStatus;
  expectedSize: number | null;
  actualSize: number;
  reason: string;
}

export interface CloudAuditProgress {
  vaultId: string;
  processedFiles: number;
  totalFiles: number;
  processedBytes: number;
  totalBytes: number;
}

export interface SpotCheckProgress {
  vaultId: string;
  phase: 'discovering' | 'checking';
  processedFiles: number;
  totalFiles: number;
  currentFileName: string | null;
}

export interface CloudAuditVerifyResult {
  mode: 'samples' | 'skeleton_only';
  batchNumber: number;
  verifiedCount: number;
  corruptedCount: number;
  unmatchedCount: number;
  totalCheckedBytes: number;
  durationMs: number;
  cancelled: boolean;
  skeletonTotalExpected: number | null;
  skeletonMissingPaths: string[];
  items: CloudAuditCheckItem[];
  updatedCoveragePercent: number;
  checkedAt: string;
}

export type CloudDeleteVerdict = 'keep' | 'safe_to_delete' | 'unknown';

export type CloudKeepReason =
  | 'critical_meta'
  | 'cloud_archived'
  | 'active_local'
  | 'pending_batch';

export interface CloudDeleteAnalysisItem {
  sourceFileName: string;
  actualSize: number;
  verdict: CloudDeleteVerdict;
  keepReason?: CloudKeepReason;
  matchedCipherRelPath: string | null;
  matchedPlainName: string | null;
  deletedInBatchNumber: number | null;
  reason: string;
}

export interface CloudDeleteAnalysisResult {
  baselineBatchNumber: number | null;
  totalScanned: number;
  keepCount: number;
  safeToDeleteCount: number;
  safeToDeleteBytes: number;
  unknownCount: number;
  durationMs: number;
  items: CloudDeleteAnalysisItem[];
  checkedAt: string;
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
  getMountPrefixDefaults: () => Promise<MountPrefixDefaults>;

  // Directory picker & Finder integration
  pickDirectory: (title: string) => Promise<string | null>;
  pickCipherFiles: (title: string) => Promise<string[]>;
  pickImportMediaFiles: (title: string) => Promise<string[]>;
  pickCoverImage: (title: string) => Promise<string | null>;
  listVaultImportDirs: (vaultId: string) => Promise<VaultImportDirInfo[]>;
  importFilesToVault: (
    vaultId: string,
    sourcePaths: string[],
    targetSubDir?: string
  ) => Promise<ImportMediaResult>;
  moveMediaFiles: (
    vaultId: string,
    mediaIds: string[],
    targetSubDir?: string
  ) => Promise<MoveMediaResult>;
  revealMediaInFinder: (vaultId: string, mediaId: string) => Promise<boolean>;
  openMediaWithSystemPlayer: (vaultId: string, mediaId: string) => Promise<boolean>;
  openExternalUrl: (url: string) => Promise<boolean>;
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
  updateMediaSourceUrl: (
    mediaId: string,
    sourceUrl: string | null
  ) => Promise<UpdateMediaSourceUrlResult>;
  fetchMediaCoverFromSourceUrl: (mediaId: string) => Promise<UpdateMediaSourceUrlResult>;
  setMediaCustomCover: (mediaId: string, imagePath: string) => Promise<MediaItem | null>;
  clearMediaCustomCover: (mediaId: string) => Promise<MediaItem | null>;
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
  stageBatchUploadDir: (batchId: string) => Promise<BatchUploadStagingResult>;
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
  onVerificationProgress: (callback: (progress: VerificationProgress) => void) => () => void;
  inspectVaultTopology: (vaultId: string, customDir?: string) => Promise<VaultTopologyReport>;
  exportVaultSkeleton: (vaultId: string) => Promise<SkeletonExportResult | null>;
  restoreVaultSkeleton: (
    vaultId: string,
    options?: { targetDir?: string; overwriteExisting?: boolean }
  ) => Promise<SkeletonRestoreResult | null>;
  getCloudAuditPlan: (vaultId: string, sampleCount?: number) => Promise<CloudAuditPlan>;
  verifyCloudAuditDownloads: (
    vaultId: string,
    sourcePaths: string[],
    options?: { skeletonOnly?: boolean }
  ) => Promise<CloudAuditVerifyResult>;
  cancelCloudAudit: (vaultId: string) => Promise<boolean>;
  onCloudAuditProgress: (callback: (progress: CloudAuditProgress) => void) => () => void;
  analyzeCloudFilesForDeletion: (
    vaultId: string,
    sourcePaths: string[]
  ) => Promise<CloudDeleteAnalysisResult>;
  spotCheckRestoredMedia: (
    vaultId: string,
    unlockedDir: string,
    sampleLimit?: number
  ) => Promise<SpotCheckResult>;
  onSpotCheckProgress: (callback: (progress: SpotCheckProgress) => void) => () => void;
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
  getBatchOnDemandDownloadGuide: (
    vaultId: string,
    mediaIds?: string[]
  ) => Promise<BatchOnDemandDownloadGuide>;

  // Cloud Archive (Offload) Queue, Permanent Cloud Delete & Authoritative Retained Manifest
  getOffloadQueueActions: (vaultId: string) => Promise<Record<string, OffloadQueueAction>>;
  getOffloadQueueDetail: (vaultId: string) => Promise<OffloadQueueDetail>;
  addToOffloadQueue: (
    vaultId: string,
    mediaIds: string[],
    action?: OffloadQueueAction
  ) => Promise<number>;
  removeFromOffloadQueue: (vaultId: string, mediaIds: string[]) => Promise<number>;
  clearOffloadQueue: (vaultId: string) => Promise<number>;
  executeOffloadQueue: (vaultId: string) => Promise<OffloadExecuteResult>;
  requestOffloadQueueReveal: (vaultId: string) => Promise<OffloadQueueRevealResult>;
  revokeOffloadQueueReveal: (vaultId: string) => Promise<void>;
  previewOffloadMedia: (vaultId: string, mediaIds: string[]) => Promise<OffloadPreviewResult>;
  offloadMediaToCloud: (vaultId: string, mediaIds: string[]) => Promise<OffloadExecuteResult>;
  permanentlyDeleteCloudOrMissingMedia: (
    vaultId: string,
    mediaIds: string[]
  ) => Promise<PermanentDeleteCloudResult>;
  getRetainedManifestSummary: (vaultId: string) => Promise<RetainedManifestSummary>;
  exportRetainedManifest: (vaultId: string) => Promise<string | null>;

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
