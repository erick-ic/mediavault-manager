import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileKey2,
  FileText,
  FileWarning,
  Film,
  FolderSearch,
  FolderUp,
  GitCompareArrows,
  Image as ImageIcon,
  Lock,
  Music,
  RefreshCw,
  X,
  XCircle
} from 'lucide-react';
import type {
  ChangeBatchDetail,
  ChangeBatchSummary,
  CipherDiffType,
  MediaItem,
  VaultWithStatus
} from '@shared/types';
import { formatBytes, formatDateTime, formatDuration } from '../utils/format';
import { ConfirmDialog } from './ConfirmDialog';
import { MediaPreviewModal } from './MediaPreviewModal';

interface ChangeBatchesViewProps {
  vault: VaultWithStatus;
  onBatchesChanged: () => Promise<void>;
  onRefreshVault: () => Promise<VaultWithStatus | null>;
  onRevealMedia: (item: MediaItem) => void;
  onOpenMediaItem: (mediaId: string, lifecycleState: MediaItem['lifecycleState']) => void;
}

const STATUS_BADGE: Record<
  ChangeBatchSummary['status'],
  { label: string; className: string }
> = {
  pending_upload: {
    label: '待上传百度网盘',
    className: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
  },
  confirmed_uploaded: {
    label: '已上传百度网盘',
    className: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
  },
  cancelled: {
    label: '已作废',
    className: 'bg-slate-100 text-slate-500 ring-1 ring-slate-200'
  }
};

const DIFF_BADGE: Record<CipherDiffType, { label: string; className: string }> = {
  added: { label: '新增', className: 'bg-emerald-50 text-emerald-700' },
  modified: { label: '修改', className: 'bg-blue-50 text-blue-700' },
  deleted: { label: '删除', className: 'bg-red-50 text-red-700' }
};

function formatNetdiskSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let unitIdx = 0;
  while (val >= 1024 && unitIdx < units.length - 1) {
    val /= 1024;
    unitIdx += 1;
  }
  return `${val.toFixed(2)}${units[unitIdx]}`;
}

export const ChangeBatchesView: React.FC<ChangeBatchesViewProps> = ({
  vault,
  onBatchesChanged,
  onRefreshVault,
  onRevealMedia,
  onOpenMediaItem
}) => {
  const [batches, setBatches] = useState<ChangeBatchSummary[]>([]);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [brokenThumbIds, setBrokenThumbIds] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChangeBatchDetail | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [creating, setCreating] = useState(false);
  const [acting, setActing] = useState(false);
  const [stagingUpload, setStagingUpload] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'cancel' | 'confirm_upload' | null>(null);
  const [banner, setBanner] = useState<{
    type: 'info' | 'warn' | 'success';
    text: string;
    revealPath?: string;
    showFilterModified?: boolean;
  } | null>(null);
  const [checkingLock, setCheckingLock] = useState(false);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [noteInput, setNoteInput] = useState('');
  const [activeTab, setActiveTab] = useState<'cipher' | 'plain'>('cipher');
  const [diffFilter, setDiffFilter] = useState<'all' | CipherDiffType>('all');
  const [showNonDFiles, setShowNonDFiles] = useState(false);
  const [copiedDiffKey, setCopiedDiffKey] = useState<string | null>(null);
  const copyTimerRef = React.useRef<number | null>(null);
  const batchesSeqRef = React.useRef(0);
  const detailSeqRef = React.useRef(0);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyDiffText = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedDiffKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedDiffKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const isLocked = vault.lockState !== 'unlocked';
  const linkedMedia = detail && !detail.linkedMediaHiddenBecauseLocked ? detail.linkedMedia : [];
  const previewIndex = useMemo(
    () => (previewId ? linkedMedia.findIndex((item) => item.id === previewId) : -1),
    [linkedMedia, previewId]
  );
  const previewItem = previewIndex >= 0 ? linkedMedia[previewIndex] : null;

  useEffect(() => {
    if (isLocked) {
      setPreviewId(null);
    }
    setBrokenThumbIds(new Set());
    setDiffFilter('all');
    setShowNonDFiles(false);
  }, [isLocked, vault.id, selectedId]);

  const handleCheckLockedState = async () => {
    setCheckingLock(true);
    setLockNotice(null);
    try {
      const [updated] = await Promise.all([
        onRefreshVault(),
        new Promise((r) => setTimeout(r, 600))
      ]);
      const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (updated && updated.lockState === 'unlocked') {
        setLockNotice(
          `${nowTime} 检测结果：${vault.mountPointPath} 仍处于解锁挂载状态，请先在 Cryptomator 中完成锁定。`
        );
      } else if (updated && updated.lockState === 'locked') {
        setBanner({ type: 'success', text: `${nowTime} 已确认保险库处于锁定静止态，可以安全扫描本地密文。` });
      } else {
        setLockNotice(`${nowTime} 无法确认保险库锁定状态，请检查挂载路径配置后重试。`);
      }
    } finally {
      setCheckingLock(false);
    }
  };

  const loadBatches = useCallback(async () => {
    const reqId = ++batchesSeqRef.current;
    setLoadingList(true);
    try {
      const list = await window.mediaVault.listChangeBatches(vault.id);
      if (batchesSeqRef.current !== reqId) return;
      setBatches(list);
      setSelectedId((prev) => {
        if (prev && list.some((b) => b.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } finally {
      if (batchesSeqRef.current === reqId) {
        setLoadingList(false);
      }
    }
  }, [vault.id]);

  const loadDetail = useCallback(async (batchId: string | null) => {
    const reqId = ++detailSeqRef.current;
    if (!batchId) {
      setDetail(null);
      return;
    }
    const d = await window.mediaVault.getChangeBatchDetail(batchId);
    if (detailSeqRef.current !== reqId) return;
    setDetail(d);
    setNoteInput(d?.batch.userNote ?? '');
  }, []);

  useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  useEffect(() => {
    void loadDetail(selectedId);
  }, [selectedId, vault.lockState, loadDetail]);

  const handleGenerateBatch = async () => {
    setCreating(true);
    setBanner(null);
    setLockNotice(null);
    try {
      const res = await window.mediaVault.createChangeBatch(vault.id, false);
      if (res.blockedBecauseUnlocked) {
        setBanner({ type: 'warn', text: res.message });
        return;
      }
      if (res.blockedBecausePending) {
        if (res.existingPendingBatchId) {
          setSelectedId(res.existingPendingBatchId);
        }
        setBanner({ type: res.noChanges ? 'info' : 'warn', text: res.message });
        return;
      }
      if (res.noChanges) {
        setBanner({ type: 'info', text: res.message });
        return;
      }
      if (res.batch) {
        setBanner({ type: 'success', text: res.message });
        await loadBatches();
        setSelectedId(res.batch.id);
        await onBatchesChanged();
      }
    } catch (err) {
      setBanner({
        type: 'warn',
        text: err instanceof Error ? err.message : '生成加密变更批次失败'
      });
    } finally {
      setCreating(false);
    }
  };

  const handleConfirmUploaded = async () => {
    if (!detail) return;
    setActing(true);
    try {
      await window.mediaVault.confirmChangeBatchUploaded(detail.batch.id, noteInput);
      setBanner({
        type: 'success',
        text:
          detail.batch.plainCount > 0
            ? `批次 #${detail.batch.batchNumber} 已确认上传百度网盘，关联的 ${detail.batch.plainCount} 项本地媒体已自动联动标记为「已备份」。`
            : `批次 #${detail.batch.batchNumber} 已确认上传百度网盘，已更新为最新云端基准快照。`
      });
      await loadBatches();
      await loadDetail(detail.batch.id);
      await onBatchesChanged();
    } catch (err) {
      setBanner({
        type: 'warn',
        text: err instanceof Error ? err.message : '确认上传失败，请重试'
      });
    } finally {
      setActing(false);
    }
  };

  const handleCancelBatch = async () => {
    if (!detail) return;
    setActing(true);
    try {
      await window.mediaVault.cancelChangeBatch(detail.batch.id);
      setBanner({
        type: 'info',
        text: `批次 #${detail.batch.batchNumber} 已作废，关联媒体已回滚为「待备份」。`
      });
      await loadBatches();
      await loadDetail(detail.batch.id);
      await onBatchesChanged();
    } catch (err) {
      setBanner({
        type: 'warn',
        text: err instanceof Error ? err.message : '作废批次失败，请重试'
      });
    } finally {
      setActing(false);
    }
  };

  const handleExportManifest = async () => {
    if (!detail) return;
    try {
      const saved = await window.mediaVault.exportBatchCipherManifest(detail.batch.id);
      if (saved) {
        setBanner({
          type: 'success',
          text: `纯密文变更清单已导出（不含任何明文文件名）。`,
          revealPath: saved
        });
      }
    } catch (err) {
      setBanner({
        type: 'warn',
        text: err instanceof Error ? err.message : '导出纯密文清单失败，请重试'
      });
    }
  };

  const handleStageUploadDir = async () => {
    if (!detail) return;
    setStagingUpload(true);
    try {
      const res = await window.mediaVault.stageBatchUploadDir(detail.batch.id);
      const folderName = res.stagingDir.split('/').pop() || res.stagingDir;
      const modeText =
        res.copiedCount === 0
          ? 'APFS 零空间克隆'
          : res.clonedCount === 0
            ? '跨卷复制'
            : `克隆 ${res.clonedCount} / 复制 ${res.copiedCount}`;
      const deleteNote =
        res.deletedCount > 0 ? `；另有 ${res.deletedCount} 个删除项需按清单在网盘手动清理` : '';
      const missingNote =
        res.missingCount > 0 ? `（有 ${res.missingCount} 个密文本地已缺失未包含）` : '';

      let guideText: string;
      if (res.modifiedStagedCount > 0 && res.addedStagedCount > 0) {
        guideText = `已拆分为「${res.addedDirName}」（${res.addedStagedCount} 个，直接拖入网盘根目录）与「${res.modifiedDirName}」（${res.modifiedStagedCount} 个，因百度网盘不支持覆盖，请先删网盘同名旧文件再拖入，避免产生 (1) 副本）`;
      } else if (res.modifiedStagedCount > 0) {
        guideText = `本批均为修改项，已放入「${res.modifiedDirName}」。因百度网盘不支持覆盖，请先在网盘删除这 ${res.modifiedStagedCount} 个同名旧文件后再拖入上传，避免产生 (1) 副本`;
      } else {
        guideText = `纯新增密文无同名冲突，直接将目录内的子文件夹拖入百度网盘保险库根目录即可`;
      }

      setBanner({
        type: res.missingCount > 0 || res.modifiedStagedCount > 0 ? 'warn' : 'success',
        text: `已在「下载/${folderName}」生成增量上传目录（共 ${res.stagedCount} 个密文，约 ${formatBytes(res.totalBytes)}，${modeText}）${missingNote}。${guideText}；传完直接删除该临时目录即可${deleteNote}。`,
        revealPath: res.stagingDir,
        showFilterModified: res.modifiedStagedCount > 0
      });
    } catch (err) {
      setBanner({
        type: 'warn',
        text: err instanceof Error ? err.message : '生成增量上传目录失败，请重试'
      });
    } finally {
      setStagingUpload(false);
    }
  };

  const filteredDiffs = useMemo(() => {
    if (!detail) return [];
    if (diffFilter === 'all') return detail.cipherDiffs;
    return detail.cipherDiffs.filter((d) => d.diffType === diffFilter);
  }, [detail, diffFilter]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Top Action Header */}
      <div className="glass-toolbar flex flex-wrap items-center justify-between gap-3 px-5 py-3">
        <div>
          <h2 className="text-[14px] font-semibold text-slate-900">网盘上传批次（密文变更与联动）</h2>
          <p className="mt-0.5 text-[12px] text-slate-500">
            扫描生成新批次需在锁定态执行；确认已上传百度网盘、作废批次与导出清单在任意状态下均可操作。
          </p>
        </div>

        <button
          type="button"
          disabled={creating || !isLocked}
          title={!isLocked ? '锁定态专用：请先在 Cryptomator 中锁定保险库再生成上传批次' : '锁定态 · 扫描本地密文变化并生成百度网盘上传清单'}
          onClick={() => void handleGenerateBatch()}
          className="btn-base btn-primary"
        >
          {creating ? (
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <GitCompareArrows className="h-3.5 w-3.5" />
          )}
          {creating
            ? '正在扫描本地密文目录...'
            : !isLocked
              ? '请先锁定保险库再生成批次'
              : '扫描密文并生成上传批次'}
        </button>
      </div>

      {/* Strict Quiescent Gate Banner when vault is still unlocked */}
      {!isLocked && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/90 bg-amber-50/90 px-5 py-2.5 text-[12px] text-amber-900">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <div>
              <span className="font-medium">
                安全限制：仅在保险库锁定（静止态）下允许生成加密变更批次，避免写入未落盘导致密文数据缺失。
              </span>
              {lockNotice && <div className="mt-0.5 text-[11px] text-amber-700">{lockNotice}</div>}
            </div>
          </div>
          <button
            type="button"
            disabled={checkingLock}
            onClick={() => void handleCheckLockedState()}
            className="btn-base btn-secondary h-7 px-2.5 text-[12px]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checkingLock ? 'animate-spin' : ''}`} />
            {checkingLock ? '正在检测...' : '我已锁定，检测状态'}
          </button>
        </div>
      )}

      {banner && (
        <div
          className={`flex items-center justify-between gap-3 border-b px-5 py-2 text-[12px] ${
            banner.type === 'success'
              ? 'border-emerald-200 bg-emerald-50/90 text-emerald-800'
              : banner.type === 'warn'
                ? 'border-amber-200 bg-amber-50/90 text-amber-800'
                : 'border-blue-200 bg-blue-50/90 text-blue-800'
          }`}
        >
          <span>{banner.text}</span>
          <div className="flex shrink-0 items-center gap-2">
            {banner.showFilterModified && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab('cipher');
                  setDiffFilter('modified');
                }}
                className="inline-flex items-center gap-1 rounded-md bg-amber-600/15 px-2 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-600/25"
              >
                查看修改项
              </button>
            )}
            {banner.revealPath && (
              <button
                type="button"
                onClick={() => void window.mediaVault.revealExportedFileInFinder(banner.revealPath!)}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600/12 px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-600/20"
              >
                <FolderSearch className="h-3 w-3" />
                去查看
              </button>
            )}
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="inline-flex items-center gap-1 text-[11px] opacity-75 hover:opacity-100"
            >
              <X className="h-3 w-3" />
              关闭
            </button>
          </div>
        </div>
      )}

      {/* Compact 4-Step Onboarding Strip (only shown before first batch exists) */}
      {batches.length === 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-900/6 bg-white/45 px-5 py-2 text-[11px] text-slate-600">
          <span className="font-semibold text-slate-700">标准流程：</span>
          <span>① 解锁后点击「刷新图库索引」</span>
          <span className="text-slate-300">→</span>
          <span>② 在 Cryptomator 中锁定保险库</span>
          <span className="text-slate-300">→</span>
          <span>③ 点击「扫描密文并生成上传批次」</span>
          <span className="text-slate-300">→</span>
          <span>④ 手动上传百度网盘后点「我已上传百度网盘，确认并联动索引」</span>
        </div>
      )}

      {/* Split Panel: Batch List (Left) + Batch Detail (Right) */}
      <div className="flex flex-1 overflow-hidden">
        <aside className="w-72 shrink-0 overflow-y-auto border-r border-slate-200/80 bg-white/70 p-3">
          {loadingList ? (
            <div className="py-10 text-center text-xs text-slate-400">加载批次记录...</div>
          ) : batches.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center">
              <FileKey2 className="mx-auto h-7 w-7 text-slate-300" />
              <p className="mt-2 text-xs font-medium text-slate-600">暂无网盘上传批次</p>
              <p className="mt-1 text-[11px] text-slate-400">
                在 Cryptomator 锁定后，点击右上角按钮生成首次密文基线。
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {batches.map((b) => {
                const badge = STATUS_BADGE[b.status];
                const isSelected = b.id === selectedId;
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => setSelectedId(b.id)}
                    className={`glass-card-interactive w-full rounded-xl border p-3 text-left ${
                      isSelected ? 'accent-selected bg-white/85' : 'border-white/80 hover:border-slate-300/80'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-900">
                        批次 #{b.batchNumber}
                      </span>
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.className}`}>
                        {badge.label}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center gap-2 text-[11px] text-slate-600">
                      <span>密文 +{b.cipherAddedCount} / ~{b.cipherModifiedCount} / -{b.cipherDeletedCount}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                      <span>关联明文 {b.plainCount} 项</span>
                      <span>{formatBytes(b.cipherUploadBytes)}</span>
                    </div>
                    <div className="mt-1 text-[10px] text-slate-400">{formatDateTime(b.createdAt)}</div>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        {/* Right Detail Panel */}
        <div className="flex flex-1 flex-col overflow-hidden bg-white/30">
          {!detail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <div className="glass-panel flex max-w-sm flex-col items-center rounded-2xl p-6">
                <FileKey2 className="h-8 w-8 text-slate-400" />
                <p className="mt-3 text-[13px] font-medium text-slate-700">
                  {batches.length === 0 ? '尚未生成网盘上传批次' : '请在左侧选择一个上传批次查看详情'}
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                  {isLocked
                    ? '当前保险库已锁定，点击右上角「扫描密文并生成上传批次」即可建立或更新待上传密文清单。'
                    : '请先在 Cryptomator 中锁定保险库进入静止态，再生成网盘上传批次。'}
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Batch Summary & Confirm Bar */}
              <div className="border-b border-slate-200/80 bg-white p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-base font-semibold text-slate-900">
                        网盘上传批次 #{detail.batch.batchNumber}
                      </h3>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                          STATUS_BADGE[detail.batch.status].className
                        }`}
                      >
                        {STATUS_BADGE[detail.batch.status].label}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      生成于 {formatDateTime(detail.batch.createdAt)}
                      {detail.batch.confirmedAt
                        ? ` · 确认上传百度网盘于 ${formatDateTime(detail.batch.confirmedAt)}`
                        : ''}
                      {' · '}待上传百度网盘密文约 {formatBytes(detail.batch.cipherUploadBytes)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={
                        stagingUpload ||
                        detail.batch.cipherAddedCount + detail.batch.cipherModifiedCount === 0
                      }
                      title="将本批次新增与修改的密文按原始目录结构打包到「下载」目录（APFS 零额外占用）；含修改项时自动拆分子目录，防止百度网盘生成 (1) 副本"
                      onClick={() => void handleStageUploadDir()}
                      className="btn-base btn-secondary"
                    >
                      {stagingUpload ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FolderUp className="h-3.5 w-3.5" />
                      )}
                      {stagingUpload ? '正在生成上传目录...' : '生成增量上传目录'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExportManifest()}
                      className="btn-base btn-secondary"
                    >
                      <Download className="h-3.5 w-3.5" />
                      导出纯密文清单
                    </button>
                    {detail.batch.status === 'pending_upload' && (
                      <button
                        type="button"
                        disabled={acting}
                        onClick={() => setConfirmAction('cancel')}
                        className="btn-base btn-secondary text-red-600"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        作废
                      </button>
                    )}
                  </div>
                </div>

                {detail.batch.status === 'pending_upload' &&
                  detail.cipherDiffs.some(
                    (d) => d.isCriticalMeta && (d.diffType === 'added' || d.diffType === 'modified')
                  ) && (
                    <div className="mt-3 flex items-start gap-2 rounded-xl border border-red-200/80 bg-red-50/70 px-3 py-2 text-[11px] text-red-800">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                      <span>
                        <strong>关键元数据变更提醒：</strong>本批次包含{' '}
                        <code className="font-mono">.cryptomator / dir.c9r / dirid.c9r / name.c9s</code>{' '}
                        变动。通过百度网盘手动上传时，若提示同名文件请务必选择<strong>「覆盖原文件」</strong>，切勿保留副本（如 <code className="font-mono">dir (1).c9r</code>）。
                      </span>
                    </div>
                  )}

                {detail.snapshotSummary && (
                  <div className="mt-3 space-y-2 rounded-xl border border-slate-200/75 bg-slate-50/75 px-3.5 py-2.5 text-[11px] text-slate-600">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-slate-700">
                        百度网盘「详细信息」1:1 快速对账：
                      </span>
                      {detail.snapshotSummary.nonDFiles.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowNonDFiles((v) => !v)}
                          className="text-[11px] font-medium text-slate-500 underline underline-offset-2 hover:text-slate-800"
                        >
                          {showNonDFiles
                            ? '收起非 d/ 目录文件'
                            : `查看非 d/ 目录文件 (${detail.snapshotSummary.nonDFiles.length})`}
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px]">
                      <span>
                        大小：
                        <strong className="text-slate-900">
                          {formatNetdiskSize(detail.snapshotSummary.totalBytes)}
                        </strong>
                        <span className="ml-1 text-slate-500">
                          ({detail.snapshotSummary.totalBytes} 字节)
                        </span>
                      </span>
                      <span className="text-slate-300">|</span>
                      <span>
                        包含：
                        <strong className="text-slate-900">
                          {detail.snapshotSummary.totalFiles}个文件、{detail.snapshotSummary.folderCount}个文件夹
                        </strong>
                      </span>
                      <span className="text-slate-300">|</span>
                      <span className="text-slate-500">
                        d/ 目录：{detail.snapshotSummary.dFolderFiles}个文件、
                        {detail.snapshotSummary.dFolderFolders}个文件夹
                      </span>
                    </div>
                    {showNonDFiles && detail.snapshotSummary.nonDFiles.length > 0 && (
                      <div className="rounded-lg border border-slate-200/70 bg-white/80 p-2.5">
                        <div className="mb-2 text-[10.5px] text-slate-500">
                          以下 {detail.snapshotSummary.nonDFiles.length} 个文件位于{' '}
                          <code className="font-mono">d/</code> 之外（若百度网盘文件数略少，可优先核对以下文件是否被过滤或未上传）：
                        </div>
                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {detail.snapshotSummary.nonDFiles.map((f) => {
                            const trimmedName = f.cipherRelPath.replace(/\r$/, '');
                            const isCore =
                              trimmedName === 'vault.cryptomator' ||
                              trimmedName === 'masterkey.cryptomator';
                            const isBkup = trimmedName.endsWith('.bkup');
                            const isMacIcon = trimmedName === 'Icon' || f.cipherRelPath === 'Icon\r';
                            return (
                              <div
                                key={f.cipherRelPath}
                                className="flex items-center justify-between gap-2 rounded-md border border-slate-200/60 bg-slate-50/70 px-2.5 py-1.5"
                              >
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className="truncate font-mono text-[11px] text-slate-800"
                                    title={trimmedName}
                                  >
                                    {trimmedName}
                                  </span>
                                  {isCore ? (
                                    <span className="shrink-0 rounded bg-purple-100 px-1.5 py-0.5 text-[9.5px] font-medium text-purple-700">
                                      核心必传
                                    </span>
                                  ) : isMacIcon ? (
                                    <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-800">
                                      macOS 图标
                                    </span>
                                  ) : isBkup ? (
                                    <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 text-[9.5px] text-slate-600">
                                      备份
                                    </span>
                                  ) : null}
                                </div>
                                <span className="shrink-0 font-mono text-[10.5px] text-slate-400">
                                  {f.fileSize} B
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {detail.batch.status === 'pending_upload' && detail.batch.cipherDeletedCount > 0 && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-red-200/90 bg-red-50/75 px-3.5 py-2.5 text-xs text-red-800">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                      <div>
                        <div className="font-semibold text-red-900">
                          提醒：本批次包含 {detail.batch.cipherDeletedCount} 个删除密文，请同步在百度网盘中删除对应文件
                        </div>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-red-800/85">
                          彻底删除、清理重复文件，或重命名/移动文件均会产生旧密文删除记录（云端归档文件受保护，不会出现在此）。建议先点击下方「复制名」到百度网盘顶部搜索并删除，再确认本批次以保持云端与本地 1:1 一致。<strong>防误删提示：百度网盘搜索支持模糊匹配，删除前请务必核对完整文件名与文件大小完全一致后再删除。</strong>
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setActiveTab('cipher');
                          setDiffFilter('deleted');
                        }}
                        className="btn-base btn-secondary px-2.5 py-1 text-[11px]"
                      >
                        筛选删除项 ({detail.batch.cipherDeletedCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const names = detail.cipherDiffs
                            .filter((d) => d.diffType === 'deleted')
                            .map((d) => d.cipherRelPath.split('/').pop() ?? d.cipherRelPath)
                            .join('\n');
                          void handleCopyDiffText(names, 'all-deleted-names');
                        }}
                        className="btn-base btn-secondary px-2.5 py-1 text-[11px]"
                      >
                        {copiedDiffKey === 'all-deleted-names' ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-600" />
                            已复制全部文件名
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            复制全部待删名
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {detail.batch.status === 'pending_upload' && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/75 p-3">
                    <Clock className="h-4 w-4 shrink-0 text-amber-600" />
                    <input
                      type="text"
                      value={noteInput}
                      onChange={(e) => setNoteInput(e.target.value)}
                      placeholder="可选备注：例如 百度网盘 /备份/Vault_202612"
                      className="glass-input h-8 min-w-[220px] flex-1 px-3 text-[12px]"
                    />
                    <button
                      type="button"
                      disabled={acting}
                      onClick={() => setConfirmAction('confirm_upload')}
                      className="btn-base btn-primary"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      我已上传百度网盘，确认并联动索引
                    </button>
                  </div>
                )}

                {detail.batch.status === 'confirmed_uploaded' && detail.batch.userNote && (
                  <div className="mt-3 rounded-lg bg-emerald-50/60 px-3 py-2 text-xs text-emerald-800">
                    百度网盘上传备注：{detail.batch.userNote}
                  </div>
                )}

                {/* Tabs */}
                <div className="mt-4 flex items-center gap-4 border-t border-slate-100 pt-3">
                  <button
                    type="button"
                    onClick={() => setActiveTab('cipher')}
                    className={`text-xs font-medium pb-1 border-b-2 transition-colors ${
                      activeTab === 'cipher'
                        ? 'accent-tab-active'
                        : 'border-transparent text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    密文变更清单 ({detail.cipherDiffs.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('plain')}
                    className={`text-xs font-medium pb-1 border-b-2 transition-colors ${
                      activeTab === 'plain'
                        ? 'accent-tab-active'
                        : 'border-transparent text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    关联明文媒体 ({detail.batch.plainCount})
                  </button>
                </div>
              </div>

              {/* Tab Content */}
              <div className="flex-1 overflow-y-auto p-5">
                {activeTab === 'cipher' ? (
                  <div className="space-y-3">
                    <div className="flex items-center gap-1.5">
                      {(['all', 'added', 'modified', 'deleted'] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setDiffFilter(f)}
                          className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                            diffFilter === f
                              ? 'accent-pill-active'
                              : 'border border-slate-200/80 bg-white/70 text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                          }`}
                        >
                          {f === 'all'
                            ? `全部 (${detail.cipherDiffs.length})`
                            : f === 'added'
                              ? `新增 (${detail.batch.cipherAddedCount})`
                              : f === 'modified'
                                ? `修改 (${detail.batch.cipherModifiedCount})`
                                : `删除 (${detail.batch.cipherDeletedCount})`}
                        </button>
                      ))}
                    </div>

                    <div className="overflow-hidden rounded-xl border border-slate-200/80 bg-white">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-slate-100 bg-slate-50 text-[11px] text-slate-500">
                          <tr>
                            <th className="px-3 py-2 font-medium">变更</th>
                            <th className="px-3 py-2 font-medium">密文相对路径</th>
                            <th className="px-3 py-2 font-medium">大小</th>
                            <th className="px-3 py-2 font-medium">密文 SHA-256</th>
                            <th className="px-3 py-2 text-right font-medium">操作</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {filteredDiffs.map((d) => {
                            const dbadge = DIFF_BADGE[d.diffType];
                            return (
                              <tr key={d.id} className="list-row-interactive">
                                <td className="px-3 py-2">
                                  <span
                                    className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${dbadge.className}`}
                                  >
                                    {dbadge.label}
                                  </span>
                                </td>
                                <td className="max-w-md px-3 py-2 font-mono text-[11px] text-slate-800">
                                  <div className="truncate" title={d.cipherRelPath}>
                                    {d.cipherRelPath}
                                    {d.isCriticalMeta && (
                                      <span className="ml-2 rounded bg-purple-50 px-1.5 py-0.5 font-sans text-[10px] font-medium text-purple-700">
                                        关键元数据
                                      </span>
                                    )}
                                  </div>
                                  {d.matchedPlainName && (
                                    <div className="accent-text mt-0.5 truncate font-sans text-[11px]">
                                      ↳ 对应明文：{d.matchedPlainName}
                                      {d.matchedConfidence === 'candidate' ? '（同大小候选）' : ''}
                                    </div>
                                  )}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-slate-600">
                                  {formatBytes(d.fileSize)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 font-mono text-[10px] text-slate-400">
                                  {d.cipherSha256 ? `${d.cipherSha256.slice(0, 12)}…` : '-'}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right">
                                  <div className="inline-flex items-center justify-end gap-1.5">
                                    <button
                                      type="button"
                                      title="复制密文文件名（直接粘贴到百度网盘顶部搜索框秒定位）"
                                      onClick={() => {
                                        const fileName =
                                          d.cipherRelPath.split('/').pop() ?? d.cipherRelPath;
                                        void handleCopyDiffText(fileName, `name:${d.id}`);
                                      }}
                                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                    >
                                      {copiedDiffKey === `name:${d.id}` ? (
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
                                    <button
                                      type="button"
                                      title="复制完整密文相对路径"
                                      onClick={() =>
                                        void handleCopyDiffText(d.cipherRelPath, `path:${d.id}`)
                                      }
                                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                    >
                                      {copiedDiffKey === `path:${d.id}` ? (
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
                                    {d.diffType !== 'deleted' && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void window.mediaVault.revealCipherFileInFinder(
                                            vault.id,
                                            d.cipherRelPath
                                          )
                                        }
                                        className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                      >
                                        <FolderSearch className="h-3 w-3" />
                                        定位本地
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                          {filteredDiffs.length === 0 && (
                            <tr>
                              <td colSpan={5} className="py-8 text-center text-xs text-slate-400">
                                当前筛选条件下无密文变更记录
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : detail.linkedMediaHiddenBecauseLocked ? (
                  <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white p-10 text-center">
                    <Lock className="h-8 w-8 text-slate-400" />
                    <h4 className="mt-3 text-sm font-semibold text-slate-900">
                      保险库已锁定，关联的 {detail.batch.plainCount} 项明文媒体已隐藏
                    </h4>
                    <p className="mt-1 text-xs text-slate-500">
                      为保护隐私，解锁 Cryptomator 后即可查看本批次具体对应哪些照片与视频。
                    </p>
                    <button
                      type="button"
                      disabled={checkingLock}
                      onClick={() => void handleCheckLockedState()}
                      className="btn-base btn-primary mt-4"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${checkingLock ? 'animate-spin' : ''}`} />
                      {checkingLock ? '正在检测...' : '刷新锁态'}
                    </button>
                  </div>
                ) : detail.linkedMedia.length === 0 ? (
                  <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-400">
                    本批次未关联新的明文媒体（可能是纯目录/元数据变更或先前的变更已关联）
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                    {detail.linkedMedia.map((item) => {
                      const isMissingItem = item.lifecycleState === 'missing';
                      const isDeletedItem = item.lifecycleState === 'deleted';
                      const showThumb = item.hasThumbnail && !brokenThumbIds.has(item.id);
                      return (
                        <div
                          key={item.id}
                          role="button"
                          tabIndex={0}
                          onClick={() => setPreviewId(item.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setPreviewId(item.id);
                            }
                          }}
                          title={
                            isDeletedItem
                              ? '历史记录（本地文件已删除），点击查看说明'
                              : isMissingItem
                                ? '本地原文件缺失，点击查看预览与恢复说明'
                                : '点击预览原图/视频'
                          }
                          className={`glass-card-interactive group flex cursor-pointer items-center gap-3 rounded-xl border border-white/80 p-2.5 text-left ${
                            isDeletedItem ? 'opacity-75' : ''
                          }`}
                        >
                          <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-slate-100">
                            {showThumb ? (
                              <img
                                src={`mv-thumb://${item.id}`}
                                alt=""
                                loading="lazy"
                                decoding="async"
                                onError={() => {
                                  setBrokenThumbIds((prev) => {
                                    if (prev.has(item.id)) return prev;
                                    const next = new Set(prev);
                                    next.add(item.id);
                                    return next;
                                  });
                                }}
                                className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                              />
                            ) : (
                              <div
                                className={`flex h-full w-full items-center justify-center ${
                                  isMissingItem || isDeletedItem
                                    ? 'bg-amber-500/8 text-amber-500/80'
                                    : 'text-slate-300'
                                }`}
                              >
                                {isMissingItem || isDeletedItem ? (
                                  <FileWarning className="h-5 w-5" />
                                ) : item.mediaType === 'video' ? (
                                  <Film className="h-5 w-5" />
                                ) : item.mediaType === 'audio' ? (
                                  <Music className="h-5 w-5 text-violet-500" />
                                ) : item.mediaType === 'file' ? (
                                  <FileText className="h-5 w-5 text-slate-500" />
                                ) : (
                                  <ImageIcon className="h-5 w-5" />
                                )}
                              </div>
                            )}
                            {(item.mediaType === 'video' || item.mediaType === 'audio') &&
                              !isMissingItem &&
                              !isDeletedItem && (
                                <span className="absolute bottom-0.5 right-0.5 rounded bg-black/70 px-1 py-0.25 font-mono text-[8.5px] leading-tight text-white">
                                  {formatDuration(item.durationSec)}
                                </span>
                              )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-xs font-medium text-slate-900">
                                {item.fileName}
                              </span>
                              {isMissingItem && (
                                <span className="shrink-0 rounded-full bg-rose-500/12 px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-rose-600">
                                  本地缺失
                                </span>
                              )}
                              {isDeletedItem && (
                                <span className="shrink-0 rounded-full bg-slate-500/12 px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-slate-500">
                                  已删除
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[10px] text-slate-400">
                              {item.relativePath}
                            </div>
                            <div className="mt-0.5 text-[10px] text-slate-500">
                              {formatBytes(item.fileSize)}
                            </div>
                          </div>
                          {!isDeletedItem && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenMediaItem(item.id, item.lifecycleState);
                              }}
                              title={
                                isMissingItem
                                  ? '在「缺失文件」中定位查看恢复清单'
                                  : '在媒体库中定位查看详情'
                              }
                              className="shrink-0 rounded-lg p-1.5 text-slate-400 opacity-0 transition-all hover:bg-slate-900/6 hover:text-slate-700 group-hover:opacity-100"
                            >
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmAction === 'cancel' && Boolean(detail)}
        tone="warning"
        title={detail ? `确认作废加密变更批次 #${detail.batch.batchNumber}？` : ''}
        description="作废后该批次将不再作为云端基线，其关联的待备份媒体会自动回滚为「待备份」状态，不会丢失任何待上传记录。"
        details={[
          '不会修改硬盘或百度网盘上的任何密文文件',
          '作废后可随时在锁定状态下重新扫描生成新批次'
        ]}
        confirmLabel="确认作废"
        busy={acting}
        busyLabel="正在作废..."
        onCancel={() => {
          if (!acting) setConfirmAction(null);
        }}
        onConfirm={async () => {
          await handleCancelBatch();
          setConfirmAction(null);
        }}
      />

      <ConfirmDialog
        open={confirmAction === 'confirm_upload' && Boolean(detail)}
        tone="success"
        title={detail ? `确认批次 #${detail.batch.batchNumber} 已上传至百度网盘？` : ''}
        description="确认后，本批次快照将成为新的云端基准快照，后续增量扫描与恢复校验都将以此为对照基线。"
        details={
          detail
            ? [
                `本次密文变更：新增 ${detail.batch.cipherAddedCount} / 修改 ${detail.batch.cipherModifiedCount} / 删除 ${detail.batch.cipherDeletedCount}（约 ${formatBytes(detail.batch.cipherUploadBytes)}）`,
                detail.batch.plainCount > 0
                  ? `关联的 ${detail.batch.plainCount} 项明文媒体将自动标记为「已上传百度网盘」`
                  : '本批次无新增关联明文媒体（仅密文目录/元数据变动），确认后将更新云端基准快照'
              ]
            : undefined
        }
        confirmLabel="确认已上传并联动"
        busy={acting}
        busyLabel="正在确认..."
        onCancel={() => {
          if (!acting) setConfirmAction(null);
        }}
        onConfirm={async () => {
          await handleConfirmUploaded();
          setConfirmAction(null);
        }}
      />

      {previewItem && !isLocked && (
        <MediaPreviewModal
          item={previewItem}
          hasPrev={previewIndex > 0}
          hasNext={previewIndex >= 0 && previewIndex < linkedMedia.length - 1}
          onPrev={() => {
            if (previewIndex > 0) setPreviewId(linkedMedia[previewIndex - 1].id);
          }}
          onNext={() => {
            if (previewIndex >= 0 && previewIndex < linkedMedia.length - 1) {
              setPreviewId(linkedMedia[previewIndex + 1].id);
            }
          }}
          onClose={() => setPreviewId(null)}
          onReveal={onRevealMedia}
        />
      )}
    </div>
  );
};
