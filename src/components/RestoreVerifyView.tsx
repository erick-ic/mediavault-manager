import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  DatabaseBackup,
  Download,
  FileSearch,
  FolderInput,
  FolderOpen,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  Wrench,
  X
} from 'lucide-react';
import type {
  AutoPlaceCipherResult,
  CloudAuditPlan,
  CloudAuditProgress,
  CloudAuditVerifyResult,
  CloudDeleteAnalysisResult,
  ConfirmedSnapshotInfo,
  SkeletonExportResult,
  SkeletonRestoreResult,
  SpotCheckProgress,
  SpotCheckResult,
  VaultTopologyReport,
  VaultWithStatus,
  VerificationProgress,
  VerificationReport
} from '@shared/types';
import { formatBytes, formatDateTime } from '../utils/format';
import { renderHighlightedGuideText } from '../utils/highlightUiRefs';
import { useTransientFlag } from '../utils/useTransientFlag';
import { ConfirmDialog } from './ConfirmDialog';

interface RestoreVerifyViewProps {
  vault: VaultWithStatus;
  spotCheckSampleLimit: number;
  initialTab?: VerifyTabKey | null;
  onConsumeInitialTab?: () => void;
  onRebuildIndex: () => void | Promise<unknown>;
  onDatabaseImported: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}

type VerifyTabKey =
  | 'cloud_audit'
  | 'cipher_verify'
  | 'unlocked_media'
  | 'quick_restore'
  | 'migration';

const MODE_SCENARIOS: Record<
  VerifyTabKey,
  {
    subtitle: string;
    items: Array<{ title: string; method: string }>;
  }
> = {
  cloud_audit: {
    subtitle: '用于定期抽查百度网盘上的密文是否完好，防止云端静默损坏或骨架遗漏',
    items: [
      {
        title: '每 1~2 个月例行云端健康抽检',
        method:
          '在步骤 1 复制 3~6 个推荐密文名，粘贴到百度网盘搜索框下载到任意临时目录；再在步骤 2 点「选择下载文件立即校验」核对 SHA-256，验完直接删除临时目录。'
      },
      {
        title: '大批量归档释放本地空间前的云端复核',
        method:
          '准备清空几十/上百 GB 本地大视频前，先点「换一批抽检」重点抽出最新批次或从未校验过的文件，确认云端原件真哈希 100% 完好后再去「待执行队列」释放本地空间。'
      },
      {
        title: '防全盘失联：全量骨架专项核对',
        method:
          '从百度网盘下载所有 .cryptomator、dir.c9r、dirid.c9r、name.c9s 极小元数据文件，点「全量骨架专项核对」一次性确认云端目录树完整无缺失，避免文件都在却无法解锁。'
      },
      {
        title: '抽检报「校验异常」或「未匹配」时的处理',
        method:
          '先确认下载未中断；若复测仍报异常，说明云端该密文已损坏，趁本机还有原件时在「网盘上传批次」或 Finder 定位对应 .c9r 重新上传并覆盖网盘文件。'
      }
    ]
  },
  cipher_verify: {
    subtitle: '用于核对本地保险库或外部冷备目录的密文完整性、排查结构冲突以及导出/补齐骨架急救包',
    items: [
      {
        title: '本机保险库打不开、提示损坏或文件夹丢失',
        method:
          '锁定 Cryptomator 后选「本地保险库目录」点「开始密文完整性核对」定位缺失/损坏项（已归档项自动跳过不误报）；若缺失关键元数据，直接点「补齐缺失骨架」导入最新 .mvskeleton 修复。'
      },
      {
        title: '外接移动硬盘 / NAS 冷备盘定期全量核对',
        method:
          '插入冷备盘后切换至「外部恢复 / 冷备目录」并选定冷备密文目录，选择最新已确认快照点「开始密文完整性核对」，逐文件比对 SHA-256 确认冷备盘无坏道或漏拷。'
      },
      {
        title: '从百度网盘整库下载后的完整度验收',
        method:
          '将网盘整库下载到独立暂存目录（切勿覆盖正式库），切换至「外部恢复 / 冷备目录」执行核对，确认 0 缺失、0 损坏后再用 Cryptomator 解锁使用。'
      },
      {
        title: '排查同步冲突副本 (1) 或截断密文',
        method:
          '点击「体检密文结构」（支持本地或外部目录），自动扫描小于 68 字节的截断密文、(1) 冲突副本、孤立 name.c9s 与缺失 dirid.c9r，提前排除静默故障。'
      },
      {
        title: '目录变动或修改密码后更新骨架急救包',
        method:
          '每当新建/重命名/移动文件夹、新增超长文件名或修改 Cryptomator 密码后，点「导出骨架急救包」生成 .mvskeleton，存至 iCloud Drive 或离线 U 盘与百度网盘隔离冷备。'
      },
      {
        title: '异地仅下载少数 .c9r，配合骨架包临时解锁取出',
        method:
          '新建空目录设为「外部恢复 / 冷备目录」→ 点「补齐外部目录骨架」导入 .mvskeleton 瞬间铺好钥匙与目录树 → 放入网盘下回的少量 .c9r → 用 Cryptomator 打开该目录即可直接解锁取出，无需下全库。'
      }
    ]
  },
  unlocked_media: {
    subtitle: '用于解锁只读态下真实解码抽查图片/视频可读性，以及异常时无损重建本地加密索引',
    items: [
      {
        title: '整库恢复或批量归位后的真实可读性验收',
        method:
          '用 Cryptomator 解锁保险库（推荐只读模式），点「开始抽查」，系统自动解码抽查图片/视频并核对全内容 SHA-256，排除“大小正常但花屏/打不开”的暗伤。'
      },
      {
        title: '长时间未打开后的本地活跃资产巡检',
        method:
          '隔几个月再次使用时，在解锁只读态执行一次随机抽查（可在「设置」中调高抽查样本数），验证本机 SSD 现存原件未发生静默比特翻转。'
      },
      {
        title: '缩略图裂图、时长缺失或索引不同步时修复',
        method:
          '解锁保险库后点「重建全量索引」，重新计算所有文件 SHA-256 与加密缩略图；绝不改动硬盘原件，已有标签、收藏、批次账本与「已归档」状态全部保留。'
      },
      {
        title: '抽查报「无法解码」或「哈希不一致」时的补救',
        method:
          '记下异常文件的相对路径，去图库右侧详情栏复制其密文路径，从百度网盘或冷备盘重下该 .c9r，锁定后在「本机快速恢复」中补回替换。'
      }
    ]
  },
  quick_restore: {
    subtitle: '用于将百度网盘下回的单个或多个 .c9r 密文校验后精准放回本机原始子目录',
    items: [
      {
        title: '取回「已归档」至云端的大视频/照片原件',
        method:
          '在左侧「已归档」勾选目标文件点「云盘下载清单」→ 从百度网盘下载 .c9r 到任意临时目录（无需自建子目录）→ 锁定 Cryptomator → 在本页选中文件或文件夹，校验 SHA-256 自动归位并切回本地活跃状态。'
      },
      {
        title: '本地意外误删个别文件的原位无损补回',
        method:
          '在左侧「缺失文件」勾选误删项点「云盘下载清单」下载对应 .c9r → 锁定保险库后在本页一键归位（绝不覆盖已有文件），重新解锁即原样复活。'
      },
      {
        title: '完整性核对发现缺失/损坏项后的定点修复',
        method:
          '在「密文与骨架核对」复制异常密文名，去百度网盘或冷备盘重新下载对应 .c9r，锁定后回到本页自动校验并精准归位。'
      },
      {
        title: '从旧硬盘零散找回一批 .c9r 时的批量安全合并',
        method:
          '直接选中整个零散文件夹交由本页批量识别归位，系统自动按历史快照 SHA-256 过滤掉损坏或不属于本库的文件，防止错放污染保险库。'
      }
    ]
  },
  migration: {
    subtitle: '用于跨设备迁移本地加密索引、标签、收藏、批次账本与云端归档记录',
    items: [
      {
        title: '更换新 Mac 完整无缝迁移',
        method:
          '旧 Mac 设置强口令点「导出加密备份」生成 .mvbackup（scrypt + AES-256-GCM 加密），连同最新 .mvskeleton 拷到新 Mac；新机安装应用后点「导入备份还原」即可接续全部标签、批次与归档状态。'
      },
      {
        title: '重装 macOS 或清理电脑后的极速恢复',
        method:
          '重装系统后无需重新扫描数百 GB 媒体和重打标签，直接导入 .mvbackup 即可瞬间恢复全部历史快照、确定保存清单与「已归档」记录。'
      },
      {
        title: '大规模归档释放或清理前的账本快照兜底',
        method:
          '执行大批量「待执行队列」前顺手导出 .mvbackup，与 .mvskeleton 成对存放在 iCloud Drive 或离线 U 盘，形成完整双保险。'
      },
      {
        title: '迁移口令安全与导入防错保护',
        method:
          '迁移口令独立于 Cryptomator 密码且无法找回，请妥善记录在密码管理器中；点「导入备份还原」时系统会先自动备份当前库，口令输错或中断不会损坏现有数据。'
      }
    ]
  }
};

function formatElapsedMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(2)} 秒`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return `${mins} 分 ${remSec} 秒`;
}

export const RestoreVerifyView: React.FC<RestoreVerifyViewProps> = ({
  vault,
  spotCheckSampleLimit,
  initialTab,
  onConsumeInitialTab,
  onRebuildIndex,
  onDatabaseImported,
  onBusyChange
}) => {
  const [snapshots, setSnapshots] = useState<ConfirmedSnapshotInfo[]>([]);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string>('');
  const [verifyTarget, setVerifyTarget] = useState<'local' | 'external'>('local');
  const [stagingDir, setStagingDir] = useState<string>('');

  const [verifying, setVerifying] = useState(false);
  const [verifyProgress, setVerifyProgress] = useState<VerificationProgress | null>(null);
  const [topologyChecking, setTopologyChecking] = useState(false);
  const [topologyReport, setTopologyReport] = useState<VaultTopologyReport | null>(null);
  const [skeletonBusy, setSkeletonBusy] = useState(false);
  const [skeletonExportResult, setSkeletonExportResult] = useState<SkeletonExportResult | null>(null);
  const [skeletonRestoreResult, setSkeletonRestoreResult] = useState<SkeletonRestoreResult | null>(null);
  const [cloudAuditPlan, setCloudAuditPlan] = useState<CloudAuditPlan | null>(null);
  const [cloudAuditLoading, setCloudAuditLoading] = useState(false);
  const [cloudAuditVerifying, setCloudAuditVerifying] = useState(false);
  const [cloudAuditProgress, setCloudAuditProgress] = useState<CloudAuditProgress | null>(null);
  const [cloudAuditDisplayPct, setCloudAuditDisplayPct] = useState(0);
  const [cloudAuditResult, setCloudAuditResult] = useState<CloudAuditVerifyResult | null>(null);
  const [cloudDeleteAnalyzing, setCloudDeleteAnalyzing] = useState(false);
  const [cloudDeleteResult, setCloudDeleteResult] = useState<CloudDeleteAnalysisResult | null>(null);
  const [cloudDeleteFilter, setCloudDeleteFilter] = useState<'all' | 'safe_to_delete' | 'keep' | 'unknown'>('all');
  const [spotChecking, setSpotChecking] = useState(false);
  const [spotCheckProgress, setSpotCheckProgress] = useState<SpotCheckProgress | null>(null);
  const [reportsByTarget, setReportsByTarget] = useState<{
    local: VerificationReport | null;
    external: VerificationReport | null;
  }>({ local: null, external: null });
  const [reportFilter, setReportFilter] = useState<'all_issues' | 'ok' | 'missing' | 'corrupted' | 'extra'>('all_issues');
  const [spotResult, setSpotResult] = useState<SpotCheckResult | null>(null);
  const report = reportsByTarget[verifyTarget];

  const [passphrase, setPassphrase] = useState('');
  const [dbBusy, setDbBusy] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [rebuildSpinning, setRebuildSpinning] = useState(false);

  const isAnyVerifyBusy =
    verifying ||
    topologyChecking ||
    skeletonBusy ||
    cloudAuditVerifying ||
    cloudDeleteAnalyzing ||
    spotChecking ||
    dbBusy ||
    placing;

  const onBusyChangeRef = React.useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    onBusyChangeRef.current?.(isAnyVerifyBusy);
  }, [isAnyVerifyBusy]);

  useEffect(() => {
    return () => {
      onBusyChangeRef.current?.(false);
    };
  }, []);
  const [confirmDialog, setConfirmDialog] = useState<'rebuild' | 'import_db' | null>(null);
  const [placeResult, setPlaceResult] = useState<AutoPlaceCipherResult | null>(null);
  const { value: copiedIssuePath, trigger: triggerCopiedPath } = useTransientFlag<string>(1600);
  const auditPlanSeqRef = React.useRef(0);
  const dataLoadSeqRef = React.useRef(0);
  const [notice, setNotice] = useState<{
    type: 'success' | 'error';
    text: string;
    revealPath?: string;
  } | null>(null);

  const isLocked = vault.lockState !== 'unlocked';
  const [activeTab, setActiveTab] = useState<VerifyTabKey>(initialTab ?? 'cipher_verify');
  const [showModeScenarios, setShowModeScenarios] = useState(true);
  const [showAllCriticalMeta, setShowAllCriticalMeta] = useState<boolean | null>(null);

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab);
      onConsumeInitialTab?.();
    }
  }, [initialTab, onConsumeInitialTab]);

  const handleAutoPlaceCiphers = async () => {
    setNotice(null);
    const picked = await window.mediaVault.pickCipherFiles(
      '选择从百度网盘下载的 .c9r 密文文件（支持多选文件或整个下载文件夹）'
    );
    if (picked.length === 0) return;

    setPlacing(true);
    try {
      const res = await window.mediaVault.autoPlaceDownloadedCiphers(vault.id, picked);
      setPlaceResult(res);
      if (res.placedCount > 0) {
        setNotice({
          type: 'success',
          text: `成功归位 ${res.placedCount} 个密文文件到原目录！现在可以解锁 Cryptomator 并点「刷新图库索引」恢复图库。`
        });
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '自动归位失败' });
    } finally {
      setPlacing(false);
    }
  };

  const loadCloudAuditPlan = useCallback(
    async (withMinSpin = false) => {
      const reqId = ++auditPlanSeqRef.current;
      setCloudAuditLoading(true);
      try {
        const [plan] = await Promise.all([
          window.mediaVault.getCloudAuditPlan(vault.id, 6),
          withMinSpin ? new Promise((r) => setTimeout(r, 550)) : Promise.resolve()
        ]);
        if (auditPlanSeqRef.current !== reqId) return;
        setCloudAuditPlan(plan);
      } finally {
        if (auditPlanSeqRef.current === reqId) {
          setCloudAuditLoading(false);
        }
      }
    },
    [vault.id]
  );

  const loadData = useCallback(async () => {
    const reqId = ++dataLoadSeqRef.current;
    const snaps = await window.mediaVault.listConfirmedSnapshots(vault.id);
    if (dataLoadSeqRef.current !== reqId) return;
    setSnapshots(snaps);
    setSelectedSnapshotId((prev) =>
      prev && snaps.some((s) => s.snapshotId === prev) ? prev : snaps[0]?.snapshotId ?? ''
    );
    await loadCloudAuditPlan();
  }, [vault.id, loadCloudAuditPlan]);

  const handleVerifyCloudSamples = async (skeletonOnly: boolean) => {
    setNotice(null);
    const picked = await window.mediaVault.pickCipherFiles(
      skeletonOnly
        ? '选择从百度网盘下载的关键元数据文件或文件夹（.cryptomator / dir.c9r / dirid.c9r / name.c9s）'
        : '选择从百度网盘下载的抽检文件或整个下载文件夹（无需还原目录结构）'
    );
    if (picked.length === 0) return;

    const MIN_FEEDBACK_MS = 850;
    const uiStartedAt = Date.now();
    setCloudAuditVerifying(true);
    setCloudAuditProgress(null);
    setCloudAuditDisplayPct(14);
    try {
      const res = await window.mediaVault.verifyCloudAuditDownloads(vault.id, picked, {
        skeletonOnly
      });

      // If verification finished very fast, smoothly animate progress to 100% so feedback is unmistakable
      if (!res.cancelled) {
        const elapsed = Date.now() - uiStartedAt;
        if (elapsed < MIN_FEEDBACK_MS) {
          setCloudAuditDisplayPct(72);
          await new Promise((r) => setTimeout(r, Math.max(120, Math.round((MIN_FEEDBACK_MS - elapsed) * 0.45))));
          setCloudAuditDisplayPct(100);
          await new Promise((r) => setTimeout(r, Math.max(180, MIN_FEEDBACK_MS - (Date.now() - uiStartedAt))));
        } else {
          setCloudAuditDisplayPct(100);
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      setCloudAuditResult(res);
      await loadCloudAuditPlan();
      if (res.corruptedCount > 0) {
        setNotice({
          type: 'error',
          text: `发现 ${res.corruptedCount} 个云端文件大小或 SHA-256 异常！请核对下方明细并趁本地原件完好重新上传覆盖。`
        });
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '云端抽检校验失败' });
    } finally {
      setCloudAuditVerifying(false);
      setCloudAuditProgress(null);
      setCloudAuditDisplayPct(0);
    }
  };

  const handleCancelCloudAudit = async () => {
    await window.mediaVault.cancelCloudAudit(vault.id);
  };

  const handleAnalyzeCloudDelete = async () => {
    setNotice(null);
    const picked = await window.mediaVault.pickCipherFiles(
      '选择从百度网盘下载的待判定文件或整个文件夹（计算 SHA-256 判定是否可安全从网盘删除）'
    );
    if (picked.length === 0) return;

    setCloudDeleteAnalyzing(true);
    try {
      const res = await window.mediaVault.analyzeCloudFilesForDeletion(vault.id, picked);
      setCloudDeleteResult(res);
      setCloudDeleteFilter(res.safeToDeleteCount > 0 ? 'safe_to_delete' : 'all');
      if (res.totalScanned === 0) {
        setNotice({ type: 'error', text: '所选路径中未找到可分析的文件（已自动忽略系统与下载临时文件）。' });
      }
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '云端文件留存判定失败'
      });
    } finally {
      setCloudDeleteAnalyzing(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    const unsubVerify = window.mediaVault.onVerificationProgress((progress) => {
      if (progress.vaultId === vault.id) {
        setVerifyProgress(progress);
      }
    });
    const unsubAudit = window.mediaVault.onCloudAuditProgress((progress) => {
      if (progress.vaultId === vault.id) {
        setCloudAuditProgress(progress);
        if (progress.totalFiles > 0) {
          const pct = Math.min(100, Math.round((progress.processedFiles / progress.totalFiles) * 100));
          setCloudAuditDisplayPct((prev) => Math.max(prev, pct));
        }
      }
    });
    const unsubSpot = window.mediaVault.onSpotCheckProgress((progress) => {
      if (progress.vaultId === vault.id) {
        setSpotCheckProgress(progress);
      }
    });
    return () => {
      unsubVerify();
      unsubAudit();
      unsubSpot();
    };
  }, [vault.id]);

  const handleTopologyCheck = async () => {
    setTopologyChecking(true);
    setNotice(null);
    try {
      const targetDir = verifyTarget === 'external' && stagingDir.trim() ? stagingDir.trim() : undefined;
      const res = await window.mediaVault.inspectVaultTopology(vault.id, targetDir);
      setTopologyReport(res);
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '拓扑结构体检失败' });
    } finally {
      setTopologyChecking(false);
    }
  };

  const handleExportSkeleton = async () => {
    setSkeletonBusy(true);
    setNotice(null);
    try {
      const res = await window.mediaVault.exportVaultSkeleton(vault.id);
      if (res) {
        setSkeletonExportResult(res);
        setNotice({
          type: 'success',
          text: `骨架急救包导出成功！共打包 ${res.fileCount} 个关键元数据文件（原始 ${formatBytes(res.rawBytes)} → 压缩后 ${formatBytes(res.archiveBytes)}）。建议冷备到 U 盘或另一处存储。`,
          revealPath: res.filePath
        });
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '骨架急救包导出失败' });
    } finally {
      setSkeletonBusy(false);
    }
  };

  const handleRestoreSkeleton = async () => {
    setSkeletonBusy(true);
    setNotice(null);
    try {
      const targetDir = verifyTarget === 'external' && stagingDir.trim() ? stagingDir.trim() : undefined;
      const res = await window.mediaVault.restoreVaultSkeleton(vault.id, {
        targetDir,
        overwriteExisting: false
      });
      if (res) {
        setSkeletonRestoreResult(res);
        setNotice({
          type: 'success',
          text: `骨架补齐完成：新恢复 ${res.restoredCount} 个缺失元数据，跳过已存在 ${res.skippedExistsCount} 个。`
        });
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '骨架急救包恢复失败' });
    } finally {
      setSkeletonBusy(false);
    }
  };

  const handlePickStaging = async () => {
    const dir = await window.mediaVault.pickDirectory('选择从云端下载的独立恢复暂存目录');
    if (dir) setStagingDir(dir);
  };

  const handleVerifyStaging = async () => {
    if (!selectedSnapshotId || !stagingDir.trim()) return;
    setVerifying(true);
    setVerifyProgress(null);
    setNotice(null);
    try {
      const res = await window.mediaVault.verifyRestoreStagingDir(
        vault.id,
        selectedSnapshotId,
        stagingDir.trim()
      );
      setReportsByTarget((prev) => ({ ...prev, external: res }));
      setReportFilter(res.issues.length > 0 ? 'all_issues' : 'ok');
      await loadData();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '校验失败' });
    } finally {
      setVerifying(false);
      setVerifyProgress(null);
    }
  };

  const handleVerifyLocal = async () => {
    if (!selectedSnapshotId) return;
    setVerifying(true);
    setVerifyProgress(null);
    setNotice(null);
    try {
      const res = await window.mediaVault.verifyLocalCipherIntegrity(vault.id, selectedSnapshotId);
      setReportsByTarget((prev) => ({ ...prev, local: res }));
      setReportFilter(res.issues.length > 0 ? 'all_issues' : 'ok');
      await loadData();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '本地巡检失败' });
    } finally {
      setVerifying(false);
      setVerifyProgress(null);
    }
  };

  const handleSpotCheck = async () => {
    if (isLocked) return;
    setSpotChecking(true);
    setSpotCheckProgress({
      vaultId: vault.id,
      phase: 'discovering',
      processedFiles: 0,
      totalFiles: 0,
      currentFileName: null
    });
    setNotice(null);
    try {
      const res = await window.mediaVault.spotCheckRestoredMedia(
        vault.id,
        vault.mountPointPath,
        spotCheckSampleLimit
      );
      setSpotResult(res);
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '媒体抽查失败' });
    } finally {
      setSpotChecking(false);
      setSpotCheckProgress(null);
    }
  };

  const handleExportDb = async () => {
    if (passphrase.length < 6) {
      setNotice({ type: 'error', text: '请先输入至少 6 位的迁移加密口令' });
      return;
    }
    setDbBusy(true);
    setNotice(null);
    try {
      const saved = await window.mediaVault.exportEncryptedDbBackup(passphrase);
      if (saved) {
        setPassphrase('');
        setNotice({
          type: 'success',
          text: '加密管理数据库备份 (.mvbackup) 导出成功！请妥善记住该口令。',
          revealPath: saved
        });
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '导出失败' });
    } finally {
      setDbBusy(false);
    }
  };

  const handleImportDb = async () => {
    if (!passphrase) {
      setNotice({ type: 'error', text: '请输入导出备份时设置的加密口令' });
      return;
    }
    setDbBusy(true);
    setNotice(null);
    try {
      const ok = await window.mediaVault.importEncryptedDbBackup(passphrase);
      if (ok) {
        setPassphrase('');
        setNotice({ type: 'success', text: '加密管理数据库已成功还原！已重新加载全部保险库、标签与批次记录。' });
        await onDatabaseImported();
        await loadData();
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '导入失败' });
    } finally {
      setDbBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-slate-900">恢复与完整性校验中心</h1>
          <p className="mt-0.5 text-[12px] text-slate-500">
            按锁定态、解锁态与通用操作清晰分区：支持密文与骨架核对、本机快速恢复、媒体真哈希抽查、网盘云端抽检与换机迁移。
          </p>
        </div>

        {/* Segmented Tab Switcher ordered by lock state: Locked -> Unlocked -> Universal */}
        <div className="glass-segmented inline-flex flex-wrap items-center gap-1 rounded-xl p-1">
          <button
            type="button"
            onClick={() => setActiveTab('cipher_verify')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[0.65rem] border px-3 text-[12px] font-medium transition-colors duration-150 ${
              activeTab === 'cipher_verify'
                ? 'accent-pill-active'
                : 'border-transparent bg-transparent text-slate-600 hover:bg-slate-900/5 hover:text-slate-900'
            }`}
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            密文完整性核对
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('quick_restore')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[0.65rem] border px-3 text-[12px] font-medium transition-colors duration-150 ${
              activeTab === 'quick_restore'
                ? 'accent-pill-active'
                : 'border-transparent bg-transparent text-slate-600 hover:bg-slate-900/5 hover:text-slate-900'
            }`}
          >
            <FolderInput className="h-3.5 w-3.5" />
            本机快速恢复
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('unlocked_media')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[0.65rem] border px-3 text-[12px] font-medium transition-colors duration-150 ${
              activeTab === 'unlocked_media'
                ? 'accent-pill-active'
                : 'border-transparent bg-transparent text-slate-600 hover:bg-slate-900/5 hover:text-slate-900'
            }`}
          >
            <FileSearch className="h-3.5 w-3.5" />
            媒体抽查与索引
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('cloud_audit')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[0.65rem] border px-3 text-[12px] font-medium transition-colors duration-150 ${
              activeTab === 'cloud_audit'
                ? 'accent-pill-active'
                : 'border-transparent bg-transparent text-slate-600 hover:bg-slate-900/5 hover:text-slate-900'
            }`}
          >
            <Cloud className="h-3.5 w-3.5" />
            网盘云端抽检
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('migration')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-[0.65rem] border px-3 text-[12px] font-medium transition-colors duration-150 ${
              activeTab === 'migration'
                ? 'accent-pill-active'
                : 'border-transparent bg-transparent text-slate-600 hover:bg-slate-900/5 hover:text-slate-900'
            }`}
          >
            <DatabaseBackup className="h-3.5 w-3.5" />
            换机迁移
          </button>
        </div>
      </div>

      {notice && (
        <div
          className={`glass-panel flex items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-[12px] ${
            notice.type === 'success' ? 'text-emerald-800' : 'text-red-700'
          }`}
        >
          <span>{notice.text}</span>
          <div className="flex shrink-0 items-center gap-3">
            {notice.revealPath && (
              <button
                type="button"
                onClick={() => void window.mediaVault.revealExportedFileInFinder(notice.revealPath!)}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600/12 px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-600/20"
              >
                <FolderOpen className="h-3 w-3" />
                去查看
              </button>
            )}
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="inline-flex items-center gap-1 opacity-75 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
              关闭
            </button>
          </div>
        </div>
      )}

      {/* ==================== TAB 0: SIMPLE 2-STEP CLOUD AUDIT ==================== */}
      {activeTab === 'cloud_audit' && (
        <div className="space-y-4">
          {!cloudAuditPlan || !cloudAuditPlan.hasSnapshot ? (
            <section className="glass-panel rounded-2xl p-5">
              <div className="flex items-center gap-2">
                <Cloud className="h-4 w-4 text-slate-500" />
                <h2 className="text-[14px] font-semibold text-slate-900">网盘云端抽检</h2>
              </div>
              <p className="mt-2 text-[12px] text-slate-500">
                尚无已确认上传百度网盘的基准快照。请先在「网盘上传批次」中完成至少一次上传确认，之后即可在不下载全盘的前提下随时抽检云端数据。
              </p>
            </section>
          ) : (
            <>
              {/* Step 1: Recommended Sample Checklist */}
              <section className="glass-panel rounded-2xl p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-slate-900 text-[11px] font-semibold text-white">
                        1
                      </span>
                      <h3 className="text-[14px] font-semibold text-slate-900">
                        复制文件名，到百度网盘搜索并下载
                      </h3>
                    </div>
                    <p className="mt-1 text-[12px] text-slate-500">
                      点击右侧「复制文件名」，粘贴到百度网盘客户端顶部搜索框即可秒定位，下载到任意临时文件夹（不需要按原目录存放）。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={cloudAuditLoading}
                    onClick={() => void loadCloudAuditPlan(true)}
                    className="btn-base btn-secondary shrink-0"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${cloudAuditLoading ? 'animate-spin' : ''}`} />
                    {cloudAuditLoading ? '抽取中...' : '换一批抽检'}
                  </button>
                </div>

                {/* Priority 1: All Critical Metadata Checklist (auto-expanded while any critical meta is unverified) */}
                {cloudAuditPlan.criticalMetaTargets &&
                  cloudAuditPlan.criticalMetaTargets.length > 0 && (() => {
                    const hasUnverifiedMeta =
                      cloudAuditPlan.verifiedCriticalMeta < cloudAuditPlan.totalCriticalMeta;
                    const expanded =
                      showAllCriticalMeta !== null ? showAllCriticalMeta : hasUnverifiedMeta;
                    return (
                      <div className="mt-3.5 overflow-hidden rounded-xl border border-slate-200/80 bg-white/75">
                        <div className={`px-3.5 py-2.5 ${expanded ? 'border-b border-slate-100' : ''}`}>
                          <button
                            type="button"
                            onClick={() => setShowAllCriticalMeta(!expanded)}
                            className="flex w-full items-center justify-between gap-2 text-left text-[12px]"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-slate-900">
                                优先核验 · 全部关键元数据（钥匙与目录树）
                              </span>
                              <span
                                className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                                  hasUnverifiedMeta
                                    ? 'bg-amber-500/15 text-amber-800'
                                    : 'bg-emerald-500/12 text-emerald-700'
                                }`}
                              >
                                已实测 {cloudAuditPlan.verifiedCriticalMeta} /{' '}
                                {cloudAuditPlan.totalCriticalMeta}
                              </span>
                            </div>
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500">
                              {expanded ? '收起' : '展开全部'}
                              {expanded ? (
                                <ChevronUp className="h-3.5 w-3.5" />
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5" />
                              )}
                            </span>
                          </button>
                          <p className="mt-1 text-[11px] text-slate-500">
                            只要这 {cloudAuditPlan.totalCriticalMeta} 项关键元数据完整无损，即使云端个别媒体文件缺失，其余所有未缺失文件依然可以 100% 正常解锁恢复。
                          </p>
                        </div>

                        {expanded && (
                          <div className="max-h-56 divide-y divide-slate-100 overflow-y-auto">
                            {cloudAuditPlan.criticalMetaTargets.map((meta) => (
                              <div
                                key={meta.cipherRelPath}
                                className="list-row-interactive flex items-center justify-between gap-3 px-3.5 py-2 text-[11.5px]"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={`inline-block shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                        meta.lastVerifiedAt
                                          ? 'bg-emerald-500/12 text-emerald-700'
                                          : 'bg-amber-500/15 text-amber-800'
                                      }`}
                                    >
                                      {meta.lastVerifiedAt ? '已实测' : '优先抽检'}
                                    </span>
                                    <span
                                      className="truncate font-mono text-slate-800"
                                      title={meta.cipherRelPath}
                                    >
                                      {meta.cipherRelPath}
                                    </span>
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <span className="font-mono text-[10.5px] text-slate-400">
                                    {formatBytes(meta.fileSize)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const key = `meta:${meta.cipherRelPath}`;
                                      await navigator.clipboard.writeText(meta.cipherRelPath);
                                      triggerCopiedPath(key, 1800);
                                    }}
                                    className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                  >
                                    {copiedIssuePath === `meta:${meta.cipherRelPath}` ? (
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
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                <div className="mt-3.5 overflow-hidden rounded-xl border border-slate-200/80 bg-white/75 divide-y divide-slate-100">
                  {cloudAuditPlan.targets.map((item) => (
                    <div
                      key={item.cipherRelPath}
                      className="list-row-interactive flex items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              item.reasonTag === 'critical_meta'
                                ? 'bg-purple-100 text-purple-700'
                                : item.reasonTag === 'newest_batch'
                                  ? 'bg-sky-100 text-sky-700'
                                  : item.reasonTag === 'never_verified'
                                    ? 'bg-amber-100 text-amber-800'
                                    : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {item.reasonTag === 'critical_meta'
                              ? '关键元数据'
                              : item.reasonTag === 'newest_batch'
                                ? '最新批次'
                                : item.reasonTag === 'never_verified'
                                  ? '从未抽检'
                                  : '轮转复检'}
                          </span>
                          <span className="truncate font-mono text-[12px] font-medium text-slate-800" title={item.fileName}>
                            {item.fileName}
                          </span>
                          <span className="shrink-0 text-[11px] text-slate-400">
                            {formatBytes(item.fileSize)}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-slate-400">
                          <span className="truncate font-mono" title={item.cipherRelPath}>
                            路径：{item.cipherRelPath}
                          </span>
                          {item.matchedPlainName && (
                            <span className="text-slate-500">· 对应媒体：{item.matchedPlainName}</span>
                          )}
                        </div>
                      </div>
                      {(() => {
                        const isGenericMetaName =
                          item.fileName === 'dir.c9r' ||
                          item.fileName === 'dirid.c9r' ||
                          item.fileName === 'name.c9s';
                        const copyValue = isGenericMetaName ? item.cipherRelPath : item.fileName;
                        const copyLabel = isGenericMetaName ? '复制路径' : '复制文件名';
                        return (
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard.writeText(copyValue);
                              triggerCopiedPath(`audit:${item.cipherRelPath}`, 1600);
                            }}
                            title={
                              isGenericMetaName
                                ? '此类目录元数据在多目录同名，复制完整路径便于定位'
                                : '复制唯一密文文件名，可直接粘贴到网盘搜索框定位'
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                          >
                            {copiedIssuePath === `audit:${item.cipherRelPath}` ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-600" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                {copyLabel}
                              </>
                            )}
                          </button>
                        );
                      })()}
                    </div>
                  ))}
                </div>
              </section>

              {/* Step 2: Select Downloaded Files & Verify Instantly */}
              <section className="glass-panel rounded-2xl p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-slate-900 text-[11px] font-semibold text-white">
                        2
                      </span>
                      <h3 className="text-[14px] font-semibold text-slate-900">
                        选择刚下载的文件一键校验 SHA-256
                      </h3>
                    </div>
                    <p className="mt-1 text-[12px] text-slate-500">
                      支持多选文件或直接选中整个下载目录。如需 100% 排除全盘失联风险，可只从网盘下载所有 <code className="font-mono">.cryptomator / dir.c9r / dirid.c9r / name.c9s</code> 后点右侧「全量骨架专项核对」。
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {cloudAuditVerifying ? (
                      <button
                        type="button"
                        onClick={() => void handleCancelCloudAudit()}
                        className="btn-base btn-secondary border-red-200 text-red-600 hover:bg-red-50"
                      >
                        <X className="h-3.5 w-3.5" />
                        终止抽检
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleVerifyCloudSamples(false)}
                          className="btn-base btn-primary"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          选择下载文件立即校验
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleVerifyCloudSamples(true)}
                          className="btn-base btn-secondary"
                        >
                          <Archive className="h-3.5 w-3.5" />
                          全量骨架专项核对
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {cloudAuditVerifying && (
                  <div className="audit-result-enter mt-3.5 space-y-2 rounded-xl border border-slate-200/80 bg-white/75 p-3">
                    <div className="flex items-center justify-between text-[11px] text-slate-600">
                      <span className="inline-flex items-center gap-1.5">
                        <RefreshCw className="h-3 w-3 animate-spin text-slate-500" />
                        {cloudAuditProgress && cloudAuditProgress.totalFiles > 0
                          ? `正在并发校验 SHA-256：${cloudAuditProgress.processedFiles} / ${cloudAuditProgress.totalFiles} 个文件（${formatBytes(cloudAuditProgress.processedBytes)} / ${formatBytes(cloudAuditProgress.totalBytes)}）`
                          : '正在读取下载文件并计算 SHA-256...'}
                      </span>
                      <span className="font-mono font-medium text-slate-800">
                        {cloudAuditDisplayPct}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200/80">
                      <div
                        className="accent-progress-fill accent-progress-shimmer h-full rounded-full transition-all duration-300 ease-out"
                        style={{ width: `${Math.max(8, Math.min(100, cloudAuditDisplayPct))}%` }}
                      />
                    </div>
                  </div>
                )}

                {!cloudAuditVerifying && cloudAuditResult && (
                  <div className="audit-result-enter mt-4 space-y-3 border-t border-slate-900/6 pt-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                      <div className="flex flex-wrap items-center gap-3">
                        {cloudAuditResult.cancelled && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                            已手动终止
                          </span>
                        )}
                        <span className="font-semibold text-emerald-700">
                          校验通过 {cloudAuditResult.verifiedCount}
                        </span>
                        {cloudAuditResult.corruptedCount > 0 && (
                          <span className="font-semibold text-red-600">
                            异常/损坏 {cloudAuditResult.corruptedCount}
                          </span>
                        )}
                        {cloudAuditResult.unmatchedCount > 0 && (
                          <span className="text-slate-500">
                            未在最新基准中 {cloudAuditResult.unmatchedCount}
                          </span>
                        )}
                        {cloudAuditResult.mode === 'skeleton_only' &&
                          cloudAuditResult.skeletonTotalExpected !== null && (
                            <span className="rounded-full bg-purple-100 px-2 py-0.5 text-[11px] font-medium text-purple-700">
                              骨架覆盖：{cloudAuditResult.skeletonTotalExpected - cloudAuditResult.skeletonMissingPaths.length} / {cloudAuditResult.skeletonTotalExpected}
                            </span>
                          )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {(cloudAuditResult.corruptedCount > 0 ||
                          cloudAuditResult.unmatchedCount > 0) && (
                          <button
                            type="button"
                            onClick={async () => {
                              const names = cloudAuditResult.items
                                .filter((i) => i.status !== 'verified')
                                .map((i) => i.sourceFileName)
                                .join('\n');
                              await navigator.clipboard.writeText(names);
                              triggerCopiedPath('audit-res:issues-all', 1600);
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                          >
                            {copiedIssuePath === 'audit-res:issues-all' ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-600" />
                                已复制异常/未匹配清单
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制异常/未匹配清单
                              </>
                            )}
                          </button>
                        )}
                        <span className="text-[11px] text-slate-400">
                          本次用时 {formatElapsedMs(cloudAuditResult.durationMs)} · 校验{' '}
                          {formatBytes(cloudAuditResult.totalCheckedBytes)} ·{' '}
                          {formatDateTime(cloudAuditResult.checkedAt)}
                        </span>
                      </div>
                    </div>

                    {cloudAuditResult.mode === 'skeleton_only' &&
                      cloudAuditResult.skeletonMissingPaths.length > 0 && (
                        <div className="rounded-xl border border-amber-200 bg-amber-50/75 p-3 text-[11px] text-amber-900">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold">
                              本次下载目录中缺少以下 {cloudAuditResult.skeletonMissingPaths.length} 个关键元数据文件：
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                await navigator.clipboard.writeText(
                                  cloudAuditResult.skeletonMissingPaths.join('\n')
                                );
                                triggerCopiedPath('skel-missing:all', 1600);
                              }}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-sans text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                            >
                              {copiedIssuePath === 'skel-missing:all' ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-600" />
                                  已复制全部
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  复制全部
                                </>
                              )}
                            </button>
                          </div>
                          <div className="mt-1.5 max-h-32 overflow-y-auto space-y-1 font-mono text-[10px]">
                            {cloudAuditResult.skeletonMissingPaths.map((p) => (
                              <div
                                key={p}
                                className="flex items-center justify-between gap-2 rounded px-1 py-0.5 hover:bg-amber-100/70"
                              >
                                <span className="min-w-0 truncate" title={p}>
                                  • {p}
                                </span>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await navigator.clipboard.writeText(p);
                                    triggerCopiedPath(`skel-missing:${p}`, 1600);
                                  }}
                                  title="复制路径"
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-sans text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                >
                                  {copiedIssuePath === `skel-missing:${p}` ? (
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
                            ))}
                          </div>
                        </div>
                      )}

                    {cloudAuditResult.items.length > 0 && (
                      <div className="max-h-64 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/75 divide-y divide-slate-100">
                        {cloudAuditResult.items.map((it, idx) => (
                          <div
                            key={`${it.sourceFileName}-${idx}`}
                            className="list-row-interactive flex items-center justify-between gap-3 px-3.5 py-2.5 text-[11px]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    it.status === 'verified'
                                      ? 'bg-emerald-100 text-emerald-700'
                                      : it.status === 'corrupted'
                                        ? 'bg-red-100 text-red-700'
                                        : 'bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {it.status === 'verified'
                                    ? '完好'
                                    : it.status === 'corrupted'
                                      ? '异常'
                                      : '未匹配'}
                                </span>
                                <span
                                  className="truncate font-mono text-slate-800"
                                  title={it.matchedCipherRelPath ?? it.sourceFileName}
                                >
                                  {it.sourceFileName}
                                </span>
                                {it.isCriticalMeta && (
                                  <span className="rounded bg-purple-100 px-1 py-0.5 text-[9px] text-purple-700">
                                    关键元数据
                                  </span>
                                )}
                                {it.matchedPlainName && (
                                  <span className="text-[10px] text-slate-500">
                                    ({it.matchedPlainName})
                                  </span>
                                )}
                              </div>
                              {it.matchedCipherRelPath && (
                                <div
                                  className="mt-0.5 truncate font-mono text-[10px] text-slate-400"
                                  title={it.matchedCipherRelPath}
                                >
                                  路径：{it.matchedCipherRelPath}
                                </div>
                              )}
                              <div className="mt-0.5 text-[10px] text-slate-500">{it.reason}</div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <span className="font-mono text-[10px] text-slate-400">
                                {formatBytes(it.actualSize)}
                              </span>
                              <button
                                type="button"
                                onClick={async () => {
                                  await navigator.clipboard.writeText(it.sourceFileName);
                                  triggerCopiedPath(`audit-res:name:${it.sourceFileName}:${idx}`, 1600);
                                }}
                                title="复制文件名（用于网盘搜索）"
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                              >
                                {copiedIssuePath === `audit-res:name:${it.sourceFileName}:${idx}` ? (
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
                              {it.matchedCipherRelPath && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await navigator.clipboard.writeText(it.matchedCipherRelPath!);
                                    triggerCopiedPath(
                                      `audit-res:path:${it.matchedCipherRelPath}:${idx}`,
                                      1600
                                    );
                                  }}
                                  title="复制完整密文相对路径"
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                >
                                  {copiedIssuePath ===
                                  `audit-res:path:${it.matchedCipherRelPath}:${idx}` ? (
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
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Coverage Overview Bar (placed below Step 1 & Step 2 as result summary) */}
              <section className="glass-panel rounded-2xl p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Cloud className="h-4 w-4 text-slate-500" />
                      <h2 className="text-[14px] font-semibold text-slate-900">
                        历史累计抽检覆盖率（基准：批次 #{cloudAuditPlan.batchNumber}）
                      </h2>
                      <span className="rounded-full bg-slate-500/10 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                        {cloudAuditVerifying ? '抽检运行中...' : '静态统计 · 无运行中任务'}
                      </span>
                    </div>
                    <p className="mt-1 text-[12px] text-slate-500">
                      此处记录历次手动抽检的累计覆盖比例（并非卡住的进度条）；每次完成步骤 1、2 抽检一批文件后会自动向上累加。
                    </p>
                  </div>
                  <div className="text-right">
                    <div className="text-[20px] font-semibold leading-tight text-slate-900">
                      {cloudAuditPlan.coveragePercent}%
                    </div>
                    <div className="text-[11px] text-slate-500">
                      已实测 {cloudAuditPlan.verifiedCipherFiles} / {cloudAuditPlan.totalCipherFiles} 个文件
                    </div>
                  </div>
                </div>

                <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-200/80">
                  <div
                    className={`accent-progress-fill h-full rounded-full transition-all duration-500 ease-out ${
                      cloudAuditVerifying ? 'accent-progress-shimmer' : ''
                    }`}
                    style={{ width: `${Math.min(100, cloudAuditPlan.coveragePercent)}%` }}
                  />
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span>
                    关键元数据（钥匙与目录树）：已实测{' '}
                    <strong className="text-slate-700">
                      {cloudAuditPlan.verifiedCriticalMeta} / {cloudAuditPlan.totalCriticalMeta}
                    </strong>{' '}
                    个
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    {cloudAuditResult && (
                      <span>
                        本次抽检：<strong className="text-slate-700">{formatElapsedMs(cloudAuditResult.durationMs)}</strong>
                        （{formatBytes(cloudAuditResult.totalCheckedBytes)}）
                      </span>
                    )}
                    <span>
                      {cloudAuditPlan.lastAuditAt
                        ? `上次云端抽检：${formatDateTime(cloudAuditPlan.lastAuditAt)}`
                        : '尚未进行过云端实测抽检'}
                    </span>
                  </div>
                </div>
              </section>

              {/* Cloud File Retention / Safe-to-Delete Analyzer */}
              <section className="glass-panel rounded-2xl p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Trash2 className="h-4 w-4 text-slate-500" />
                      <h2 className="text-[14px] font-semibold text-slate-900">
                        云端文件留存 / 可删判定
                      </h2>
                      <span className="rounded-full bg-slate-500/10 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                        对照最新基准 · 归档表 · 历史删除记录
                      </span>
                    </div>
                    <p className="mt-1 text-[12px] text-slate-500">
                      从百度网盘下载任意可疑 <code className="font-mono">.c9r</code> / <code className="font-mono">.c9s</code> 文件或目录后在此分析：按 SHA-256 精确区分「<strong>必须保留</strong>（活跃/已归档/关键元数据）」、「<strong>可安全从网盘删除</strong>（历史已删旧密文）」与「<strong>未知需核实</strong>」。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={cloudDeleteAnalyzing}
                    onClick={() => void handleAnalyzeCloudDelete()}
                    className="btn-base btn-secondary shrink-0"
                  >
                    {cloudDeleteAnalyzing ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FileSearch className="h-3.5 w-3.5" />
                    )}
                    {cloudDeleteAnalyzing ? '正在计算 SHA-256...' : '选择网盘下载文件分析'}
                  </button>
                </div>

                {cloudDeleteResult && (
                  <div className="mt-4 space-y-3 border-t border-slate-900/6 pt-3.5">
                    <div className="grid grid-cols-3 gap-2.5 text-center">
                      <button
                        type="button"
                        onClick={() =>
                          setCloudDeleteFilter((prev) =>
                            prev === 'safe_to_delete' ? 'all' : 'safe_to_delete'
                          )
                        }
                        style={
                          cloudDeleteFilter === 'safe_to_delete'
                            ? { boxShadow: 'inset 0 0 0 1.5px #ef4444' }
                            : undefined
                        }
                        className="rounded-xl bg-red-50/80 p-2.5 transition-all hover:bg-red-50"
                      >
                        <div className="font-mono text-lg font-semibold text-red-700">
                          {cloudDeleteResult.safeToDeleteCount}
                        </div>
                        <div className="text-[11px] text-red-600">
                          可安全从网盘删除
                          {cloudDeleteResult.safeToDeleteBytes > 0
                            ? ` (${formatBytes(cloudDeleteResult.safeToDeleteBytes)})`
                            : ''}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setCloudDeleteFilter((prev) => (prev === 'keep' ? 'all' : 'keep'))
                        }
                        style={
                          cloudDeleteFilter === 'keep'
                            ? { boxShadow: 'inset 0 0 0 1.5px #10b981' }
                            : undefined
                        }
                        className="rounded-xl bg-emerald-50/80 p-2.5 transition-all hover:bg-emerald-50"
                      >
                        <div className="font-mono text-lg font-semibold text-emerald-700">
                          {cloudDeleteResult.keepCount}
                        </div>
                        <div className="text-[11px] text-emerald-600">必须保留（严禁删除）</div>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setCloudDeleteFilter((prev) => (prev === 'unknown' ? 'all' : 'unknown'))
                        }
                        style={
                          cloudDeleteFilter === 'unknown'
                            ? { boxShadow: 'inset 0 0 0 1.5px #f59e0b' }
                            : undefined
                        }
                        className="rounded-xl bg-amber-50/80 p-2.5 transition-all hover:bg-amber-50"
                      >
                        <div className="font-mono text-lg font-semibold text-amber-700">
                          {cloudDeleteResult.unknownCount}
                        </div>
                        <div className="text-[11px] text-amber-700">未知文件（需核实）</div>
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                      <span>
                        共分析 {cloudDeleteResult.totalScanned} 个文件 · 耗时{' '}
                        {formatElapsedMs(cloudDeleteResult.durationMs)}
                        {cloudDeleteResult.baselineBatchNumber
                          ? ` · 对照最新基准批次 #${cloudDeleteResult.baselineBatchNumber}`
                          : ''}
                      </span>
                      <div className="flex items-center gap-2">
                        {cloudDeleteFilter !== 'all' && (
                          <button
                            type="button"
                            onClick={() => setCloudDeleteFilter('all')}
                            className="rounded-md px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-900/5 hover:text-slate-800"
                          >
                            显示全部 ({cloudDeleteResult.totalScanned})
                          </button>
                        )}
                        {cloudDeleteResult.safeToDeleteCount > 0 && (
                          <button
                            type="button"
                            onClick={async () => {
                              const names = cloudDeleteResult.items
                                .filter((i) => i.verdict === 'safe_to_delete')
                                .map((i) => i.sourceFileName)
                                .join('\n');
                              await navigator.clipboard.writeText(names);
                              triggerCopiedPath('cloud-del-all', 1800);
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                          >
                            {copiedIssuePath === 'cloud-del-all' ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-600" />
                                已复制全部可删文件名
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制全部可删文件名
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>

                    {cloudDeleteResult.items.length > 0 && (
                      <div className="max-h-72 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/75 divide-y divide-slate-100">
                        {cloudDeleteResult.items
                          .filter(
                            (it) =>
                              cloudDeleteFilter === 'all' || it.verdict === cloudDeleteFilter
                          )
                          .map((it, idx) => {
                            const keepLabel =
                              it.keepReason === 'critical_meta'
                                ? '必须保留 · 关键元数据'
                                : it.keepReason === 'cloud_archived'
                                  ? '必须保留 · 云端已归档'
                                  : it.keepReason === 'pending_batch'
                                    ? '必须保留 · 待确认批次'
                                    : '必须保留 · 活跃文件';

                            return (
                              <div
                                key={`${it.sourceFileName}-${idx}`}
                                className="list-row-interactive flex items-center justify-between gap-3 px-3.5 py-2.5 text-[11px]"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                        it.verdict === 'safe_to_delete'
                                          ? 'bg-red-100 text-red-700'
                                          : it.verdict === 'keep'
                                            ? 'bg-emerald-100 text-emerald-700'
                                            : 'bg-amber-100 text-amber-800'
                                      }`}
                                    >
                                      {it.verdict === 'safe_to_delete'
                                        ? '可安全删除'
                                        : it.verdict === 'keep'
                                          ? keepLabel
                                          : '未知 · 需核实'}
                                    </span>
                                    <span
                                      className="truncate font-mono font-medium text-slate-800"
                                      title={it.matchedCipherRelPath ?? it.sourceFileName}
                                    >
                                      {it.sourceFileName}
                                    </span>
                                    <span className="shrink-0 font-mono text-[10px] text-slate-400">
                                      {formatBytes(it.actualSize)}
                                    </span>
                                    {it.matchedPlainName && (
                                      <span className="truncate rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                                        明文：{it.matchedPlainName}
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 text-[10.5px] text-slate-500">
                                    {it.reason}
                                  </div>
                                </div>
                                {(it.verdict === 'safe_to_delete' || it.verdict === 'unknown') && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      await navigator.clipboard.writeText(it.sourceFileName);
                                      triggerCopiedPath(`cdel:${it.sourceFileName}:${idx}`, 1600);
                                    }}
                                    className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                                  >
                                    {copiedIssuePath === `cdel:${it.sourceFileName}:${idx}` ? (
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
                                )}
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      )}

      {/* ==================== TAB 1: QUICK LOCAL RESTORE (AUTO-PLACE .c9r) ==================== */}
      {activeTab === 'quick_restore' && (
        <section className="glass-panel rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <FolderInput className="h-4 w-4 text-slate-500" />
                  <h2 className="text-[14px] font-semibold text-slate-900">
                    已下载密文自动归位（本机批量快速恢复）
                  </h2>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      isLocked
                        ? 'bg-emerald-500/12 text-emerald-700'
                        : 'bg-amber-500/15 text-amber-700'
                    }`}
                  >
                    {isLocked ? '需锁定 · 当前可用' : '需先锁定保险库'}
                  </span>
                </div>
                <p className="mt-1 text-[12px] text-slate-500">
                  从百度网盘下载好缺失的 .c9r 文件后，选择这些文件或整个下载目录，应用将按历史快照校验 SHA-256 并自动复制到原深层目录，绝不覆盖已有文件。
                </p>
              </div>
              <button
                type="button"
                disabled={placing || !isLocked}
                onClick={() => void handleAutoPlaceCiphers()}
                className="btn-base btn-primary"
              >
                {placing ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : isLocked ? (
                  <FolderInput className="h-3.5 w-3.5" />
                ) : (
                  <Lock className="h-3.5 w-3.5" />
                )}
                {placing
                  ? '正在校验并归位...'
                  : !isLocked
                    ? '请先锁定保险库再归位'
                    : '选择 .c9r 文件 / 目录自动归位'}
              </button>
            </div>

        {placeResult && (
          <div className="mt-4 space-y-2.5 border-t border-slate-900/6 pt-3.5">
            <div className="flex flex-wrap items-center gap-3 text-[12px]">
              <span className="font-semibold text-emerald-700">成功归位 {placeResult.placedCount}</span>
              <span className="text-slate-500">已存在跳过 {placeResult.skippedExistsCount}</span>
              {placeResult.corruptedCount > 0 && (
                <span className="font-medium text-amber-700">校验不符 {placeResult.corruptedCount}</span>
              )}
              {placeResult.unmatchedCount > 0 && (
                <span className="font-medium text-red-600">未匹配 {placeResult.unmatchedCount}</span>
              )}
            </div>
            {placeResult.items.length > 0 && (
              <div className="max-h-52 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/75 divide-y divide-slate-100">
                {placeResult.items.map((it, idx) => (
                  <div key={`${it.sourceFileName}-${idx}`} className="list-row-interactive flex items-center justify-between gap-3 px-3.5 py-2.5 text-[11px]">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-slate-800">{it.sourceFileName}</div>
                      {it.targetCipherRelPath && (
                        <div className="truncate font-mono text-[10px] text-slate-400">
                          → {it.targetCipherRelPath}
                        </div>
                      )}
                      <div className="text-[10px] text-slate-500">{it.reason}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={async () => {
                          const text = it.targetCipherRelPath ?? it.sourceFileName;
                          await navigator.clipboard.writeText(text);
                          triggerCopiedPath(`place:${text}:${idx}`, 1600);
                        }}
                        title={it.targetCipherRelPath ? '复制目标密文路径' : '复制文件名'}
                        className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                      >
                        {copiedIssuePath ===
                        `place:${it.targetCipherRelPath ?? it.sourceFileName}:${idx}` ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-600" />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            {it.targetCipherRelPath ? '复制路径' : '复制名'}
                          </>
                        )}
                      </button>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          it.status === 'placed'
                            ? 'bg-emerald-100 text-emerald-700'
                            : it.status === 'already_exists'
                              ? 'bg-slate-100 text-slate-600'
                              : it.status === 'corrupted'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-red-100 text-red-700'
                        }`}
                      >
                        {it.status === 'placed'
                          ? '已归位'
                          : it.status === 'already_exists'
                            ? '已跳过'
                            : it.status === 'corrupted'
                              ? '校验异常'
                              : '未匹配'}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
      )}

      {/* ==================== TAB 2: CIPHER INTEGRITY VERIFICATION ==================== */}
      {activeTab === 'cipher_verify' && (
        <div className="space-y-5">
          {/* Cipher Directory Integrity Verification */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-slate-500" />
                <h2 className="text-[14px] font-semibold text-slate-900">密文完整性核对</h2>
                <span className="rounded-full bg-slate-500/10 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                  {verifyTarget === 'local' ? '建议锁定后巡检' : '适用于云端下载 / 移动硬盘冷备核对'}
                </span>
              </div>

              {snapshots.length > 0 && (
                <div className="inline-flex items-center rounded-lg border border-slate-900/10 bg-white/60 p-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setVerifyTarget('local');
                      const next = reportsByTarget.local;
                      setReportFilter(next && next.issues.length === 0 ? 'ok' : 'all_issues');
                    }}
                    className={`inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                      verifyTarget === 'local'
                        ? 'accent-pill-active'
                        : 'border-transparent text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <HardDrive className="h-3 w-3" />
                    当前本地密文
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setVerifyTarget('external');
                      const next = reportsByTarget.external;
                      setReportFilter(next && next.issues.length === 0 ? 'ok' : 'all_issues');
                    }}
                    className={`inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                      verifyTarget === 'external'
                        ? 'accent-pill-active'
                        : 'border-transparent text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <FolderOpen className="h-3 w-3" />
                    外部恢复 / 冷备目录
                  </button>
                </div>
              )}
            </div>

        {snapshots.length === 0 ? (
          <p className="mt-3 text-[12px] text-slate-500">
            尚无已上传百度网盘的历史密文快照。请先在「网盘上传批次」中完成至少一次上传确认，建立基准快照。
          </p>
        ) : (
          <div className="mt-4 space-y-3">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-slate-600">对照的历史基准快照</label>
              <select
                value={selectedSnapshotId}
                onChange={(e) => setSelectedSnapshotId(e.target.value)}
                className="glass-input w-full px-3 py-2 text-[12px]"
              >
                {snapshots.map((s, idx) => (
                  <option key={s.snapshotId} value={s.snapshotId}>
                    批次 #{s.batchNumber}
                    {idx === 0 ? '（最新基准）' : ''} · {s.totalFiles} 个密文文件 ({formatBytes(s.totalBytes)}) · 确认于{' '}
                    {formatDateTime(s.confirmedAt)}
                    {s.userNote ? ` · ${s.userNote}` : ''}
                  </option>
                ))}
              </select>
              {verifyTarget === 'local' &&
                snapshots.length > 1 &&
                selectedSnapshotId &&
                selectedSnapshotId !== snapshots[0].snapshotId && (
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-500/8 px-2.5 py-1.5 text-[11px] text-amber-800">
                    <span>
                      当前对照的是历史旧快照，本地目录若在之后有过正常删改，核对结果会显示为缺失或哈希差异。
                    </span>
                    <button
                      type="button"
                      onClick={() => setSelectedSnapshotId(snapshots[0].snapshotId)}
                      className="shrink-0 font-medium text-amber-900 underline underline-offset-2 hover:opacity-80"
                    >
                      切回最新批次 #{snapshots[0].batchNumber}
                    </button>
                  </div>
                )}
            </div>

            {verifyTarget === 'external' && (
              <div>
                <label className="mb-1 block text-[12px] font-medium text-slate-600">
                  外部恢复 / 冷备密文目录（不可与当前正式保险库重合）
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={stagingDir}
                    onChange={(e) => setStagingDir(e.target.value)}
                    placeholder="选择从百度网盘下载或移动硬盘中的密文目录..."
                    className="glass-input flex-1 px-3 py-2 font-mono text-[12px]"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickStaging()}
                    className="btn-base btn-secondary h-auto py-2"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    选择目录
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {verifyTarget === 'local' ? (
                <span className="truncate font-mono text-[11px] text-slate-400" title={vault.cipherRootPath}>
                  目标目录：{vault.cipherRootPath}
                </span>
              ) : (
                <span className="text-[11px] text-slate-400">
                  逐文件核对 SHA-256，不会修改目录内的任何文件
                </span>
              )}
              <button
                type="button"
                disabled={verifying || (verifyTarget === 'external' && !stagingDir.trim())}
                onClick={() =>
                  void (verifyTarget === 'local' ? handleVerifyLocal() : handleVerifyStaging())
                }
                className="btn-base btn-primary shrink-0"
              >
                {verifying ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                {verifying
                  ? '正在并发校验 SHA-256...'
                  : verifyTarget === 'local'
                    ? '开始巡检本地密文'
                    : '开始校验外部目录'}
              </button>
            </div>

            {verifying && verifyProgress && verifyProgress.totalFiles > 0 && (
              <div className="space-y-1.5 rounded-xl border border-slate-200/80 bg-white/70 p-3">
                <div className="flex items-center justify-between text-[11px] text-slate-600">
                  <span>
                    已核对 {verifyProgress.processedFiles} / {verifyProgress.totalFiles} 个文件
                    （{formatBytes(verifyProgress.processedBytes)} / {formatBytes(verifyProgress.totalBytes)}）
                  </span>
                  <span className="font-mono font-medium text-slate-800">
                    {Math.min(
                      100,
                      Math.round((verifyProgress.processedFiles / verifyProgress.totalFiles) * 100)
                    )}
                    %
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80">
                  <div
                    className="accent-progress-fill accent-progress-shimmer h-full rounded-full transition-all duration-150"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round((verifyProgress.processedFiles / verifyProgress.totalFiles) * 100)
                      )}%`
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Verification Report */}
        {report && (
          <div className="mt-5 space-y-3 border-t border-slate-100 pt-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {report.overallStatus === 'ok' ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-red-600" />
                )}
                <span className="text-xs font-semibold text-slate-900">
                  {report.overallStatus === 'ok'
                    ? `校验通过（对照批次 #${report.batchNumber}）`
                    : `发现完整性异常（对照批次 #${report.batchNumber}）`}
                </span>
              </div>
              <span className="text-[11px] text-slate-400">{formatDateTime(report.createdAt)}</span>
            </div>

            <div className="grid grid-cols-4 gap-2.5 text-center">
              <button
                type="button"
                onClick={() =>
                  setReportFilter((prev) =>
                    prev === 'ok' && report.issues.length > 0 ? 'all_issues' : 'ok'
                  )
                }
                style={
                  reportFilter === 'ok'
                    ? { boxShadow: 'inset 0 0 0 1.5px #10b981' }
                    : undefined
                }
                className="rounded-xl bg-emerald-50 p-2.5 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 active:scale-[0.992]"
              >
                <div className="text-lg font-semibold text-emerald-700">{report.okCount}</div>
                <div className="text-[11px] text-emerald-600">
                  正常
                  {report.offloadedCount && report.offloadedCount > 0
                    ? ` (+${report.offloadedCount} 归档)`
                    : ''}
                  {report.systemNoiseCount && report.systemNoiseCount > 0
                    ? ` (+${report.systemNoiseCount} 系统缓存)`
                    : ''}
                </div>
              </button>
              <button
                type="button"
                onClick={() =>
                  setReportFilter((prev) => (prev === 'missing' ? 'all_issues' : 'missing'))
                }
                style={
                  reportFilter === 'missing'
                    ? { boxShadow: 'inset 0 0 0 1.5px #ef4444' }
                    : undefined
                }
                className="rounded-xl bg-red-50 p-2.5 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 active:scale-[0.992]"
              >
                <div className="text-lg font-semibold text-red-700">{report.missingCount}</div>
                <div className="text-[11px] text-red-600">缺失</div>
              </button>
              <button
                type="button"
                onClick={() =>
                  setReportFilter((prev) => (prev === 'corrupted' ? 'all_issues' : 'corrupted'))
                }
                style={
                  reportFilter === 'corrupted'
                    ? { boxShadow: 'inset 0 0 0 1.5px #f59e0b' }
                    : undefined
                }
                className="rounded-xl bg-amber-50 p-2.5 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 active:scale-[0.992]"
              >
                <div className="text-lg font-semibold text-amber-700">{report.corruptedCount}</div>
                <div className="text-[11px] text-amber-600">大小/哈希异常</div>
              </button>
              <button
                type="button"
                onClick={() =>
                  setReportFilter((prev) => (prev === 'extra' ? 'all_issues' : 'extra'))
                }
                style={
                  reportFilter === 'extra'
                    ? { boxShadow: 'inset 0 0 0 1.5px rgba(148, 163, 184, 0.85)' }
                    : undefined
                }
                className="rounded-xl bg-slate-100 p-2.5 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 active:scale-[0.992]"
              >
                <div className="text-lg font-semibold text-slate-700">{report.extraCount}</div>
                <div className="text-[11px] text-slate-500">额外文件</div>
              </button>
            </div>

            {(() => {
              const rows =
                reportFilter === 'ok'
                  ? (report.okItems ?? []).map((ok) => ({
                      cipherRelPath: ok.cipherRelPath,
                      status: 'ok' as const,
                      isCriticalMeta: ok.isCriticalMeta,
                      reason: `文件大小与 SHA-256 校验一致（${formatBytes(ok.fileSize)}）`
                    }))
                  : report.issues.filter((iss) =>
                      reportFilter === 'all_issues' ? true : iss.status === reportFilter
                    );

              const emptyLabel =
                reportFilter === 'ok'
                  ? '当前无校验通过的正常文件'
                  : reportFilter === 'missing'
                    ? '当前无缺失文件'
                    : reportFilter === 'corrupted'
                      ? '当前无大小或哈希异常文件'
                      : reportFilter === 'extra'
                        ? '当前无额外文件'
                        : '当前无异常记录';

              return (
                <div className="max-h-[344px] overflow-y-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 z-10 border-b border-slate-100 bg-slate-50 text-[11px] text-slate-500">
                      <tr>
                        <th className="px-3 py-2">状态</th>
                        <th className="px-3 py-2">密文路径</th>
                        <th className="px-3 py-2">说明</th>
                        <th className="px-3 py-2 text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {rows.map((row, idx) => (
                        <tr key={`${row.status}-${row.cipherRelPath}-${idx}`} className="list-row-interactive">
                          <td className="px-3 py-2">
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                row.status === 'ok'
                                  ? 'bg-emerald-100 text-emerald-700'
                                  : row.status === 'missing'
                                    ? 'bg-red-100 text-red-700'
                                    : row.status === 'corrupted'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {row.status === 'ok'
                                ? '正常'
                                : row.status === 'missing'
                                  ? '缺失'
                                  : row.status === 'corrupted'
                                    ? '异常'
                                    : '额外'}
                            </span>
                          </td>
                          <td
                            title={row.cipherRelPath}
                            className="max-w-xs truncate px-3 py-2 font-mono text-[11px] text-slate-800"
                          >
                            {row.cipherRelPath}
                            {row.isCriticalMeta && (
                              <span
                                className={`ml-1.5 rounded px-1 py-0.5 font-sans text-[9px] ${
                                  row.status === 'ok'
                                    ? 'bg-purple-50 text-purple-700'
                                    : 'bg-red-600 text-white'
                                }`}
                              >
                                关键元数据
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-[11px] text-slate-600">{row.reason}</td>
                          <td className="px-3 py-2 text-right">
                            <button
                              type="button"
                              onClick={async () => {
                                await navigator.clipboard.writeText(row.cipherRelPath);
                                triggerCopiedPath(row.cipherRelPath, 1600);
                              }}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                            >
                              {copiedIssuePath === row.cipherRelPath ? (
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
                          </td>
                        </tr>
                      ))}
                      {rows.length === 0 && (
                        <tr>
                          <td colSpan={4} className="py-8 text-center text-xs text-slate-400">
                            {emptyLabel}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              );
            })()}

            {report.overallStatus !== 'ok' && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-900/6 bg-slate-50/80 px-3.5 py-2.5 text-[11px] text-slate-600">
                <span>
                  {verifyTarget === 'local' &&
                  snapshots[0] &&
                  report.batchNumber !== snapshots[0].batchNumber
                    ? `提示：本次对照的是历史批次 #${report.batchNumber}（最新为 #${snapshots[0].batchNumber}），差异可能来自后续正常删改。`
                    : '提示：若为本地正常增删改，请到「网盘上传批次」同步更新基准；若为误删或损坏，可从网盘下载对应 .c9r 后使用「本机快速恢复」归位。'}
                </span>
                {report.missingCount + report.corruptedCount > 0 && (
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        const paths = report.issues
                          .filter((i) => i.status === 'missing' || i.status === 'corrupted')
                          .map((i) => i.cipherRelPath)
                          .join('\n');
                        if (!paths) return;
                        await navigator.clipboard.writeText(paths);
                        triggerCopiedPath('__ALL__', 1600);
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                    >
                      {copiedIssuePath === '__ALL__' ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600" />
                          已复制全部异常路径
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          复制全部异常路径
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('quick_restore')}
                      className="accent-link inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium"
                    >
                      前往本机快速恢复 →
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

          {/* Cryptomator Topology Sanity Check */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Activity className="h-4 w-4 text-slate-500" />
                  <h2 className="text-[14px] font-semibold text-slate-900">
                    Cryptomator 拓扑结构健康体检
                  </h2>
                  <span className="rounded-full bg-slate-500/10 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                    无需快照 · 秒级扫描
                  </span>
                </div>
                <p className="mt-1 text-[12px] text-slate-500">
                  自动排查网盘同步/手动拖拽产生的冲突副本（如 <code className="font-mono">dir (1).c9r</code>）、0 字节或截断密文、残缺长文件名 <code className="font-mono">.c9s</code> 配对以及缺失的主密钥或 <code className="font-mono">dirid.c9r</code>。
                </p>
              </div>
              <button
                type="button"
                disabled={topologyChecking || (verifyTarget === 'external' && !stagingDir.trim())}
                onClick={() => void handleTopologyCheck()}
                className="btn-base btn-secondary shrink-0"
              >
                {topologyChecking ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Activity className="h-3.5 w-3.5" />
                )}
                {topologyChecking
                  ? '正在扫描结构...'
                  : verifyTarget === 'external' && stagingDir.trim()
                    ? '体检外部目录结构'
                    : '体检本地密文结构'}
              </button>
            </div>

            {topologyReport && (
              <div className="mt-4 space-y-3 border-t border-slate-900/6 pt-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <div className="flex items-center gap-2">
                    {topologyReport.status === 'healthy' ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <AlertTriangle
                        className={`h-4 w-4 ${
                          topologyReport.status === 'critical' ? 'text-red-600' : 'text-amber-600'
                        }`}
                      />
                    )}
                    <span className="font-semibold text-slate-900">
                      {topologyReport.status === 'healthy'
                        ? '拓扑结构健康，未发现高危异常'
                        : topologyReport.status === 'critical'
                          ? `发现 ${topologyReport.criticalCount} 项高危结构异常，${topologyReport.warningCount} 项警告`
                          : `发现 ${topologyReport.warningCount} 项结构提醒`}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-400">
                    共扫描 {topologyReport.scannedFiles} 个文件 · 关键元数据 {topologyReport.criticalMetaCount} 个（{formatBytes(topologyReport.criticalMetaBytes)}）
                  </span>
                </div>

                {topologyReport.issues.length > 0 && (
                  <div className="max-h-60 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/75 divide-y divide-slate-100">
                    {topologyReport.issues.map((iss, idx) => (
                      <div
                        key={`${iss.code}-${iss.cipherRelPath}-${idx}`}
                        className="list-row-interactive flex items-center justify-between gap-3 px-3.5 py-2.5 text-[11px]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                iss.severity === 'critical'
                                  ? 'bg-red-100 text-red-700'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {iss.severity === 'critical' ? '高危' : '警告'}
                            </span>
                            <span className="truncate font-mono text-slate-800" title={iss.cipherRelPath}>
                              {iss.cipherRelPath}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[10px] text-slate-500">{iss.reason}</div>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            await navigator.clipboard.writeText(iss.cipherRelPath);
                            triggerCopiedPath(`topo:${iss.cipherRelPath}`, 1600);
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                        >
                          {copiedIssuePath === `topo:${iss.cipherRelPath}` ? (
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
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Vault Skeleton Emergency Backup */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Archive className="h-4 w-4 text-slate-500" />
                  <h2 className="text-[14px] font-semibold text-slate-900">
                    保险库骨架急救包（防全盘失联冷备）
                  </h2>
                  <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                    零明文 · 仅几 MB
                  </span>
                </div>
                <p className="mt-1 text-[12px] text-slate-500">
                  仅打包主密钥与全部目录结构元数据（<code className="font-mono">.cryptomator / dir.c9r / dirid.c9r / name.c9s</code>）为 <code className="font-mono">.mvskeleton</code>，不含任何明文。冷备到 U 盘或第二网盘后，即便网盘元数据损坏也能无损恢复整棵目录树。
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={skeletonBusy}
                  onClick={() => void handleExportSkeleton()}
                  className="btn-base btn-primary"
                >
                  {skeletonBusy ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  导出骨架急救包
                </button>
                <button
                  type="button"
                  disabled={skeletonBusy || (verifyTarget === 'local' && !isLocked)}
                  onClick={() => void handleRestoreSkeleton()}
                  className="btn-base btn-secondary"
                  title={
                    verifyTarget === 'local' && !isLocked
                      ? '恢复到当前保险库前请先锁定'
                      : '仅补齐缺失的元数据文件，绝不覆盖已有文件'
                  }
                >
                  {verifyTarget === 'local' && !isLocked ? (
                    <Lock className="h-3.5 w-3.5" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  {verifyTarget === 'external' && stagingDir.trim()
                    ? '补齐外部目录骨架'
                    : '补齐缺失骨架'}
                </button>
              </div>
            </div>

            {skeletonExportResult && (
              <div className="mt-3 rounded-xl border border-emerald-200/80 bg-emerald-50/50 px-3 py-2 text-[11px] text-emerald-800">
                最近导出：{skeletonExportResult.fileCount} 个关键元数据（原始 {formatBytes(skeletonExportResult.rawBytes)} → 压缩后 {formatBytes(skeletonExportResult.archiveBytes)}）
              </div>
            )}

            {skeletonRestoreResult && (
              <div className="mt-3 rounded-xl border border-slate-200/80 bg-white/70 px-3 py-2 text-[11px] text-slate-700">
                骨架来源「{skeletonRestoreResult.archiveVaultName}」：共 {skeletonRestoreResult.totalInArchive} 项，
                <span className="font-semibold text-emerald-700">
                  新补齐 {skeletonRestoreResult.restoredCount} 项
                </span>
                ，已存在跳过 {skeletonRestoreResult.skippedExistsCount} 项
                {skeletonRestoreResult.corruptedInArchiveCount > 0 && (
                  <span className="font-semibold text-red-600">
                    ，包内校验异常 {skeletonRestoreResult.corruptedInArchiveCount} 项
                  </span>
                )}
                。
              </div>
            )}
          </section>
        </div>
      )}

      {/* ==================== TAB 2: UNLOCKED STATE (MEDIA SPOT CHECK & INDEX) ==================== */}
      {activeTab === 'unlocked_media' && (
        <div className="space-y-5">
          {/* Post-Unlock Media Spot Check */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <FileSearch className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[14px] font-semibold text-slate-900">媒体可读性抽查</h2>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        !isLocked
                          ? 'bg-emerald-500/12 text-emerald-700'
                          : 'bg-amber-500/15 text-amber-700'
                      }`}
                    >
                      {!isLocked ? '需解锁 · 当前可用' : '需先解锁保险库'}
                    </span>
                  </div>
                  <p className="mt-1 text-[12px] text-slate-500">
                    随机抽查当前保险库挂载盘（{vault.mountPointPath}）中最多 {spotCheckSampleLimit} 份图片/视频，执行<strong>全文件 SHA-256 哈希核对</strong>（强制校验每个 32 KiB 密文分块）与解码可读性验证。
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isLocked || spotChecking}
                onClick={() => void handleSpotCheck()}
                className="btn-base btn-primary shrink-0"
              >
                {spotChecking ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : isLocked ? (
                  <Lock className="h-3.5 w-3.5" />
                ) : (
                  <FileSearch className="h-3.5 w-3.5" />
                )}
                {isLocked ? '请先解锁保险库' : spotChecking ? '抽查中...' : '开始抽查'}
              </button>
            </div>

            {spotChecking && spotCheckProgress && (
              <div className="mt-3 space-y-1.5 rounded-xl border border-slate-200/80 bg-white/70 p-3">
                <div className="flex items-center justify-between gap-3 text-[11px] text-slate-600">
                  <span className="min-w-0 truncate">
                    {spotCheckProgress.phase === 'discovering' || spotCheckProgress.totalFiles === 0 ? (
                      '正在遍历挂载目录并随机抽取样本...'
                    ) : (
                      <>
                        已抽查 {spotCheckProgress.processedFiles} / {spotCheckProgress.totalFiles} 份
                        {spotCheckProgress.currentFileName && (
                          <span
                            className="ml-1.5 font-mono text-slate-500"
                            title={spotCheckProgress.currentFileName}
                          >
                            · {spotCheckProgress.currentFileName}
                          </span>
                        )}
                      </>
                    )}
                  </span>
                  <span className="shrink-0 font-mono font-medium text-slate-800">
                    {spotCheckProgress.phase === 'checking' && spotCheckProgress.totalFiles > 0
                      ? `${Math.min(
                          100,
                          Math.round(
                            (spotCheckProgress.processedFiles / spotCheckProgress.totalFiles) * 100
                          )
                        )}%`
                      : '准备中'}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80">
                  <div
                    className="accent-progress-fill accent-progress-shimmer h-full rounded-full transition-all duration-150"
                    style={{
                      width:
                        spotCheckProgress.phase === 'checking' && spotCheckProgress.totalFiles > 0
                          ? `${Math.max(
                              6,
                              Math.min(
                                100,
                                Math.round(
                                  (spotCheckProgress.processedFiles /
                                    spotCheckProgress.totalFiles) *
                                    100
                                )
                              )
                            )}%`
                          : '15%'
                    }}
                  />
                </div>
              </div>
            )}

            {spotResult && !spotChecking && (
              <div className="mt-3 space-y-1.5 rounded-xl border border-slate-200/80 bg-white/70 p-3 text-[12px]">
                <div>
                  共发现 {spotResult.totalFound} 个媒体文件，抽查 {spotResult.checkedCount} 个：
                  <span className="font-semibold text-emerald-700"> {spotResult.readableCount} 个全部通过</span>
                  {spotResult.hashVerifiedCount > 0 && (
                    <span className="text-slate-600">
                      （其中 {spotResult.hashVerifiedCount} 个已完成全内容 SHA-256 校验）
                    </span>
                  )}
                  {spotResult.unreadableCount > 0 && (
                    <span className="font-semibold text-red-600">
                      ，{spotResult.unreadableCount} 个异常
                    </span>
                  )}
                </div>
                {spotResult.hashMismatchPaths.length > 0 && (
                  <div className="text-[11px] text-amber-800">
                    <span className="font-medium">全内容 SHA-256 不一致或解密读取失败：</span>
                    <ul className="mt-1 space-y-1 font-mono text-red-700">
                      {spotResult.hashMismatchPaths.map((p) => (
                        <li key={`hash-${p}`} className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate" title={p}>
                            • {p}
                          </span>
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard.writeText(p);
                              triggerCopiedPath(`spot-hash:${p}`, 1600);
                            }}
                            title="复制路径"
                            className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-sans text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                          >
                            {copiedIssuePath === `spot-hash:${p}` ? (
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
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {spotResult.unreadablePaths.length > 0 && (
                  <ul className="mt-1 space-y-1 font-mono text-[11px] text-red-700">
                    {spotResult.unreadablePaths.map((p) => (
                      <li key={p} className="flex items-center justify-between gap-2">
                        <span className="min-w-0 truncate" title={p}>
                          • {p}
                        </span>
                        <button
                          type="button"
                          onClick={async () => {
                            await navigator.clipboard.writeText(p);
                            triggerCopiedPath(`spot-unread:${p}`, 1600);
                          }}
                          title="复制路径"
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-sans text-[10.5px] text-slate-600 transition-colors hover:bg-slate-50"
                        >
                          {copiedIssuePath === `spot-unread:${p}` ? (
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
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          {/* Low-Frequency Full Index Rebuild (requires unlocked vault) */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[14px] font-semibold text-slate-900">强制重建全量媒体索引</h2>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        !isLocked
                          ? 'bg-emerald-500/12 text-emerald-700'
                          : 'bg-amber-500/15 text-amber-700'
                      }`}
                    >
                      {!isLocked ? '需解锁 · 当前可用' : '需先解锁保险库'}
                    </span>
                  </div>
                  <p className="mt-1 text-[12px] text-slate-500">
                    仅在怀疑缩略图损坏或文件内容变动但修改时间未变时使用；将强制重算全部文件哈希与缩略图（保留已有标签、收藏与上传状态）。
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isLocked || rebuildSpinning}
                onClick={() => setConfirmDialog('rebuild')}
                className="btn-base btn-primary shrink-0"
              >
                {rebuildSpinning ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : isLocked ? (
                  <Lock className="h-3.5 w-3.5" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {isLocked ? '请先解锁保险库' : rebuildSpinning ? '正在重建...' : '重建全量索引'}
              </button>
            </div>
          </section>
        </div>
      )}

      {/* ==================== TAB 3: UNIVERSAL (DB BACKUP & MIGRATION) ==================== */}
      {activeTab === 'migration' && (
        <section className="glass-panel rounded-2xl p-5">
          <div className="flex flex-wrap items-center gap-2">
            <DatabaseBackup className="h-4 w-4 text-slate-500" />
            <h2 className="text-[14px] font-semibold text-slate-900">换机迁移与加密数据库备份</h2>
            <span className="accent-soft-badge rounded-full px-2 py-0.5 text-[10px] font-medium">
              锁定 / 解锁均可使用
            </span>
          </div>
          <p className="mt-1 text-[12px] text-slate-500">
            使用自定义迁移口令（scrypt + AES-256-GCM）导出 `.mvbackup` 用于换新 Mac 迁移保险库配置、标签、收藏与批次账本。
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="输入迁移加密口令（至少 6 位）"
              className="glass-input h-8 w-64 px-3 text-[12px]"
            />
            <button
              type="button"
              disabled={dbBusy}
              onClick={() => void handleExportDb()}
              className="btn-base btn-primary"
            >
              <Download className="h-3.5 w-3.5" />
              导出加密备份
            </button>
            <button
              type="button"
              disabled={dbBusy}
              onClick={() => {
                if (!passphrase) {
                  setNotice({ type: 'error', text: '请输入导出备份时设置的加密口令' });
                  return;
                }
                setConfirmDialog('import_db');
              }}
              className="btn-base btn-secondary"
            >
              <Upload className="h-3.5 w-3.5" />
              导入备份还原
            </button>
          </div>
        </section>
      )}

      {/* ==================== UNIFIED SCENARIO & METHOD GUIDE FOR ACTIVE MODE ==================== */}
      <section className="glass-panel rounded-2xl px-5 py-4">
        <button
          type="button"
          onClick={() => setShowModeScenarios((prev) => !prev)}
          className="flex w-full items-center justify-between gap-3 text-left"
        >
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-900/[0.06] text-slate-600">
              <BookOpen className="h-3.5 w-3.5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-slate-900">
                  适用场景与操作方法
                </span>
                <span className="rounded-full bg-slate-900/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-slate-600">
                  {MODE_SCENARIOS[activeTab].items.length} 个典型场景
                </span>
              </div>
              <p className="mt-0.5 text-[11.5px] text-slate-500">
                {MODE_SCENARIOS[activeTab].subtitle}
              </p>
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-slate-500">
            {showModeScenarios ? '收起' : '展开查看'}
            {showModeScenarios ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </span>
        </button>

        {showModeScenarios && (
          <div className="mt-3.5 grid grid-cols-1 gap-3 border-t border-slate-900/6 pt-3.5 md:grid-cols-2">
            {MODE_SCENARIOS[activeTab].items.map((sc, idx) => (
              <div
                key={sc.title}
                className="rounded-xl border border-slate-900/6 bg-white/55 p-3.5"
              >
                <div className="flex items-center gap-2">
                  <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-slate-900/[0.07] font-mono text-[10.5px] font-semibold text-slate-700">
                    0{idx + 1}
                  </span>
                  <div className="text-[12px] font-semibold text-slate-900">{sc.title}</div>
                </div>
                <p className="mt-2 text-[11.5px] leading-relaxed text-slate-600">
                  {renderHighlightedGuideText(sc.method)}
                </p>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={confirmDialog === 'rebuild'}
        tone="warning"
        title="确认强制重建全量媒体索引？"
        description="将对当前保险库内所有照片和视频重新计算内容 SHA-256 并重新生成加密缩略图，媒体数量较大时可能需要较长时间。"
        details={[
          '不会修改硬盘上的任何原始媒体或密文文件',
          '已有标签、收藏、批次账本与上传状态均会完整保留'
        ]}
        confirmLabel="确认重建全量索引"
        busy={rebuildSpinning}
        busyLabel="正在启动重建..."
        onCancel={() => {
          if (!rebuildSpinning) setConfirmDialog(null);
        }}
        onConfirm={async () => {
          setRebuildSpinning(true);
          try {
            await Promise.all([
              Promise.resolve(onRebuildIndex()),
              new Promise((r) => setTimeout(r, 600))
            ]);
            setConfirmDialog(null);
          } finally {
            setRebuildSpinning(false);
          }
        }}
      />

      <ConfirmDialog
        open={confirmDialog === 'import_db'}
        tone="danger"
        title="确认导入加密备份并覆盖当前数据库？"
        description="此操作会用所选 .mvbackup 备份文件中的全部保险库配置、标签、收藏与密文批次记录，完整替换当前本机管理数据库。"
        details={[
          '建议先导出当前数据库作为安全备份，以防误覆盖最新记录',
          '不会修改硬盘上的 Cryptomator 密文与原始媒体文件'
        ]}
        confirmLabel="选择备份文件并还原"
        busy={dbBusy}
        busyLabel="正在导入还原..."
        onCancel={() => {
          if (!dbBusy) setConfirmDialog(null);
        }}
        onConfirm={async () => {
          await handleImportDb();
          setConfirmDialog(null);
        }}
      />
    </div>
  );
};
