import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  protocol,
  safeStorage,
  shell,
  systemPreferences
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type {
  AppSettings,
  CreateVaultInput,
  MediaQueryOptions,
  OffloadQueueAction,
  ScanProgress,
  UpdateVaultInput,
  VaultLockState,
  VaultWithStatus
} from '../../shared/types';
import {
  buildBatchOnDemandDownloadGuide,
  buildOnDemandDownloadGuide,
  syncVaultCipherMappingsFast
} from './scanner/cipherMatcher';
import {
  formatCipherManifestMarkdown,
  generateCipherChangeBatch,
  stageBatchUploadDirectory
} from './scanner/cipherScanner';
import { isHeifExt, transcodeHeicToJpegBuffer } from './scanner/mediaProcessor';
import { PlainMediaScanner } from './scanner/plainScanner';
import { KeyStore } from './security/keyStore';
import { safeLog } from './security/logger';
import { VaultDatabase } from './storage/database';
import {
  exportPortableEncryptedBackup,
  importPortableEncryptedBackup
} from './storage/dbMigration';
import {
  exportRetainedManifestToPath,
  removeRetainedManifestFile,
  syncRetainedManifestFile
} from './storage/retainedManifest';
import { EncryptedThumbnailStore } from './storage/thumbnailStore';
import {
  executeOffloadQueue,
  getOffloadQueueDetail,
  offloadMediaToCloud,
  permanentlyDeleteCloudOrMissingMedia,
  previewOffloadMedia
} from './vault/mediaOffload';
import { importFilesIntoVault } from './vault/mediaImport';
import { inspectVaultStatus } from './vault/vaultManager';
import { autoPlaceDownloadedCipherFiles } from './verifier/cipherPlacer';
import {
  analyzeDownloadedCloudFilesForDeletion,
  generateCloudAuditPlan,
  verifyDownloadedCloudSamples
} from './verifier/cloudAudit';
import {
  exportVaultSkeletonBackup,
  restoreVaultSkeletonBackup
} from './verifier/skeletonBackup';
import { inspectVaultTopologyHealth } from './verifier/vaultHealth';
import {
  spotCheckUnlockedMedia,
  verifyCipherDirectoryAgainstSnapshot
} from './verifier/restoreVerifier';

// Disable Chromium HTTP disk cache strictly for this app process
app.commandLine.appendSwitch('disk-cache-size', '0');
app.commandLine.appendSwitch('disable-http-cache');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'mv-thumb',
    privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true }
  },
  {
    scheme: 'mv-media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true }
  }
]);

let mainWindow: BrowserWindow | null = null;
let db: VaultDatabase;
let appDataDir: string;
let dbFilePath: string;
let currentDbKeyHex: string;
let thumbStore: EncryptedThumbnailStore;
let scanner: PlainMediaScanner;
let statusPollTimer: NodeJS.Timeout | null = null;
const lastLockStates = new Map<string, VaultLockState>();
const lastReadOnlyStates = new Map<string, boolean>();
const recentExportedPaths = new Set<string>();
const queueRevealExpiresAt = new Map<string, number>();

function isQueueRevealActive(vaultId: string): boolean {
  const exp = queueRevealExpiresAt.get(vaultId);
  if (!exp) return false;
  if (Date.now() > exp) {
    queueRevealExpiresAt.delete(vaultId);
    return false;
  }
  return true;
}

function revokeQueueReveal(vaultId?: string): void {
  if (vaultId) {
    queueRevealExpiresAt.delete(vaultId);
  } else {
    queueRevealExpiresAt.clear();
  }
  thumbStore?.clearMemoryCache();
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo'
};

function resolveAppIconPath(): string | undefined {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(__dirname, '../../build/icon.png'),
    path.join(appPath, 'build/icon.png'),
    path.join(process.cwd(), 'build/icon.png'),
    path.join(process.resourcesPath, 'icon.png'),
    path.join(__dirname, '../../public/app-icon.png'),
    path.join(appPath, 'public/app-icon.png'),
    path.join(__dirname, '../../dist/app-icon.png')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function resolveAppIcon() {
  const iconPath = resolveAppIconPath();
  if (!iconPath) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? undefined : img;
}

function applyMacAppBranding(): void {
  if (process.platform !== 'darwin') return;
  const iconPath = resolveAppIconPath();
  const iconImg = iconPath ? nativeImage.createFromPath(iconPath) : undefined;
  app.setName('MediaVault Manager');
  if (iconImg && !iconImg.isEmpty()) {
    app.dock?.setIcon(iconImg);
  }
  app.setAboutPanelOptions({
    applicationName: 'MediaVault Manager',
    applicationVersion: app.getVersion(),
    iconPath
  });
}

function createWindow(): void {
  const appIcon = resolveAppIcon();
  const currentSettings = db?.getSettings();
  const isDark =
    currentSettings?.themeMode === 'dark' ||
    (currentSettings?.themeMode !== 'light' && nativeTheme.shouldUseDarkColors);
  const bgColor = isDark
    ? currentSettings?.accentColor === 'ink'
      ? '#09090b'
      : '#090b11'
    : '#eef2f8';

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    show: false,
    icon: appIcon,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: bgColor,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    applyMacAppBranding();
    mainWindow?.show();
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerProtocols(): void {
  // Decrypted thumbnail protocol (in-memory only, blocked when vault is locked)
  protocol.handle('mv-thumb', async (request) => {
    try {
      const url = new URL(request.url);
      const mediaId = url.hostname || url.pathname.replace(/^\/+/, '');
      const item = db.getMediaById(mediaId);
      if (!item) {
        return new Response('Not Found', { status: 404 });
      }
      const vault = db.getVault(item.vaultId);
      if (!vault) {
        return new Response('Not Found', { status: 404 });
      }
      const unlocked = inspectVaultStatus(vault).lockState === 'unlocked';
      const allowedByQueueTouchId =
        !unlocked &&
        isQueueRevealActive(vault.id) &&
        db.isMediaInOffloadQueue(vault.id, mediaId);
      if (!unlocked && !allowedByQueueTouchId) {
        thumbStore.clearMemoryCache();
        return new Response('Vault Locked', { status: 403 });
      }
      const jpeg = thumbStore.get(mediaId);
      if (!jpeg) {
        return new Response('No Thumbnail', { status: 404 });
      }
      return new Response(new Uint8Array(jpeg), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store, max-age=0'
        }
      });
    } catch {
      return new Response('Error', { status: 500 });
    }
  });

  // Original media streaming protocol via Electron net.fetch (native Range/206 & auto handle cleanup)
  protocol.handle('mv-media', async (request) => {
    try {
      const url = new URL(request.url);
      const mediaId = url.hostname || url.pathname.replace(/^\/+/, '');
      const item = db.getMediaById(mediaId);
      if (!item) {
        return new Response('Not Found', { status: 404 });
      }
      const vault = db.getVault(item.vaultId);
      if (!vault) {
        return new Response('Not Found', { status: 404 });
      }
      const unlocked = inspectVaultStatus(vault).lockState === 'unlocked';
      const allowedByQueueTouchId =
        !unlocked &&
        isQueueRevealActive(vault.id) &&
        db.isMediaInOffloadQueue(vault.id, mediaId);
      if (!unlocked && !allowedByQueueTouchId) {
        thumbStore.clearMemoryCache();
        return new Response('Vault Locked', { status: 403 });
      }

      const fullPath = path.join(vault.mountPointPath, item.relativePath);
      const stat = await fs.promises.stat(fullPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        return new Response('Missing File', { status: 404 });
      }

      // Chromium cannot decode image/heic natively; transcode on-the-fly via macOS sips
      if (process.platform === 'darwin' && isHeifExt(item.mimeExt)) {
        const jpegBuf = await transcodeHeicToJpegBuffer(fullPath, { quality: 90 });
        if (jpegBuf) {
          return new Response(new Uint8Array(jpegBuf), {
            status: 200,
            headers: {
              'Content-Type': 'image/jpeg',
              'Cache-Control': 'no-store, max-age=0'
            }
          });
        }
      }

      const fileSize = stat.size;
      const contentType = MIME_BY_EXT[item.mimeExt.toLowerCase()] ?? 'application/octet-stream';
      const rangeHeader = request.headers.get('range');

      const createAbortableWebStream = (start?: number, end?: number) => {
        const nodeStream = fs.createReadStream(
          fullPath,
          start !== undefined && end !== undefined ? { start, end } : undefined
        );
        const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
        const reader = webStream.getReader();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                controller.close();
              } else {
                controller.enqueue(value);
              }
            } catch {
              nodeStream.destroy();
              controller.close();
            }
          },
          cancel() {
            nodeStream.destroy();
            void reader.cancel().catch(() => {});
          }
        });
      };

      if (rangeHeader && fileSize > 0) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!match) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` }
          });
        }

        let start: number;
        let end: number;
        if (match[1] === '' && match[2] !== '') {
          const suffix = Number(match[2]);
          start = Math.max(0, fileSize - suffix);
          end = fileSize - 1;
        } else {
          start = match[1] ? Number(match[1]) : 0;
          end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
        }

        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= fileSize) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` }
          });
        }

        const chunkSize = end - start + 1;
        return new Response(createAbortableWebStream(start, end), {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store, max-age=0'
          }
        });
      }

      return new Response(createAbortableWebStream(), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store, max-age=0'
        }
      });
    } catch {
      return new Response('Error', { status: 500 });
    }
  });
}

function assertExportPathOutsideVaults(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  for (const v of db.listVaults()) {
    const cipherRoot = path.resolve(v.cipherRootPath);
    const mountRoot = path.resolve(v.mountPointPath);
    if (
      resolved === cipherRoot ||
      resolved.startsWith(cipherRoot + path.sep) ||
      resolved === mountRoot ||
      resolved.startsWith(mountRoot + path.sep)
    ) {
      throw new Error(
        `安全拦截：禁止将导出文件写入保险库「${v.name}」的密文目录或挂载目录内，请选择外部目录保存`
      );
    }
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('vault:list', (): VaultWithStatus[] => {
    const vaults = db.listVaults().map(inspectVaultStatus);
    for (const v of vaults) {
      lastLockStates.set(v.id, v.lockState);
      lastReadOnlyStates.set(v.id, Boolean(v.isReadOnlyMount));
    }
    return vaults;
  });

  ipcMain.handle('vault:mount-prefixes', () => {
    const fuseTPrefix = `${path.join(
      app.getPath('home'),
      'Library',
      'Application Support',
      'Cryptomator',
      'mnt'
    )}/`;
    const webdavPrefix = '/Volumes/';
    const fuseTInstalled =
      fs.existsSync('/Library/Application Support/fuse-t') ||
      fs.existsSync('/usr/local/lib/libfuse-t.dylib');
    return {
      fuseTPrefix,
      webdavPrefix,
      defaultPrefix: fuseTInstalled ? fuseTPrefix : webdavPrefix,
      fuseTInstalled
    };
  });

  ipcMain.handle('vault:add', (_evt, input: CreateVaultInput): VaultWithStatus => {
    const created = db.createVault(input);
    const withStatus = inspectVaultStatus(created);
    lastLockStates.set(withStatus.id, withStatus.lockState);
    return withStatus;
  });

  ipcMain.handle('vault:update', (_evt, input: UpdateVaultInput): VaultWithStatus => {
    const updated = db.updateVault(input);
    const withStatus = inspectVaultStatus(updated);
    lastLockStates.set(withStatus.id, withStatus.lockState);
    return withStatus;
  });

  ipcMain.handle('vault:remove', (_evt, vaultId: string): void => {
    scanner.pause(vaultId);
    const mediaIds = db.listMediaIdsByVault(vaultId);
    db.removeVault(vaultId);
    removeRetainedManifestFile(appDataDir, vaultId);
    const deletedThumbs = thumbStore.deleteMany(mediaIds);
    thumbStore.clearMemoryCache();
    db.vacuum();
    lastLockStates.delete(vaultId);
    lastReadOnlyStates.delete(vaultId);
    safeLog.info('Vault', 'Removed vault and cleaned up encrypted artifacts', {
      deletedThumbs
    });
  });

  ipcMain.handle('vault:reorder', (_evt, orderedIds: string[]): void => {
    db.reorderVaults(orderedIds);
  });

  ipcMain.handle('vault:refresh-status', (_evt, vaultId: string): VaultWithStatus => {
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('Vault not found');
    const withStatus = inspectVaultStatus(vault);
    handleLockTransition(withStatus);
    return withStatus;
  });

  ipcMain.handle('dialog:pick-directory', async (_evt, title: string): Promise<string | null> => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openDirectory']
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('dialog:pick-cipher-files', async (_evt, title: string): Promise<string[]> => {
    if (!mainWindow) return [];
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openFile', 'openDirectory', 'multiSelections'],
      filters: [
        {
          name: 'Cryptomator 密文与元数据',
          extensions: ['c9r', 'c9s', 'cryptomator', 'bkup']
        },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (result.canceled) return [];
    return result.filePaths;
  });

  ipcMain.handle('dialog:pick-import-media', async (_evt, title: string): Promise<string[]> => {
    if (!mainWindow) return [];
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openFile', 'openDirectory', 'multiSelections']
    });
    if (result.canceled) return [];
    return result.filePaths;
  });

  ipcMain.handle(
    'vault:import-media',
    async (_evt, vaultId: string, sourcePaths: string[], targetSubDir?: string) => {
      return importFilesIntoVault(db, vaultId, sourcePaths, targetSubDir);
    }
  );

  ipcMain.handle('shell:reveal-media', (_evt, vaultId: string, mediaId: string): boolean => {
    const vault = db.getVault(vaultId);
    const item = db.getMediaById(mediaId);
    if (!vault || !item || item.vaultId !== vaultId) return false;
    if (inspectVaultStatus(vault).lockState !== 'unlocked') return false;
    const fullPath = path.join(vault.mountPointPath, item.relativePath);
    if (!fs.existsSync(fullPath)) return false;
    shell.showItemInFolder(fullPath);
    return true;
  });

  ipcMain.handle('shell:open-media', async (_evt, vaultId: string, mediaId: string): Promise<boolean> => {
    const vault = db.getVault(vaultId);
    const item = db.getMediaById(mediaId);
    if (!vault || !item || item.vaultId !== vaultId) return false;
    if (inspectVaultStatus(vault).lockState !== 'unlocked') return false;
    const fullPath = path.join(vault.mountPointPath, item.relativePath);
    if (!fs.existsSync(fullPath)) return false;
    const err = await shell.openPath(fullPath);
    return err === '';
  });

  ipcMain.handle('shell:reveal-cipher', (_evt, vaultId: string): boolean => {
    const vault = db.getVault(vaultId);
    if (!vault || !fs.existsSync(vault.cipherRootPath)) return false;
    shell.showItemInFolder(vault.cipherRootPath);
    return true;
  });

  ipcMain.handle(
    'scan:start-plain',
    async (_evt, vaultId: string, forceRebuild = false): Promise<ScanProgress> => {
      const res = await scanner.scan(vaultId, forceRebuild);
      try {
        syncRetainedManifestFile(db, appDataDir, vaultId);
      } catch {
        // non-fatal
      }
      return res;
    }
  );

  ipcMain.handle('scan:pause-plain', (_evt, vaultId: string): void => {
    scanner.pause(vaultId);
  });

  ipcMain.handle('scan:get-progress', (_evt, vaultId: string): ScanProgress => {
    return scanner.getProgress(vaultId);
  });

  ipcMain.handle('media:query', (_evt, options: MediaQueryOptions) => {
    const vault = db.getVault(options.vaultId);
    if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') {
      thumbStore.clearMemoryCache();
      return { items: [], total: 0 };
    }
    return db.queryMedia(options);
  });

  ipcMain.handle('media:stats', (_evt, vaultId: string) => {
    return db.getVaultStats(vaultId);
  });

  // M2: Favorites, Tags, Duplicates & Safe Trash Delete
  ipcMain.handle('media:toggle-favorite', (_evt, mediaId: string) => {
    return db.toggleFavorite(mediaId);
  });

  ipcMain.handle('tags:list', (_evt, vaultId: string) => {
    return db.listTags(vaultId);
  });

  ipcMain.handle('tags:create', (_evt, name: string, color: string) => {
    return db.createTag(name, color);
  });

  ipcMain.handle('tags:delete', (_evt, tagId: string) => {
    db.deleteTag(tagId);
  });

  ipcMain.handle('media:set-tags', (_evt, mediaId: string, tagIds: string[]) => {
    return db.setMediaTags(mediaId, tagIds);
  });

  ipcMain.handle('media:duplicates', (_evt, vaultId: string) => {
    const vault = db.getVault(vaultId);
    if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') {
      thumbStore.clearMemoryCache();
      return [];
    }
    return db.getDuplicateGroups(vaultId);
  });

  ipcMain.handle(
    'media:delete-files',
    async (_evt, _vaultId: string, _mediaIds: string[], _mode: 'trash' | 'unlink' = 'trash') => {
      throw new Error(
        '安全策略：保险库解锁态严格禁止对加密卷执行写/删操作，请使用「加入待执行队列」并在锁定保险库后统一执行'
      );
    }
  );

  ipcMain.handle('media:dismiss-missing', (_evt, vaultId: string, mediaIds: string[]) => {
    const count = db.dismissMissingMedia(vaultId, mediaIds);
    for (const id of mediaIds) {
      thumbStore.delete(id);
    }
    try {
      syncRetainedManifestFile(db, appDataDir, vaultId);
    } catch {
      // non-fatal
    }
    return count;
  });

  // M3: Cipher Change Batches & Index Linkage
  ipcMain.handle('batch:list', (_evt, vaultId: string) => {
    return db.listChangeBatches(vaultId);
  });

  ipcMain.handle('batch:detail', (_evt, batchId: string) => {
    const summary = db.getChangeBatchSummary(batchId);
    if (!summary) return null;
    const vault = db.getVault(summary.vaultId);
    const unlocked = Boolean(vault && inspectVaultStatus(vault).lockState === 'unlocked');
    return db.getChangeBatchDetail(batchId, unlocked);
  });

  ipcMain.handle('batch:create', (_evt, vaultId: string) => {
    // Strictly enforce quiescent locked state to prevent incomplete/missing cipher data
    return generateCipherChangeBatch(db, vaultId, { allowUnlocked: false });
  });

  ipcMain.handle('batch:confirm-uploaded', (_evt, batchId: string, userNote?: string) => {
    const confirmed = db.confirmChangeBatchUploaded(batchId, userNote);
    try {
      syncRetainedManifestFile(db, appDataDir, confirmed.vaultId);
    } catch {
      // non-fatal
    }
    return confirmed;
  });

  ipcMain.handle('batch:cancel', (_evt, batchId: string) => {
    return db.cancelChangeBatch(batchId);
  });

  ipcMain.handle('batch:export-manifest', async (_evt, batchId: string): Promise<string | null> => {
    if (!mainWindow) return null;
    const detail = db.getChangeBatchDetail(batchId, false);
    if (!detail) return null;
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出纯密文变更清单（不含任何明文文件名）',
      defaultPath: `cipher-batch-${detail.batch.batchNumber}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    if (result.canceled || !result.filePath) return null;
    assertExportPathOutsideVaults(result.filePath);
    fs.writeFileSync(result.filePath, formatCipherManifestMarkdown(detail), 'utf8');
    recentExportedPaths.add(result.filePath);
    return result.filePath;
  });

  ipcMain.handle('batch:stage-upload-dir', async (_evt, batchId: string) => {
    const downloadsDir = app.getPath('downloads');
    const result = await stageBatchUploadDirectory(
      db,
      batchId,
      downloadsDir,
      assertExportPathOutsideVaults
    );
    recentExportedPaths.add(result.stagingDir);
    shell.showItemInFolder(result.stagingDir);
    return result;
  });

  ipcMain.handle('shell:reveal-exported-file', (_evt, filePath: string): boolean => {
    if (!recentExportedPaths.has(filePath) || !fs.existsSync(filePath)) return false;
    shell.showItemInFolder(filePath);
    return true;
  });

  ipcMain.handle('shell:reveal-cipher-file', (_evt, vaultId: string, cipherRelPath: string): boolean => {
    const vault = db.getVault(vaultId);
    if (!vault) return false;
    const root = path.resolve(vault.cipherRootPath);
    const target = path.resolve(root, cipherRelPath);
    if (!target.startsWith(root + path.sep) && target !== root) return false;
    if (!fs.existsSync(target)) return false;
    shell.showItemInFolder(target);
    return true;
  });

  // M4: Restore Verification, Spot Check & Encrypted DB Migration
  ipcMain.handle('verify:snapshots', (_evt, vaultId: string) => {
    return db.listConfirmedSnapshots(vaultId);
  });

  ipcMain.handle('verify:local', (_evt, vaultId: string, snapshotId?: string) => {
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('保险库不存在');
    const snaps = db.listConfirmedSnapshots(vaultId);
    const targetSnapId = snapshotId ?? snaps[0]?.snapshotId;
    if (!targetSnapId) {
      throw new Error('尚无已确认上传的历史密文快照，请先在「加密变更批次」中完成至少一次确认');
    }
    const settings = db.getSettings();
    return verifyCipherDirectoryAgainstSnapshot(
      db,
      vaultId,
      targetSnapId,
      vault.cipherRootPath,
      'local_check',
      {
        concurrency: settings.scanConcurrency,
        onProgress: (progress) => {
          mainWindow?.webContents.send('verify:progress', progress);
        }
      }
    );
  });

  ipcMain.handle(
    'verify:restore-staging',
    (_evt, vaultId: string, snapshotId: string, stagingDir: string) => {
      const settings = db.getSettings();
      return verifyCipherDirectoryAgainstSnapshot(
        db,
        vaultId,
        snapshotId,
        stagingDir,
        'restore_staging',
        {
          concurrency: settings.scanConcurrency,
          onProgress: (progress) => {
            mainWindow?.webContents.send('verify:progress', progress);
          }
        }
      );
    }
  );

  ipcMain.handle('verify:topology', (_evt, vaultId: string, customDir?: string) => {
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('保险库不存在');
    const target = customDir && customDir.trim() ? customDir.trim() : vault.cipherRootPath;
    return inspectVaultTopologyHealth(target);
  });

  ipcMain.handle('verify:export-skeleton', async (_evt, vaultId: string) => {
    if (!mainWindow) return null;
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('保险库不存在');
    const dateTag = new Date().toISOString().slice(0, 10);
    const safeName = vault.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 32) || 'vault';
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出保险库骨架急救包（仅含密文元数据，不含任何明文）',
      defaultPath: `${safeName}-skeleton-${dateTag}.mvskeleton`,
      filters: [{ name: 'MediaVault Skeleton Archive', extensions: ['mvskeleton'] }]
    });
    if (res.canceled || !res.filePath) return null;
    assertExportPathOutsideVaults(res.filePath);
    const exported = await exportVaultSkeletonBackup(db, vaultId, res.filePath);
    recentExportedPaths.add(res.filePath);
    return exported;
  });

  ipcMain.handle(
    'verify:restore-skeleton',
    async (
      _evt,
      vaultId: string,
      options?: { targetDir?: string; overwriteExisting?: boolean }
    ) => {
      if (!mainWindow) return null;
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '选择要恢复的保险库骨架急救包 (.mvskeleton)',
        properties: ['openFile'],
        filters: [{ name: 'MediaVault Skeleton Archive', extensions: ['mvskeleton'] }]
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      return restoreVaultSkeletonBackup(db, vaultId, res.filePaths[0], options);
    }
  );

  const activeCloudAudits = new Map<string, AbortController>();

  ipcMain.handle('verify:cloud-audit-plan', (_evt, vaultId: string, sampleCount = 6) => {
    return generateCloudAuditPlan(db, vaultId, sampleCount);
  });

  ipcMain.handle('verify:cloud-audit-cancel', (_evt, vaultId: string): boolean => {
    const ctrl = activeCloudAudits.get(vaultId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  });

  ipcMain.handle(
    'verify:cloud-audit-check',
    async (
      _evt,
      vaultId: string,
      sourcePaths: string[],
      options?: { skeletonOnly?: boolean }
    ) => {
      activeCloudAudits.get(vaultId)?.abort();
      const controller = new AbortController();
      activeCloudAudits.set(vaultId, controller);
      const settings = db.getSettings();
      try {
        return await verifyDownloadedCloudSamples(db, vaultId, sourcePaths, {
          skeletonOnly: options?.skeletonOnly,
          concurrency: Math.max(4, settings.scanConcurrency),
          signal: controller.signal,
          onProgress: (progress) => {
            mainWindow?.webContents.send('verify:cloud-audit-progress', progress);
          }
        });
      } finally {
        if (activeCloudAudits.get(vaultId) === controller) {
          activeCloudAudits.delete(vaultId);
        }
      }
    }
  );

  ipcMain.handle(
    'verify:cloud-delete-analyze',
    async (_evt, vaultId: string, sourcePaths: string[]) => {
      const settings = db.getSettings();
      return analyzeDownloadedCloudFilesForDeletion(db, vaultId, sourcePaths, {
        concurrency: Math.max(4, settings.scanConcurrency)
      });
    }
  );

  ipcMain.handle(
    'verify:spot-check',
    (_evt, vaultId: string, unlockedDir: string, sampleLimit = 20) => {
      const expectedHashes = db.getActiveMediaHashesByRelPath(vaultId);
      return spotCheckUnlockedMedia(unlockedDir, sampleLimit, expectedHashes, {
        vaultId,
        onProgress: (progress) => {
          mainWindow?.webContents.send('verify:spot-check-progress', progress);
        }
      });
    }
  );

  ipcMain.handle('verify:history', (_evt, vaultId: string) => {
    return db.listVerificationHistory(vaultId);
  });

  ipcMain.handle(
    'verify:auto-place-ciphers',
    async (_evt, vaultId: string, sourcePaths: string[]) => {
      const res = await autoPlaceDownloadedCipherFiles(db, vaultId, sourcePaths);
      try {
        syncRetainedManifestFile(db, appDataDir, vaultId);
      } catch {
        // non-fatal
      }
      return res;
    }
  );

  ipcMain.handle('db:export-backup', async (_evt, passphrase: string): Promise<string | null> => {
    if (!mainWindow) return null;
    const dateTag = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出加密管理数据库备份',
      defaultPath: `mediavault-db-${dateTag}.mvbackup`,
      filters: [{ name: 'MediaVault Encrypted Backup', extensions: ['mvbackup'] }]
    });
    if (res.canceled || !res.filePath) return null;
    assertExportPathOutsideVaults(res.filePath);
    exportPortableEncryptedBackup(db, currentDbKeyHex, res.filePath, passphrase);
    recentExportedPaths.add(res.filePath);
    return res.filePath;
  });

  ipcMain.handle('db:import-backup', async (_evt, passphrase: string): Promise<boolean> => {
    if (!mainWindow) return false;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要导入的加密管理数据库备份 (.mvbackup)',
      properties: ['openFile'],
      filters: [{ name: 'MediaVault Encrypted Backup', extensions: ['mvbackup'] }]
    });
    if (res.canceled || res.filePaths.length === 0) return false;

    const srcFile = res.filePaths[0];
    const safetyBackup = `${dbFilePath}.pre-import.bak`;

    // Pause any running scans and safely close current DB
    for (const v of db.listVaults()) {
      scanner.pause(v.id);
    }
    db.close();
    fs.copyFileSync(dbFilePath, safetyBackup);

    try {
      importPortableEncryptedBackup(srcFile, passphrase, dbFilePath, currentDbKeyHex);
      db = new VaultDatabase(dbFilePath, currentDbKeyHex);
      thumbStore.clearMemoryCache();
      thumbStore.pruneOrphans(db.getAllMediaIdSet());
      scanner = new PlainMediaScanner(db, thumbStore, {
        concurrency: 3,
        batchSize: 25,
        onProgress: (progress) => {
          mainWindow?.webContents.send('scan:progress', progress);
        }
      });
      if (fs.existsSync(safetyBackup)) fs.unlinkSync(safetyBackup);
      return true;
    } catch (err) {
      // Restore previous DB cleanly on failure (e.g. wrong passphrase)
      if (fs.existsSync(safetyBackup)) {
        fs.copyFileSync(safetyBackup, dbFilePath);
        fs.unlinkSync(safetyBackup);
      }
      db = new VaultDatabase(dbFilePath, currentDbKeyHex);
      scanner = new PlainMediaScanner(db, thumbStore, {
        concurrency: 3,
        batchSize: 25,
        onProgress: (progress) => {
          mainWindow?.webContents.send('scan:progress', progress);
        }
      });
      throw err;
    }
  });

  // Single-file media <-> cipher mapping & on-demand download guide
  ipcMain.handle('mapping:sync', (_evt, vaultId: string) => {
    return syncVaultCipherMappingsFast(db, vaultId);
  });

  ipcMain.handle('mapping:download-guide', (_evt, vaultId: string, mediaId: string) => {
    return buildOnDemandDownloadGuide(db, vaultId, mediaId);
  });

  ipcMain.handle(
    'mapping:batch-download-guide',
    (_evt, vaultId: string, mediaIds?: string[]) => {
      return buildBatchOnDemandDownloadGuide(db, vaultId, mediaIds);
    }
  );

  // Cloud Archive (Offload) Queue, Permanent Cloud Delete & Authoritative Retained Manifest
  ipcMain.handle('offload:queue-actions', (_evt, vaultId: string) => {
    const entries = db.listOffloadQueueEntries(vaultId);
    const map: Record<string, OffloadQueueAction> = {};
    for (const e of entries) {
      map[e.mediaId] = e.action;
    }
    return map;
  });

  ipcMain.handle('offload:queue-detail', (_evt, vaultId: string) => {
    return getOffloadQueueDetail(db, vaultId, {
      allowLockedPlainReveal: isQueueRevealActive(vaultId)
    });
  });

  ipcMain.handle('offload:queue-request-reveal', async (_evt, vaultId: string) => {
    if (process.platform !== 'darwin' || !systemPreferences.canPromptTouchID()) {
      return {
        granted: false,
        touchIdUnavailable: true,
        reason: '当前设备未启用 Touch ID（例如合盖外接显示器模式），请解锁保险库或启用 Touch ID 后核对'
      };
    }
    try {
      await systemPreferences.promptTouchID('临时核对待执行队列中的缩略图与文件名');
      queueRevealExpiresAt.set(vaultId, Date.now() + 3 * 60_000);
      return { granted: true };
    } catch {
      return {
        granted: false,
        reason: '已取消或未通过 Touch ID 验证'
      };
    }
  });

  ipcMain.handle('offload:queue-revoke-reveal', (_evt, vaultId: string) => {
    revokeQueueReveal(vaultId);
  });

  ipcMain.handle(
    'offload:queue-add',
    (_evt, vaultId: string, mediaIds: string[], action: OffloadQueueAction = 'offload') => {
      return db.addToOffloadQueue(vaultId, mediaIds, action);
    }
  );

  ipcMain.handle('offload:queue-remove', (_evt, vaultId: string, mediaIds: string[]) => {
    return db.removeFromOffloadQueue(vaultId, mediaIds);
  });

  ipcMain.handle('offload:queue-clear', (_evt, vaultId: string) => {
    return db.clearOffloadQueue(vaultId);
  });

  ipcMain.handle('offload:queue-execute', async (_evt, vaultId: string) => {
    try {
      return await executeOffloadQueue(db, thumbStore, appDataDir, vaultId);
    } finally {
      revokeQueueReveal(vaultId);
    }
  });

  ipcMain.handle('offload:preview', (_evt, vaultId: string, mediaIds: string[]) => {
    return previewOffloadMedia(db, vaultId, mediaIds);
  });

  ipcMain.handle('offload:execute', (_evt, vaultId: string, mediaIds: string[]) => {
    return offloadMediaToCloud(db, appDataDir, vaultId, mediaIds);
  });

  ipcMain.handle(
    'media:delete-cloud-or-missing',
    (_evt, vaultId: string, mediaIds: string[]) => {
      return permanentlyDeleteCloudOrMissingMedia(db, thumbStore, appDataDir, vaultId, mediaIds);
    }
  );

  ipcMain.handle('manifest:retained-summary', (_evt, vaultId: string) => {
    return syncRetainedManifestFile(db, appDataDir, vaultId);
  });

  ipcMain.handle('manifest:export-retained', async (_evt, vaultId: string): Promise<string | null> => {
    if (!mainWindow) return null;
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('保险库不存在');
    const dateTag = new Date().toISOString().slice(0, 10);
    const safeName = vault.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 32) || 'vault';
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出确定保存文件清单（含活跃与云端归档，不含彻底删除项，零明文）',
      defaultPath: `${safeName}-retained-manifest-${dateTag}.json`,
      filters: [{ name: 'Retained Assets Manifest (JSON)', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return null;
    assertExportPathOutsideVaults(res.filePath);
    exportRetainedManifestToPath(db, appDataDir, vaultId, res.filePath);
    recentExportedPaths.add(res.filePath);
    return res.filePath;
  });

  // App Settings & Maintenance
  ipcMain.handle('settings:get', () => {
    return db.getSettings();
  });

  ipcMain.handle('settings:update', (_evt, patch: Partial<AppSettings>) => {
    const updated = db.updateSettings(patch);
    nativeTheme.themeSource = updated.themeMode;
    scanner.setConcurrency(updated.scanConcurrency);
    return updated;
  });

  ipcMain.handle('app:clear-thumb-cache', () => {
    return thumbStore.clearMemoryCache();
  });

  ipcMain.handle('app:open-data-dir', () => {
    if (!fs.existsSync(appDataDir)) return false;
    shell.openPath(appDataDir);
    return true;
  });

  ipcMain.handle('app:info', () => ({
    appVersion: app.getVersion(),
    dataDir: appDataDir,
    platform: process.platform
  }));
}

function handleLockTransition(vaultStatus: VaultWithStatus): void {
  const prevLock = lastLockStates.get(vaultStatus.id);
  const prevReadOnly = lastReadOnlyStates.get(vaultStatus.id);
  const nextReadOnly = Boolean(vaultStatus.isReadOnlyMount);
  if (prevLock !== vaultStatus.lockState || prevReadOnly !== nextReadOnly) {
    lastLockStates.set(vaultStatus.id, vaultStatus.lockState);
    lastReadOnlyStates.set(vaultStatus.id, nextReadOnly);
    if (prevLock !== vaultStatus.lockState && vaultStatus.lockState !== 'unlocked') {
      scanner.pause(vaultStatus.id);
      thumbStore.clearMemoryCache();
      safeLog.info('VaultMonitor', 'Vault locked; hid gallery and purged memory cache', {
        vaultId: vaultStatus.id
      });
    }
    mainWindow?.webContents.send('vault:status-changed', vaultStatus);
  }
}

function startVaultStatusMonitor(): void {
  statusPollTimer = setInterval(() => {
    const vaults = db.listVaults();
    for (const v of vaults) {
      handleLockTransition(inspectVaultStatus(v));
    }
  }, 3000);
}

app.whenReady().then(() => {
  applyMacAppBranding();

  appDataDir = path.join(app.getPath('userData'), 'vault-data');
  const keyStore = new KeyStore(appDataDir, safeStorage);
  const keys = keyStore.getOrCreateKeys();

  dbFilePath = path.join(appDataDir, 'index.db');
  currentDbKeyHex = keys.dbKeyHex;
  db = new VaultDatabase(dbFilePath, currentDbKeyHex);
  const initialSettings = db.getSettings();
  nativeTheme.themeSource = initialSettings.themeMode;
  thumbStore = new EncryptedThumbnailStore(path.join(appDataDir, 'thumbs'), keys.thumbnailKey);
  thumbStore.pruneOrphans(db.getAllMediaIdSet());
  scanner = new PlainMediaScanner(db, thumbStore, {
    concurrency: initialSettings.scanConcurrency,
    batchSize: 25,
    onProgress: (progress) => {
      mainWindow?.webContents.send('scan:progress', progress);
    }
  });

  registerProtocols();
  registerIpcHandlers();
  createWindow();
  startVaultStatusMonitor();

  app.on('activate', () => {
    applyMacAppBranding();
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  if (statusPollTimer) clearInterval(statusPollTimer);
  thumbStore?.clearMemoryCache();
  db?.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
