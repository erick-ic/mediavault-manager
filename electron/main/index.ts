import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  safeStorage,
  session,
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
import {
  classifyMediaExt,
  cleanupHeicTempDir,
  extractMediaMetadata,
  generateCoverThumbnailJpeg,
  isHeifExt,
  normalizeCoverImageBufferToJpeg,
  transcodeHeicToJpegBuffer
} from './scanner/mediaProcessor';
import { fetchCoverImageFromUrl } from './scanner/coverFetcher';
import { PlainMediaScanner } from './scanner/plainScanner';
import { KeyStore } from './security/keyStore';
import { safeLog } from './security/logger';
import {
  isPathInsideOrEqualRealSync,
  resolveContainedRealPathSync,
  writeFileAtomicSync
} from './security/pathGuard';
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
  importFilesIntoVault,
  listVaultImportDirectories,
  moveMediaFilesInVault
} from './vault/mediaImport';
import {
  executeOffloadQueue,
  getOffloadQueueDetail,
  offloadMediaToCloud,
  permanentlyDeleteCloudOrMissingMedia,
  previewOffloadMedia
} from './vault/mediaOffload';
import {
  inspectVaultStatus,
  inspectVaultStatusAsync,
  invalidateVaultStatusCache
} from './vault/vaultManager';
import { autoPlaceDownloadedCipherFiles } from './verifier/cipherPlacer';
import {
  analyzeDownloadedCloudFilesForDeletion,
  generateCloudAuditPlan,
  verifyDownloadedCloudSamples
} from './verifier/cloudAudit';
import {
  spotCheckUnlockedMedia,
  verifyCipherDirectoryAgainstSnapshot
} from './verifier/restoreVerifier';
import {
  exportVaultSkeletonBackup,
  restoreVaultSkeletonBackup
} from './verifier/skeletonBackup';
import { inspectVaultTopologyHealth } from './verifier/vaultHealth';

// Disable Chromium HTTP disk cache strictly for this app process
app.commandLine.appendSwitch('disk-cache-size', '0');
app.commandLine.appendSwitch('disable-http-cache');

// Enforce single instance to prevent SQLITE_BUSY races and concurrent master.key.enc overwrites
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'mv-thumb',
    privileges: { standard: true, secure: true, supportFetchAPI: true }
  },
  {
    scheme: 'mv-media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true }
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
let statusPollInFlight = false;
let dbMaintenanceInProgress = false;

const lastLockStates = new Map<string, VaultLockState>();
const lastReadOnlyStates = new Map<string, boolean>();
const recentExportedPaths = new Set<string>();
const MAX_RECENT_EXPORTED_PATHS = 200;
const queueRevealExpiresAt = new Map<string, number>();
const activeCloudAudits = new Map<string, AbortController>();

let cachedIconPath: string | undefined | null = null;
let cachedAppIcon: Electron.NativeImage | undefined;

function trackExportedPath(filePath: string): void {
  if (recentExportedPaths.has(filePath)) {
    recentExportedPaths.delete(filePath);
  } else if (recentExportedPaths.size >= MAX_RECENT_EXPORTED_PATHS) {
    const oldest = recentExportedPaths.values().next().value;
    if (oldest) recentExportedPaths.delete(oldest);
  }
  recentExportedPaths.add(filePath);
}

function sanitizeExportName(name: string): string {
  return name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 32) || 'vault';
}

function safeSendToRenderer(channel: string, payload: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return;
  }
  mainWindow.webContents.send(channel, payload);
}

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

function createScanner(concurrency: number): PlainMediaScanner {
  return new PlainMediaScanner(db, thumbStore, {
    concurrency,
    batchSize: 25,
    onProgress: (progress) => {
      safeSendToRenderer('scan:progress', progress);
    }
  });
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
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wma': 'audio/x-ms-wma',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.alac': 'audio/mp4',
  '.ape': 'audio/x-ape',
  '.amr': 'audio/amr',
  '.mka': 'audio/x-matroska'
};

function resolveAppIconPath(): string | undefined {
  if (cachedIconPath !== null) return cachedIconPath;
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
    if (fs.existsSync(p)) {
      cachedIconPath = p;
      return p;
    }
  }
  cachedIconPath = undefined;
  return undefined;
}

function resolveAppIcon() {
  if (cachedAppIcon) return cachedAppIcon;
  const iconPath = resolveAppIconPath();
  if (!iconPath) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) return undefined;
  cachedAppIcon = img;
  return img;
}

function applyMacAppBranding(): void {
  if (process.platform !== 'darwin') return;
  const iconPath = resolveAppIconPath();
  const iconImg = resolveAppIcon();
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

function configureContentSecurityPolicy(): void {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const cspHeader = devUrl
    ? [
        "default-src 'self'",
        `script-src 'self' 'unsafe-inline' ${devUrl}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: mv-thumb: mv-media:",
        "media-src 'self' blob: mv-media:",
        "font-src 'self' data:",
        `connect-src 'self' ${devUrl} ws://localhost:* ws://127.0.0.1:*`,
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'"
      ].join('; ')
    : [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: mv-thumb: mv-media:",
        "media-src 'self' mv-media:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'"
      ].join('; ');

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...(details.responseHeaders ?? {}) };
    responseHeaders['Content-Security-Policy'] = [cspHeader];
    callback({ responseHeaders });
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
      sandbox: true
    }
  });

  // Block unexpected popup windows and external navigations
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const devOrigin = process.env.VITE_DEV_SERVER_URL
      ? new URL(process.env.VITE_DEV_SERVER_URL).origin
      : null;
    try {
      const parsed = new URL(targetUrl);
      const allowed =
        (devOrigin && parsed.origin === devOrigin) ||
        (!devOrigin && parsed.protocol === 'file:');
      if (!allowed) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.once('ready-to-show', () => {
    applyMacAppBranding();
    mainWindow?.maximize();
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
  // Decrypted thumbnail protocol (async I/O + lightweight DB lookup + cached async lock check)
  protocol.handle('mv-thumb', async (request) => {
    if (dbMaintenanceInProgress) {
      return new Response('Service Unavailable', { status: 503 });
    }
    try {
      const url = new URL(request.url);
      const mediaId = url.hostname || url.pathname.replace(/^\/+/, '');
      if (!mediaId) {
        return new Response('Not Found', { status: 404 });
      }
      const item = db.getMediaAccessInfo(mediaId);
      if (!item) {
        return new Response('Not Found', { status: 404 });
      }
      const vault = db.getVault(item.vaultId);
      if (!vault) {
        return new Response('Not Found', { status: 404 });
      }
      const status = await inspectVaultStatusAsync(vault, { useCache: true });
      const unlocked = status.lockState === 'unlocked';
      const allowedByQueueTouchId =
        !unlocked &&
        isQueueRevealActive(vault.id) &&
        db.isMediaInOffloadQueue(vault.id, mediaId);
      if (!unlocked && !allowedByQueueTouchId) {
        thumbStore.clearMemoryCache();
        return new Response('Vault Locked', { status: 403 });
      }
      const jpeg = await thumbStore.getAsync(mediaId);
      if (!jpeg) {
        return new Response('No Thumbnail', { status: 404 });
      }
      // Zero-copy view over underlying Buffer
      const body = new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
      return new Response(body, {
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

  // Original media streaming protocol with HTTP Range/206 support and strict realpath containment
  // Note: Strictly requires unlocked vault (Touch ID queue reveal only covers thumbnails & filenames)
  protocol.handle('mv-media', async (request) => {
    if (dbMaintenanceInProgress) {
      return new Response('Service Unavailable', { status: 503 });
    }
    try {
      const url = new URL(request.url);
      const mediaId = url.hostname || url.pathname.replace(/^\/+/, '');
      if (!mediaId) {
        return new Response('Not Found', { status: 404 });
      }
      const item = db.getMediaAccessInfo(mediaId);
      if (!item) {
        return new Response('Not Found', { status: 404 });
      }
      const vault = db.getVault(item.vaultId);
      if (!vault) {
        return new Response('Not Found', { status: 404 });
      }
      const status = await inspectVaultStatusAsync(vault, { useCache: true });
      if (status.lockState !== 'unlocked') {
        thumbStore.clearMemoryCache();
        return new Response('Vault Locked', { status: 403 });
      }

      const fullPath = resolveContainedRealPathSync(vault.mountPointPath, item.relativePath, {
        requireExists: true,
        rejectSymlink: true
      });
      if (!fullPath) {
        return new Response('Missing File', { status: 404 });
      }

      const stat = await fs.promises.stat(fullPath).catch(() => null);
      if (!stat || !stat.isFile()) {
        return new Response('Missing File', { status: 404 });
      }

      // Chromium cannot decode image/heic natively; transcode on-the-fly via macOS sips
      if (process.platform === 'darwin' && isHeifExt(item.mimeExt)) {
        const jpegBuf = await transcodeHeicToJpegBuffer(fullPath, { quality: 90 });
        if (jpegBuf) {
          const body = new Uint8Array(jpegBuf.buffer, jpegBuf.byteOffset, jpegBuf.byteLength);
          return new Response(body, {
            status: 200,
            headers: {
              'Content-Type': 'image/jpeg',
              'Cache-Control': 'no-store, max-age=0'
            }
          });
        }
        return new Response('HEIC Transcode Failed', { status: 500 });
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
            } catch (err) {
              nodeStream.destroy();
              controller.error(err);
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
        if (!match || (match[1] === '' && match[2] === '')) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` }
          });
        }

        let start: number;
        let end: number;
        if (match[1] === '' && match[2] !== '') {
          const suffix = Number(match[2]);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${fileSize}` }
            });
          }
          start = Math.max(0, fileSize - suffix);
          end = fileSize - 1;
        } else {
          start = Number(match[1]);
          end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
        }

        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start > end ||
          start >= fileSize
        ) {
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
  for (const v of db.listVaults()) {
    if (
      (v.cipherRootPath && isPathInsideOrEqualRealSync(targetPath, v.cipherRootPath)) ||
      (v.mountPointPath && isPathInsideOrEqualRealSync(targetPath, v.mountPointPath))
    ) {
      throw new Error(
        `安全拦截：禁止将导出文件写入保险库「${v.name}」的密文目录或挂载目录内，请选择外部目录保存`
      );
    }
  }
}

function resolveUnlockedMediaPath(vaultId: string, mediaId: string): { fullPath: string; fileName: string } | null {
  const vault = db.getVault(vaultId);
  const item = db.getMediaAccessInfo(mediaId);
  if (!vault || !item || item.vaultId !== vaultId) return null;
  if (inspectVaultStatus(vault).lockState !== 'unlocked') return null;
  const fullPath = resolveContainedRealPathSync(vault.mountPointPath, item.relativePath, {
    requireExists: true,
    rejectSymlink: true
  });
  if (!fullPath) return null;
  return { fullPath, fileName: path.basename(fullPath) };
}

function registerIpcHandlers(): void {
  ipcMain.handle('vault:list', async (): Promise<VaultWithStatus[]> => {
    const rawVaults = db.listVaults();
    const vaults = await Promise.all(
      rawVaults.map((v) => inspectVaultStatusAsync(v, { useCache: false }))
    );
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
    lastReadOnlyStates.set(withStatus.id, Boolean(withStatus.isReadOnlyMount));
    return withStatus;
  });

  ipcMain.handle('vault:update', (_evt, input: UpdateVaultInput): VaultWithStatus => {
    const updated = db.updateVault(input);
    invalidateVaultStatusCache(updated.id);
    const withStatus = inspectVaultStatus(updated);
    lastLockStates.set(withStatus.id, withStatus.lockState);
    lastReadOnlyStates.set(withStatus.id, Boolean(withStatus.isReadOnlyMount));
    return withStatus;
  });

  ipcMain.handle('vault:remove', async (_evt, vaultId: string): Promise<void> => {
    activeCloudAudits.get(vaultId)?.abort();
    await scanner.pauseAndWait(vaultId);
    revokeQueueReveal(vaultId);
    const mediaIds = db.listMediaIdsByVault(vaultId);
    db.removeVault(vaultId);
    removeRetainedManifestFile(appDataDir, vaultId);
    const deletedThumbs = await thumbStore.deleteManyAsync(mediaIds);
    thumbStore.clearMemoryCache();
    db.vacuum();
    invalidateVaultStatusCache(vaultId);
    lastLockStates.delete(vaultId);
    lastReadOnlyStates.delete(vaultId);
    safeLog.info('Vault', 'Removed vault and cleaned up encrypted artifacts', {
      deletedThumbs
    });
  });

  ipcMain.handle('vault:reorder', (_evt, orderedIds: string[]): void => {
    db.reorderVaults(orderedIds);
  });

  ipcMain.handle('vault:refresh-status', async (_evt, vaultId: string): Promise<VaultWithStatus> => {
    const vault = db.getVault(vaultId);
    if (!vault) throw new Error('Vault not found');
    invalidateVaultStatusCache(vaultId);
    const withStatus = await inspectVaultStatusAsync(vault, { useCache: false });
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

  ipcMain.handle('dialog:pick-cover-image', async (_evt, title: string): Promise<string | null> => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openFile'],
      filters: [
        {
          name: '图片文件',
          extensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif', 'bmp', 'avif']
        }
      ]
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('vault:list-import-dirs', async (_evt, vaultId: string) => {
    return listVaultImportDirectories(db, vaultId);
  });

  ipcMain.handle(
    'vault:import-media',
    async (_evt, vaultId: string, sourcePaths: string[], targetSubDir?: string) => {
      return importFilesIntoVault(db, vaultId, sourcePaths, targetSubDir);
    }
  );

  ipcMain.handle(
    'vault:move-media',
    async (_evt, vaultId: string, mediaIds: string[], targetSubDir?: string) => {
      const res = await moveMediaFilesInVault(db, vaultId, mediaIds, targetSubDir);
      if (res.movedCount > 0) {
        try {
          syncRetainedManifestFile(db, appDataDir, vaultId);
        } catch {
          // non-fatal
        }
        try {
          await syncVaultCipherMappingsFast(db, vaultId);
        } catch {
          // non-fatal
        }
      }
      return res;
    }
  );

  ipcMain.handle('shell:reveal-media', (_evt, vaultId: string, mediaId: string): boolean => {
    const resolved = resolveUnlockedMediaPath(vaultId, mediaId);
    if (!resolved) return false;
    shell.showItemInFolder(resolved.fullPath);
    return true;
  });

  ipcMain.handle('shell:open-media', async (_evt, vaultId: string, mediaId: string): Promise<boolean> => {
    const resolved = resolveUnlockedMediaPath(vaultId, mediaId);
    if (!resolved) return false;
    // Allowlist: only allow opening recognized safe media/document formats (never executables/scripts)
    if (!classifyMediaExt(resolved.fileName)) {
      return false;
    }
    const err = await shell.openPath(resolved.fullPath);
    return err === '';
  });

  ipcMain.handle('shell:open-external-url', async (_evt, rawUrl: string): Promise<boolean> => {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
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

  ipcMain.handle('media:query', async (_evt, options: MediaQueryOptions) => {
    const vault = db.getVault(options.vaultId);
    if (!vault) {
      return { items: [], total: 0 };
    }
    const status = await inspectVaultStatusAsync(vault, { useCache: true });
    if (status.lockState !== 'unlocked') {
      thumbStore.clearMemoryCache();
      return { items: [], total: 0 };
    }
    return db.queryMedia(options);
  });

  ipcMain.handle('media:stats', (_evt, vaultId: string) => {
    return db.getVaultStats(vaultId);
  });

  // M2: Favorites, Tags & Duplicates
  ipcMain.handle('media:toggle-favorite', (_evt, mediaId: string) => {
    return db.toggleFavorite(mediaId);
  });

  ipcMain.handle(
    'media:update-source-url',
    async (_evt, mediaId: string, sourceUrl: string | null) => {
      const trimmed = sourceUrl?.trim() ?? '';
      if (trimmed.length === 0) {
        const updated = db.updateMediaSourceUrl(mediaId, null);
        return { item: updated, coverStatus: 'skipped' as const };
      }

      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error('请输入有效的 http:// 或 https:// 链接');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('仅支持 http:// 或 https:// 来源链接');
      }

      const normalizedUrl = parsed.toString();
      const updated = db.updateMediaSourceUrl(mediaId, normalizedUrl);
      if (!updated) {
        return { item: null, coverStatus: 'skipped' as const };
      }

      // Respect user-uploaded custom cover; do not overwrite it automatically
      if (updated.hasCustomThumbnail) {
        return { item: updated, coverStatus: 'kept_custom' as const };
      }

      try {
        const rawCover = await fetchCoverImageFromUrl(normalizedUrl);
        if (rawCover) {
          const jpeg = await normalizeCoverImageBufferToJpeg(rawCover);
          await thumbStore.putAsync(mediaId, jpeg);
          const withCover = db.setMediaCustomThumbnail(mediaId, true, false);
          return { item: withCover ?? updated, coverStatus: 'fetched' as const };
        }
      } catch {
        // Non-fatal: URL is still saved even if cover extraction fails
      }
      return { item: updated, coverStatus: 'failed' as const };
    }
  );

  ipcMain.handle('media:fetch-cover-from-url', async (_evt, mediaId: string) => {
    const item = db.getMediaItemById(mediaId);
    if (!item) throw new Error('媒体记录不存在');
    if (!item.sourceUrl) {
      throw new Error('尚未填写来源链接，请先添加链接');
    }
    try {
      const rawCover = await fetchCoverImageFromUrl(item.sourceUrl);
      if (!rawCover) {
        return { item, coverStatus: 'failed' as const };
      }
      const jpeg = await normalizeCoverImageBufferToJpeg(rawCover);
      await thumbStore.putAsync(mediaId, jpeg);
      const updated = db.setMediaCustomThumbnail(mediaId, true, false);
      return { item: updated ?? item, coverStatus: 'fetched' as const };
    } catch {
      return { item, coverStatus: 'failed' as const };
    }
  });

  ipcMain.handle('media:set-custom-cover', async (_evt, mediaId: string, imagePath: string) => {
    const item = db.getMediaItemById(mediaId);
    if (!item) throw new Error('媒体记录不存在');
    const jpeg = await generateCoverThumbnailJpeg(imagePath);
    await thumbStore.putAsync(mediaId, jpeg);
    return db.setMediaCustomThumbnail(mediaId, true, true);
  });

  ipcMain.handle('media:clear-custom-cover', async (_evt, mediaId: string) => {
    const item = db.getMediaItemById(mediaId);
    if (!item) throw new Error('媒体记录不存在');
    // Try to restore embedded artwork if the vault is unlocked and file is present
    const resolved = resolveUnlockedMediaPath(item.vaultId, mediaId);
    if (resolved && item.mediaType === 'audio') {
      const meta = await extractMediaMetadata(resolved.fullPath, 'audio');
      if (meta.thumbnailJpeg) {
        await thumbStore.putAsync(mediaId, meta.thumbnailJpeg);
        return db.setMediaCustomThumbnail(mediaId, true, false);
      }
    }
    thumbStore.delete(mediaId);
    return db.setMediaCustomThumbnail(mediaId, false, false);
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

  ipcMain.handle('media:duplicates', async (_evt, vaultId: string) => {
    const vault = db.getVault(vaultId);
    if (!vault) return [];
    const status = await inspectVaultStatusAsync(vault, { useCache: true });
    if (status.lockState !== 'unlocked') {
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

  ipcMain.handle('batch:detail', async (_evt, batchId: string) => {
    const summary = db.getChangeBatchSummary(batchId);
    if (!summary) return null;
    const vault = db.getVault(summary.vaultId);
    const status = vault ? await inspectVaultStatusAsync(vault, { useCache: true }) : null;
    const unlocked = Boolean(status && status.lockState === 'unlocked');
    return db.getChangeBatchDetail(batchId, unlocked);
  });

  ipcMain.handle('batch:create', (_evt, vaultId: string) => {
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
    writeFileAtomicSync(result.filePath, formatCipherManifestMarkdown(detail), { mode: 0o600 });
    trackExportedPath(result.filePath);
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
    trackExportedPath(result.stagingDir);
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
    const target = resolveContainedRealPathSync(vault.cipherRootPath, cipherRelPath, {
      requireExists: true,
      rejectSymlink: true
    });
    if (!target) return false;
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
          safeSendToRenderer('verify:progress', progress);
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
            safeSendToRenderer('verify:progress', progress);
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
    const safeName = sanitizeExportName(vault.name);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出保险库骨架急救包（仅含密文元数据，不含任何明文）',
      defaultPath: `${safeName}-skeleton-${dateTag}.mvskeleton`,
      filters: [{ name: 'MediaVault Skeleton Archive', extensions: ['mvskeleton'] }]
    });
    if (res.canceled || !res.filePath) return null;
    assertExportPathOutsideVaults(res.filePath);
    const exported = await exportVaultSkeletonBackup(db, vaultId, res.filePath);
    trackExportedPath(res.filePath);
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
            if (activeCloudAudits.get(vaultId) === controller) {
              safeSendToRenderer('verify:cloud-audit-progress', progress);
            }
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
          safeSendToRenderer('verify:spot-check-progress', progress);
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
    if (dbMaintenanceInProgress) {
      throw new Error('数据库正在维护中，请稍后再试');
    }
    const dateTag = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出加密管理数据库备份',
      defaultPath: `mediavault-db-${dateTag}.mvbackup`,
      filters: [{ name: 'MediaVault Encrypted Backup', extensions: ['mvbackup'] }]
    });
    if (res.canceled || !res.filePath) return null;
    assertExportPathOutsideVaults(res.filePath);
    await exportPortableEncryptedBackup(db, currentDbKeyHex, res.filePath, passphrase);
    trackExportedPath(res.filePath);
    return res.filePath;
  });

  ipcMain.handle('db:import-backup', async (_evt, passphrase: string): Promise<boolean> => {
    if (!mainWindow) return false;
    if (dbMaintenanceInProgress) {
      throw new Error('数据库正在维护中，请勿重复操作');
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要导入的加密管理数据库备份 (.mvbackup)',
      properties: ['openFile'],
      filters: [{ name: 'MediaVault Encrypted Backup', extensions: ['mvbackup'] }]
    });
    if (res.canceled || res.filePaths.length === 0) return false;

    const srcFile = res.filePaths[0];
    const safetyBackup = `${dbFilePath}.pre-import.bak`;

    dbMaintenanceInProgress = true;
    stopVaultStatusMonitor();
    for (const ctrl of activeCloudAudits.values()) {
      ctrl.abort();
    }
    activeCloudAudits.clear();
    revokeQueueReveal();

    // Pause and AWAIT all running scan workers before closing DB
    await scanner.pauseAndWait();
    db.close();
    fs.copyFileSync(dbFilePath, safetyBackup);

    try {
      await importPortableEncryptedBackup(srcFile, passphrase, dbFilePath, currentDbKeyHex);
      db = new VaultDatabase(dbFilePath, currentDbKeyHex);
      const restoredSettings = db.getSettings();
      nativeTheme.themeSource = restoredSettings.themeMode;
      thumbStore.clearMemoryCache();
      lastLockStates.clear();
      lastReadOnlyStates.clear();
      invalidateVaultStatusCache();
      scanner = createScanner(restoredSettings.scanConcurrency);
      if (fs.existsSync(safetyBackup)) fs.unlinkSync(safetyBackup);
      void thumbStore.pruneOrphansAsync(db.getAllMediaIdSet());
      return true;
    } catch (err) {
      // Restore previous DB cleanly on failure (e.g. wrong passphrase)
      if (fs.existsSync(safetyBackup)) {
        fs.copyFileSync(safetyBackup, dbFilePath);
        fs.unlinkSync(safetyBackup);
      }
      db = new VaultDatabase(dbFilePath, currentDbKeyHex);
      const prevSettings = db.getSettings();
      nativeTheme.themeSource = prevSettings.themeMode;
      scanner = createScanner(prevSettings.scanConcurrency);
      throw err;
    } finally {
      dbMaintenanceInProgress = false;
      startVaultStatusMonitor();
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
    const allowReveal = isQueueRevealActive(vaultId);
    try {
      return await executeOffloadQueue(db, thumbStore, appDataDir, vaultId, {
        allowLockedPlainReveal: allowReveal
      });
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
    const safeName = sanitizeExportName(vault.name);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出确定保存文件清单（含活跃与云端归档，不含彻底删除项，零明文）',
      defaultPath: `${safeName}-retained-manifest-${dateTag}.json`,
      filters: [{ name: 'Retained Assets Manifest (JSON)', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return null;
    assertExportPathOutsideVaults(res.filePath);
    exportRetainedManifestToPath(db, appDataDir, vaultId, res.filePath);
    trackExportedPath(res.filePath);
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

  ipcMain.handle('app:open-data-dir', async (): Promise<boolean> => {
    if (!fs.existsSync(appDataDir)) return false;
    const err = await shell.openPath(appDataDir);
    return err === '';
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
      revokeQueueReveal(vaultStatus.id);
      safeLog.info('VaultMonitor', 'Vault locked; hid gallery and purged memory cache', {
        vaultId: vaultStatus.id
      });
    }
    safeSendToRenderer('vault:status-changed', vaultStatus);
  }
}

function stopVaultStatusMonitor(): void {
  if (statusPollTimer) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
  }
}

function startVaultStatusMonitor(): void {
  stopVaultStatusMonitor();
  statusPollTimer = setInterval(() => {
    if (statusPollInFlight || dbMaintenanceInProgress) return;
    statusPollInFlight = true;
    void (async () => {
      try {
        const vaults = db.listVaults();
        for (const v of vaults) {
          if (dbMaintenanceInProgress) break;
          const status = await inspectVaultStatusAsync(v, { useCache: false });
          handleLockTransition(status);
        }
      } catch {
        // ignore transient poll errors
      } finally {
        statusPollInFlight = false;
      }
    })();
  }, 3000);
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    applyMacAppBranding();
    cleanupHeicTempDir();
    configureContentSecurityPolicy();

    appDataDir = path.join(app.getPath('userData'), 'vault-data');
    const keyStore = new KeyStore(appDataDir, safeStorage);
    const keys = keyStore.getOrCreateKeys();

    dbFilePath = path.join(appDataDir, 'index.db');
    currentDbKeyHex = keys.dbKeyHex;
    db = new VaultDatabase(dbFilePath, currentDbKeyHex);
    const initialSettings = db.getSettings();
    nativeTheme.themeSource = initialSettings.themeMode;
    thumbStore = new EncryptedThumbnailStore(path.join(appDataDir, 'thumbs'), keys.thumbnailKey);
    scanner = createScanner(initialSettings.scanConcurrency);

    registerProtocols();
    registerIpcHandlers();
    createWindow();
    startVaultStatusMonitor();

    // Defer orphan thumbnail cleanup until after window creation so cold startup stays snappy
    setTimeout(() => {
      if (!dbMaintenanceInProgress) {
        void thumbStore.pruneOrphansAsync(db.getAllMediaIdSet());
      }
    }, 2000).unref();

    // Revoke Touch ID temporary reveal & purge decrypted RAM cache on macOS screen lock / sleep
    powerMonitor.on('lock-screen', () => revokeQueueReveal());
    powerMonitor.on('suspend', () => revokeQueueReveal());

    app.on('activate', () => {
      applyMacAppBranding();
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('before-quit', () => {
    stopVaultStatusMonitor();
    for (const ctrl of activeCloudAudits.values()) {
      ctrl.abort();
    }
    activeCloudAudits.clear();
    if (db) {
      try {
        for (const v of db.listVaults()) {
          scanner?.pause(v.id);
        }
      } catch {
        // ignore if db already closed
      }
    }
    revokeQueueReveal();
    cleanupHeicTempDir();
    try {
      db?.close();
    } catch {
      // ignore
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
