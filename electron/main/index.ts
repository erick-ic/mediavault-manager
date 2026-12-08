import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  shell
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AppSettings,
  CreateVaultInput,
  MediaQueryOptions,
  ScanProgress,
  UpdateVaultInput,
  VaultLockState,
  VaultWithStatus
} from '../../shared/types';
import {
  buildOnDemandDownloadGuide,
  syncVaultCipherMappingsFast
} from './scanner/cipherMatcher';
import {
  formatCipherManifestMarkdown,
  generateCipherChangeBatch
} from './scanner/cipherScanner';
import { PlainMediaScanner } from './scanner/plainScanner';
import { KeyStore } from './security/keyStore';
import { safeLog } from './security/logger';
import { VaultDatabase } from './storage/database';
import {
  exportPortableEncryptedBackup,
  importPortableEncryptedBackup
} from './storage/dbMigration';
import { EncryptedThumbnailStore } from './storage/thumbnailStore';
import { safeDeleteMediaFiles } from './vault/mediaDeletion';
import { inspectVaultStatus } from './vault/vaultManager';
import { autoPlaceDownloadedCipherFiles } from './verifier/cipherPlacer';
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
const recentExportedPaths = new Set<string>();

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

function resolveAppIcon() {
  const candidates = [
    path.join(__dirname, '../../build/icon.png'),
    path.join(process.cwd(), 'build/icon.png'),
    path.join(__dirname, '../../public/app-icon.png')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img;
    }
  }
  return undefined;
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
      if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') {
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
      if (!vault || inspectVaultStatus(vault).lockState !== 'unlocked') {
        thumbStore.clearMemoryCache();
        return new Response('Vault Locked', { status: 403 });
      }

      const fullPath = path.join(vault.mountPointPath, item.relativePath);
      if (!fs.existsSync(fullPath)) {
        return new Response('Missing File', { status: 404 });
      }

      const fileUrl = pathToFileURL(fullPath).toString();
      const response = await net.fetch(fileUrl, { headers: request.headers });
      const headers = new Headers(response.headers);
      const explicitMime = MIME_BY_EXT[item.mimeExt.toLowerCase()];
      if (explicitMime) {
        headers.set('Content-Type', explicitMime);
      }
      headers.set('Cache-Control', 'no-store, max-age=0');

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
    } catch {
      return new Response('Error', { status: 500 });
    }
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('vault:list', (): VaultWithStatus[] => {
    const vaults = db.listVaults().map(inspectVaultStatus);
    for (const v of vaults) {
      lastLockStates.set(v.id, v.lockState);
    }
    return vaults;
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
    const deletedThumbs = thumbStore.deleteMany(mediaIds);
    thumbStore.clearMemoryCache();
    db.vacuum();
    lastLockStates.delete(vaultId);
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
      filters: [{ name: 'Cryptomator Cipher Files (.c9r)', extensions: ['c9r'] }]
    });
    if (result.canceled) return [];
    return result.filePaths;
  });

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
    (_evt, vaultId: string, forceRebuild = false): Promise<ScanProgress> => {
      return scanner.scan(vaultId, forceRebuild);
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
    (_evt, vaultId: string, mediaIds: string[], mode: 'trash' | 'unlink' = 'trash') => {
      return safeDeleteMediaFiles(db, thumbStore, vaultId, mediaIds, (fullPath) =>
        mode === 'unlink' ? fs.promises.unlink(fullPath) : shell.trashItem(fullPath)
      );
    }
  );

  ipcMain.handle('media:dismiss-missing', (_evt, vaultId: string, mediaIds: string[]) => {
    const count = db.dismissMissingMedia(vaultId, mediaIds);
    for (const id of mediaIds) {
      thumbStore.delete(id);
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
    return db.confirmChangeBatchUploaded(batchId, userNote);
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
    fs.writeFileSync(result.filePath, formatCipherManifestMarkdown(detail), 'utf8');
    recentExportedPaths.add(result.filePath);
    return result.filePath;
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
    return verifyCipherDirectoryAgainstSnapshot(
      db,
      vaultId,
      targetSnapId,
      vault.cipherRootPath,
      'local_check'
    );
  });

  ipcMain.handle(
    'verify:restore-staging',
    (_evt, vaultId: string, snapshotId: string, stagingDir: string) => {
      return verifyCipherDirectoryAgainstSnapshot(
        db,
        vaultId,
        snapshotId,
        stagingDir,
        'restore_staging'
      );
    }
  );

  ipcMain.handle('verify:spot-check', (_evt, unlockedDir: string, sampleLimit = 20) => {
    return spotCheckUnlockedMedia(unlockedDir, sampleLimit);
  });

  ipcMain.handle('verify:history', (_evt, vaultId: string) => {
    return db.listVerificationHistory(vaultId);
  });

  ipcMain.handle('verify:auto-place-ciphers', (_evt, vaultId: string, sourcePaths: string[]) => {
    return autoPlaceDownloadedCipherFiles(db, vaultId, sourcePaths);
  });

  ipcMain.handle('db:export-backup', async (_evt, passphrase: string): Promise<string | null> => {
    if (!mainWindow) return null;
    const dateTag = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出加密管理数据库备份',
      defaultPath: `mediavault-db-${dateTag}.mvbackup`,
      filters: [{ name: 'MediaVault Encrypted Backup', extensions: ['mvbackup'] }]
    });
    if (res.canceled || !res.filePath) return null;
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
  const prev = lastLockStates.get(vaultStatus.id);
  if (prev !== vaultStatus.lockState) {
    lastLockStates.set(vaultStatus.id, vaultStatus.lockState);
    if (vaultStatus.lockState !== 'unlocked') {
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
  const dockIcon = resolveAppIcon();
  if (process.platform === 'darwin' && dockIcon) {
    app.dock?.setIcon(dockIcon);
  }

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
