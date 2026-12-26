import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowUpNarrowWide,
  Check,
  CheckSquare,
  ChevronRight,
  Cloud,
  CloudDownload,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FileKey2,
  FileText,
  Film,
  Folder,
  FolderInput,
  FolderSearch,
  FolderTree,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  LayoutGrid,
  Link2,
  List,
  Lock,
  Music,
  Pause,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Star,
  Tag as TagIcon,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import type {
  ImportMediaResult,
  MappingSyncResult,
  MediaFilterCategory,
  MediaItem,
  MediaSortBy,
  MoveMediaResult,
  OffloadQueueAction,
  OnDemandDownloadGuide,
  SortOrder,
  StatusDotColors,
  TagRecord,
  VaultWithStatus
} from '@shared/types';
import { formatBytes, formatDateTime, formatDuration } from '../utils/format';
import { ESC_PRIORITY, useEscClose } from '../utils/escManager';
import { ConfirmDialog } from './ConfirmDialog';
import { ImportMediaModal } from './ImportMediaModal';
import { MediaPreviewModal } from './MediaPreviewModal';
import { MoveMediaModal } from './MoveMediaModal';

interface MediaLibraryViewProps {
  vault: VaultWithStatus;
  category: MediaFilterCategory;
  dotColors: StatusDotColors;
  activeTag: TagRecord | null;
  allTags: TagRecord[];
  items: MediaItem[];
  focusMediaId?: string | null;
  onConsumeFocusMedia?: () => void;
  total: number;
  loading: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  search: string;
  sortBy: MediaSortBy;
  sortOrder: SortOrder;
  onSearchChange: (value: string) => void;
  onSortByChange: (value: MediaSortBy) => void;
  onToggleSortOrder: () => void;
  onRefreshStatus: () => Promise<VaultWithStatus | null>;
  isScanning: boolean;
  syncSpinning: boolean;
  showPauseBtn: boolean;
  onStartScan: () => void | Promise<unknown>;
  onPauseScan: () => void;
  onRevealInFinder: (item: MediaItem) => void;
  onToggleFavorite: (mediaId: string) => Promise<void>;
  onUpdateMediaItem?: (updated: MediaItem) => void;
  onMoveMediaCompleted?: () => Promise<void>;
  onSetMediaTags: (mediaId: string, tagIds: string[]) => Promise<void>;
  onCreateAndAttachTag: (mediaId: string, name: string) => Promise<void>;
  onSyncCipherMappings: () => Promise<MappingSyncResult>;
  onDismissMissing: (mediaIds: string[]) => Promise<void>;
  offloadQueueActions: Record<string, OffloadQueueAction>;
  onAddToOffloadQueue: (mediaIds: string[]) => Promise<void>;
  onRemoveFromOffloadQueue: (mediaIds: string[]) => Promise<void>;
  onOpenOffloadQueue: () => void;
  onOpenQuickRestore: () => void;
  onPermanentDeleteLocal: (mediaIds: string[]) => Promise<void>;
  onPermanentDeleteCloudOrMissing: (mediaIds: string[]) => Promise<void>;
}

const CATEGORY_LABELS: Record<MediaFilterCategory, string> = {
  all: '全部媒体',
  photos: '图片',
  videos: '视频',
  audio: '音频',
  files: '文档/压缩包',
  favorites: '收藏',
  recent: '最近新增',
  unbacked_up: '待备份',
  cloud_archived: '已归档',
  missing: '缺失文件'
};

const ARCHIVE_EXTS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz']);

function isArchiveFile(ext: string): boolean {
  return ARCHIVE_EXTS.has(ext.toLowerCase());
}

export const MediaLibraryView: React.FC<MediaLibraryViewProps> = ({
  vault,
  category,
  dotColors,
  activeTag,
  allTags,
  items,
  focusMediaId,
  onConsumeFocusMedia,
  total,
  loading,
  loadingMore = false,
  onLoadMore,
  search,
  sortBy,
  sortOrder,
  onSearchChange,
  onSortByChange,
  onToggleSortOrder,
  onRefreshStatus,
  isScanning,
  syncSpinning: parentSyncSpinning,
  showPauseBtn,
  onStartScan,
  onPauseScan,
  onRevealInFinder,
  onToggleFavorite,
  onUpdateMediaItem,
  onMoveMediaCompleted,
  onSetMediaTags,
  onCreateAndAttachTag,
  onSyncCipherMappings,
  onDismissMissing,
  offloadQueueActions,
  onAddToOffloadQueue,
  onRemoveFromOffloadQueue,
  onOpenOffloadQueue,
  onOpenQuickRestore,
  onPermanentDeleteLocal,
  onPermanentDeleteCloudOrMissing
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [newTagInput, setNewTagInput] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [syncingMap, setSyncingMap] = useState(false);
  const [mapSyncFeedback, setMapSyncFeedback] = useState<string | null>(null);
  const [downloadGuide, setDownloadGuide] = useState<OnDemandDownloadGuide | null>(null);
  const [copiedGuide, setCopiedGuide] = useState(false);
  const [thumbVersions, setThumbVersions] = useState<Record<string, number>>({});
  const [editingSourceUrl, setEditingSourceUrl] = useState(false);
  const [sourceUrlDraft, setSourceUrlDraft] = useState('');
  const [savingSourceUrl, setSavingSourceUrl] = useState(false);
  const [sourceUrlError, setSourceUrlError] = useState<string | null>(null);
  const [sourceUrlNotice, setSourceUrlNotice] = useState<string | null>(null);
  const [updatingCover, setUpdatingCover] = useState(false);
  const [coverError, setCoverError] = useState<string | null>(null);

  const getThumbUrl = (mediaId: string) => {
    const v = thumbVersions[mediaId] ?? 0;
    return `mv-thumb://${mediaId}${v > 0 ? `?v=${v}` : ''}`;
  };

  const handleMediaItemUpdated = (updated: MediaItem, bumpThumb = false) => {
    if (bumpThumb) {
      setThumbVersions((prev) => ({ ...prev, [updated.id]: (prev[updated.id] ?? 0) + 1 }));
    }
    onUpdateMediaItem?.(updated);
  };
  const [checkingLock, setCheckingLock] = useState(false);
  const [lockCheckFeedback, setLockCheckFeedback] = useState<string | null>(null);
  const [syncSpinning, setSyncSpinning] = useState(false);
  const [checkedMissingIds, setCheckedMissingIds] = useState<Set<string>>(new Set());
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [checkedMediaIds, setCheckedMediaIds] = useState<Set<string>>(new Set());
  const [showBatchDownloadModal, setShowBatchDownloadModal] = useState(false);
  const [browseMode, setBrowseMode] = useState<'folder' | 'flat' | 'list'>('folder');
  const [currentFolder, setCurrentFolder] = useState<string>('');
  const [formatFilter, setFormatFilter] = useState<string>('all');
  const [pendingDismissIds, setPendingDismissIds] = useState<string[] | null>(null);
  const [dismissing, setDismissing] = useState(false);
  const [pendingDeleteLocalIds, setPendingDeleteLocalIds] = useState<string[] | null>(null);
  const [pendingDeleteCloudIds, setPendingDeleteCloudIds] = useState<string[] | null>(null);
  const [deletingAction, setDeletingAction] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [pendingMoveItems, setPendingMoveItems] = useState<MediaItem[] | null>(null);
  const [batchFeedback, setBatchFeedback] = useState<{
    text: string;
    showQueueLink?: boolean;
  } | null>(null);

  useEscClose(Boolean(selectedId), () => setSelectedId(null), false, ESC_PRIORITY.PANEL);
  useEscClose(Boolean(downloadGuide), () => setDownloadGuide(null), false, ESC_PRIORITY.MODAL);
  useEscClose(showBatchDownloadModal, () => setShowBatchDownloadModal(false), false, ESC_PRIORITY.MODAL);

  useEffect(() => {
    setEditingSourceUrl(false);
    setSourceUrlError(null);
    setSourceUrlNotice(null);
    setCoverError(null);
  }, [selectedId]);

  // Reset folder, format filter, cross-category multi-selection & stale notices when switching vault, category, or tag
  useEffect(() => {
    setCurrentFolder('');
    setFormatFilter('all');
    setCheckedMediaIds(new Set());
    setCheckedMissingIds(new Set());
    setMultiSelectMode(false);
    setBatchFeedback(null);
  }, [vault.id, category, activeTag?.id]);

  // Immediately dismiss preview & import/move modals when vault locks so they never reappear on unlock
  useEffect(() => {
    if (vault.lockState !== 'unlocked') {
      setPreviewId(null);
      setShowImportModal(false);
      setPendingMoveItems(null);
    }
  }, [vault.lockState]);

  // Focus & scroll to a specific media item when navigated from Dashboard recent strip
  useEffect(() => {
    if (!focusMediaId || loading) return;
    const target = items.find((i) => i.id === focusMediaId);
    if (!target) {
      onConsumeFocusMedia?.();
      return;
    }

    setFormatFilter('all');
    if (browseMode === 'folder') {
      const lastSlash = target.relativePath.lastIndexOf('/');
      setCurrentFolder(lastSlash >= 0 ? target.relativePath.slice(0, lastSlash) : '');
    }
    setSelectedId(target.id);

    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>(
          `[data-media-id="${CSS.escape(target.id)}"]`
        );
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        onConsumeFocusMedia?.();
      });
    });

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [focusMediaId, items, loading, browseMode, onConsumeFocusMedia]);

  // Distinct available formats in the current category/search result (for independent format filter)
  const availableFormats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      const ext = it.mimeExt.toLowerCase();
      if (!ext) continue;
      counts.set(ext, (counts.get(ext) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [items]);

  // Independent, composable pipeline:
  // 1) formatFilter -> 2) currentFolder scope -> 3) browseMode (folder vs flat)
  // Changing any single control never resets the others.
  const { subfolders, visibleFiles, hasAnySubfolder, filteredTotal } = useMemo(() => {
    let anySub = false;
    for (const it of items) {
      if (it.relativePath.includes('/')) {
        anySub = true;
        break;
      }
    }

    const afterFormat =
      formatFilter === 'all'
        ? items
        : items.filter((it) => it.mimeExt.toLowerCase() === formatFilter);

    const prefix = currentFolder ? `${currentFolder}/` : '';
    const inScope = prefix
      ? afterFormat.filter((it) => it.relativePath.startsWith(prefix))
      : afterFormat;

    if (browseMode === 'flat' || browseMode === 'list') {
      return {
        subfolders: [],
        visibleFiles: inScope,
        hasAnySubfolder: anySub,
        filteredTotal: inScope.length
      };
    }

    const folderMap = new Map<
      string,
      {
        name: string;
        fullPath: string;
        count: number;
        totalBytes: number;
        previewIds: string[];
      }
    >();
    const filesHere: MediaItem[] = [];

    for (const item of inScope) {
      const remainder = prefix ? item.relativePath.slice(prefix.length) : item.relativePath;
      const slashIdx = remainder.indexOf('/');
      if (slashIdx >= 0) {
        const dirName = remainder.slice(0, slashIdx);
        const fullPath = currentFolder ? `${currentFolder}/${dirName}` : dirName;
        let entry = folderMap.get(dirName);
        if (!entry) {
          entry = { name: dirName, fullPath, count: 0, totalBytes: 0, previewIds: [] };
          folderMap.set(dirName, entry);
        }
        entry.count += 1;
        entry.totalBytes += item.fileSize;
        if (item.hasThumbnail && entry.previewIds.length < 4) {
          entry.previewIds.push(item.id);
        }
      } else {
        filesHere.push(item);
      }
    }

    const sortedFolders = Array.from(folderMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    );

    return {
      subfolders: sortedFolders,
      visibleFiles: filesHere,
      hasAnySubfolder: anySub,
      filteredTotal: inScope.length
    };
  }, [items, formatFilter, currentFolder, browseMode]);

  const breadcrumbSegments = useMemo(
    () => (currentFolder ? currentFolder.split('/') : []),
    [currentFolder]
  );

  const navigateUp = () => {
    if (!currentFolder) return;
    const idx = currentFolder.lastIndexOf('/');
    setCurrentFolder(idx >= 0 ? currentFolder.slice(0, idx) : '');
  };

  const isMissingView = category === 'missing' && !activeTag;
  const isCloudArchivedView = category === 'cloud_archived' && !activeTag;
  const isRecoverySelectionView = isMissingView || isCloudArchivedView;

  const toggleMissingCheck = (id: string) => {
    setCheckedMissingIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleMediaCheck = (id: string) => {
    setCheckedMediaIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const batchTargetItems = useMemo(() => {
    if (!isRecoverySelectionView) return [];
    if (checkedMissingIds.size === 0) return items;
    return items.filter((i) => checkedMissingIds.has(i.id));
  }, [isRecoverySelectionView, checkedMissingIds, items]);

  const handleOpenImportModal = () => {
    if (vault.isReadOnlyMount) {
      setBatchFeedback({
        text: '当前保险库为「只读挂载」模式，无法写入文件。请先在 Cryptomator 中锁定、取消勾选「只读模式」并重新解锁后再导入。'
      });
      return;
    }
    setShowImportModal(true);
  };

  const handleImportCompleted = (res: ImportMediaResult, destLabel: string) => {
    const extras: string[] = [];
    if (res.renamedCount > 0) extras.push(`重名自动编号 ${res.renamedCount} 个`);
    if (res.skippedDuplicateCount > 0) extras.push(`跳过已存在重复 ${res.skippedDuplicateCount} 个`);
    if (res.skippedIgnoredCount > 0) extras.push(`已过滤系统隐藏文件 ${res.skippedIgnoredCount} 个`);
    if (res.failedCount > 0) {
      extras.push(`失败 ${res.failedCount} 个${res.firstError ? `：${res.firstError}` : ''}`);
    }
    const extraText = extras.length > 0 ? `（${extras.join('，')}）` : '';

    if (res.importedCount > 0) {
      setBatchFeedback({
        text: `已直接导入 ${res.importedCount} 个文件（约 ${formatBytes(res.totalBytes)}）到「${destLabel}」${extraText}，未经过 Finder，不产生 .DS_Store，正在自动刷新图库索引...`
      });
      void onStartScan();
    } else {
      setBatchFeedback({
        text: `本次未新增导入文件${extraText || '（未发现可导入的文件）'}。`
      });
    }
  };

  const handleManualCheckUnlock = async () => {
    setCheckingLock(true);
    setLockCheckFeedback(null);
    try {
      const [updated] = await Promise.all([
        onRefreshStatus(),
        new Promise((r) => setTimeout(r, 600))
      ]);
      const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (!updated || updated.lockState !== 'unlocked') {
        setLockCheckFeedback(
          `${nowTime} 检测结果：仍未检测到 ${vault.mountPointPath} 挂载，请确认已在 Cryptomator 中解锁。`
        );
      }
    } finally {
      setCheckingLock(false);
    }
  };

  const handleCopyText = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
  };

  const handleOpenDownloadGuide = async (mediaId: string) => {
    const guide = await window.mediaVault.getOnDemandDownloadGuide(vault.id, mediaId);
    if (guide) {
      setDownloadGuide(guide);
      setCopiedGuide(false);
    }
  };

  const handleSyncMapping = async () => {
    setSyncingMap(true);
    setMapSyncFeedback(null);
    try {
      const [res] = await Promise.all([
        onSyncCipherMappings(),
        new Promise((r) => setTimeout(r, 600))
      ]);
      const matched = res.matchedExact + res.matchedCandidate;
      if (matched > 0) {
        setMapSyncFeedback(`匹配完成：精确 ${res.matchedExact} 项，候选 ${res.matchedCandidate} 项。`);
      } else {
        setMapSyncFeedback(
          `未找到大小吻合的密文文件（共检查 ${res.totalActiveMedia} 项），请确认「本地密文目录」配置正确。`
        );
      }
    } catch (err) {
      setMapSyncFeedback(err instanceof Error ? err.message : '匹配失败，请检查本地密文目录');
    } finally {
      setSyncingMap(false);
    }
  };

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? null,
    [items, selectedId]
  );

  const previewIndex = useMemo(
    () => (previewId ? visibleFiles.findIndex((i) => i.id === previewId) : -1),
    [visibleFiles, previewId]
  );

  // Strict privacy requirement: hide all gallery content when vault is locked
  if (vault.lockState !== 'unlocked') {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center">
        <div className="glass-panel flex w-full max-w-md flex-col items-center rounded-3xl p-8">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-500/12 text-slate-600">
            <Lock className="h-7 w-7" />
          </div>
          <h2 className="mt-4 text-[16px] font-semibold text-slate-900">保险库已锁定，图库内容已隐藏</h2>
          <p className="mt-1.5 text-[12px] leading-relaxed text-slate-500">
            为保护隐私，当 Cryptomator 保险库处于锁定状态时，所有图片、视频缩略图与文件名均不可见，内存缓存已自动清空。
            请先在 Cryptomator 中解锁「{vault.name}」。
          </p>
          <button
            type="button"
            disabled={checkingLock}
            onClick={() => void handleManualCheckUnlock()}
            className="btn-base btn-primary mt-5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checkingLock ? 'animate-spin' : ''}`} />
            {checkingLock ? '正在检测挂载状态...' : '我已解锁，刷新状态'}
          </button>
          {lockCheckFeedback && (
            <p className="mt-3 rounded-xl bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-800">
              {lockCheckFeedback}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full overflow-hidden">
      {/* Main Grid Area */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Filter & Search Toolbar */}
        <div className="glass-toolbar flex items-center justify-between gap-3 px-5 py-2.5">
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <h2 className="truncate text-[14px] font-semibold text-slate-900">
              {activeTag ? `标签：${activeTag.name}` : CATEGORY_LABELS[category]}
            </h2>
            <span className="shrink-0 whitespace-nowrap text-[12px] tabular-nums text-slate-400">
              {formatFilter !== 'all' || currentFolder
                ? `匹配 ${filteredTotal} / 共 ${total} 项`
                : `共 ${total} 项`}
            </span>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            <div className="relative shrink-0">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="搜索文件名或目录..."
                className="glass-input h-8 w-44 pl-8 pr-3 text-[12px]"
              />
            </div>

            <select
              value={formatFilter}
              onChange={(e) => setFormatFilter(e.target.value)}
              title="按文件格式筛选（可与其他条件自由叠加）"
              className="glass-input h-8 w-28 shrink-0 px-2.5 text-[12px]"
            >
              <option value="all">全部格式</option>
              {availableFormats.map(([ext, cnt]) => (
                <option key={ext} value={ext}>
                  {ext.replace(/^\./, '').toUpperCase()} ({cnt})
                </option>
              ))}
            </select>

            <select
              value={sortBy}
              onChange={(e) => onSortByChange(e.target.value as MediaSortBy)}
              className="glass-input h-8 w-32 shrink-0 px-2.5 text-[12px]"
            >
              <option value="modifiedAt">按修改时间</option>
              <option value="createdAt">按创建时间</option>
              <option value="fileSize">按文件大小</option>
              <option value="fileName">按文件名</option>
              <option value="format">按格式</option>
            </select>

            {/* Folder vs Flat vs List View Mode Switcher */}
            <div className="inline-flex h-8 items-center rounded-[0.65rem] border border-slate-900/10 bg-white/60 p-0.5">
              <button
                type="button"
                onClick={() => setBrowseMode('folder')}
                title="按保险库目录层级浏览"
                className={`inline-flex h-full items-center gap-1 rounded-[0.5rem] border px-2.5 text-[13px] font-medium transition-colors ${
                  browseMode === 'folder'
                    ? 'accent-pill-active'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                <FolderTree className="h-3.5 w-3.5" />
                按目录
              </button>
              <button
                type="button"
                onClick={() => setBrowseMode('flat')}
                title={currentFolder ? '平铺显示当前目录及子目录全部媒体' : '平铺显示全部媒体'}
                className={`inline-flex h-full items-center gap-1 rounded-[0.5rem] border px-2.5 text-[13px] font-medium transition-colors ${
                  browseMode === 'flat'
                    ? 'accent-pill-active'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                平铺
              </button>
              <button
                type="button"
                onClick={() => setBrowseMode('list')}
                title={currentFolder ? '以列表显示当前目录及子目录全部媒体' : '以列表显示全部媒体'}
                className={`inline-flex h-full items-center gap-1 rounded-[0.5rem] border px-2.5 text-[13px] font-medium transition-colors ${
                  browseMode === 'list'
                    ? 'accent-pill-active'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                <List className="h-3.5 w-3.5" />
                列表
              </button>
            </div>

            <button
              type="button"
              onClick={onToggleSortOrder}
              title={sortOrder === 'desc' ? '降序' : '升序'}
              className="btn-base btn-secondary px-2"
            >
              {sortOrder === 'desc' ? (
                <ArrowDownWideNarrow className="h-3.5 w-3.5" />
              ) : (
                <ArrowUpNarrowWide className="h-3.5 w-3.5" />
              )}
            </button>

            {!isRecoverySelectionView && (
              <button
                type="button"
                disabled={isScanning}
                onClick={handleOpenImportModal}
                title={
                  vault.isReadOnlyMount
                    ? '当前为只读挂载，请先在 Cryptomator 取消只读模式并重新解锁后再导入'
                    : '选择目标子目录（支持已有目录或自动新建）并导入文件，绕过 Finder 避免产生 .DS_Store'
                }
                className={`btn-base btn-secondary ${vault.isReadOnlyMount ? 'opacity-70' : ''}`}
              >
                <Upload className="h-3.5 w-3.5" />
                导入文件
              </button>
            )}

            {isScanning && showPauseBtn ? (
              <button
                type="button"
                onClick={onPauseScan}
                className="btn-base btn-secondary text-amber-700"
              >
                <Pause className="h-3.5 w-3.5 text-amber-600" />
                暂停
              </button>
            ) : (
              <button
                type="button"
                disabled={isScanning || parentSyncSpinning}
                onClick={onStartScan}
                title="解锁态 · 刷新本地图库列表与缩略图（不涉及网盘上传）"
                className="btn-base btn-primary"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${
                    isScanning || parentSyncSpinning ? 'animate-spin' : ''
                  }`}
                />
                {isScanning || parentSyncSpinning ? '刷新中...' : '刷新图库索引'}
              </button>
            )}

            {!isRecoverySelectionView && visibleFiles.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  if (multiSelectMode) {
                    setMultiSelectMode(false);
                    setCheckedMediaIds(new Set());
                  } else {
                    setMultiSelectMode(true);
                  }
                }}
                className="btn-base btn-secondary"
              >
                <CheckSquare className="h-3.5 w-3.5" />
                {multiSelectMode ? '退出批量' : '批量管理'}
              </button>
            )}
          </div>
        </div>

        {/* Dedicated Batch Selection Bar (prevents top toolbar overflow & button hierarchy clash) */}
        {!isRecoverySelectionView && multiSelectMode && visibleFiles.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-900/6 bg-white/55 px-5 py-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-700">
                已选 <strong className="font-mono text-slate-900">{checkedMediaIds.size}</strong> /{' '}
                <span className="font-mono">{visibleFiles.length}</span> 项
              </span>
              <button
                type="button"
                onClick={() => {
                  if (checkedMediaIds.size === visibleFiles.length) {
                    setCheckedMediaIds(new Set());
                  } else {
                    setCheckedMediaIds(new Set(visibleFiles.map((i) => i.id)));
                  }
                }}
                className="btn-base btn-secondary h-7 px-2.5 text-[11.5px]"
              >
                <Check className="h-3.5 w-3.5" />
                {checkedMediaIds.size === visibleFiles.length ? '取消全选' : '全选当前'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {Object.keys(offloadQueueActions).length > 0 && (
                <button
                  type="button"
                  onClick={onOpenOffloadQueue}
                  className="btn-base btn-secondary h-7 px-2.5 text-[11.5px]"
                >
                  <Layers className="h-3.5 w-3.5" />
                  待执行队列 ({Object.keys(offloadQueueActions).length})
                </button>
              )}
              <button
                type="button"
                disabled={checkedMediaIds.size === 0 || Boolean(vault.isReadOnlyMount)}
                onClick={() => {
                  const movable = visibleFiles.filter(
                    (f) =>
                      checkedMediaIds.has(f.id) &&
                      f.lifecycleState === 'active' &&
                      f.storageTier === 'local'
                  );
                  if (movable.length === 0) {
                    setBatchFeedback({
                      text: '所选文件均已云端归档或缺失，仅本地文件支持移动文件夹。',
                      showQueueLink: false
                    });
                    return;
                  }
                  setPendingMoveItems(movable);
                }}
                className="btn-base btn-secondary h-7 px-2.5 text-[11.5px]"
                title={
                  vault.isReadOnlyMount
                    ? '只读挂载模式下无法移动文件'
                    : '将选中的本地文件移动到保险库内其他文件夹'
                }
              >
                <FolderInput className="h-3.5 w-3.5" />
                移动到 ({checkedMediaIds.size})
              </button>
              <button
                type="button"
                disabled={checkedMediaIds.size === 0}
                onClick={async () => {
                  const selected = visibleFiles.filter((f) => checkedMediaIds.has(f.id));
                  const eligible = selected.filter(
                    (f) =>
                      f.lifecycleState === 'active' &&
                      f.storageTier === 'local' &&
                      f.backupState === 'backed_up_confirmed'
                  );
                  const skippedCount = selected.length - eligible.length;
                  if (eligible.length > 0) {
                    await onAddToOffloadQueue(eligible.map((f) => f.id));
                    setCheckedMediaIds(new Set());
                    setBatchFeedback({
                      text:
                        skippedCount > 0
                          ? `已将 ${eligible.length} 项加入待执行队列（云端归档），自动跳过 ${skippedCount} 项未确认上传或已归档的文件。`
                          : `已将 ${eligible.length} 项加入待执行队列（云端归档），锁定 Cryptomator 后可在队列中一键释放本地空间。`,
                      showQueueLink: true
                    });
                  } else {
                    setBatchFeedback({
                      text: `所选 ${selected.length} 项均未确认上传至百度网盘（或已完成归档），暂不可加入归档队列。`,
                      showQueueLink: false
                    });
                  }
                }}
                className="btn-base btn-primary h-7 px-3 text-[11.5px]"
                title="加入待执行队列（云端归档），锁定后释放本地空间并保留云端原件"
              >
                <Layers className="h-3.5 w-3.5" />
                加入归档队列 ({checkedMediaIds.size})
              </button>
              <button
                type="button"
                disabled={checkedMediaIds.size === 0}
                onClick={() => setPendingDeleteLocalIds(Array.from(checkedMediaIds))}
                className="btn-base btn-secondary h-7 px-2.5 text-[11.5px] text-red-600"
                title="加入待执行队列（彻底删除）：锁定后删除本地密文并移出确定保存清单"
              >
                <Trash2 className="h-3.5 w-3.5" />
                彻底删除 ({checkedMediaIds.size})
              </button>
            </div>
          </div>
        )}

        {/* Dedicated Recovery Selection Bar for Archived / Missing Views */}
        {isRecoverySelectionView && items.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-900/6 bg-white/55 px-5 py-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-700">
                已选 <strong className="font-mono text-slate-900">{checkedMissingIds.size}</strong> /{' '}
                <span className="font-mono">{items.length}</span> 项
              </span>
              <button
                type="button"
                onClick={() => {
                  if (checkedMissingIds.size === items.length) {
                    setCheckedMissingIds(new Set());
                  } else {
                    setCheckedMissingIds(new Set(items.map((i) => i.id)));
                  }
                }}
                className="btn-base btn-secondary h-7 px-2.5 text-[11.5px]"
              >
                <Check className="h-3.5 w-3.5" />
                {checkedMissingIds.size === items.length ? '取消全选' : '全选'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowBatchDownloadModal(true)}
                className="btn-base btn-primary h-7 px-3 text-[11.5px]"
              >
                <List className="h-3.5 w-3.5" />
                云盘下载清单 ({checkedMissingIds.size > 0 ? checkedMissingIds.size : items.length})
              </button>
              <button
                type="button"
                onClick={onOpenQuickRestore}
                title="从百度网盘下好 .c9r 并锁定保险库后，点此一键校验并归位至原目录"
                className="btn-base btn-secondary h-7 px-2.5 text-[11.5px]"
              >
                <CloudDownload className="h-3.5 w-3.5" />
                去本机快速恢复
              </button>
              {isCloudArchivedView ? (
                <button
                  type="button"
                  onClick={() => {
                    const ids =
                      checkedMissingIds.size > 0
                        ? Array.from(checkedMissingIds)
                        : items.map((i) => i.id);
                    setPendingDeleteCloudIds(ids);
                  }}
                  title="彻底删除：移出确定保存清单与归档保护，下次生成批次将提示去网盘删除对应密文"
                  className="btn-base btn-secondary h-7 px-2.5 text-[11.5px] text-red-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {checkedMissingIds.size > 0
                    ? `彻底删除已选 (${checkedMissingIds.size})`
                    : '彻底删除全部归档'}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const ids =
                      checkedMissingIds.size > 0
                        ? Array.from(checkedMissingIds)
                        : items.map((i) => i.id);
                    setPendingDismissIds(ids);
                  }}
                  title="彻底放弃该缺失记录并移出确定保存清单"
                  className="btn-base btn-secondary h-7 px-2.5 text-[11.5px] text-red-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {checkedMissingIds.size > 0
                    ? `彻底删除记录 (${checkedMissingIds.size})`
                    : '清除全部已删记录'}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Batch Queue Feedback Banner */}
        {batchFeedback && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-900/6 bg-slate-900/[0.03] px-5 py-2 text-[11.5px] text-slate-700">
            <span>{batchFeedback.text}</span>
            <div className="flex shrink-0 items-center gap-2">
              {batchFeedback.showQueueLink && (
                <button
                  type="button"
                  onClick={onOpenOffloadQueue}
                  className="btn-base btn-secondary h-6 px-2.5 text-[11px]"
                >
                  前往待执行队列
                  <ChevronRight className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setBatchFeedback(null)}
                title="关闭提示"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-900/6 hover:text-slate-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Folder Breadcrumb Bar (always reflects currentFolder independently of search/format/flat) */}
        {(currentFolder !== '' || (browseMode === 'folder' && hasAnySubfolder)) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-900/6 bg-white/40 px-5 py-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-1">
              {currentFolder && (
                <button
                  type="button"
                  onClick={navigateUp}
                  className="mr-1.5 inline-flex items-center gap-1 rounded-md border border-slate-900/10 bg-white/75 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-white"
                >
                  <ArrowLeft className="h-3 w-3" />
                  上一级
                </button>
              )}
              <button
                type="button"
                onClick={() => setCurrentFolder('')}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors ${
                  currentFolder === ''
                    ? 'font-semibold text-slate-900'
                    : 'text-slate-500 hover:bg-slate-900/5 hover:text-slate-900'
                }`}
              >
                <Folder className="accent-text h-3.5 w-3.5" />
                根目录
              </button>
              {breadcrumbSegments.map((seg, idx) => {
                const targetPath = breadcrumbSegments.slice(0, idx + 1).join('/');
                const isLast = idx === breadcrumbSegments.length - 1;
                return (
                  <React.Fragment key={targetPath}>
                    <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                    <button
                      type="button"
                      onClick={() => setCurrentFolder(targetPath)}
                      className={`rounded-md px-1.5 py-0.5 transition-colors ${
                        isLast
                          ? 'font-semibold text-slate-900'
                          : 'text-slate-500 hover:bg-slate-900/5 hover:text-slate-900'
                      }`}
                    >
                      {seg}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
            <span className="text-[11px] text-slate-400">
              {browseMode === 'flat' ? (
                <>已平铺当前目录 · 共 {visibleFiles.length} 个媒体文件</>
              ) : browseMode === 'list' ? (
                <>列表视图 · 共 {visibleFiles.length} 个媒体文件</>
              ) : (
                <>
                  {subfolders.length > 0 ? `${subfolders.length} 个文件夹 · ` : ''}
                  {visibleFiles.length} 个媒体文件
                </>
              )}
            </span>
          </div>
        )}

        {/* Grid Content */}
        <div
          className="flex-1 overflow-y-auto p-5"
          onClick={(e) => {
            if (e.target === e.currentTarget && selectedId) {
              setSelectedId(null);
            }
          }}
        >
          {loading ? (
            <div className="flex h-full items-center justify-center text-xs text-slate-400">
              正在加载媒体索引...
            </div>
          ) : subfolders.length === 0 && visibleFiles.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <ImageIcon className="h-10 w-10 text-slate-300" />
              <p className="mt-3 text-sm font-medium text-slate-600">
                {items.length === 0 ? '当前分类暂无媒体' : '当前筛选条件下暂无匹配媒体'}
              </p>
              {items.length === 0 ? (
                <>
                  <p className="mt-1 text-xs text-slate-400">
                    如果你刚刚往保险库添加了文件，请点击右上角「刷新图库索引」。
                  </p>
                  <button
                    type="button"
                    disabled={syncSpinning}
                    onClick={async () => {
                      setSyncSpinning(true);
                      try {
                        await Promise.all([
                          Promise.resolve(onStartScan()),
                          new Promise((r) => setTimeout(r, 600))
                        ]);
                      } finally {
                        setSyncSpinning(false);
                      }
                    }}
                    className="btn-base btn-primary mt-4"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${syncSpinning ? 'animate-spin' : ''}`} />
                    {syncSpinning ? '正在刷新...' : '立即刷新图库'}
                  </button>
                </>
              ) : (
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  {formatFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setFormatFilter('all')}
                      className="btn-base btn-secondary"
                    >
                      <X className="h-3.5 w-3.5" />
                      清除格式筛选
                    </button>
                  )}
                  {search.trim() && (
                    <button
                      type="button"
                      onClick={() => onSearchChange('')}
                      className="btn-base btn-secondary"
                    >
                      <X className="h-3.5 w-3.5" />
                      清除搜索词
                    </button>
                  )}
                  {currentFolder && (
                    <button
                      type="button"
                      onClick={() => setCurrentFolder('')}
                      className="btn-base btn-primary"
                    >
                      <Folder className="h-3.5 w-3.5" />
                      返回根目录
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : browseMode === 'list' ? (
            <div className="overflow-hidden rounded-2xl border border-slate-900/8 bg-white/65 shadow-xs backdrop-blur-sm">
              {/* List Header */}
              <div className="flex items-center gap-3 border-b border-slate-900/6 bg-slate-900/[0.025] px-3.5 py-2 text-[11px] font-medium text-slate-500">
                {(isRecoverySelectionView || multiSelectMode) && (
                  <div className="flex w-5 shrink-0 items-center justify-center">
                    <input
                      type="checkbox"
                      checked={
                        visibleFiles.length > 0 &&
                        (isRecoverySelectionView
                          ? checkedMissingIds.size === visibleFiles.length
                          : checkedMediaIds.size === visibleFiles.length)
                      }
                      onChange={() => {
                        if (isRecoverySelectionView) {
                          if (checkedMissingIds.size === visibleFiles.length) {
                            setCheckedMissingIds(new Set());
                          } else {
                            setCheckedMissingIds(new Set(visibleFiles.map((i) => i.id)));
                          }
                        } else {
                          if (checkedMediaIds.size === visibleFiles.length) {
                            setCheckedMediaIds(new Set());
                          } else {
                            setCheckedMediaIds(new Set(visibleFiles.map((i) => i.id)));
                          }
                        }
                      }}
                      className="h-3.5 w-3.5 cursor-pointer rounded"
                      title="全选/取消全选"
                    />
                  </div>
                )}
                <div className="min-w-0 flex-1">名称 / 路径</div>
                <div className="hidden w-24 shrink-0 sm:block">备份状态</div>
                <div className="hidden w-28 shrink-0 md:block">格式 / 规格</div>
                <div className="w-20 shrink-0 text-right">大小</div>
                <div className="hidden w-32 shrink-0 text-right lg:block">修改时间</div>
              </div>

              {/* List Rows */}
              <div className="divide-y divide-slate-900/6">
                {visibleFiles.map((item) => {
                  const isSelected = item.id === selectedId;
                  const lastSlash = item.relativePath.lastIndexOf('/');
                  const dirLabel = lastSlash >= 0 ? item.relativePath.slice(0, lastSlash) : '根目录';
                  const dot =
                    item.lifecycleState === 'missing'
                      ? { color: dotColors.missing, label: '已缺失', title: '本地已缺失/删除' }
                      : item.backupState === 'unbacked_up'
                        ? { color: dotColors.unbackedUp, label: '待备份', title: '待备份（尚未纳入密文批次）' }
                        : item.backupState === 'in_batch'
                          ? { color: dotColors.inBatch, label: '待上传', title: '待上传百度网盘' }
                          : { color: dotColors.backedUp, label: '已备份', title: '已上传百度网盘' };

                  return (
                    <div
                      key={item.id}
                      data-media-id={item.id}
                      onClick={() => setSelectedId(item.id)}
                      onDoubleClick={() => setPreviewId(item.id)}
                      className={`group flex cursor-pointer items-center gap-3 px-3.5 py-2 transition-colors ${
                        isSelected
                          ? 'bg-slate-900/[0.06]'
                          : 'hover:bg-slate-900/[0.03]'
                      }`}
                    >
                      {(isRecoverySelectionView || multiSelectMode) && (
                        <div
                          className="flex w-5 shrink-0 items-center justify-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={
                              isRecoverySelectionView
                                ? checkedMissingIds.has(item.id)
                                : checkedMediaIds.has(item.id)
                            }
                            onChange={() =>
                              isRecoverySelectionView
                                ? toggleMissingCheck(item.id)
                                : toggleMediaCheck(item.id)
                            }
                            className="h-3.5 w-3.5 cursor-pointer rounded"
                          />
                        </div>
                      )}

                      {/* Thumbnail + Name + Path + Badges */}
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-slate-100 ring-1 ring-slate-900/6">
                          {item.hasThumbnail ? (
                            <img
                              src={getThumbUrl(item.id)}
                              alt={item.fileName}
                              loading="lazy" decoding="async"
                              className={`h-full w-full object-cover ${
                                item.storageTier === 'cloud_archived' ? 'opacity-80' : ''
                              }`}
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-slate-400">
                              {item.mediaType === 'video' ? (
                                <Film className="h-4 w-4" />
                              ) : item.mediaType === 'audio' ? (
                                <Music className="h-4 w-4 text-violet-500" />
                              ) : item.mediaType === 'file' ? (
                                isArchiveFile(item.mimeExt) ? (
                                  <FileArchive className="h-4 w-4 text-slate-600" />
                                ) : (
                                  <FileText className="h-4 w-4 text-slate-600" />
                                )
                              ) : (
                                <ImageIcon className="h-4 w-4" />
                              )}
                            </div>
                          )}
                          {item.mediaType === 'video' && (
                            <span className="absolute bottom-0.5 right-0.5 rounded bg-black/70 p-0.5 text-white">
                              <Film className="h-2.5 w-2.5" />
                            </span>
                          )}
                          {item.mediaType === 'audio' && item.hasThumbnail && (
                            <span className="absolute bottom-0.5 right-0.5 rounded bg-black/70 p-0.5 text-white">
                              <Music className="h-2.5 w-2.5" />
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="truncate text-[12.5px] font-medium text-slate-900"
                              title={item.fileName}
                            >
                              {item.fileName}
                            </span>
                            {item.sourceUrl && (
                              <span title={`来源：${item.sourceUrl}`}>
                                <Link2 className="h-3 w-3 shrink-0 text-sky-500" />
                              </span>
                            )}
                            {item.isFavorite && (
                              <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-400" />
                            )}
                            {item.storageTier === 'cloud_archived' ? (
                              <span
                                title="已归档至云端（本地空间已释放，保留在确定保存清单中）"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded bg-slate-900/8 px-1.5 py-0.5 text-[10px] font-medium text-slate-700"
                              >
                                <Cloud className="h-2.5 w-2.5" />
                                已归档
                              </span>
                            ) : offloadQueueActions[item.id] === 'delete' ? (
                              <span
                                title="已加入待执行队列（彻底删除）"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded bg-red-500/12 px-1.5 py-0.5 text-[10px] font-medium text-red-700"
                              >
                                <Trash2 className="h-2.5 w-2.5" />
                                待删除
                              </span>
                            ) : offloadQueueActions[item.id] === 'offload' ? (
                              <span
                                title="已加入待执行队列（云端归档）"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded bg-slate-900/8 px-1.5 py-0.5 text-[10px] font-medium text-slate-700"
                              >
                                <Layers className="h-2.5 w-2.5" />
                                待归档
                              </span>
                            ) : null}
                            {item.tags.length > 0 && (
                              <div className="hidden items-center gap-1 sm:inline-flex">
                                {item.tags.slice(0, 3).map((t) => (
                                  <span
                                    key={t.id}
                                    title={t.name}
                                    className="h-2 w-2 rounded-full ring-1 ring-white"
                                    style={{ backgroundColor: t.color }}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                          <div
                            className="mt-0.5 truncate text-[11px] text-slate-400"
                            title={item.relativePath}
                          >
                            {dirLabel}
                          </div>
                        </div>
                      </div>

                      {/* Backup Status */}
                      <div
                        className="hidden w-24 shrink-0 items-center gap-1.5 text-[11.5px] text-slate-600 sm:flex"
                        title={dot.title}
                      >
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{
                            backgroundColor: dot.color,
                            border: '1px solid rgba(255, 255, 255, 0.9)',
                            boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)'
                          }}
                        />
                        <span className="truncate">{dot.label}</span>
                      </div>

                      {/* Format & Specs */}
                      <div className="hidden w-28 shrink-0 text-[11px] text-slate-500 md:block">
                        <span className="rounded bg-slate-900/6 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700">
                          {item.mimeExt.replace('.', '').toUpperCase()}
                        </span>
                        {(item.mediaType === 'video' || item.mediaType === 'audio') &&
                        item.durationSec ? (
                          <span className="ml-1.5 font-mono tabular-nums text-slate-400">
                            {formatDuration(item.durationSec)}
                          </span>
                        ) : item.width && item.height ? (
                          <span className="ml-1.5 font-mono tabular-nums text-slate-400">
                            {item.width}×{item.height}
                          </span>
                        ) : null}
                      </div>

                      {/* File Size */}
                      <div className="w-20 shrink-0 text-right font-mono text-[11.5px] tabular-nums text-slate-700">
                        {formatBytes(item.fileSize)}
                      </div>

                      {/* Modified Time */}
                      <div className="hidden w-32 shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-400 lg:block">
                        {formatDateTime(item.modifiedAt)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div
              onClick={(e) => {
                if (e.target === e.currentTarget && selectedId) {
                  setSelectedId(null);
                }
              }}
              className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
            >
              {/* Subfolder Cards (Folder Mode) */}
              {subfolders.map((folder) => (
                <div
                  key={folder.fullPath}
                  onClick={() => setCurrentFolder(folder.fullPath)}
                  className="glass-card-interactive group relative cursor-pointer overflow-hidden rounded-xl border border-white/80"
                >
                  <div
                    className="relative aspect-square w-full overflow-hidden"
                    style={{
                      background:
                        'linear-gradient(135deg, rgba(var(--accent-rgb), 0.12), rgba(var(--accent-rgb), 0.04))'
                    }}
                  >
                    {folder.previewIds.length > 0 ? (
                      <div
                        className={`grid h-full w-full gap-0.5 p-1 ${
                          folder.previewIds.length === 1 ? 'grid-cols-1' : 'grid-cols-2 grid-rows-2'
                        }`}
                      >
                        {folder.previewIds.map((pid) => (
                          <img
                            key={pid}
                            src={`mv-thumb://${pid}`}
                            alt={folder.name}
                            loading="lazy" decoding="async"
                            className="h-full w-full rounded-[5px] object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="flex h-full w-full items-center justify-center">
                        <Folder className="accent-text h-12 w-12 opacity-80 transition-transform duration-200 group-hover:scale-105" />
                      </div>
                    )}
                    <div className="accent-pill-active absolute left-2 top-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium backdrop-blur-sm">
                      <Folder className="h-3 w-3" />
                      文件夹
                    </div>
                  </div>
                  <div className="px-2.5 py-2">
                    <div className="truncate text-xs font-semibold text-slate-800" title={folder.fullPath}>
                      {folder.name}
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[10px] text-slate-400">
                      <span>{folder.count} 项</span>
                      <span>{formatBytes(folder.totalBytes)}</span>
                    </div>
                  </div>
                </div>
              ))}

              {/* Media File Cards */}
              {visibleFiles.map((item) => {
                const isSelected = item.id === selectedId;
                return (
                  <div
                    key={item.id}
                    data-media-id={item.id}
                    onClick={() => setSelectedId(item.id)}
                    onDoubleClick={() => setPreviewId(item.id)}
                    className={`glass-card-interactive group relative cursor-pointer overflow-hidden rounded-xl border ${
                      isSelected ? 'accent-selected' : 'border-white/80 hover:border-slate-300/80'
                    }`}
                  >
                    <div className="relative aspect-square w-full overflow-hidden bg-slate-100">
                      {item.hasThumbnail ? (
                        <img
                          src={getThumbUrl(item.id)}
                          alt={item.fileName}
                          loading="lazy" decoding="async"
                          className={`h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03] ${
                            item.storageTier === 'cloud_archived' ? 'opacity-80' : ''
                          }`}
                        />
                      ) : (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-slate-300">
                          {item.mediaType === 'video' ? (
                            <Film className="h-8 w-8" />
                          ) : item.mediaType === 'audio' ? (
                            <>
                              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-violet-500/12 text-violet-600">
                                <Music className="h-5 w-5" />
                              </div>
                              <span className="rounded bg-slate-900/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                                {item.mimeExt.replace('.', '').toUpperCase()}
                              </span>
                            </>
                          ) : item.mediaType === 'file' ? (
                            <>
                              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-900/[0.06] text-slate-700">
                                {isArchiveFile(item.mimeExt) ? (
                                  <FileArchive className="h-5 w-5" />
                                ) : (
                                  <FileText className="h-5 w-5" />
                                )}
                              </div>
                              <span className="rounded bg-slate-900/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                                {item.mimeExt.replace('.', '').toUpperCase()}
                              </span>
                            </>
                          ) : (
                            <ImageIcon className="h-8 w-8" />
                          )}
                        </div>
                      )}

                      {item.mediaType === 'video' && (
                        <span className="absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                          <Film className="h-2.5 w-2.5" />
                          {formatDuration(item.durationSec)}
                        </span>
                      )}

                      {item.mediaType === 'audio' && (
                        <span className="absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                          <Music className="h-2.5 w-2.5" />
                          {item.durationSec !== null ? formatDuration(item.durationSec) : '音频'}
                        </span>
                      )}

                      {item.sourceUrl && (
                        <span
                          title={`来源链接：${item.sourceUrl}`}
                          className="absolute bottom-1.5 left-1.5 inline-flex items-center justify-center rounded-md bg-black/65 p-1 text-sky-300"
                        >
                          <Link2 className="h-2.5 w-2.5" />
                        </span>
                      )}

                      {(() => {
                        const dot =
                          item.lifecycleState === 'missing'
                            ? { color: dotColors.missing, title: '本地已缺失/删除' }
                            : item.backupState === 'unbacked_up'
                              ? { color: dotColors.unbackedUp, title: '待备份（尚未纳入密文批次）' }
                              : item.backupState === 'in_batch'
                                ? { color: dotColors.inBatch, title: '待上传百度网盘' }
                                : { color: dotColors.backedUp, title: '已上传百度网盘' };
                        return (
                          <span
                            title={dot.title}
                            className="absolute left-2 top-2 h-3 w-3 rounded-full"
                            style={{
                              backgroundColor: dot.color,
                              border: '1.5px solid rgba(255, 255, 255, 0.9)',
                              boxShadow: '0 1px 3px rgba(0, 0, 0, 0.3)'
                            }}
                          />
                        );
                      })()}

                      {item.storageTier === 'cloud_archived' ? (
                        <span
                          title="已归档至云端（本地空间已释放，保留在确定保存清单中）"
                          className="absolute left-6 top-1.5 inline-flex items-center gap-0.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[9.5px] font-medium text-white shadow-xs backdrop-blur-xs"
                        >
                          <Cloud className="h-2.5 w-2.5" />
                          已归档
                        </span>
                      ) : offloadQueueActions[item.id] === 'delete' ? (
                        <span
                          title="已加入待执行队列（彻底删除）· 锁定后将在「待执行队列」永久删除"
                          className="absolute left-6 top-1.5 inline-flex items-center gap-0.5 rounded-md bg-red-600/85 px-1.5 py-0.5 text-[9.5px] font-medium text-white shadow-xs backdrop-blur-xs"
                        >
                          <Trash2 className="h-2.5 w-2.5" />
                          待删除
                        </span>
                      ) : offloadQueueActions[item.id] === 'offload' ? (
                        <span
                          title="已加入待执行队列（云端归档）· 锁定后将在「待执行队列」释放本地空间"
                          className="absolute left-6 top-1.5 inline-flex items-center gap-0.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[9.5px] font-medium text-white shadow-xs backdrop-blur-xs"
                        >
                          <Layers className="h-2.5 w-2.5" />
                          待归档
                        </span>
                      ) : null}

                      {isRecoverySelectionView ? (
                        <label
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-2 top-2 flex h-5 w-5 cursor-pointer items-center justify-center rounded-md bg-black/55 backdrop-blur-xs"
                        >
                          <input
                            type="checkbox"
                            checked={checkedMissingIds.has(item.id)}
                            onChange={() => toggleMissingCheck(item.id)}
                            className="h-3.5 w-3.5 cursor-pointer rounded"
                          />
                        </label>
                      ) : multiSelectMode ? (
                        <label
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-2 top-2 flex h-5 w-5 cursor-pointer items-center justify-center rounded-md bg-black/55 backdrop-blur-xs"
                        >
                          <input
                            type="checkbox"
                            checked={checkedMediaIds.has(item.id)}
                            onChange={() => toggleMediaCheck(item.id)}
                            className="h-3.5 w-3.5 cursor-pointer rounded"
                          />
                        </label>
                      ) : (
                        item.isFavorite && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-black/55 p-1 text-amber-400">
                            <Star className="h-2.5 w-2.5 fill-amber-400" />
                          </span>
                        )
                      )}

                      {item.tags.length > 0 && (
                        <div className="absolute bottom-1.5 left-1.5 flex items-center gap-1">
                          {item.tags.slice(0, 3).map((t) => (
                            <span
                              key={t.id}
                              title={t.name}
                              className="h-2 w-2 rounded-full ring-1 ring-white"
                              style={{ backgroundColor: t.color }}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="px-2.5 py-2">
                      <div className="truncate text-xs font-medium text-slate-800">{item.fileName}</div>
                      <div className="mt-0.5 flex items-center justify-between text-[10px] text-slate-400">
                        <span>{formatBytes(item.fileSize)}</span>
                        <span>{item.mimeExt.replace('.', '').toUpperCase()}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!loading && items.length < total && onLoadMore && (
            <div className="mt-5 flex flex-col items-center gap-1.5 pb-4">
              <div className="text-[11px] text-slate-500">
                已加载 {items.length} / {total} 项媒体文件
              </div>
              <button
                type="button"
                disabled={loadingMore}
                onClick={onLoadMore}
                className="btn-base btn-secondary px-4"
              >
                {loadingMore ? (
                  <>
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    正在加载更多…
                  </>
                ) : (
                  `加载更多（剩余 ${total - items.length} 项）`
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right Inspector Panel */}
      {selectedItem && (
        <aside className="glass-sidebar flex w-72 shrink-0 flex-col overflow-y-auto border-l border-r-0 p-4">
          <div className="mb-2.5 flex shrink-0 items-center justify-between">
            <span className="text-[12px] font-medium text-slate-500">媒体详情</span>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              title="关闭详情面板 (Esc)"
              className="rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-900/6 hover:text-slate-700"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="group relative h-44 w-full shrink-0 overflow-hidden rounded-xl bg-slate-100">
            {selectedItem.hasThumbnail ? (
              <img
                src={getThumbUrl(selectedItem.id)}
                alt={selectedItem.fileName}
                onClick={() => setPreviewId(selectedItem.id)}
                className="h-full w-full cursor-pointer object-contain"
              />
            ) : (
              <div
                onClick={() => setPreviewId(selectedItem.id)}
                className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-2 text-slate-300"
              >
                {selectedItem.mediaType === 'audio' ? (
                  <>
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-500/12 text-violet-600">
                      <Music className="h-6 w-6" />
                    </div>
                    <span className="rounded-md bg-slate-900/[0.07] px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-600">
                      {selectedItem.mimeExt.replace('.', '').toUpperCase()}
                    </span>
                  </>
                ) : selectedItem.mediaType === 'file' ? (
                  <>
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-900/[0.06] text-slate-700">
                      {isArchiveFile(selectedItem.mimeExt) ? (
                        <FileArchive className="h-6 w-6" />
                      ) : (
                        <FileText className="h-6 w-6" />
                      )}
                    </div>
                    <span className="rounded-md bg-slate-900/[0.07] px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-600">
                      {selectedItem.mimeExt.replace('.', '').toUpperCase()}
                    </span>
                  </>
                ) : selectedItem.mediaType === 'video' ? (
                  <Film className="h-8 w-8" />
                ) : (
                  <ImageIcon className="h-8 w-8" />
                )}
              </div>
            )}
            {selectedItem.mediaType === 'audio' && (
              <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1.5 bg-gradient-to-t from-black/75 via-black/40 to-transparent p-2 opacity-0 transition-opacity group-hover:opacity-100">
                <button
                  type="button"
                  disabled={updatingCover}
                  onClick={async (e) => {
                    e.stopPropagation();
                    setCoverError(null);
                    try {
                      const picked = await window.mediaVault.pickCoverImage(
                        `为「${selectedItem.fileName}」选择封面图片`
                      );
                      if (!picked) return;
                      setUpdatingCover(true);
                      const updated = await window.mediaVault.setMediaCustomCover(
                        selectedItem.id,
                        picked
                      );
                      if (updated) handleMediaItemUpdated(updated, true);
                    } catch (err) {
                      setCoverError(err instanceof Error ? err.message : '设置封面失败');
                    } finally {
                      setUpdatingCover(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-white/20 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-md hover:bg-white/30 disabled:opacity-50"
                >
                  <ImagePlus className="h-3 w-3" />
                  {selectedItem.hasThumbnail ? '更换封面' : '上传封面'}
                </button>
                {selectedItem.hasCustomThumbnail && (
                  <button
                    type="button"
                    disabled={updatingCover}
                    onClick={async (e) => {
                      e.stopPropagation();
                      setCoverError(null);
                      setUpdatingCover(true);
                      try {
                        const updated = await window.mediaVault.clearMediaCustomCover(
                          selectedItem.id
                        );
                        if (updated) handleMediaItemUpdated(updated, true);
                      } catch (err) {
                        setCoverError(err instanceof Error ? err.message : '清除封面失败');
                      } finally {
                        setUpdatingCover(false);
                      }
                    }}
                    title="清除自定义封面"
                    className="inline-flex items-center gap-1 rounded-lg bg-red-500/80 px-2 py-1 text-[11px] font-medium text-white hover:bg-red-500 disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
          </div>
          {coverError && (
            <div className="mt-1.5 text-[11px] text-rose-600">{coverError}</div>
          )}

          <div className="mt-3 flex items-start justify-between gap-2">
            <h3 className="break-all text-[14px] font-semibold text-slate-900">
              {selectedItem.fileName}
            </h3>
            <button
              type="button"
              onClick={() => void handleCopyText(selectedItem.fileName, 'plainName')}
              title="复制文件名"
              className="mt-0.5 shrink-0 rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-500/10 hover:text-slate-700"
            >
              {copiedKey === 'plainName' ? (
                <Check className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {selectedItem.storageTier === 'cloud_archived' && (
            <div className="mt-2.5 flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-900/8 bg-slate-900/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-slate-700">
              <Cloud className="h-3.5 w-3.5 shrink-0 text-slate-600" />
              云端已归档 · 本地空间已释放（已纳入确定保存清单）
            </div>
          )}

          <div className="mt-3 flex shrink-0 gap-2">
            {selectedItem.lifecycleState === 'missing' ? (
              <button
                type="button"
                onClick={() => setPendingDismissIds([selectedItem.id])}
                className="btn-base btn-danger flex-1"
              >
                <Trash2 className="h-3.5 w-3.5" />
                彻底删除该缺失记录
              </button>
            ) : selectedItem.storageTier === 'cloud_archived' ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleOpenDownloadGuide(selectedItem.id)}
                  className="btn-base btn-primary flex-1"
                >
                  <CloudDownload className="h-3.5 w-3.5" />
                  云盘下载清单
                </button>
                <button
                  type="button"
                  onClick={() => void onToggleFavorite(selectedItem.id)}
                  title={selectedItem.isFavorite ? '取消收藏' : '加入收藏'}
                  className={`btn-base btn-secondary px-2.5 ${
                    selectedItem.isFavorite ? 'text-amber-600' : 'text-slate-600'
                  }`}
                >
                  <Star className={`h-3.5 w-3.5 ${selectedItem.isFavorite ? 'fill-amber-400 text-amber-500' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setPendingDeleteCloudIds([selectedItem.id])}
                  title="彻底删除（移出确定保存清单并标记云端待删）"
                  className="btn-base btn-secondary px-2.5 text-red-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setPreviewId(selectedItem.id)}
                  className="btn-base btn-primary flex-1"
                >
                  <Eye className="h-3.5 w-3.5" />
                  预览原文件
                </button>
                <button
                  type="button"
                  onClick={() => void onToggleFavorite(selectedItem.id)}
                  title={selectedItem.isFavorite ? '取消收藏' : '加入收藏'}
                  className={`btn-base btn-secondary px-2.5 ${
                    selectedItem.isFavorite ? 'text-amber-600' : 'text-slate-600'
                  }`}
                >
                  <Star className={`h-3.5 w-3.5 ${selectedItem.isFavorite ? 'fill-amber-400 text-amber-500' : ''}`} />
                </button>
                <button
                  type="button"
                  disabled={Boolean(vault.isReadOnlyMount)}
                  onClick={() => setPendingMoveItems([selectedItem])}
                  title={
                    vault.isReadOnlyMount
                      ? '只读挂载模式下无法移动文件'
                      : '移动到其他文件夹'
                  }
                  className="btn-base btn-secondary px-2.5 disabled:opacity-45"
                >
                  <FolderInput className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onRevealInFinder(selectedItem)}
                  title="在 Finder 中显示"
                  className="btn-base btn-secondary px-2.5"
                >
                  <FolderSearch className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>

          {selectedItem.storageTier === 'cloud_archived' && (
            <button
              type="button"
              onClick={onOpenQuickRestore}
              title="从百度网盘下好 .c9r 并锁定保险库后，点此一键校验并归位至原目录"
              className="btn-base btn-secondary mt-2 w-full shrink-0"
            >
              <span>去本机快速恢复归位</span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            </button>
          )}

          {selectedItem.lifecycleState === 'active' && selectedItem.storageTier === 'local' && (
            <div className="mt-2 flex shrink-0 gap-2">
              {offloadQueueActions[selectedItem.id] === 'delete' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void onRemoveFromOffloadQueue([selectedItem.id])}
                    className="btn-base btn-secondary flex-1 text-red-600"
                    title="取消本次彻底删除，从待执行队列移出"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    移出删除队列
                  </button>
                  <button
                    type="button"
                    onClick={onOpenOffloadQueue}
                    title="前往待执行队列核对并执行"
                    className="btn-base btn-secondary px-2.5"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : offloadQueueActions[selectedItem.id] === 'offload' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void onRemoveFromOffloadQueue([selectedItem.id])}
                    className="btn-base btn-secondary flex-1"
                    title="从待执行队列（云端归档）移出"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    移出归档队列
                  </button>
                  <button
                    type="button"
                    onClick={onOpenOffloadQueue}
                    title="前往待执行队列核对并执行"
                    className="btn-base btn-secondary px-2.5"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={selectedItem.backupState !== 'backed_up_confirmed'}
                  onClick={() => void onAddToOffloadQueue([selectedItem.id])}
                  title={
                    selectedItem.backupState === 'backed_up_confirmed'
                      ? '加入待执行队列（云端归档），锁定后释放本地 .c9r 空间并保留云端原件'
                      : '请先确认上传至百度网盘后，再加入归档队列'
                  }
                  className="btn-base btn-secondary flex-1 disabled:opacity-45"
                >
                  <Layers className="h-3.5 w-3.5" />
                  加入归档队列
                </button>
              )}
              {offloadQueueActions[selectedItem.id] !== 'delete' && (
                <button
                  type="button"
                  onClick={() => setPendingDeleteLocalIds([selectedItem.id])}
                  title="加入待执行队列（彻底删除）：锁定后删除本地文件并移出确定保存清单"
                  className="btn-base btn-secondary px-2.5 text-red-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {/* Tags Editor */}
          <div className="mt-4 border-t border-slate-100 pt-3">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-500">
              <TagIcon className="h-3.5 w-3.5" />
              标签
            </div>
            <div className="flex flex-wrap gap-1.5">
              {allTags.map((tag) => {
                const attached = selectedItem.tags.some((t) => t.id === tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    onClick={() => {
                      const nextIds = attached
                        ? selectedItem.tags.filter((t) => t.id !== tag.id).map((t) => t.id)
                        : [...selectedItem.tags.map((t) => t.id), tag.id];
                      void onSetMediaTags(selectedItem.id, nextIds);
                    }}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      attached
                        ? 'accent-pill-active'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    }`}
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: attached ? 'var(--accent-on)' : tag.color }}
                    />
                    {tag.name}
                  </button>
                );
              })}
            </div>
            <form
              className="mt-2 flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = newTagInput.trim();
                if (!trimmed) return;
                void onCreateAndAttachTag(selectedItem.id, trimmed);
                setNewTagInput('');
              }}
            >
              <input
                type="text"
                value={newTagInput}
                onChange={(e) => setNewTagInput(e.target.value)}
                placeholder="输入新标签回车..."
                className="glass-input flex-1 px-2.5 py-1 text-[11px]"
              />
              <button
                type="submit"
                className="btn-base btn-secondary h-7 px-2"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </form>
          </div>

          <dl className="mt-4 space-y-2.5 border-t border-slate-100 pt-4 text-xs">
            <div>
              <dt className="text-slate-400">相对路径</dt>
              <dd className="mt-0.5 break-all font-mono text-[11px] text-slate-700">
                {selectedItem.relativePath}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-400">类型</dt>
              <dd className="text-slate-800">
                {selectedItem.mediaType === 'photo'
                  ? '图片'
                  : selectedItem.mediaType === 'video'
                    ? '视频'
                    : selectedItem.mediaType === 'audio'
                      ? '音频'
                      : isArchiveFile(selectedItem.mimeExt)
                        ? '压缩包'
                        : '文档'}{' '}
                ({selectedItem.mimeExt})
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-400">大小</dt>
              <dd className="text-slate-800">{formatBytes(selectedItem.fileSize)}</dd>
            </div>
            {selectedItem.width && selectedItem.height && (
              <div className="flex justify-between">
                <dt className="text-slate-400">分辨率</dt>
                <dd className="text-slate-800">
                  {selectedItem.width} × {selectedItem.height}
                </dd>
              </div>
            )}
            {(selectedItem.mediaType === 'video' || selectedItem.mediaType === 'audio') && (
              <div className="flex justify-between">
                <dt className="text-slate-400">时长</dt>
                <dd className="text-slate-800">{formatDuration(selectedItem.durationSec)}</dd>
              </div>
            )}
            {(selectedItem.mediaType === 'audio' || selectedItem.sourceUrl) && (
              <div className="rounded-xl border border-slate-900/8 bg-slate-50/80 p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <dt className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-slate-500">
                    <Link2 className="h-3 w-3 shrink-0" />
                    <span>来源链接</span>
                  </dt>
                  {!editingSourceUrl && (
                    <div className="flex shrink-0 items-center gap-1">
                      {selectedItem.sourceUrl && selectedItem.mediaType === 'audio' && (
                        <button
                          type="button"
                          disabled={updatingCover}
                          onClick={async () => {
                            setCoverError(null);
                            setSourceUrlNotice(null);
                            setUpdatingCover(true);
                            try {
                              const res = await window.mediaVault.fetchMediaCoverFromSourceUrl(
                                selectedItem.id
                              );
                              if (res.item && res.coverStatus === 'fetched') {
                                handleMediaItemUpdated(res.item, true);
                                setSourceUrlNotice('已从来源链接提取封面');
                              } else {
                                setSourceUrlNotice('未能从该链接提取封面，可手动上传');
                              }
                            } catch (err) {
                              setCoverError(err instanceof Error ? err.message : '提取封面失败');
                            } finally {
                              setUpdatingCover(false);
                            }
                          }}
                          title="从来源链接重新提取封面"
                          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 disabled:opacity-50"
                        >
                          <RefreshCw
                            className={`h-2.5 w-2.5 shrink-0 ${updatingCover ? 'animate-spin' : ''}`}
                          />
                          <span>提取封面</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setSourceUrlDraft(selectedItem.sourceUrl ?? '');
                          setSourceUrlError(null);
                          setSourceUrlNotice(null);
                          setEditingSourceUrl(true);
                        }}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
                      >
                        <Pencil className="h-2.5 w-2.5 shrink-0" />
                        <span>{selectedItem.sourceUrl ? '编辑' : '添加'}</span>
                      </button>
                    </div>
                  )}
                </div>
                {editingSourceUrl ? (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      setSavingSourceUrl(true);
                      setSourceUrlError(null);
                      setSourceUrlNotice(null);
                      try {
                        const res = await window.mediaVault.updateMediaSourceUrl(
                          selectedItem.id,
                          sourceUrlDraft.trim() || null
                        );
                        if (res.item) {
                          handleMediaItemUpdated(res.item, res.coverStatus === 'fetched');
                        }
                        if (res.coverStatus === 'fetched') {
                          setSourceUrlNotice('已保存链接并自动提取封面');
                        } else if (res.coverStatus === 'kept_custom') {
                          setSourceUrlNotice('已保存链接（保留了自定义封面）');
                        } else if (res.coverStatus === 'failed') {
                          setSourceUrlNotice('已保存链接，未能自动提取封面，可手动上传');
                        }
                        setEditingSourceUrl(false);
                      } catch (err) {
                        setSourceUrlError(
                          err instanceof Error ? err.message : '保存来源链接失败'
                        );
                      } finally {
                        setSavingSourceUrl(false);
                      }
                    }}
                    className="mt-2 space-y-1.5"
                  >
                    <input
                      type="url"
                      value={sourceUrlDraft}
                      onChange={(e) => setSourceUrlDraft(e.target.value)}
                      placeholder="https://...（保存后自动提取封面）"
                      autoFocus
                      className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11.5px] text-slate-800 focus:border-slate-400 focus:outline-none"
                    />
                    {sourceUrlError && (
                      <div className="text-[11px] text-rose-600">{sourceUrlError}</div>
                    )}
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={savingSourceUrl}
                        onClick={() => {
                          setEditingSourceUrl(false);
                          setSourceUrlError(null);
                        }}
                        className="rounded-md px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={savingSourceUrl}
                        className="btn-base btn-primary h-6 px-2.5 text-[11px]"
                      >
                        {savingSourceUrl
                          ? sourceUrlDraft.trim()
                            ? '提取封面中...'
                            : '保存中...'
                          : '保存'}
                      </button>
                    </div>
                  </form>
                ) : selectedItem.sourceUrl ? (
                  <dd className="mt-1.5 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void window.mediaVault.openExternalUrl(selectedItem.sourceUrl!)}
                      title={selectedItem.sourceUrl}
                      className="min-w-0 flex-1 truncate text-left text-[11.5px] text-sky-600 underline decoration-sky-500/40 underline-offset-2 hover:text-sky-700"
                    >
                      {selectedItem.sourceUrl}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyText(selectedItem.sourceUrl!, 'sourceUrl')}
                      title="复制来源链接"
                      className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
                    >
                      {copiedKey === 'sourceUrl' ? (
                        <Check className="h-3 w-3 text-emerald-500" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void window.mediaVault.openExternalUrl(selectedItem.sourceUrl!)}
                      title="在浏览器中打开"
                      className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  </dd>
                ) : (
                  <dd className="mt-1 text-[11px] text-slate-400">未填写（添加后自动提取封面）</dd>
                )}
                {sourceUrlNotice && !editingSourceUrl && (
                  <div className="mt-1.5 text-[11px] text-emerald-600">{sourceUrlNotice}</div>
                )}
              </div>
            )}
            <div className="flex justify-between">
              <dt className="text-slate-400">修改时间</dt>
              <dd className="text-slate-800">{formatDateTime(selectedItem.modifiedAt)}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-400">备份联动状态</dt>
              <dd>
                {selectedItem.backupState === 'backed_up_confirmed' ? (
                  <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                    已上传百度网盘{selectedItem.lastBatchNumber ? ` · #${selectedItem.lastBatchNumber}` : ''}
                  </span>
                ) : selectedItem.backupState === 'in_batch' ? (
                  <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700">
                    待上传百度网盘
                  </span>
                ) : (
                  <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                    待备份
                  </span>
                )}
              </dd>
            </div>
            {selectedItem.contentSha256 && (
              <div className="flex items-center justify-between gap-2">
                <dt className="shrink-0 text-slate-400">SHA-256</dt>
                <dd className="flex min-w-0 items-center gap-1">
                  <span
                    title={selectedItem.contentSha256}
                    className="font-mono text-[11px] text-slate-600"
                  >
                    {selectedItem.contentSha256.length > 16
                      ? `${selectedItem.contentSha256.slice(0, 8)}…${selectedItem.contentSha256.slice(-8)}`
                      : selectedItem.contentSha256}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyText(selectedItem.contentSha256!, 'contentSha256')}
                    title="复制完整 SHA-256"
                    className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
                  >
                    {copiedKey === 'contentSha256' ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </dd>
              </div>
            )}
          </dl>

          {/* Single-file Cryptomator Cipher Association */}
          <div className="mt-4 border-t border-slate-900/6 pt-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-slate-600">
                <FileKey2 className="h-3.5 w-3.5 text-slate-500" />
                {selectedItem.lifecycleState === 'missing'
                  ? '云端历史密文文件'
                  : '对应本地密文文件'}
              </span>
              {selectedItem.cipherMapping && (
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    selectedItem.cipherMapping.confidence === 'exact'
                      ? 'bg-emerald-500/12 text-emerald-700'
                      : 'bg-blue-500/12 text-blue-700'
                  }`}
                >
                  {selectedItem.cipherMapping.confidence === 'exact'
                    ? '精确匹配'
                    : `多候选 (${selectedItem.cipherMapping.candidateCount})`}
                </span>
              )}
            </div>

            {selectedItem.cipherMapping ? (
              <div className="space-y-2">
                <div className="rounded-xl border border-slate-900/8 bg-white/75 p-2.5 font-mono text-[11px] break-all text-slate-700">
                  {selectedItem.cipherMapping.cipherRelPath}
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const fileName =
                        selectedItem.cipherMapping!.cipherRelPath.split('/').pop() ??
                        selectedItem.cipherMapping!.cipherRelPath;
                      void handleCopyText(fileName, 'cipherName');
                    }}
                    title="仅复制 .c9r 文件名，方便直接在百度网盘搜索"
                    className="btn-base btn-secondary h-7 px-2 text-[11px]"
                  >
                    {copiedKey === 'cipherName' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        已复制文件名
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        复制密文名
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(selectedItem.cipherMapping!.cipherRelPath, 'cipherPath')
                    }
                    title="复制完整相对路径"
                    className="btn-base btn-secondary h-7 px-2 text-[11px]"
                  >
                    {copiedKey === 'cipherPath' ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        已复制路径
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        复制路径
                      </>
                    )}
                  </button>
                </div>
                {selectedItem.lifecycleState !== 'missing' && (
                  <button
                    type="button"
                    onClick={() =>
                      void window.mediaVault.revealCipherFileInFinder(
                        vault.id,
                        selectedItem.cipherMapping!.cipherRelPath
                      )
                    }
                    className="btn-base btn-secondary h-7 w-full text-[11px]"
                  >
                    <FolderSearch className="h-3 w-3" />
                    在 Finder 中定位本地密文
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleOpenDownloadGuide(selectedItem.id)}
                  className="btn-base btn-primary h-7 w-full text-[11px]"
                >
                  <CloudDownload className="h-3.5 w-3.5" />
                  生成百度网盘按需下载清单
                </button>
                <p className="text-[10px] leading-relaxed text-slate-400">
                  {selectedItem.lifecycleState === 'missing'
                    ? '本地已删除：点击上方生成清单，直接从百度网盘下载该 .c9r 密文放回原路径（或独立目录解锁）即可恢复。'
                    : '异地取回用法：复制路径或生成清单后，在百度网盘按原目录结构下载该 .c9r 与必备元数据，用 Cryptomator 独立解锁即可取出。'}
                </p>
              </div>
            ) : (
              <div className="space-y-2 rounded-xl border border-dashed border-slate-300/80 bg-white/40 p-2.5">
                <p className="text-[11px] leading-relaxed text-slate-500">
                  {selectedItem.lifecycleState === 'missing'
                    ? '本地文件已删除，可从已确认上传的历史密文快照中反查该文件在百度网盘对应的 .c9r 路径。'
                    : '解锁状态下即可直接匹配：按 Cryptomator 精确体积公式自动关联本地 .c9r 密文路径（只读不改文件）。'}
                </p>
                <button
                  type="button"
                  disabled={syncingMap}
                  onClick={() => void handleSyncMapping()}
                  className="btn-base btn-secondary h-7 w-full text-[11px]"
                >
                  {syncingMap ? (
                    <RefreshCw className="h-3 w-3 animate-spin" />
                  ) : (
                    <Link2 className="h-3 w-3" />
                  )}
                  {syncingMap
                    ? '正在匹配...'
                    : selectedItem.lifecycleState === 'missing'
                      ? '从历史快照反查云端密文'
                      : '立即匹配本地密文'}
                </button>
                {mapSyncFeedback && (
                  <p className="rounded-lg bg-amber-500/10 px-2 py-1.5 text-[10px] leading-relaxed text-amber-800">
                    {mapSyncFeedback}
                  </p>
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {/* On-Demand Cloud Download Guide Modal */}
      {downloadGuide && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 backdrop-blur-sm">
          <div className="glass-modal w-full max-w-lg rounded-2xl p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[15px] font-semibold text-slate-900">
                  百度网盘按需下载清单（单文件独立还原）
                </h3>
                <p className="mt-0.5 text-[12px] text-slate-500">
                  {downloadGuide.mediaFileName} · 目标密文 {formatBytes(downloadGuide.targetCipherSize)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDownloadGuide(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-900/5 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-[12px]">
              <div>
                <div className="mb-1 font-medium text-slate-700">1. 从百度网盘下载目标密文文件：</div>
                <div className="rounded-xl border border-slate-900/8 bg-white/80 p-2.5 font-mono text-[11px] break-all text-slate-800">
                  {downloadGuide.targetCipherPath}
                </div>
              </div>

              <div>
                <div className="mb-1 font-medium text-slate-700">
                  2. 同时下载必备元数据（共 {downloadGuide.requiredMetaPaths.length} 个，仅几 KB）：
                </div>
                <div className="max-h-36 overflow-y-auto rounded-xl border border-slate-900/8 bg-white/80 p-2.5 font-mono text-[11px] text-slate-600">
                  {downloadGuide.requiredMetaPaths.map((p) => (
                    <div key={p} className="truncate">
                      • {p}
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-1 rounded-xl border border-slate-900/6 bg-slate-50/70 p-2.5 text-[11px] leading-relaxed text-slate-600">
                <div>
                  <strong className="text-slate-800">本机原位恢复（最省事）：</strong>
                  先锁定 Cryptomator，仅下载第 1 项目标 .c9r 放回本地密文目录原路径（勿覆盖本地元数据），重新解锁即可恢复。
                </div>
                <div>
                  <strong className="text-slate-800">异地/换机独立还原：</strong>
                  将第 1 项与第 2 项按原相对路径放入独立文件夹，用 Cryptomator 解锁即可取出，无需下载整个保险库。
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-center gap-2.5">
              <button
                type="button"
                onClick={() => setDownloadGuide(null)}
                className="btn-base btn-secondary"
              >
                <X className="h-3.5 w-3.5" />
                关闭
              </button>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(downloadGuide.copyableText);
                  setCopiedGuide(true);
                  setTimeout(() => setCopiedGuide(false), 1800);
                }}
                className="btn-base btn-primary"
              >
                {copiedGuide ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    已复制完整清单
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    一键复制完整清单
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Missing Files Download Path List Modal */}
      {showBatchDownloadModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 backdrop-blur-sm">
          <div className="glass-modal w-full max-w-2xl rounded-2xl p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[15px] font-semibold text-slate-900">
                  待恢复文件云端路径清单（共 {batchTargetItems.length} 项）
                </h3>
                <p className="mt-0.5 text-[12px] text-slate-500">
                  可逐条或批量复制密文名去百度网盘下载；下载完成后锁定 Cryptomator，到「恢复与校验中心 → 本机快速恢复」一键放回原目录。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowBatchDownloadModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-900/5 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 max-h-72 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/75 divide-y divide-slate-100">
              {batchTargetItems.map((it) => {
                const cipherPath = it.cipherMapping?.cipherRelPath ?? null;
                const cipherName = cipherPath ? cipherPath.split('/').pop() : null;
                return (
                  <div key={it.id} className="list-row-interactive px-3.5 py-2.5 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-slate-900">{it.fileName}</span>
                      <span className="shrink-0 text-[11px] text-slate-400">
                        {formatBytes(it.fileSize)}
                      </span>
                    </div>
                    {cipherPath && cipherName ? (
                      <div className="mt-1.5 space-y-1 font-mono text-[11px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="accent-text truncate">密文名：{cipherName}</span>
                          <button
                            type="button"
                            onClick={() => void handleCopyText(cipherName, `row-name-${it.id}`)}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-sans text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                          >
                            {copiedKey === `row-name-${it.id}` ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-600" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制名
                              </>
                            )}
                          </button>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-slate-500">原路径：{cipherPath}</span>
                          <button
                            type="button"
                            onClick={() => void handleCopyText(cipherPath, `row-path-${it.id}`)}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-sans text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                          >
                            {copiedKey === `row-path-${it.id}` ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-600" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制路径
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-1 text-[11px] text-amber-600">
                        尚未反查云端路径（请先点右侧「从历史快照反查云端密文」）
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  const lines = batchTargetItems.map((i) =>
                    i.cipherMapping
                      ? `${i.fileName}\t${i.cipherMapping.cipherRelPath.split('/').pop()}\t${i.cipherMapping.cipherRelPath}`
                      : `${i.fileName}\t(未匹配)\t(未匹配)`
                  );
                  const blob = new Blob([lines.join('\n') + '\n'], {
                    type: 'text/plain;charset=utf-8'
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `mediavault-restore-list-${Date.now()}.txt`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="btn-base btn-secondary text-slate-600"
                title="将此清单保存为本地 .txt 文本文件"
              >
                <Download className="h-3.5 w-3.5" />
                导出清单 (.txt)
              </button>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowBatchDownloadModal(false)}
                  className="btn-base btn-secondary"
                >
                  <X className="h-3.5 w-3.5" />
                  关闭
                </button>
              <button
                type="button"
                onClick={() => {
                  const names = batchTargetItems
                    .map((i) => i.cipherMapping?.cipherRelPath.split('/').pop())
                    .filter(Boolean)
                    .join('\n');
                  if (names) void handleCopyText(names, 'batchNames');
                }}
                className="btn-base btn-secondary"
              >
                {copiedKey === 'batchNames' ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    已复制全部密文名
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    复制全部密文名
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  const paths = batchTargetItems
                    .map((i) =>
                      i.cipherMapping
                        ? `${i.fileName}  =>  ${i.cipherMapping.cipherRelPath}`
                        : `${i.fileName}  =>  (未匹配)`
                    )
                    .join('\n');
                  void handleCopyText(paths, 'batchPaths');
                }}
                className="btn-base btn-primary"
              >
                {copiedKey === 'batchPaths' ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    已复制完整清单
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    复制完整路径清单
                  </>
                )}
              </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingDismissIds && pendingDismissIds.length > 0)}
        tone="danger"
        title={`确认清除 ${pendingDismissIds?.length ?? 0} 条缺失文件记录？`}
        description="清除后，这些记录将从本应用的「缺失文件」列表中永久移除，不再保留它们的历史云端密文路径快捷入口。"
        details={[
          '仅清理本应用索引记录，不会修改硬盘或百度网盘上的任何文件',
          '若后续仍需从百度网盘恢复，建议先查看/保存路径清单后再清除'
        ]}
        confirmLabel="确认清除记录"
        busy={dismissing}
        busyLabel="正在清除..."
        onCancel={() => setPendingDismissIds(null)}
        onConfirm={async () => {
          if (!pendingDismissIds || pendingDismissIds.length === 0) return;
          setDismissing(true);
          try {
            await onDismissMissing(pendingDismissIds);
            setCheckedMissingIds(new Set());
            setSelectedId(null);
            setPendingDismissIds(null);
          } finally {
            setDismissing(false);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDeleteLocalIds && pendingDeleteLocalIds.length > 0)}
        tone="danger"
        title={`将 ${pendingDeleteLocalIds?.length ?? 0} 个文件加入「待彻底删除」队列？`}
        description="为确保解锁态绝对只读、不触发任何密文或目录元数据变动，本次仅将所选文件加入「待执行队列（彻底删除）」。锁定 Cryptomator 后，在「待执行队列」一键执行即可安全删除本地密文并移出「确定保存文件清单」。"
        details={[
          '若你只想腾出本机空间而保留云端原件，请取消并改用「加入归档队列」',
          '执行彻底删除后，若此前已上传网盘，下次批次将提示同步删除云端对应密文'
        ]}
        confirmLabel="加入待彻底删除队列"
        busy={deletingAction}
        busyLabel="正在加入队列..."
        onCancel={() => setPendingDeleteLocalIds(null)}
        onConfirm={async () => {
          if (!pendingDeleteLocalIds || pendingDeleteLocalIds.length === 0) return;
          setDeletingAction(true);
          try {
            await onPermanentDeleteLocal(pendingDeleteLocalIds);
            setCheckedMediaIds(new Set());
            setMultiSelectMode(false);
            setSelectedId(null);
            setPendingDeleteLocalIds(null);
          } finally {
            setDeletingAction(false);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingDeleteCloudIds && pendingDeleteCloudIds.length > 0)}
        tone="danger"
        title={`确认彻底删除 ${pendingDeleteCloudIds?.length ?? 0} 项云端归档记录？`}
        description="执行后，这些文件将从「确定保存文件清单」与归档保护中永久移除（缩略图同步清理）。下次锁定保险库并生成上传批次时，系统会自动列出对应的云端密文删除清单，以便你从百度网盘彻底清理。"
        details={[
          '若只是想把文件从云盘下回本地，请取消并点击「云盘下载清单」',
          '彻底删除后将无法再通过本软件一键定位云端原件'
        ]}
        confirmLabel="确认彻底删除（含云端）"
        busy={deletingAction}
        busyLabel="正在移除..."
        onCancel={() => setPendingDeleteCloudIds(null)}
        onConfirm={async () => {
          if (!pendingDeleteCloudIds || pendingDeleteCloudIds.length === 0) return;
          setDeletingAction(true);
          try {
            await onPermanentDeleteCloudOrMissing(pendingDeleteCloudIds);
            setCheckedMissingIds(new Set());
            setSelectedId(null);
            setPendingDeleteCloudIds(null);
          } finally {
            setDeletingAction(false);
          }
        }}
      />

      {showImportModal && (
        <ImportMediaModal
          vault={vault}
          initialSubDir={browseMode === 'folder' ? currentFolder : ''}
          onClose={() => setShowImportModal(false)}
          onImported={handleImportCompleted}
        />
      )}

      {pendingMoveItems && pendingMoveItems.length > 0 && (
        <MoveMediaModal
          vault={vault}
          items={pendingMoveItems}
          initialSubDir={browseMode === 'folder' ? currentFolder : ''}
          onClose={() => setPendingMoveItems(null)}
          onMoved={(result: MoveMediaResult, destLabel: string) => {
            setCheckedMediaIds(new Set());
            setMultiSelectMode(false);
            const parts: string[] = [];
            if (result.movedCount > 0) {
              parts.push(`已将 ${result.movedCount} 个文件移动至 ${destLabel}`);
            }
            if (result.renamedCount > 0) {
              parts.push(`自动重命名 ${result.renamedCount} 项避开同名冲突`);
            }
            if (result.skippedSameDirCount > 0) {
              parts.push(`跳过 ${result.skippedSameDirCount} 项已在目标目录的文件`);
            }
            if (result.failedCount > 0) {
              parts.push(
                `失败 ${result.failedCount} 项${result.firstError ? `（${result.firstError}）` : ''}`
              );
            }
            if (parts.length > 0) {
              setBatchFeedback({
                text: `${parts.join('，')}（收藏、标签、封面与来源链接已保留）。`,
                showQueueLink: false
              });
            }
            void onMoveMediaCompleted?.();
          }}
        />
      )}

      {previewIndex >= 0 && visibleFiles[previewIndex] && (
        <MediaPreviewModal
          item={visibleFiles[previewIndex]}
          thumbVersion={thumbVersions[visibleFiles[previewIndex].id] ?? 0}
          hasPrev={previewIndex > 0}
          hasNext={previewIndex < visibleFiles.length - 1}
          onPrev={() => setPreviewId(visibleFiles[previewIndex - 1].id)}
          onNext={() => setPreviewId(visibleFiles[previewIndex + 1].id)}
          onClose={() => setPreviewId(null)}
          onReveal={onRevealInFinder}
          onOpenDownloadGuide={(it) => void handleOpenDownloadGuide(it.id)}
          onItemUpdated={handleMediaItemUpdated}
        />
      )}
    </div>
  );
};
