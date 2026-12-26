import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  EyeOff,
  FileArchive,
  Film,
  Fingerprint,
  Image as ImageIcon,
  Layers,
  Lock,
  Music,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Unlock,
  X
} from 'lucide-react';
import type {
  OffloadExecuteResult,
  OffloadQueueDetail,
  VaultWithStatus
} from '@shared/types';
import { formatBytes } from '../utils/format';
import { renderHighlightedGuideText } from '../utils/highlightUiRefs';
import { ConfirmDialog } from './ConfirmDialog';

interface OffloadQueueViewProps {
  vault: VaultWithStatus;
  onRefreshStatus: () => Promise<VaultWithStatus | null>;
  onQueueChanged: () => Promise<void>;
  onOpenLibrary: () => void;
  onOpenCloudArchived: () => void;
  onOpenMediaItem: (mediaId: string) => void;
  onOpenBatches: () => void;
}

export const OffloadQueueView: React.FC<OffloadQueueViewProps> = ({
  vault,
  onRefreshStatus,
  onQueueChanged,
  onOpenLibrary,
  onOpenCloudArchived,
  onOpenMediaItem,
  onOpenBatches
}) => {
  const [detail, setDetail] = useState<OffloadQueueDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [showExecuteConfirm, setShowExecuteConfirm] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [exportingSkeleton, setExportingSkeleton] = useState(false);
  const [skeletonHint, setSkeletonHint] = useState<string | null>(null);
  const [copiedCipherKey, setCopiedCipherKey] = useState<string | null>(null);
  const [revealPrompting, setRevealPrompting] = useState(false);
  const [revealNonce, setRevealNonce] = useState(0);
  const [revealNotice, setRevealNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<OffloadExecuteResult | null>(null);
  const loadSeqRef = React.useRef(0);

  const loadQueue = useCallback(async () => {
    const reqId = ++loadSeqRef.current;
    setError(null);
    try {
      const res = await window.mediaVault.getOffloadQueueDetail(vault.id);
      if (loadSeqRef.current !== reqId) return;
      setDetail(res);
    } catch (err) {
      if (loadSeqRef.current !== reqId) return;
      setError(err instanceof Error ? err.message : '加载归档队列失败');
    } finally {
      if (loadSeqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [vault.id]);

  useEffect(() => {
    setLoading(true);
    setLastResult(null);
    setRevealNotice(null);
    void loadQueue();
  }, [loadQueue, vault.lockState]);

  // Immediately revoke temporary Touch ID reveal & purge memory cache when leaving this view or switching vault
  useEffect(() => {
    return () => {
      void window.mediaVault.revokeOffloadQueueReveal(vault.id);
    };
  }, [vault.id]);

  const handleRequestTouchIdReveal = async () => {
    setRevealPrompting(true);
    setRevealNotice(null);
    try {
      const res = await window.mediaVault.requestOffloadQueueReveal(vault.id);
      if (res.granted) {
        setRevealNonce((n) => n + 1);
        await loadQueue();
      } else if (res.reason) {
        setRevealNotice(res.reason);
      }
    } finally {
      setRevealPrompting(false);
    }
  };

  const handleRevokeReveal = async () => {
    await window.mediaVault.revokeOffloadQueueReveal(vault.id);
    setRevealNotice(null);
    await loadQueue();
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        (async () => {
          await onRefreshStatus();
          await loadQueue();
        })(),
        new Promise((r) => setTimeout(r, 600))
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleRemoveItem = async (mediaId: string) => {
    await window.mediaVault.removeFromOffloadQueue(vault.id, [mediaId]);
    await Promise.all([loadQueue(), onQueueChanged()]);
  };

  const handleRemoveIneligible = async () => {
    if (!detail) return;
    const skippedIds = detail.items.filter((i) => !i.eligible).map((i) => i.mediaId);
    if (skippedIds.length === 0) return;
    await window.mediaVault.removeFromOffloadQueue(vault.id, skippedIds);
    await Promise.all([loadQueue(), onQueueChanged()]);
  };

  const handleToggleItemAction = async (mediaId: string, currentAction: 'offload' | 'delete') => {
    const nextAction = currentAction === 'offload' ? 'delete' : 'offload';
    await window.mediaVault.addToOffloadQueue(vault.id, [mediaId], nextAction);
    await Promise.all([loadQueue(), onQueueChanged()]);
  };

  const handleClearAll = async () => {
    setClearing(true);
    try {
      await window.mediaVault.clearOffloadQueue(vault.id);
      setLastResult(null);
      setShowClearConfirm(false);
      await Promise.all([loadQueue(), onQueueChanged()]);
    } finally {
      setClearing(false);
    }
  };

  const handleExportSkeleton = async () => {
    setExportingSkeleton(true);
    setSkeletonHint(null);
    try {
      const res = await window.mediaVault.exportVaultSkeleton(vault.id);
      if (res) {
        setSkeletonHint(`已导出骨架急救包（${res.fileCount} 项关键元数据）`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '导出骨架包失败');
    } finally {
      setExportingSkeleton(false);
    }
  };

  const handleExecuteQueue = async () => {
    if (!detail || !detail.isLocked || detail.hasPendingBatch || detail.eligibleCount === 0) {
      return;
    }
    setExecuting(true);
    setError(null);
    try {
      const res = await window.mediaVault.executeOffloadQueue(vault.id);
      setShowExecuteConfirm(false);
      setLastResult(res);
      await Promise.all([loadQueue(), onQueueChanged()]);
    } catch (err) {
      setShowExecuteConfirm(false);
      setError(err instanceof Error ? err.message : '执行归档释放失败');
    } finally {
      setExecuting(false);
    }
  };

  const isLocked = detail ? detail.isLocked : vault.lockState === 'locked';
  const canExecute =
    Boolean(detail) &&
    isLocked &&
    !detail!.hasPendingBatch &&
    detail!.eligibleCount > 0 &&
    !executing;

  return (
    <div className="mx-auto flex h-full max-w-6xl flex-col gap-5 overflow-y-auto p-6">
      {/* Header & Primary Action Card */}
      <section className="glass-panel rounded-2xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-900/[0.06] text-slate-600">
              <Layers className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-[16px] font-semibold text-slate-900">待执行队列（归档 / 彻底删除）</h1>
              <p className="mt-0.5 text-[12px] text-slate-500">
                解锁态严格只读：在图库与重复文件中加入队列并核对缩略图 → 锁定 Cryptomator → 静止态一键执行底层密文写入
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              className="btn-base btn-secondary text-[12px]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? '刷新中...' : '刷新状态'}
            </button>
            <button
              type="button"
              onClick={() => void handleExportSkeleton()}
              disabled={exportingSkeleton}
              className="btn-base btn-secondary text-[12px]"
            >
              <FileArchive className="h-3.5 w-3.5" />
              {exportingSkeleton ? '导出中...' : '导出骨架包'}
            </button>
            <button
              type="button"
              disabled={!canExecute}
              onClick={() => setShowExecuteConfirm(true)}
              className="btn-base btn-primary text-[12px]"
            >
              <Cloud className="h-3.5 w-3.5" />
              {executing
                ? '正在校验并执行队列...'
                : `确认执行队列${detail && detail.reclaimableBytes > 0 ? ` (释放 ${formatBytes(detail.reclaimableBytes)})` : ''}`}
            </button>
          </div>
        </div>

        {/* Summary Metrics */}
        <div className="mt-4 grid grid-cols-4 gap-2.5">
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">云端归档（保留云端）</div>
            <div className="mt-0.5 font-mono text-[16px] font-bold text-slate-900">
              {detail?.offloadQueuedCount ?? 0} 项
            </div>
          </div>
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">彻底删除（移出清单）</div>
            <div className="mt-0.5 font-mono text-[16px] font-bold text-slate-900">
              {detail?.deleteQueuedCount ?? 0} 项
            </div>
          </div>
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">预计释放本机空间</div>
            <div className="mt-0.5 font-mono text-[16px] font-bold text-slate-900">
              {formatBytes(detail?.reclaimableBytes ?? 0)}
            </div>
          </div>
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">可执行 / 自动跳过</div>
            <div className="mt-0.5 font-mono text-[16px] font-bold text-slate-700">
              {detail?.eligibleCount ?? 0} / {detail?.skippedCount ?? 0}
            </div>
          </div>
        </div>

        {/* Lock Status & Guidance */}
        <div
          className={`mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-[12px] ${
            isLocked
              ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-800'
              : 'border-amber-500/25 bg-amber-500/10 text-amber-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {isLocked ? (
              <Lock className="h-4 w-4 shrink-0" />
            ) : (
              <Unlock className="h-4 w-4 shrink-0" />
            )}
            <span>
              {isLocked
                ? detail && detail.totalQueuedCount === 0
                  ? '保险库已处于锁定静止态，当前待执行队列为空。'
                  : detail && !detail.plainHiddenBecauseLocked
                    ? '已通过 Touch ID 临时核对：当前仅展示队列缩略图与文件名（不可跳转详情），执行或离开页面后将自动重新隐藏。'
                    : '保险库已处于锁定静止态（明文缩略图与文件名已按隐私规则隐藏），可直接点击右上角「确认执行队列」。'
                : '当前为解锁态：你可以在下方直接核对每项的缩略图与文件名；核对无误后，请在 Cryptomator 中锁定保险库即可一键执行。'}
            </span>
          </div>

          {isLocked && detail && detail.totalQueuedCount > 0 && (
            detail.plainHiddenBecauseLocked ? (
              <button
                type="button"
                disabled={revealPrompting}
                onClick={() => void handleRequestTouchIdReveal()}
                className="btn-base btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
              >
                <Fingerprint className="h-3.5 w-3.5" />
                {revealPrompting ? '等待指纹验证...' : 'Touch ID 临时核对'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleRevokeReveal()}
                className="btn-base btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
              >
                <EyeOff className="h-3.5 w-3.5" />
                立即隐藏
              </button>
            )
          )}
        </div>

        {revealNotice && (
          <div className="mt-2 text-[11.5px] text-amber-700">{revealNotice}</div>
        )}

        {detail?.hasPendingBatch && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-500/25 bg-red-500/10 px-3.5 py-2.5 text-[12px] text-red-700">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                当前存在未确认上传批次 #{detail.pendingBatchNumber}，请先确认上传或作废该批次后再执行归档释放。
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenBatches}
              className="btn-base btn-secondary px-2.5 py-1 text-[11.5px]"
            >
              前往网盘上传批次
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>
        )}

        {skeletonHint && (
          <div className="mt-2.5 text-[11.5px] font-medium text-emerald-700">{skeletonHint}</div>
        )}

        {error && (
          <div className="mt-3 rounded-xl border border-red-500/25 bg-red-500/10 p-3 text-[12px] text-red-700">
            {error}
          </div>
        )}
      </section>

      {/* Execution Result Feedback (only show as top banner if some skipped items remain in queue) */}
      {lastResult && detail && detail.items.length > 0 && (
        <section className="glass-panel rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.06] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
              <div className="text-[12.5px]">
                <div className="font-semibold text-emerald-900">
                  队列执行完成：云端归档 {lastResult.offloadedIds.length} 项、彻底删除{' '}
                  {lastResult.deletedIds?.length ?? 0} 项，共释放本地空间{' '}
                  {formatBytes(lastResult.reclaimedBytes)}（另有 {detail.items.length} 项因安全保护自动跳过）
                </div>
                <p className="mt-0.5 text-[11.5px] text-emerald-800/85">
                  已自动更新「确定保存文件清单」。
                  {lastResult.pendingCloudDeleteCipherCount &&
                  lastResult.pendingCloudDeleteCipherCount > 0
                    ? `其中 ${lastResult.pendingCloudDeleteCipherCount} 项彻底删除的文件此前已上传网盘，请在「网盘上传批次」生成新批次以同步删除云端密文。`
                    : '云端归档项已受保护，下次上传新内容时不会误报删除。'}
                </p>
                {lastResult.skipped.length > 0 && (
                  <div className="mt-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[11.5px] text-amber-900">
                    <div className="font-medium">
                      以下 {lastResult.skipped.length} 项因安全校验未通过而被保留（未删除）：
                    </div>
                    <ul className="mt-1 space-y-0.5">
                      {lastResult.skipped.map((s) => (
                        <li key={s.mediaId}>
                          · {detail.plainHiddenBecauseLocked ? '队列项' : s.fileName}：{s.reason}
                        </li>
                      ))}
                    </ul>
                    {lastResult.skipped.some((s) => s.reason.includes('SHA-256')) && (
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/20 pt-2">
                        <span>
                          说明：本地该文件自上次确认上传后发生过变化，请先去「网盘上传批次」同步上传最新版本并确认，再执行归档释放。
                        </span>
                        <button
                          type="button"
                          onClick={onOpenBatches}
                          className="btn-base btn-secondary shrink-0 px-2.5 py-1 text-[11px]"
                        >
                          前往网盘上传批次
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            {lastResult.pendingCloudDeleteCipherCount &&
            lastResult.pendingCloudDeleteCipherCount > 0 ? (
              <button
                type="button"
                onClick={onOpenBatches}
                className="btn-base btn-secondary text-[12px]"
              >
                前往网盘上传批次
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              !isLocked && (
                <button
                  type="button"
                  onClick={onOpenCloudArchived}
                  className="btn-base btn-secondary text-[12px]"
                >
                  查看已归档
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )
            )}
          </div>
        </section>
      )}

      {/* Queue List */}
      <section className="glass-panel flex flex-1 flex-col rounded-2xl p-5">
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-slate-600" />
            <h2 className="text-[13.5px] font-semibold text-slate-900">
              待执行文件明细 ({detail?.totalQueuedCount ?? 0})
            </h2>
          </div>

          {detail && detail.totalQueuedCount > 0 && (
            <div className="flex items-center gap-2">
              {detail.skippedCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleRemoveIneligible()}
                  className="btn-base btn-secondary text-[11.5px]"
                >
                  移除不可执行项 ({detail.skippedCount})
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowClearConfirm(true)}
                className="btn-base btn-secondary text-[11.5px] text-red-600"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空队列
              </button>
            </div>
          )}
        </div>

        {loading && !detail ? (
          <div className="flex flex-1 items-center justify-center py-12 text-[13px] text-slate-400">
            正在加载待执行队列...
          </div>
        ) : !detail || detail.items.length === 0 ? (
          lastResult ? (
            <div className="flex flex-1 flex-col items-center justify-center py-10 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/12 text-emerald-700">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <p className="mt-3 text-[14px] font-semibold text-slate-900">
                本次队列已全部执行完成
              </p>
              <p className="mt-1.5 text-[12.5px] text-slate-700">
                云端归档 <strong>{lastResult.offloadedIds.length}</strong> 项 · 彻底删除{' '}
                <strong>{lastResult.deletedIds?.length ?? 0}</strong> 项 · 共释放本地空间{' '}
                <strong className="font-mono">{formatBytes(lastResult.reclaimedBytes)}</strong>
              </p>
              <p className="mt-1.5 max-w-lg text-[12px] leading-relaxed text-slate-500">
                {renderHighlightedGuideText(
                  lastResult.pendingCloudDeleteCipherCount &&
                    lastResult.pendingCloudDeleteCipherCount > 0
                    ? `已同步更新「确定保存文件清单」。其中 ${lastResult.pendingCloudDeleteCipherCount} 项彻底删除的文件此前已上传网盘，建议现在趁锁定态前往「网盘上传批次」生成新批次，同步清理百度网盘上的对应密文。`
                    : '已同步更新「确定保存文件清单」，云端归档项已受保护（下次上传新内容不会误报删除）。解锁后可在「已归档」中随时浏览缩略图或按需取回原件。'
                )}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {lastResult.pendingCloudDeleteCipherCount &&
                lastResult.pendingCloudDeleteCipherCount > 0 ? (
                  <button
                    type="button"
                    onClick={onOpenBatches}
                    className="btn-base btn-primary text-[12px]"
                  >
                    前往网盘上传批次（同步删云端）
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                ) : null}
                {!isLocked && (
                  <button
                    type="button"
                    onClick={onOpenCloudArchived}
                    className="btn-base btn-secondary text-[12px]"
                  >
                    查看已归档
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center py-12 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-900/[0.06] text-slate-400">
                {isLocked ? <Lock className="h-5 w-5" /> : <Layers className="h-6 w-6" />}
              </div>
              <p className="mt-3 text-[13.5px] font-medium text-slate-700">当前待执行队列为空</p>
              <p className="mt-1 max-w-md text-[12px] leading-relaxed text-slate-500">
                {renderHighlightedGuideText(
                  isLocked
                    ? '当前保险库已锁定，无法直接浏览图库。如需归档释放或彻底删除文件，请先在 Cryptomator 中解锁保险库，在「全部媒体」或「重复文件」中加入队列后再锁定执行。'
                    : '在解锁态浏览图库或重复文件时，可将文件加入「云端归档」或「彻底删除」队列；全部核对完毕后再统一锁定 Cryptomator，回到这里一键执行。'
                )}
              </p>
              {!isLocked && (
                <button
                  type="button"
                  onClick={onOpenLibrary}
                  className="btn-base btn-primary mt-4 text-[12px]"
                >
                  前往全部媒体挑选文件
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )
        ) : (
          <div className="space-y-2">
            {detail.items.map((item) => (
              <div
                key={item.mediaId}
                className="flex items-center gap-3 rounded-xl border border-slate-900/6 bg-white/55 p-2.5 transition-colors hover:bg-white/75"
              >
                {/* Thumbnail (visible when unlocked or temporarily Touch ID revealed; clicking only navigates when unlocked) */}
                <div
                  onClick={() => {
                    if (!isLocked && !detail.plainHiddenBecauseLocked) {
                      onOpenMediaItem(item.mediaId);
                    }
                  }}
                  title={
                    detail.plainHiddenBecauseLocked
                      ? '锁定态隐藏缩略图'
                      : isLocked
                        ? '锁定态临时核对模式（仅预览缩略图，不可跳转详情）'
                        : '点击在图库中定位'
                  }
                  className={`flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-slate-900/[0.06] ${
                    !isLocked && !detail.plainHiddenBecauseLocked ? 'cursor-pointer' : ''
                  }`}
                >
                  {!detail.plainHiddenBecauseLocked && item.hasThumbnail ? (
                    <img
                      src={`mv-thumb://${item.mediaId}${isLocked ? `?r=${revealNonce}` : ''}`}
                      alt={item.fileName ?? ''}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  ) : detail.plainHiddenBecauseLocked ? (
                    <Lock className="h-4 w-4 text-slate-400" />
                  ) : item.mediaType === 'video' ? (
                    <Film className="h-5 w-5 text-slate-400" />
                  ) : item.mediaType === 'audio' ? (
                    <Music className="h-5 w-5 text-violet-500" />
                  ) : item.mediaType === 'file' ? (
                    <FileArchive className="h-5 w-5 text-slate-500" />
                  ) : (
                    <ImageIcon className="h-5 w-5 text-slate-400" />
                  )}
                </div>

                {/* Metadata */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-slate-900">
                      {detail.plainHiddenBecauseLocked
                        ? item.cipherRelPath ?? '密文路径待同步'
                        : item.fileName}
                    </span>
                    <span
                      className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${
                        item.action === 'delete'
                          ? 'bg-red-500/12 text-red-700'
                          : 'bg-slate-900/[0.07] text-slate-700'
                      }`}
                    >
                      {item.action === 'delete' ? '彻底删除' : '云端归档'}
                    </span>
                    <span
                      className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${
                        item.eligible
                          ? 'bg-emerald-500/12 text-emerald-700'
                          : 'bg-amber-500/15 text-amber-800'
                      }`}
                    >
                      {item.eligible ? '可执行' : '将跳过'}
                    </span>
                  </div>

                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500">
                    <span>{formatBytes(item.fileSize)}</span>
                    <span>{item.mimeExt.replace('.', '').toUpperCase()}</span>
                    {!detail.plainHiddenBecauseLocked && item.relativePath && (
                      <span className="truncate">{item.relativePath}</span>
                    )}
                    {!detail.plainHiddenBecauseLocked && item.cipherRelPath && (
                      <span className="truncate font-mono text-[10.5px] text-slate-400">
                        {item.cipherRelPath}
                      </span>
                    )}
                  </div>

                  {!item.eligible && item.skipMessage && (
                    <div className="mt-1 text-[11px] text-amber-700">{item.skipMessage}</div>
                  )}
                </div>

                {/* Action switcher & Remove button */}
                <div className="flex shrink-0 items-center gap-1">
                  {item.cipherRelPath && (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(item.cipherRelPath!);
                        setCopiedCipherKey(item.mediaId);
                        setTimeout(() => {
                          setCopiedCipherKey((cur) => (cur === item.mediaId ? null : cur));
                        }, 1600);
                      }}
                      title="复制密文路径"
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                    >
                      {copiedCipherKey === item.mediaId ? (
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
                  )}
                  <button
                    type="button"
                    onClick={() => void handleToggleItemAction(item.mediaId, item.action)}
                    title={
                      item.action === 'offload'
                        ? '切换为「彻底删除」'
                        : '切换为「云端归档（释放本地）」'
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-900/8 bg-white/70 px-2 py-1 text-[10.5px] font-medium text-slate-600 transition-colors hover:bg-white hover:text-slate-900"
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                    {item.action === 'offload' ? '改彻底删除' : '改云端归档'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemoveItem(item.mediaId)}
                    title="移出待执行队列"
                    className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-900/6 hover:text-slate-700"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <ConfirmDialog
        open={showExecuteConfirm}
        tone={detail && detail.deleteQueuedCount > 0 ? 'danger' : 'warning'}
        title={`确认执行待执行队列（共 ${detail?.eligibleCount ?? 0} 项可执行）？`}
        description={`将在锁定静止态下对本地密文目录执行写入操作，预计释放本机空间 ${formatBytes(detail?.reclaimableBytes ?? 0)}，并自动同步更新「确定保存文件清单」。`}
        details={[
          ...(detail && detail.offloadQueuedCount > 0
            ? [
                `云端归档 ${detail.offloadQueuedCount} 项：校验本地密文 SHA-256 与已确认云端快照一致后仅删本地 .c9r，保留云端原件、缩略图与确定保存清单`
              ]
            : []),
          ...(detail && detail.deleteQueuedCount > 0
            ? [
                `彻底删除 ${detail.deleteQueuedCount} 项：永久删除本地 .c9r、清理缩略图并移出确定保存清单（若此前已上传网盘，执行后请前往「网盘上传批次」同步删云端）`
              ]
            : []),
          ...(detail && detail.skippedCount > 0
            ? [`自动跳过 ${detail.skippedCount} 项不符合安全规则的文件（不会被改动）`]
            : []),
          '绝不触碰任何 Cryptomator 目录骨架或密钥元数据文件'
        ]}
        confirmLabel="确认立即执行"
        busy={executing}
        busyLabel="正在校验并执行..."
        onCancel={() => setShowExecuteConfirm(false)}
        onConfirm={handleExecuteQueue}
      />
      <ConfirmDialog
        open={showClearConfirm}
        tone="warning"
        title={`确认清空待执行队列（共 ${detail?.totalQueuedCount ?? 0} 项）？`}
        description="清空后所有尚未执行的归档与删除计划都会被移出队列，不会修改硬盘上的任何文件。"
        confirmLabel="确认清空队列"
        busy={clearing}
        busyLabel="正在清空..."
        onCancel={() => setShowClearConfirm(false)}
        onConfirm={handleClearAll}
      />
    </div>
  );
};
