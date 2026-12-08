import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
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
  Upload,
  Wrench,
  X
} from 'lucide-react';
import type {
  AutoPlaceCipherResult,
  ConfirmedSnapshotInfo,
  SpotCheckResult,
  VaultWithStatus,
  VerificationReport
} from '@shared/types';
import { formatBytes, formatDateTime } from '../utils/format';
import { ConfirmDialog } from './ConfirmDialog';

interface RestoreVerifyViewProps {
  vault: VaultWithStatus;
  spotCheckSampleLimit: number;
  onRebuildIndex: () => void;
  onDatabaseImported: () => Promise<void>;
}

export const RestoreVerifyView: React.FC<RestoreVerifyViewProps> = ({
  vault,
  spotCheckSampleLimit,
  onRebuildIndex,
  onDatabaseImported
}) => {
  const [snapshots, setSnapshots] = useState<ConfirmedSnapshotInfo[]>([]);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string>('');
  const [verifyTarget, setVerifyTarget] = useState<'local' | 'external'>('local');
  const [stagingDir, setStagingDir] = useState<string>('');

  const [verifying, setVerifying] = useState(false);
  const [spotChecking, setSpotChecking] = useState(false);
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
  const [confirmDialog, setConfirmDialog] = useState<'rebuild' | 'import_db' | null>(null);
  const [placeResult, setPlaceResult] = useState<AutoPlaceCipherResult | null>(null);
  const [copiedIssuePath, setCopiedIssuePath] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    type: 'success' | 'error';
    text: string;
    revealPath?: string;
  } | null>(null);

  const isLocked = vault.lockState !== 'unlocked';
  const [activeTab, setActiveTab] = useState<
    'quick_restore' | 'cipher_verify' | 'unlocked_media' | 'migration'
  >('quick_restore');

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

  const loadData = useCallback(async () => {
    const snaps = await window.mediaVault.listConfirmedSnapshots(vault.id);
    setSnapshots(snaps);
    setSelectedSnapshotId((prev) =>
      prev && snaps.some((s) => s.snapshotId === prev) ? prev : snaps[0]?.snapshotId ?? ''
    );
  }, [vault.id]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handlePickStaging = async () => {
    const dir = await window.mediaVault.pickDirectory('选择从云端下载的独立恢复暂存目录');
    if (dir) setStagingDir(dir);
  };

  const handleVerifyStaging = async () => {
    if (!selectedSnapshotId || !stagingDir.trim()) return;
    setVerifying(true);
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
    }
  };

  const handleVerifyLocal = async () => {
    if (!selectedSnapshotId) return;
    setVerifying(true);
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
    }
  };

  const handleSpotCheck = async () => {
    if (isLocked) return;
    setSpotChecking(true);
    setNotice(null);
    try {
      const res = await window.mediaVault.spotCheckRestoredMedia(
        vault.mountPointPath,
        spotCheckSampleLimit
      );
      setSpotResult(res);
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : '媒体抽查失败' });
    } finally {
      setSpotChecking(false);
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
            按使用场景清晰分区：支持本机密文自动归位、SHA-256 完整性核对、解锁后媒体抽查重建与换机迁移。
          </p>
        </div>

        {/* Segmented Tab Switcher by Scenario */}
        <div className="glass-segmented inline-flex flex-wrap items-center gap-1 rounded-xl p-1">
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
              <div className="max-h-52 overflow-y-auto rounded-xl border border-slate-200/80 bg-white/70 divide-y divide-slate-100">
                {placeResult.items.map((it, idx) => (
                  <div key={`${it.sourceFileName}-${idx}`} className="list-row-interactive flex items-center justify-between gap-3 px-3 py-2 text-[11px]">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-slate-800">{it.sourceFileName}</div>
                      {it.targetCipherRelPath && (
                        <div className="truncate font-mono text-[10px] text-slate-400">
                          → {it.targetCipherRelPath}
                        </div>
                      )}
                      <div className="text-[10px] text-slate-500">{it.reason}</div>
                    </div>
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
                  ? '正在逐文件校验 SHA-256...'
                  : verifyTarget === 'local'
                    ? '开始巡检本地密文'
                    : '开始校验外部目录'}
              </button>
            </div>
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
                <div className="text-[11px] text-emerald-600">正常</div>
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
                                setCopiedIssuePath(row.cipherRelPath);
                                setTimeout(() => setCopiedIssuePath(null), 1600);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-600 hover:bg-slate-50"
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
                        setCopiedIssuePath('__ALL__');
                        setTimeout(() => setCopiedIssuePath(null), 1600);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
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
        </div>
      )}

      {/* ==================== TAB 2: UNLOCKED STATE (MEDIA SPOT CHECK & INDEX) ==================== */}
      {activeTab === 'unlocked_media' && (
        <div className="space-y-5">
          {/* Post-Unlock Media Spot Check */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <FileSearch className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                <div>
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
                    随机抽查当前保险库挂载盘（{vault.mountPointPath}）中最多 {spotCheckSampleLimit} 份图片/视频，验证文件是否可正常解码读取。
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

            {spotResult && (
              <div className="mt-3 rounded-xl border border-slate-200/80 bg-white/70 p-3 text-[12px]">
                共发现 {spotResult.totalFound} 个媒体文件，抽查 {spotResult.checkedCount} 个：
                <span className="font-semibold text-emerald-700"> {spotResult.readableCount} 个可正常读取</span>
                {spotResult.unreadableCount > 0 && (
                  <span className="font-semibold text-red-600">
                    ，{spotResult.unreadableCount} 个无法解码读取
                  </span>
                )}
                {spotResult.unreadablePaths.length > 0 && (
                  <ul className="mt-2 space-y-1 font-mono text-[11px] text-red-700">
                    {spotResult.unreadablePaths.map((p) => (
                      <li key={p}>• {p}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>

          {/* Low-Frequency Full Index Rebuild (requires unlocked vault) */}
          <section className="glass-panel rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                <div>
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
        onCancel={() => setConfirmDialog(null)}
        onConfirm={async () => {
          setConfirmDialog(null);
          setRebuildSpinning(true);
          try {
            await Promise.all([
              Promise.resolve(onRebuildIndex()),
              new Promise((r) => setTimeout(r, 600))
            ]);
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
        onCancel={() => setConfirmDialog(null)}
        onConfirm={async () => {
          setConfirmDialog(null);
          await handleImportDb();
        }}
      />
    </div>
  );
};
