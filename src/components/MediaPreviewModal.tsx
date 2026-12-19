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
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import type { MediaItem } from '@shared/types';
import { formatBytes, formatDateTime, formatDuration } from '../utils/format';
import { ESC_PRIORITY, hasActiveEscRetainLayer, useEscClose } from '../utils/escManager';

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
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [videoCodecUnsupported, setVideoCodecUnsupported] = useState(false);
  const [photoLoadFailed, setPhotoLoadFailed] = useState(false);
  const [thumbBroken, setThumbBroken] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [navVisible, setNavVisible] = useState(false);
  const navHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveringNavRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  const revealNavTemporarily = () => {
    setNavVisible(true);
    if (navHideTimerRef.current) {
      clearTimeout(navHideTimerRef.current);
    }
    navHideTimerRef.current = setTimeout(() => {
      if (!hoveringNavRef.current) {
        setNavVisible(false);
      }
    }, 1800);
  };

  useEffect(() => {
    return () => {
      if (navHideTimerRef.current) {
        clearTimeout(navHideTimerRef.current);
      }
    };
  }, []);

  const clampZoom = (next: number) => Math.min(5, Math.max(1, Math.round(next * 100) / 100));

  const resetZoom = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setIsDragging(false);
    dragStartRef.current = null;
  };

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const adjustZoom = (delta: number) => {
    const next = clampZoom(zoomRef.current + delta);
    zoomRef.current = next;
    setZoom(next);
    if (next <= 1) {
      setPan({ x: 0, y: 0 });
    }
  };

  useEffect(() => {
    setVideoCodecUnsupported(false);
    setPhotoLoadFailed(false);
    setThumbBroken(false);
    resetZoom();
  }, [item.id]);

  useEscClose(true, onClose, false, ESC_PRIORITY.PREVIEW);

  const navRef = useRef({ hasPrev, hasNext, onPrev, onNext, isPhoto: item.mediaType === 'photo' });
  navRef.current = { hasPrev, hasNext, onPrev, onNext, isPhoto: item.mediaType === 'photo' };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (hasActiveEscRetainLayer()) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (e.key === 'ArrowLeft' && navRef.current.hasPrev) {
        navRef.current.onPrev();
      } else if (e.key === 'ArrowRight' && navRef.current.hasNext) {
        navRef.current.onNext();
      } else if (e.code === 'Space' && !navRef.current.isPhoto && videoRef.current) {
        e.preventDefault();
        if (videoRef.current.paused) {
          void videoRef.current.play().catch(() => {});
        } else {
          videoRef.current.pause();
        }
      } else if (navRef.current.isPhoto && (e.key === '+' || e.key === '=')) {
        e.preventDefault();
        adjustZoom(0.25);
      } else if (navRef.current.isPhoto && e.key === '-') {
        e.preventDefault();
        adjustZoom(-0.25);
      } else if (navRef.current.isPhoto && e.key === '0') {
        e.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const mediaSrc = `mv-media://${item.id}`;

  // Ensure video src & playback survive React StrictMode double-invoke while still
  // releasing stream handles cleanly on item change or modal unmount.
  useEffect(() => {
    const v = videoRef.current;
    if (v && item.mediaType === 'video') {
      if (v.getAttribute('src') !== mediaSrc) {
        v.setAttribute('src', mediaSrc);
        v.load();
      }
      void v.play().catch(() => {});
    }
    return () => {
      if (v) {
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
    };
  }, [item.id, item.mediaType, mediaSrc]);

  const isDeleted = item.lifecycleState === 'deleted';
  const isMissing = item.lifecycleState === 'missing';
  const isCloudArchived = item.lifecycleState === 'active' && item.storageTier === 'cloud_archived';
  const isUnavailable = isMissing || isDeleted || isCloudArchived || photoLoadFailed;

  const photoWheelActive = !isUnavailable && item.mediaType === 'photo';
  const photoWheelActiveRef = useRef(photoWheelActive);
  photoWheelActiveRef.current = photoWheelActive;

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (e: WheelEvent) => {
      if (!photoWheelActiveRef.current) return;
      e.preventDefault();
      const factor = e.ctrlKey ? -e.deltaY * 0.012 : -e.deltaY * 0.0025;
      const next = clampZoom(zoomRef.current + factor);
      zoomRef.current = next;
      setZoom(next);
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      }
    };
    stage.addEventListener('wheel', handleWheel, { passive: false });
    return () => stage.removeEventListener('wheel', handleWheel);
  }, []);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={item.fileName}
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/92 text-white backdrop-blur-xl"
    >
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
          {!isUnavailable && item.mediaType === 'photo' && (
            <div className="inline-flex h-8 items-center gap-0.5 rounded-xl border border-white/15 bg-white/10 px-1">
              <button
                type="button"
                disabled={zoom <= 1}
                onClick={() => adjustZoom(-0.25)}
                title="缩小 (-)"
                className="rounded-lg p-1 text-white/85 transition-colors hover:bg-white/15 disabled:opacity-35"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={resetZoom}
                title="重置缩放 (0)"
                className="min-w-[44px] rounded-lg px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-white/90 transition-colors hover:bg-white/15"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                disabled={zoom >= 5}
                onClick={() => adjustZoom(0.25)}
                title="放大 (+)"
                className="rounded-lg p-1 text-white/85 transition-colors hover:bg-white/15 disabled:opacity-35"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              {zoom > 1 && (
                <button
                  type="button"
                  onClick={resetZoom}
                  title="还原适配窗口"
                  className="rounded-lg p-1 text-white/85 transition-colors hover:bg-white/15"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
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
        ref={stageRef}
        className={`relative flex flex-1 items-center justify-center overflow-hidden ${
          !isUnavailable && item.mediaType === 'video' && !videoCodecUnsupported ? 'p-0' : 'p-8'
        }`}
        onMouseMove={revealNavTemporarily}
        onMouseLeave={() => {
          hoveringNavRef.current = false;
          setNavVisible(false);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && zoom <= 1) onClose();
        }}
        onPointerMove={(e) => {
          if (!isDragging || !dragStartRef.current) return;
          setPan({
            x: dragStartRef.current.panX + (e.clientX - dragStartRef.current.x),
            y: dragStartRef.current.panY + (e.clientY - dragStartRef.current.y)
          });
        }}
        onPointerUp={() => {
          if (isDragging) {
            setIsDragging(false);
            dragStartRef.current = null;
          }
        }}
        onPointerCancel={() => {
          if (isDragging) {
            setIsDragging(false);
            dragStartRef.current = null;
          }
        }}
      >
        {hasPrev && (
          <button
            type="button"
            onClick={onPrev}
            onMouseEnter={() => {
              hoveringNavRef.current = true;
              setNavVisible(true);
            }}
            onMouseLeave={() => {
              hoveringNavRef.current = false;
              revealNavTemporarily();
            }}
            title="上一项 (←)"
            className={`absolute left-4 z-10 rounded-full border border-white/15 bg-black/30 p-3 text-white/90 backdrop-blur-md transition-all duration-200 hover:bg-black/60 hover:text-white ${
              navVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
            }`}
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
                className="keep-light-cta inline-flex h-9 items-center gap-1.5 rounded-xl bg-white px-4 text-[12.5px] font-medium text-slate-900 transition-colors hover:bg-white/90"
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
            draggable={false}
            onError={() => setPhotoLoadFailed(true)}
            onDoubleClick={() => {
              if (zoom > 1) {
                resetZoom();
              } else {
                setZoom(2);
              }
            }}
            onPointerDown={(e) => {
              if (zoom <= 1) return;
              e.preventDefault();
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              setIsDragging(true);
              dragStartRef.current = {
                x: e.clientX,
                y: e.clientY,
                panX: pan.x,
                panY: pan.y
              };
            }}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transition: isDragging ? 'none' : 'transform 120ms ease-out'
            }}
            className={`max-h-full max-w-full select-none rounded-xl object-contain shadow-2xl ${
              zoom > 1 ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
            }`}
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
            preload="metadata"
            onMouseUp={(e) => e.currentTarget.blur()}
            onSeeked={(e) => e.currentTarget.blur()}
            onError={() => setVideoCodecUnsupported(true)}
            className="h-full w-full bg-black object-contain"
          />
        )}

        {hasNext && (
          <button
            type="button"
            onClick={onNext}
            onMouseEnter={() => {
              hoveringNavRef.current = true;
              setNavVisible(true);
            }}
            onMouseLeave={() => {
              hoveringNavRef.current = false;
              revealNavTemporarily();
            }}
            title="下一项 (→)"
            className={`absolute right-4 z-10 rounded-full border border-white/15 bg-black/30 p-3 text-white/90 backdrop-blur-md transition-all duration-200 hover:bg-black/60 hover:text-white ${
              navVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
            }`}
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
