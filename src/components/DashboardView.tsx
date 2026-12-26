import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  CloudDownload,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Film,
  FolderOpen,
  GitCompareArrows,
  HardDrive,
  Image as ImageIcon,
  Images,
  KeyRound,
  Layers,
  Lock,
  Music,
  Pause,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles
} from 'lucide-react';
import type { MediaItem, VaultStats, VaultWithStatus } from '@shared/types';
import { formatBytes, formatDateTime, formatDuration } from '../utils/format';
import { renderHighlightedGuideText } from '../utils/highlightUiRefs';

interface DashboardViewProps {
  vault: VaultWithStatus;
  stats: VaultStats;
  recentItems: MediaItem[];
  isScanning: boolean;
  syncSpinning: boolean;
  showPauseBtn: boolean;
  onStartScan: () => void;
  onPauseScan: () => void;
  onOpenLibrary: () => void;
  onOpenMediaItem: (mediaId: string) => void;
  onOpenDuplicates: () => void;
  onOpenBatches: () => void;
  onOpenCloudArchived: () => void;
  onOpenOffloadQueue: () => void;
  onRevealCipher: () => void;
}

const WORKFLOW_GUIDES = {
  backup: {
    title: '日常加密 → 刷新图库 → 生成批次 → 上传确认',
    steps: [
      {
        title: '1. 解锁并放入媒体',
        desc: '在 Cryptomator 中解锁保险库，将新图片/视频整理到挂载目录中。'
      },
      {
        title: '2. 刷新图库索引（→ 待备份）',
        desc: '点击「刷新图库索引」，更新本应用图库与缩略图；新入库文件自动标记为「待备份」。'
      },
      {
        title: '3. 锁定并生成批次（→ 待上传）',
        desc: '先在 Cryptomator 中锁定保险库，到「网盘上传批次」点击「扫描密文并生成上传批次」，关联媒体转为「待上传百度网盘」。'
      },
      {
        title: '4. 上传网盘并确认（→ 已上传）',
        desc: '将本次变动密文手动上传至百度网盘，传完后点击「我已上传百度网盘，确认并联动索引」，关联媒体自动转为「已上传百度网盘」。'
      }
    ]
  },
  archiveDelete: {
    title: '解锁态只读入队 → 核对缩略图 → 锁定态一键执行归档或彻底删除',
    steps: [
      {
        title: '1. 解锁态只读挑文件入队',
        desc: '在「全部媒体」或「重复文件」中（推荐只读解锁），将已确认上传的文件点「加入归档队列」，或将不再需要的文件加入「待彻底删除」队列，全程零写入加密卷。'
      },
      {
        title: '2. 「待执行队列」核对缩略图',
        desc: '打开左侧「密文与恢复 → 待执行队列」，逐项核对缩略图、原文件名、任务标签（云端归档 / 彻底删除）与预计释放空间，可随时移出调整。'
      },
      {
        title: '3. 锁定后一键安全执行',
        desc: '在 Cryptomator 中锁定保险库进入静止态，在「待执行队列」点「确认执行队列」：系统校验 SHA-256 后安全删除对应本地 .c9r，并自动更新「确定保存文件清单」。'
      },
      {
        title: '4. 归档随时取回 / 删除同步云端',
        desc: '已归档文件保留在「已归档」与确定保存清单中，后续上传不会误报删除，随时可下回原位恢复；彻底删除项已移出清单，可在「网盘上传批次」生成新批次同步清理网盘。'
      }
    ]
  },
  dailyVerify: {
    title: '上传后 5 秒对账 → 骨架冷备 → 每月 1 分钟云端抽检',
    steps: [
      {
        title: '1. 每次上传后：5 秒属性对账',
        desc: '在「网盘上传批次」对照「属性对账卡」核对百度网盘根目录文件总数与总大小；若出现红色关键元数据提醒，确保上传时选了「覆盖原文件」。'
      },
      {
        title: '2. 目录变动后：导出骨架急救包',
        desc: '进入「恢复与校验中心 → 密文完整性核对」点「导出骨架急救包」，将仅几 MB 的 .mvskeleton 存一份到 U 盘或第二网盘，彻底兜底防全盘失联。'
      },
      {
        title: '3. 每隔 1~2 个月：1 分钟云端抽检',
        desc: '打开「恢复与校验中心 → 网盘云端抽检」，复制 3~6 个文件名粘贴到百度网盘顶部搜索框下载到临时目录，点「选择下载文件立即校验」即可，验完删掉临时目录。'
      },
      {
        title: '4. 定期体检：防冲突与静默损坏',
        desc: '在「密文完整性核对」点「体检本地密文结构」排查 (1) 冲突副本与截断文件；解锁后可点「媒体可读性抽查」做全内容 SHA-256 分块真校验。'
      }
    ]
  },
  quickRestore: {
    title: '本地误删或已归档文件 → 本机原位快速恢复',
    steps: [
      {
        title: '1. 勾选文件生成下载清单',
        desc: '在左侧「缺失文件」或「已归档」勾选需取回项，点「云盘下载清单」逐条或一键复制密文路径去百度网盘下载。'
      },
      {
        title: '2. 锁定 Cryptomator',
        desc: '下载完成后，先在 Cryptomator 中锁定当前保险库进入静止态。'
      },
      {
        title: '3. 一键自动归位密文',
        desc: '进入「恢复与校验中心 → 本机快速恢复」选择刚下载的 .c9r 文件或文件夹，应用自动校验 SHA-256 并精准放回原目录，同时自动恢复为本地活跃状态。'
      },
      {
        title: '4. 重新解锁即可浏览',
        desc: '解锁 Cryptomator 后原文件即恢复可读，必要时点击「刷新图库索引」同步最新状态。'
      }
    ]
  },
  download: {
    title: '本地定位资源 → 百度网盘按需下载单个文件',
    steps: [
      {
        title: '1. 媒体库选中目标文件',
        desc: '在左侧「全部媒体 / 图片 / 视频」中通过搜索、标签或预览找到需要从云端取回的文件。'
      },
      {
        title: '2. 查看对应密文路径',
        desc: '在右侧属性栏查看已自动匹配的 d/xx/xxxx/*.c9r 路径（未关联时点击「匹配本地密文」即可）。'
      },
      {
        title: '3. 生成按需下载清单',
        desc: '点击「生成百度网盘按需下载清单」，清单包含该密文文件及几 KB 必备元数据文件。'
      },
      {
        title: '4. 独立文件夹解锁取出',
        desc: '从百度网盘按清单下载后放入新文件夹并用 Cryptomator 解锁，即可取出单文件，无需下全库。'
      }
    ]
  },
  restore: {
    title: '全库恢复校验 / 换新 Mac 迁移',
    steps: [
      {
        title: '1. 下载至独立暂存目录',
        desc: '从百度网盘下载加密仓库到新的独立目录，切勿直接覆盖正在使用的正式保险库。'
      },
      {
        title: '2. SHA-256 完整性校验',
        desc: '在「恢复与校验中心 → 密文完整性核对」切换至「外部恢复 / 冷备目录」，选择历史基准快照逐文件核对是否有缺失或损坏。'
      },
      {
        title: '3. 解锁后媒体抽查',
        desc: '用 Cryptomator 解锁保险库后，在「媒体抽查与索引」点击「开始抽查」自动检测图片/视频能否正常解码。'
      },
      {
        title: '4. 换机导出加密备份',
        desc: '在「恢复与校验中心 → 换机迁移」设置迁移口令导出 .mvbackup，在新 Mac 导入即可还原全部标签与批次。'
      }
    ]
  }
} as const;

export const DashboardView: React.FC<DashboardViewProps> = ({
  vault,
  stats,
  recentItems,
  isScanning,
  syncSpinning,
  showPauseBtn,
  onStartScan,
  onPauseScan,
  onOpenLibrary,
  onOpenMediaItem,
  onOpenDuplicates,
  onOpenBatches,
  onOpenCloudArchived,
  onOpenOffloadQueue,
  onRevealCipher
}) => {
  const isUnlocked = vault.lockState === 'unlocked';
  const [exportingManifest, setExportingManifest] = useState(false);
  const [manifestFeedback, setManifestFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
    filePath?: string;
  } | null>(null);
  const [guideTab, setGuideTab] = useState<
    'backup' | 'archiveDelete' | 'dailyVerify' | 'download' | 'quickRestore' | 'restore'
  >('backup');
  const [showGuides, setShowGuides] = useState(false);
  const [recentPreviewVisible, setRecentPreviewVisible] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('mediavault.dashboard.recentPreviewVisible');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });

  const toggleRecentPreview = () => {
    const next = !recentPreviewVisible;
    setRecentPreviewVisible(next);
    try {
      window.localStorage.setItem('mediavault.dashboard.recentPreviewVisible', String(next));
    } catch {
      // Ignore storage quota errors
    }
  };

  const totalActive = stats.totalCount;
  const backupPercent =
    totalActive > 0 ? Math.min(100, Math.round((stats.backedUpCount / totalActive) * 100)) : 0;
  const photoPercent =
    totalActive > 0 ? Math.min(100, Math.round((stats.photoCount / totalActive) * 100)) : 0;
  const videoPercent =
    totalActive > 0
      ? Math.min(100 - photoPercent, Math.round((stats.videoCount / totalActive) * 100))
      : 0;
  const audioPercent =
    totalActive > 0
      ? Math.min(
          100 - photoPercent - videoPercent,
          Math.round((stats.audioCount / totalActive) * 100)
        )
      : 0;
  const filePercent =
    totalActive > 0 && stats.fileCount > 0
      ? Math.max(0, 100 - photoPercent - videoPercent - audioPercent)
      : 0;
  const inBatchPercent =
    totalActive > 0 ? Math.min(100, Math.round((stats.inBatchCount / totalActive) * 100)) : 0;

  // Radial gauge geometry
  const radius = 50;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - backupPercent / 100);

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      {/* ==================== 1. ADAPTIVE LIQUID GLASS TECH HERO BANNER ==================== */}
      <section className="vault-hero-banner rounded-3xl p-6 sm:p-7">
        <div className="relative z-10 flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
          {/* Left: Identity & Primary Actions (lock state is shown globally in top header) */}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full border border-slate-900/8 bg-white/65 px-2.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                <KeyRound className="h-3 w-3 text-slate-500" />
                SQLCipher AES-256
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-slate-900/8 bg-white/65 px-2.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                <ShieldCheck className="h-3 w-3 text-slate-500" />
                AES-256-GCM 缩略图
              </span>
              {isUnlocked && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${
                    vault.isReadOnlyMount
                      ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-700'
                      : 'border-sky-500/20 bg-sky-500/10 text-sky-700'
                  }`}
                >
                  {vault.isReadOnlyMount ? '只读挂载 · 安全浏览' : '可写挂载 · 完事建议锁定'}
                </span>
              )}
            </div>

            <h1 className="mt-3 text-[28px] font-bold tracking-tight text-slate-900">
              「{vault.name}」保险库
            </h1>

            <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-slate-500">
              <span>上次图库刷新：{formatDateTime(vault.lastPlainScanAt)}</span>
              <span className="text-slate-300">•</span>
              <span>上次云端确认：{formatDateTime(stats.lastConfirmedUploadAt)}</span>
            </p>

            {/* Primary Hero CTAs */}
            <div className="mt-5 flex flex-wrap items-center gap-2.5">
              {isUnlocked ? (
                <button
                  type="button"
                  onClick={onOpenLibrary}
                  className="btn-base btn-primary h-9 px-4 text-[12.5px]"
                >
                  <Images className="h-4 w-4" />
                  进入媒体图库
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onOpenBatches}
                  className="btn-base btn-primary h-9 px-4 text-[12.5px]"
                >
                  <GitCompareArrows className="h-4 w-4" />
                  管理网盘上传批次
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}

              <button
                type="button"
                onClick={onRevealCipher}
                className="btn-base btn-secondary h-9 px-3.5"
              >
                <FolderOpen className="h-3.5 w-3.5 text-slate-500" />
                打开本地密文目录
              </button>

              {isUnlocked && (
                isScanning && showPauseBtn ? (
                  <button
                    type="button"
                    onClick={onPauseScan}
                    className="btn-base btn-secondary h-9 px-3.5 text-amber-700"
                  >
                    <Pause className="h-3.5 w-3.5 text-amber-600" />
                    暂停（可续扫）
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isScanning || syncSpinning}
                    onClick={onStartScan}
                    title="解锁态 · 刷新本地图库列表、缩略图与重复文件统计"
                    className="btn-base btn-secondary h-9 px-3.5"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 text-slate-500 ${
                        isScanning || syncSpinning ? 'animate-spin' : ''
                      }`}
                    />
                    {isScanning || syncSpinning ? '正在刷新...' : '刷新图库索引'}
                  </button>
                )
              )}
            </div>
          </div>

          {/* Right: Compact Glowing SVG Radial Backup Health Ring (no duplicate metrics) */}
          <div className="vault-hero-gauge-pod flex shrink-0 flex-col items-center justify-center rounded-2xl px-6 py-4 backdrop-blur-md">
            <div className="relative flex h-[112px] w-[112px] items-center justify-center">
              <svg className="h-full w-full -rotate-90" viewBox="0 0 120 120">
                <defs>
                  <linearGradient id="vaultRingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--accent-light)" />
                    <stop offset="55%" stopColor="var(--accent)" />
                    <stop offset="100%" stopColor="var(--accent-dark)" />
                  </linearGradient>
                </defs>
                <circle
                  cx="60"
                  cy="60"
                  r={radius}
                  fill="none"
                  stroke="rgba(148, 163, 184, 0.24)"
                  strokeWidth="8"
                />
                <circle
                  cx="60"
                  cy="60"
                  r={radius}
                  fill="none"
                  stroke="url(#vaultRingGrad)"
                  strokeWidth="8"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  style={{
                    transition: 'stroke-dashoffset 0.8s cubic-bezier(0.22, 1, 0.36, 1)',
                    filter: 'drop-shadow(0 0 5px rgba(var(--accent-rgb), 0.35))'
                  }}
                />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <span className="font-mono text-[22px] font-bold tracking-tight text-slate-900">
                  {backupPercent}%
                </span>
                <span className="text-[10px] text-slate-500">云端已同步</span>
              </div>
            </div>
            <div className="mt-1.5 font-mono text-[11px] text-slate-500">
              {stats.backedUpCount} / {stats.totalCount} 项已备份
            </div>
          </div>
        </div>
      </section>

      {/* ==================== 2. VISUAL TELEMETRY BENTO GRID ==================== */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Card A: Media Asset Composition Visual */}
        <section className="glass-panel flex flex-col rounded-2xl p-5">
          <div className="flex min-h-[38px] items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-900/[0.06] text-slate-600">
                <HardDrive className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-[13.5px] font-semibold text-slate-900">本地媒体资产结构</h2>
                <p className="text-[11px] text-slate-500">图片、视频与文档/压缩包实时占比与容量分布</p>
              </div>
            </div>
            <div className="text-right">
              <span className="font-mono text-[24px] font-bold tracking-tight text-slate-900">
                {stats.totalCount}
              </span>
              <span className="ml-1 text-[11px] text-slate-400">项</span>
            </div>
          </div>

          {/* Segmented Media Composition Bar (Monochromatic Accent Hierarchy) */}
          <div className="mt-4">
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-900/6">
              {photoPercent > 0 && (
                <div
                  className="accent-bar-primary h-full transition-all duration-500"
                  style={{ width: `${photoPercent}%` }}
                />
              )}
              {videoPercent > 0 && (
                <div
                  className="accent-bar-secondary h-full transition-all duration-500"
                  style={{ width: `${videoPercent}%` }}
                />
              )}
              {audioPercent > 0 && (
                <div
                  className="h-full bg-violet-500/80 transition-all duration-500"
                  style={{ width: `${audioPercent}%` }}
                />
              )}
              {filePercent > 0 && (
                <div
                  className="h-full bg-slate-400/55 transition-all duration-500"
                  style={{ width: `${filePercent}%` }}
                />
              )}
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2 text-center sm:grid-cols-5">
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2 py-2">
                <div className="font-mono text-[15px] font-bold leading-snug text-slate-900">
                  {stats.photoCount}
                </div>
                <div className="mt-0.5 flex items-center justify-center gap-1 text-[10.5px] leading-[15px] text-slate-500">
                  <span className="accent-bg h-1.5 w-1.5 shrink-0 rounded-full" />
                  <span>图片 ({photoPercent}%)</span>
                </div>
              </div>
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2 py-2">
                <div className="font-mono text-[15px] font-bold leading-snug text-slate-900">
                  {stats.videoCount}
                </div>
                <div className="mt-0.5 flex items-center justify-center gap-1 text-[10.5px] leading-[15px] text-slate-500">
                  <span className="accent-bar-secondary h-1.5 w-1.5 shrink-0 rounded-full" />
                  <span>视频 ({videoPercent}%)</span>
                </div>
              </div>
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2 py-2">
                <div className="font-mono text-[15px] font-bold leading-snug text-slate-900">
                  {stats.audioCount}
                </div>
                <div className="mt-0.5 flex items-center justify-center gap-1 text-[10.5px] leading-[15px] text-slate-500">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500/80" />
                  <span>音频 ({audioPercent}%)</span>
                </div>
              </div>
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2 py-2">
                <div className="font-mono text-[15px] font-bold leading-snug text-slate-900">
                  {stats.fileCount}
                </div>
                <div className="mt-0.5 flex items-center justify-center gap-1 text-[10.5px] leading-[15px] text-slate-500">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-400/75" />
                  <span>文档/包 ({filePercent}%)</span>
                </div>
              </div>
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2 py-2">
                <div className="font-mono text-[15px] font-bold leading-snug text-slate-900">
                  {formatBytes(stats.totalBytes)}
                </div>
                <div className="mt-0.5 text-[10.5px] leading-[15px] text-slate-500">总计容量</div>
              </div>
            </div>
          </div>

          {/* Health Pills */}
          <div className="mt-3 flex min-h-[38px] flex-wrap items-center gap-2 border-t border-slate-900/6 pt-2.5 text-[11px]">
            {stats.missingCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-lg bg-red-500/10 px-2.5 py-1 font-medium text-red-600">
                <AlertTriangle className="h-3.5 w-3.5" />
                {stats.missingCount} 个文件本地缺失
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-700">
                <CheckCircle2 className="h-3.5 w-3.5" />
                本地索引完整无缺失
              </span>
            )}
            {stats.duplicateGroupCount > 0 && isUnlocked && (
              <button
                type="button"
                onClick={onOpenDuplicates}
                className="inline-flex items-center gap-1 rounded-lg bg-amber-500/12 px-2.5 py-1 font-medium text-amber-700 transition-colors hover:bg-amber-500/20"
              >
                <Copy className="h-3.5 w-3.5" />
                {stats.duplicateGroupCount} 组重复文件可清理 →
              </button>
            )}
          </div>
        </section>

        {/* Card B: Cloud Backup Pipeline Telemetry */}
        <section className="glass-panel flex flex-col rounded-2xl p-5">
          <div className="flex min-h-[38px] items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-900/[0.06] text-slate-600">
                <GitCompareArrows className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-[13.5px] font-semibold text-slate-900">密文联动备份管线</h2>
                <p className="text-[11px] text-slate-500">本地密文快照与百度网盘上传进度</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenBatches}
              className="accent-link inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] font-medium"
            >
              管理批次
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Standard Clean Progress Bar: Accent (Synced) + Soft Accent (In Batch) + Neutral Track (Remaining) */}
          <div className="mt-4">
            <div className="slider-track flex h-2 w-full overflow-hidden rounded-full">
              {backupPercent > 0 && (
                <div
                  className="accent-bar-primary h-full transition-all duration-500"
                  style={{ width: `${backupPercent}%` }}
                />
              )}
              {inBatchPercent > 0 && (
                <div
                  className="accent-bar-secondary h-full transition-all duration-500"
                  style={{ width: `${inBatchPercent}%` }}
                />
              )}
            </div>

            <div className="mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2.5 py-2">
                <div className="accent-text font-mono text-[15px] font-bold leading-snug">
                  {stats.backedUpCount}
                </div>
                <div className="mt-0.5 text-[10.5px] leading-[15px] text-slate-500">已上传百度网盘</div>
              </div>
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2.5 py-2">
                <div
                  className={`font-mono text-[15px] font-bold leading-snug ${
                    stats.unbackedUpCount > 0 ? 'text-amber-600' : 'text-slate-900'
                  }`}
                >
                  {stats.unbackedUpCount}
                </div>
                <div className="mt-0.5 text-[10.5px] leading-[15px] text-slate-500">
                  待备份 ({formatBytes(stats.unbackedUpBytes)})
                </div>
              </div>
              <div className="rounded-xl border border-slate-900/6 bg-white/55 px-2.5 py-2">
                <div className="font-mono text-[15px] font-bold leading-snug text-slate-900">
                  {stats.pendingBatchCount}
                </div>
                <div className="mt-0.5 text-[10.5px] leading-[15px] text-slate-500">
                  {stats.inBatchCount > 0 ? `待确认批次 (${stats.inBatchCount} 项)` : '待确认批次'}
                </div>
              </div>
            </div>
          </div>

          <div className="mt-3 flex min-h-[38px] flex-wrap items-center justify-between gap-2 border-t border-slate-900/6 pt-2.5 text-[11px] text-slate-500">
            {stats.unbackedUpCount > 0 ? (
              <>
                <span>
                  {isUnlocked
                    ? `有 ${stats.unbackedUpCount} 项待备份：在 Cryptomator 锁定后可前往生成网盘上传批次`
                    : `当前已锁定，可直接前往「网盘上传批次」为这 ${stats.unbackedUpCount} 项生成上传清单`}
                </span>
                {!isUnlocked && (
                  <button
                    type="button"
                    onClick={onOpenBatches}
                    className="accent-link inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 font-medium"
                  >
                    去生成批次
                    <ArrowRight className="h-3 w-3" />
                  </button>
                )}
              </>
            ) : stats.inBatchCount > 0 ? (
              <span>已有 {stats.inBatchCount} 项进入待确认批次，上传网盘后请及时确认</span>
            ) : stats.totalCount > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-700">
                <CheckCircle2 className="h-3.5 w-3.5" />
                所有本地媒体均已完成云端备份
              </span>
            ) : (
              <span>解锁并刷新图库索引后即可追踪密文备份进度</span>
            )}
          </div>
        </section>
      </div>

      {/* ==================== 2.5 CLOUD ARCHIVE & AUTHORITATIVE RETAINED MANIFEST ==================== */}
      <section className="glass-panel rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-900/[0.06] text-slate-600">
              <Cloud className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-[13.5px] font-semibold text-slate-900">
                冷热分层与确定保存文件清单
              </h2>
              <p className="text-[11px] text-slate-500">
                自动持久化包含「本地活跃 + 云端归档 + 待取回缺失」的权威清单，严格排除已彻底删除项
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenOffloadQueue}
              className="btn-base btn-secondary text-[12px]"
            >
              <Layers className="h-3.5 w-3.5" />
              待执行队列 ({stats.offloadQueueCount})
            </button>
            <button
              type="button"
              onClick={onOpenCloudArchived}
              className="btn-base btn-secondary text-[12px]"
            >
              <Cloud className="h-3.5 w-3.5" />
              已归档 ({stats.cloudArchivedCount})
            </button>
            <button
              type="button"
              disabled={exportingManifest}
              onClick={async () => {
                setExportingManifest(true);
                setManifestFeedback(null);
                try {
                  const exportedPath = await window.mediaVault.exportRetainedManifest(vault.id);
                  if (exportedPath) {
                    setManifestFeedback({
                      type: 'success',
                      text: '已导出零明文「确定保存文件清单」(.json)',
                      filePath: exportedPath
                    });
                  }
                } catch (err) {
                  setManifestFeedback({
                    type: 'error',
                    text: err instanceof Error ? err.message : '导出确定保存清单失败'
                  });
                } finally {
                  setExportingManifest(false);
                }
              }}
              className="btn-base btn-secondary text-[12px]"
            >
              <CloudDownload className="h-3.5 w-3.5" />
              {exportingManifest ? '导出中...' : '导出确定保存清单'}
            </button>
          </div>
        </div>

        <div className="mt-3.5 grid grid-cols-3 gap-2.5">
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">本机活跃占用</div>
            <div className="mt-0.5 font-mono text-[15px] font-bold text-slate-900">
              {formatBytes(stats.localActiveBytes)}
            </div>
            <div className="mt-0.5 text-[10.5px] text-slate-500">{stats.localActiveCount} 项本地原件</div>
          </div>
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">云端归档（已释放本机）</div>
            <div className="mt-0.5 font-mono text-[15px] font-bold text-slate-900">
              {formatBytes(stats.cloudArchivedBytes)}
            </div>
            <div className="mt-0.5 text-[10.5px] text-slate-500">
              {stats.cloudArchivedCount} 项 · 随时可从网盘下回
            </div>
          </div>
          <div className="rounded-xl border border-slate-900/6 bg-white/55 px-3 py-2.5">
            <div className="text-[11px] text-slate-500">确定保存资产总计</div>
            <div className="mt-0.5 font-mono text-[15px] font-bold text-slate-900">
              {formatBytes(stats.totalBytes)}
            </div>
            <div className="mt-0.5 text-[10.5px] text-slate-500">
              {stats.totalCount + stats.missingCount} 项保留（不含彻底删除）
            </div>
          </div>
        </div>

        {manifestFeedback && (
          <div
            className={`mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11.5px] font-medium ${
              manifestFeedback.type === 'success'
                ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-700'
                : 'border-red-500/25 bg-red-500/10 text-red-700'
            }`}
          >
            <span>{manifestFeedback.text}</span>
            {manifestFeedback.filePath && (
              <button
                type="button"
                onClick={() =>
                  void window.mediaVault.revealExportedFileInFinder(manifestFeedback.filePath!)
                }
                className="btn-base btn-secondary h-6 px-2 text-[11px]"
              >
                <FolderOpen className="h-3 w-3" />
                在 Finder 中显示
              </button>
            )}
          </div>
        )}
      </section>

      {/* ==================== 3. VISUAL RECENT MEDIA STRIP (OR PRIVACY SHIELD WHEN LOCKED) ==================== */}
      {isUnlocked ? (
        recentItems.length > 0 && (
          <section className="glass-panel rounded-2xl p-5">
            <div className="mb-3.5 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-slate-500" />
                <h2 className="text-[13.5px] font-semibold text-slate-900">最近媒体速览</h2>
                <button
                  type="button"
                  onClick={toggleRecentPreview}
                  title={recentPreviewVisible ? '点击隐藏清晰预览（开启模糊遮罩）' : '点击显示清晰预览'}
                  className={`inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors ${
                    recentPreviewVisible
                      ? 'text-slate-500 hover:bg-slate-900/6 hover:text-slate-800'
                      : 'bg-amber-500/12 text-amber-700 hover:bg-amber-500/20'
                  }`}
                >
                  {recentPreviewVisible ? (
                    <Eye className="h-3.5 w-3.5" />
                  ) : (
                    <>
                      <EyeOff className="h-3.5 w-3.5" />
                      <span>已模糊</span>
                    </>
                  )}
                </button>
                <span className="hidden text-[11px] text-slate-400 sm:inline">
                  内存中即时解密渲染
                </span>
              </div>
              <button
                type="button"
                onClick={onOpenLibrary}
                className="accent-link inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] font-medium"
              >
                浏览全部 {stats.totalCount} 项
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-4 gap-3 sm:grid-cols-6 lg:grid-cols-8">
              {recentItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (recentPreviewVisible) {
                      onOpenMediaItem(item.id);
                    } else {
                      onOpenLibrary();
                    }
                  }}
                  title={recentPreviewVisible ? item.relativePath : '已开启防窥模糊，点击进入媒体图库'}
                  className="glass-card-interactive group relative aspect-square overflow-hidden rounded-xl border border-white/80 bg-slate-100"
                >
                  {item.hasThumbnail ? (
                    <img
                      src={`mv-thumb://${item.id}`}
                      alt={item.fileName}
                      loading="lazy"
                      decoding="async"
                      className={`h-full w-full object-cover transition-all duration-300 ${
                        recentPreviewVisible
                          ? 'group-hover:scale-105'
                          : 'scale-115 blur-xl brightness-90'
                      }`}
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-300">
                      {item.mediaType === 'video' ? (
                        <Film className="h-6 w-6" />
                      ) : item.mediaType === 'audio' ? (
                        <Music className="h-6 w-6 text-violet-500/80" />
                      ) : item.mediaType === 'file' ? (
                        <FileText className="h-6 w-6 text-slate-500" />
                      ) : (
                        <ImageIcon className="h-6 w-6" />
                      )}
                    </div>
                  )}
                  {!recentPreviewVisible && (
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-900/20 backdrop-blur-md">
                      <EyeOff className="h-4 w-4 text-white/75 drop-shadow-xs" />
                    </div>
                  )}
                  {recentPreviewVisible && item.storageTier === 'cloud_archived' && (
                    <span className="absolute left-1 top-1 inline-flex items-center gap-0.5 rounded bg-black/70 px-1 py-0.5 text-[9px] font-medium text-white">
                      <Cloud className="h-2.5 w-2.5" />
                      已归档
                    </span>
                  )}
                  {recentPreviewVisible &&
                    (item.mediaType === 'video' || item.mediaType === 'audio') && (
                      <span className="absolute bottom-1 right-1 rounded bg-black/65 px-1 py-0.5 font-mono text-[9px] text-white">
                        {formatDuration(item.durationSec)}
                      </span>
                    )}
                </button>
              ))}
            </div>
          </section>
        )
      ) : (
        <section className="glass-panel flex items-center justify-between gap-4 rounded-2xl border-amber-400/30 p-5">
          <div className="flex items-center gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-600">
              <Lock className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-[13.5px] font-semibold text-slate-900">
                隐私防窥盾已激活 · 媒体预览与内存缓存已清空
              </h2>
              <p className="mt-0.5 text-[12px] text-slate-500">
                {renderHighlightedGuideText(
                  '当前处于安全静止态，可直接进入「待执行队列」执行归档/删除、「网盘上传批次」生成上传清单或「恢复与校验中心」自动归位密文；解锁 Cryptomator 后自动恢复媒体速览。'
                )}
              </p>
            </div>
          </div>
          <ShieldCheck className="hidden h-5 w-5 shrink-0 text-slate-400 sm:block" />
        </section>
      )}

      {/* ==================== 4. COMPACT SECONDARY FOOTER: WORKFLOW GUIDE & SECURITY ==================== */}
      <section className="glass-panel rounded-2xl px-5 py-3.5">
        <button
          type="button"
          onClick={() => setShowGuides((v) => !v)}
          className="flex w-full items-center justify-between gap-3 text-left"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <BookOpen className="h-4 w-4 text-slate-500" />
            <span className="text-[13px] font-semibold text-slate-800">常见使用流程指引</span>
          </div>
          <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-slate-500">
            {showGuides ? '收起' : '展开查看'}
            {showGuides ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </span>
        </button>

        {showGuides && (
          <div className="mt-4 space-y-4 border-t border-slate-900/6 pt-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setGuideTab('backup')}
                className={`btn-base h-7 px-2.5 text-[12px] ${
                  guideTab === 'backup' ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                <GitCompareArrows className="h-3.5 w-3.5" />
                加密与备份联动
              </button>
              <button
                type="button"
                onClick={() => setGuideTab('dailyVerify')}
                className={`btn-base h-7 px-2.5 text-[12px] ${
                  guideTab === 'dailyVerify' ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                <Cloud className="h-3.5 w-3.5" />
                极简日常检验流程
              </button>
              <button
                type="button"
                onClick={() => setGuideTab('archiveDelete')}
                className={`btn-base h-7 px-2.5 text-[12px] ${
                  guideTab === 'archiveDelete' ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                归档释放与彻底删除
              </button>
              <button
                type="button"
                onClick={() => setGuideTab('quickRestore')}
                className={`btn-base h-7 px-2.5 text-[12px] ${
                  guideTab === 'quickRestore' ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                误删 / 归档快速恢复
              </button>
              <button
                type="button"
                onClick={() => setGuideTab('download')}
                className={`btn-base h-7 px-2.5 text-[12px] ${
                  guideTab === 'download' ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                <CloudDownload className="h-3.5 w-3.5" />
                百度网盘按需下载单文件
              </button>
              <button
                type="button"
                onClick={() => setGuideTab('restore')}
                className={`btn-base h-7 px-2.5 text-[12px] ${
                  guideTab === 'restore' ? 'btn-primary' : 'btn-secondary'
                }`}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                恢复校验与换机
              </button>
            </div>

            {guideTab === 'archiveDelete' && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-slate-900/6 bg-white/50 px-3.5 py-2 text-[11px] text-slate-600">
                <span className="font-semibold text-slate-700">核心区别：</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-slate-900/[0.07] px-2 py-0.5 font-medium text-slate-700">
                  云端归档：仅释放本地 .c9r · 保留云端与确定保存清单 · 随时可取回
                </span>
                <span className="text-slate-400">·</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-red-500/12 px-2 py-0.5 font-medium text-red-700">
                  彻底删除：删本地 .c9r · 移出确定保存清单 · 下次批次提示同步删云端
                </span>
              </div>
            )}

            {guideTab === 'dailyVerify' && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-slate-900/6 bg-white/50 px-3.5 py-2 text-[11px] text-slate-600">
                <span className="font-semibold text-slate-700">建议节奏：</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700">
                  每次上传后 5 秒（属性对账）
                </span>
                <span className="text-slate-400">·</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/12 px-2 py-0.5 font-medium text-sky-700">
                  大目录变动后 10 秒（导骨架包）
                </span>
                <span className="text-slate-400">·</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-purple-500/12 px-2 py-0.5 font-medium text-purple-700">
                  每 1~2 个月 1 分钟（云端抽检）
                </span>
              </div>
            )}

            {guideTab === 'backup' && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-slate-900/6 bg-white/50 px-3.5 py-2 text-[11px] text-slate-600">
                <span className="font-semibold text-slate-700">状态流转：</span>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/12 px-2 py-0.5 font-medium text-amber-700">
                  <span className="h-2 w-2 rounded-full bg-amber-500" />
                  待备份
                </span>
                <span className="text-slate-400">→ 锁定并生成上传批次 →</span>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-500/12 px-2 py-0.5 font-medium text-blue-700">
                  <span className="h-2 w-2 rounded-full bg-blue-500" />
                  待上传百度网盘
                </span>
                <span className="text-slate-400">→ 上传网盘并点确认 →</span>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  已上传百度网盘
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {WORKFLOW_GUIDES[guideTab].steps.map((step) => (
                <div
                  key={step.title}
                  className="rounded-xl border border-slate-900/6 bg-white/60 p-3.5"
                >
                  <div className="text-[12px] font-semibold text-slate-900">{step.title}</div>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600">
                    {renderHighlightedGuideText(step.desc)}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
