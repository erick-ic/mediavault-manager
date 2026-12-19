import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  FolderSearch,
  Lock,
  RefreshCw,
  Trash2,
  X
} from 'lucide-react';
import type { DuplicateGroup, MediaItem, VaultWithStatus } from '@shared/types';
import { formatBytes, formatDateTime } from '../utils/format';
import { ConfirmDialog } from './ConfirmDialog';

interface DuplicatesViewProps {
  vault: VaultWithStatus;
  groups: DuplicateGroup[];
  loading: boolean;
  onRefreshStatus: () => Promise<VaultWithStatus | null>;
  onRefreshDuplicates: () => void | Promise<unknown>;
  onRevealInFinder: (item: MediaItem) => void;
  onQueueDelete: (mediaIds: string[]) => Promise<number>;
  onOpenOffloadQueue: () => void;
}

export const DuplicatesView: React.FC<DuplicatesViewProps> = ({
  vault,
  groups,
  loading,
  onRefreshStatus,
  onRefreshDuplicates,
  onRevealInFinder,
  onQueueDelete,
  onOpenOffloadQueue
}) => {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteBanner, setDeleteBanner] = useState<{
    type: 'success' | 'warn';
    text: string;
    showQueueLink?: boolean;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [checkingLock, setCheckingLock] = useState(false);
  const [lockFeedback, setLockFeedback] = useState<string | null>(null);

  const handleRefreshDuplicates = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        Promise.resolve(onRefreshDuplicates()),
        new Promise((r) => setTimeout(r, 600))
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleCheckLock = async () => {
    setCheckingLock(true);
    setLockFeedback(null);
    try {
      const [updated] = await Promise.all([
        onRefreshStatus(),
        new Promise((r) => setTimeout(r, 600))
      ]);
      const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (!updated || updated.lockState !== 'unlocked') {
        setLockFeedback(
          `${nowTime} 检测结果：仍未检测到 ${vault.mountPointPath} 挂载，请确认已在 Cryptomator 中解锁。`
        );
      }
    } finally {
      setCheckingLock(false);
    }
  };

  const totalReclaimable = useMemo(
    () => groups.reduce((acc, g) => acc + g.reclaimableBytes, 0),
    [groups]
  );

  const selectedItems = useMemo(() => {
    const out: MediaItem[] = [];
    for (const g of groups) {
      for (const it of g.items) {
        if (selectedIds.has(it.id)) out.push(it);
      }
    }
    return out;
  }, [groups, selectedIds]);

  const invalidGroups = useMemo(() => {
    return groups.filter((g) => g.items.every((it) => selectedIds.has(it.id)));
  }, [groups, selectedIds]);

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExecuteQueueDelete = async () => {
    const targetIds = selectedItems.map((i) => i.id);
    if (targetIds.length === 0 || invalidGroups.length > 0) return;
    setDeleting(true);
    setDeleteBanner(null);
    try {
      const queuedCount = await onQueueDelete(targetIds);
      setShowConfirmModal(false);
      setSelectedIds(new Set());
      setDeleteBanner({
        type: 'success',
        text: `已将 ${queuedCount} 份重复副本加入「待执行队列（彻底删除）」（解锁态只读，未改动加密卷）。请锁定 Cryptomator 后前往队列一键执行删除。`,
        showQueueLink: true
      });
    } catch (err) {
      setShowConfirmModal(false);
      setDeleteBanner({
        type: 'warn',
        text: err instanceof Error ? err.message : '加入待执行队列失败，请重试'
      });
    } finally {
      setDeleting(false);
    }
  };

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
            onClick={() => void handleCheckLock()}
            className="btn-base btn-primary mt-5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checkingLock ? 'animate-spin' : ''}`} />
            {checkingLock ? '正在检测挂载状态...' : '我已解锁，刷新状态'}
          </button>
          {lockFeedback && (
            <p className="mt-3 rounded-xl bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800">
              {lockFeedback}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="glass-toolbar flex flex-wrap items-center justify-between gap-3 px-5 py-3">
        <div>
          <h2 className="text-[14px] font-semibold text-slate-900">完全重复文件（按内容 SHA-256 精确匹配）</h2>
          <p className="mt-0.5 text-[12px] text-slate-500">
            共 {groups.length} 组重复 · 最多可释放 {formatBytes(totalReclaimable)} · 严禁自动删除，须由你手动勾选并二次确认
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={refreshing || loading}
            onClick={() => void handleRefreshDuplicates()}
            className="btn-base btn-secondary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing || loading ? 'animate-spin' : ''}`} />
            {refreshing || loading ? '正在统计...' : '重新统计'}
          </button>
          <button
            type="button"
            disabled={selectedItems.length === 0 || invalidGroups.length > 0}
            onClick={() => setShowConfirmModal(true)}
            className="btn-base btn-danger"
          >
            <Trash2 className="h-3.5 w-3.5" />
            加入永久删除队列 ({selectedItems.length})
          </button>
        </div>
      </div>

      {invalidGroups.length > 0 && (
        <div className="flex items-center gap-2 border-b border-red-200 bg-red-50 px-5 py-2 text-xs text-red-700">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          安全保护：有 {invalidGroups.length} 组重复文件的所有副本都被勾选了，请每组至少取消勾选 1 份以保留原件。
        </div>
      )}

      {deleteBanner && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5 text-xs ${
            deleteBanner.type === 'success'
              ? 'border-emerald-200/80 bg-emerald-50/90 text-emerald-800'
              : 'border-amber-200/80 bg-amber-50/90 text-amber-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {deleteBanner.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            )}
            <span>{deleteBanner.text}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {deleteBanner.showQueueLink && (
              <button
                type="button"
                onClick={onOpenOffloadQueue}
                className="btn-base btn-secondary px-2.5 py-1 text-[11px]"
              >
                前往待执行队列
              </button>
            )}
            <button
              type="button"
              onClick={() => setDeleteBanner(null)}
              className="rounded-md p-1 opacity-70 hover:opacity-100"
              title="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-5">
        {loading ? (
          <div className="flex h-full items-center justify-center text-xs text-slate-400">
            正在分析完全重复文件...
          </div>
        ) : groups.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <CheckCircle2 className="h-10 w-10 text-emerald-500" />
            <p className="mt-3 text-sm font-medium text-slate-800">没有发现完全重复的媒体文件</p>
            <p className="mt-1 text-xs text-slate-400">
              所有已索引图片和视频的内容 SHA-256 哈希均唯一。
            </p>
          </div>
        ) : (
          <div className="mx-auto max-w-6xl space-y-4">
            {groups.map((group) => {
              const allChecked = group.items.every((it) => selectedIds.has(it.id));
              return (
                <div
                  key={group.contentSha256}
                  className={`glass-panel overflow-hidden rounded-2xl ${
                    allChecked ? 'ring-2 ring-red-400/70' : ''
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-slate-100 bg-slate-50/70 px-4 py-2.5">
                    <div className="flex shrink-0 items-center gap-2 text-xs">
                      <Copy className="h-3.5 w-3.5 text-slate-400" />
                      <span className="font-medium text-slate-800">{group.items.length} 份完全相同副本</span>
                      <span className="text-slate-400">·</span>
                      <span className="text-slate-600">单文件 {formatBytes(group.fileSize)}</span>
                      <span className="text-slate-400">·</span>
                      <span className="text-amber-600">可省 {formatBytes(group.reclaimableBytes)}</span>
                    </div>
                    <span className="select-all break-all font-mono text-[10px] text-slate-400">
                      SHA-256: {group.contentSha256}
                    </span>
                  </div>

                  <div className="divide-y divide-slate-100">
                    {group.items.map((item) => {
                      const checked = selectedIds.has(item.id);
                      return (
                        <div
                          key={item.id}
                          className={`list-row-interactive flex items-center gap-3.5 px-4 py-3 ${
                            checked ? 'bg-red-50/50' : ''
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleItem(item.id)}
                            className="h-4 w-4 cursor-pointer rounded border-slate-300 text-red-600 focus:ring-red-500"
                          />
                          <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-slate-100">
                            {item.hasThumbnail && (
                              <img
                                src={`mv-thumb://${item.id}`}
                                alt={item.fileName}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover"
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-xs font-medium text-slate-900">
                                {item.fileName}
                              </span>
                              {!checked && (
                                <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                                  保留
                                </span>
                              )}
                              {checked && (
                                <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
                                  待永久删除
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                              {item.relativePath}
                            </div>
                            <div className="mt-0.5 text-[10px] text-slate-400">
                              修改时间：{formatDateTime(item.modifiedAt)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => onRevealInFinder(item)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                          >
                            <FolderSearch className="h-3.5 w-3.5" />
                            定位
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Mandatory Second Confirmation Modal (Unified Global Style) */}
      <ConfirmDialog
        open={showConfirmModal}
        tone="danger"
        title={`将 ${selectedItems.length} 个重复副本加入「待彻底删除」队列？`}
        description="解锁态严格只读，不改动挂载盘文件；加入队列后每组重复文件仍保留至少 1 份原件。锁定 Cryptomator 后，在「待执行队列」一键即可安全删除对应密文副本。"
        confirmLabel="加入待彻底删除队列"
        busy={deleting}
        busyLabel="正在加入队列..."
        onCancel={() => setShowConfirmModal(false)}
        onConfirm={handleExecuteQueueDelete}
      >
        <div className="max-h-48 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/70 p-3">
          <ul className="space-y-1.5 font-mono text-[11px] text-slate-700">
            {selectedItems.map((it) => (
              <li key={it.id} className="truncate">
                • {it.relativePath} ({formatBytes(it.fileSize)})
              </li>
            ))}
          </ul>
        </div>
      </ConfirmDialog>
    </div>
  );
};
