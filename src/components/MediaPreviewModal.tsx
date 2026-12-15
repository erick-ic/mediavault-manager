import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudDownload,
  ExternalLink,
  FileArchive,
  FileText,
  FolderSearch,
  Play,
  X
} from 'lucide-react';
import type { MediaItem } from '@shared/types';
import { formatBytes, formatDateTime, formatDuration } from '../utils/format';
import { useEscClose } from '../utils/escManager';

interface MediaPreviewModalProps {
  item: MediaItem;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onReveal: (item: MediaItem) => void;
  onOpenDownloadGuide?: (item: MediaItem) => void;
}

export const MediaPreviewModal: React.FC<MediaPreviewModalProps> = ({
  item,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  onClose,
  onReveal,
  onOpenDownloadGuide
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoCodecUnsupported, setVideoCodecUnsupported] = useState(false);
  const [photoLoadFailed, setPhotoLoadFailed] = useState(false);
  const [thumbBroken, setThumbBroken] = useState(false);

  useEffect(() => {
    setVideoCodecUnsupported(false);
    setPhotoLoadFailed(false);
    setThumbBroken(false);
  }, [item.id]);

  useEscClose(true, onClose);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && hasPrev) onPrev();
      else if (e.key === 'ArrowRight' && hasNext) onNext();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      // Immediately release video stream handle so Cryptomator can lock cleanly
      const v = videoRef.current;
      if (v) {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
    };
  }, [hasPrev, hasNext, onPrev, onNext]);

  const mediaSrc = `mv-media://${item.id}`;
  const isDeleted = item.lifecycleState === 'deleted';
  const isMissing = item.lifecycleState === 'missing';
  const isCloudArchived = item.lifecycleState === 'active' && item.storageTier === 'cloud_archived';
  const isUnavailable = isMissing || isDeleted || isCloudArchived || photoLoadFailed;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-slate-950/92 text-white backdrop-blur-xl">
      {/* Top Bar: pl-24 clears macOS traffic lights cleanly */}
      <div className="titlebar-drag flex min-h-14 items-center justify-between gap-4 border-b border-white/10 bg-black/30 pl-24 pr-5 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-[14px] font-semibold text-white">{item.fileName}</div>
          <div className="mt-0.5 truncate text-[11px] text-white/60">
            {item.relativePath} · {formatBytes(item.fileSize)}
            {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
            {item.mediaType === 'video' && item.durationSec !== null
              ? ` · ${formatDuration(item.durationSec)}`
              : ''}
            {' · '}
            {formatDateTime(item.modifiedAt)}
          </div>
        </div>

        <div className="titlebar-no-drag flex shrink-0 items-center gap-2">
          {!isUnavailable && (item.mediaType === 'video' || item.mediaType === 'file') && (
            <button
              type="button"
              onClick={() => void window.mediaVault.openMediaWithSystemPlayer(item.vaultId, item.id)}
              className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3 text-[12px] font-medium text-white transition-colors hover:bg-white/20"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {item.mediaType === 'video' ? '系统播放器打开' : '系统默认应用打开'}
            </button>
          )}
          {!isUnavailable && (
            <button
              type="button"
              onClick={() => onReveal(item)}
              className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-3 text-[12px] font-medium text-white transition-colors hover:bg-white/20"
            >
              <FolderSearch className="h-3.5 w-3.5" />
              在 Finder 中显示
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="关闭预览 (Esc)"
            className="inline-flex h-8 items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-2.5 text-[12px] font-medium text-white transition-colors hover:bg-white/20"
          >
            <X className="h-3.5 w-3.5" />
            关闭
          </button>
        </div>
      </div>

      {/* Main Preview Stage */}
      <div
        className="relative flex flex-1 items-center justify-center overflow-hidden p-8"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {hasPrev && (
          <button
            type="button"
            onClick={onPrev}
            title="上一项 (←)"
            className="absolute left-5 z-10 rounded-full border border-white/15 bg-black/55 p-2.5 text-white/85 backdrop-blur-md transition-colors hover:bg-black/80 hover:text-white"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
        )}

        {isUnavailable ? (
          <div className="flex max-w-md flex-col items-center rounded-2xl border border-white/15 bg-white/8 p-7 text-center backdrop-blur-md">
            {item.hasThumbnail && !thumbBroken && (
              <img
                src={`mv-thumb://${item.id}`}
                alt={item.fileName}
                onError={() => setThumbBroken(true)}
                className="mb-4 max-h-56 rounded-xl object-contain opacity-85"
              />
            )}
            <div
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium ${
                isCloudArchived
                  ? 'bg-white/15 text-white/90'
                  : 'bg-amber-500/20 text-amber-300'
              }`}
            >
              {isCloudArchived ? (
                <Cloud className="h-3.5 w-3.5" />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5" />
              )}
              {isCloudArchived
                ? '云端已归档 · 本地空间已释放'
                : isDeleted
                  ? '该历史记录对应的文件已彻底删除'
                  : photoLoadFailed && !isMissing
                    ? '挂载盘中未找到原文件'
                    : '本地原文件已删除或缺失'}
            </div>
            <p className="mt-2.5 text-[12px] leading-relaxed text-white/70">
              {isCloudArchived
                ? '原件已安全保留在百度网盘及「确定保存文件清单」中，当前本地仅保留加密缩略图与索引。需要查看原件时可随时生成云盘下载清单并一键归位。'
                : isDeleted
                  ? '此项仅作为历史上传批次的审计记录保留，本地原文件与缩略图均已清理。'
                  : photoLoadFailed && !isMissing
                    ? '文件可能已在挂载盘中被手动删除、移动或重命名，请点击「刷新图库索引」以同步最新状态。'
                    : '当前仅保留加密缩略图与历史索引记录，无法直接播放原文件。请关闭预览并在右侧栏复制百度网盘密文路径进行恢复。'}
            </p>
            {(isCloudArchived || isMissing) && onOpenDownloadGuide && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenDownloadGuide(item);
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/12 px-3.5 py-2 text-[12px] font-medium text-white transition-colors hover:bg-white/20"
              >
                <CloudDownload className="h-3.5 w-3.5" />
                生成云盘按需下载清单
              </button>
            )}
          </div>
        ) : item.mediaType === 'file' ? (
          <div className="flex max-w-md flex-col items-center rounded-2xl border border-white/15 bg-white/8 p-8 text-center backdrop-blur-md">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-white/12 text-white">
              {['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz'].includes(
                item.mimeExt.toLowerCase()
              ) ? (
                <FileArchive className="h-8 w-8" />
              ) : (
                <FileText className="h-8 w-8" />
              )}
            </div>
            <div className="mt-4 break-all text-[15px] font-semibold text-white">
              {item.fileName}
            </div>
            <div className="mt-1.5 text-[12px] text-white/65">
              {item.mimeExt.replace('.', '').toUpperCase()} · {formatBytes(item.fileSize)}
            </div>
            <p className="mt-2.5 text-[12px] leading-relaxed text-white/65">
              文档与压缩包不支持内置渲染预览，可调用 macOS 系统默认应用直接打开，或在 Finder 中定位原文件。
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => void window.mediaVault.openMediaWithSystemPlayer(item.vaultId, item.id)}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-white px-4 text-[12.5px] font-medium text-slate-900 transition-colors hover:bg-white/90"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                用系统默认应用打开
              </button>
              <button
                type="button"
                onClick={() => onReveal(item)}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/15 bg-white/10 px-4 text-[12.5px] font-medium text-white transition-colors hover:bg-white/20"
              >
                <FolderSearch className="h-3.5 w-3.5" />
                在 Finder 中显示
              </button>
            </div>
          </div>
        ) : item.mediaType === 'photo' ? (
          <img
            src={mediaSrc}
            alt={item.fileName}
            onError={() => setPhotoLoadFailed(true)}
            className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
          />
        ) : videoCodecUnsupported ? (
          <div className="flex max-w-md flex-col items-center rounded-2xl border border-white/15 bg-white/8 p-7 text-center backdrop-blur-md">
            {item.hasThumbnail && !thumbBroken && (
              <img
                src={`mv-thumb://${item.id}`}
                alt={item.fileName}
                onError={() => setThumbBroken(true)}
                className="mb-4 max-h-64 rounded-xl object-contain shadow-lg"
              />
            )}
            <p className="text-[13px] font-medium text-white">
              内置播放器暂不支持此视频编码（如 H.265 / HEVC）
            </p>
            <p className="mt-1 text-[12px] text-white/65">
              可一键调用 macOS 系统播放器（QuickTime）硬件解码流畅播放。
            </p>
            <button
              type="button"
              onClick={() => void window.mediaVault.openMediaWithSystemPlayer(item.vaultId, item.id)}
              className="btn-base btn-primary mt-4"
            >
              <Play className="h-3.5 w-3.5" />
              用系统播放器打开
            </button>
          </div>
        ) : (
          <video
            ref={videoRef}
            key={item.id}
            src={mediaSrc}
            poster={item.hasThumbnail ? `mv-thumb://${item.id}` : undefined}
            controls
            autoPlay
            playsInline
            onError={() => setVideoCodecUnsupported(true)}
            className="max-h-full max-w-full rounded-xl bg-black shadow-2xl"
          />
        )}

        {hasNext && (
          <button
            type="button"
            onClick={onNext}
            title="下一项 (→)"
            className="absolute right-5 z-10 rounded-full border border-white/15 bg-black/55 p-2.5 text-white/85 backdrop-blur-md transition-colors hover:bg-black/80 hover:text-white"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Subtle Keyboard Shortcut Footer */}
      <div className="flex items-center justify-center gap-4 pb-3 text-[11px] text-white/40">
        <span>← / → 切换上一项或下一项</span>
        <span>·</span>
        <span>按 Esc 或点击空白区域关闭预览</span>
      </div>
    </div>
  );
};
