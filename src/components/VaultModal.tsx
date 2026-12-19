import React, { useEffect, useMemo, useState } from 'react';
import { Check, FolderOpen, X } from 'lucide-react';
import type { CreateVaultInput, MountPrefixDefaults, VaultWithStatus } from '@shared/types';
import { useEscClose } from '../utils/escManager';

interface VaultModalProps {
  initial?: VaultWithStatus | null;
  onClose: () => void;
  onSubmit: (input: CreateVaultInput, editId?: string) => Promise<void>;
}

type MountMode = 'fuse_t' | 'webdav' | 'custom';

function extractPathBasename(p: string): string {
  const cleaned = p.trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function isBareMountPrefix(p: string, defaults: MountPrefixDefaults | null): boolean {
  const cleaned = p.trim().replace(/\/+$/, '');
  if (!cleaned) return true;
  if (cleaned === '/Volumes') return true;
  if (defaults) {
    if (cleaned === defaults.fuseTPrefix.replace(/\/+$/, '')) return true;
    if (cleaned === defaults.webdavPrefix.replace(/\/+$/, '')) return true;
  }
  return cleaned.endsWith('/Cryptomator/mnt');
}

export const VaultModal: React.FC<VaultModalProps> = ({ initial, onClose, onSubmit }) => {
  const [name, setName] = useState(initial?.name ?? '我的媒体保险库');
  const [cipherRootPath, setCipherRootPath] = useState(initial?.cipherRootPath ?? '');
  const [prefixDefaults, setPrefixDefaults] = useState<MountPrefixDefaults | null>(null);
  const [mountMode, setMountMode] = useState<MountMode>('webdav');
  const [mountDriveName, setMountDriveName] = useState(() => {
    const raw = initial?.mountPointPath?.trim() ?? '';
    if (raw.startsWith('/Volumes/')) {
      return raw.slice('/Volumes/'.length).replace(/^\/+/, '');
    }
    return '';
  });
  const [customMountPath, setCustomMountPath] = useState(initial?.mountPointPath ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const userEditedMountRef = React.useRef(false);

  useEscClose(true, onClose, saving);

  useEffect(() => {
    let active = true;
    void window.mediaVault.getMountPrefixDefaults().then((defaults) => {
      if (!active) return;
      setPrefixDefaults(defaults);
      if (userEditedMountRef.current) return;

      if (initial?.mountPointPath) {
        const raw = initial.mountPointPath.trim();
        if (raw.startsWith(defaults.fuseTPrefix)) {
          setMountMode('fuse_t');
          setMountDriveName(raw.slice(defaults.fuseTPrefix.length).replace(/^\/+/, ''));
        } else if (raw.startsWith(defaults.webdavPrefix)) {
          setMountMode('webdav');
          setMountDriveName(raw.slice(defaults.webdavPrefix.length).replace(/^\/+/, ''));
        } else {
          setMountMode('custom');
          setCustomMountPath(raw);
          const fallbackName = extractPathBasename(raw) || extractPathBasename(initial.cipherRootPath);
          if (fallbackName) setMountDriveName(fallbackName);
        }
      } else {
        setMountMode(defaults.fuseTInstalled ? 'fuse_t' : 'webdav');
      }
    });
    return () => {
      active = false;
    };
  }, [initial]);

  const resolvedMountPath = useMemo(() => {
    if (mountMode === 'custom') {
      return customMountPath.trim();
    }
    const cleanDrive = mountDriveName.trim().replace(/^\/+/, '');
    const prefix =
      mountMode === 'fuse_t'
        ? (prefixDefaults?.fuseTPrefix ?? '')
        : (prefixDefaults?.webdavPrefix ?? '/Volumes/');
    return `${prefix}${cleanDrive}`;
  }, [mountMode, mountDriveName, customMountPath, prefixDefaults]);

  const switchMountMode = (nextMode: MountMode) => {
    userEditedMountRef.current = true;
    setError(null);
    if (nextMode === 'custom') {
      if (resolvedMountPath && !isBareMountPrefix(resolvedMountPath, prefixDefaults)) {
        setCustomMountPath(resolvedMountPath);
      } else if (isBareMountPrefix(customMountPath, prefixDefaults)) {
        setCustomMountPath('');
      }
      setMountMode('custom');
      return;
    }

    if (!mountDriveName.trim()) {
      const fromCustom = !isBareMountPrefix(customMountPath, prefixDefaults)
        ? extractPathBasename(customMountPath)
        : '';
      const inferred =
        fromCustom ||
        extractPathBasename(cipherRootPath) ||
        (name.trim() && name.trim() !== '我的媒体保险库' ? name.trim() : '');
      if (inferred) {
        setMountDriveName(inferred);
      }
    }
    setMountMode(nextMode);
  };

  const pickCipherDir = async () => {
    const picked = await window.mediaVault.pickDirectory('选择 Cryptomator 本地密文目录');
    if (!picked) return;
    setCipherRootPath(picked);
    const folderName = extractPathBasename(picked);
    if (folderName) {
      if (!initial && (!name.trim() || name.trim() === '我的媒体保险库')) {
        setName(folderName);
      }
      if (!mountDriveName.trim()) {
        setMountDriveName(folderName);
      }
    }
  };

  const pickCustomMountDir = async () => {
    const picked = await window.mediaVault.pickDirectory('选择 Cryptomator 解锁后的挂载目录');
    if (picked) {
      setCustomMountPath(picked);
      setError(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedMount = resolvedMountPath.trim();
    const emptyDrive = mountMode !== 'custom' && !mountDriveName.trim();
    if (!name.trim() || !cipherRootPath.trim() || !trimmedMount || emptyDrive) {
      setError('请完整填写保险库名称、本地密文目录和解锁后的挂载目录名称');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit(
        {
          name: name.trim(),
          cipherRootPath: cipherRootPath.trim(),
          mountPointPath: trimmedMount
        },
        initial?.id
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const shortPrefixLabel =
    mountMode === 'fuse_t' ? '~/…/Cryptomator/mnt/' : '/Volumes/';

  return (
    <div
      onClick={() => {
        if (!saving) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-4 backdrop-blur-sm"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={initial ? '编辑 Cryptomator 保险库' : '添加已有 Cryptomator 保险库'}
        onClick={(e) => e.stopPropagation()}
        className="glass-modal w-full max-w-xl rounded-2xl p-6"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold text-slate-900">
            {initial ? '编辑 Cryptomator 保险库' : '添加已有 Cryptomator 保险库'}
          </h2>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-900/5 hover:text-slate-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-700">保险库名称</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="glass-input w-full px-3 py-2"
              placeholder="例如：个人照片视频库"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-slate-700">
              本地密文目录（包含 vault.cryptomator 与 d/）
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={cipherRootPath}
                onChange={(e) => setCipherRootPath(e.target.value)}
                className="glass-input flex-1 px-3 py-2 font-mono text-[12px]"
                placeholder="/Users/.../MyVault"
              />
              <button
                type="button"
                onClick={pickCipherDir}
                className="btn-base btn-secondary h-auto py-2"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                选择
              </button>
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <label className="block text-[12px] font-medium text-slate-700">
                解锁后的明文挂载目录
              </label>
              <div className="inline-flex rounded-lg bg-slate-900/5 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => switchMountMode('fuse_t')}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    mountMode === 'fuse_t'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  FUSE-T
                </button>
                <button
                  type="button"
                  onClick={() => switchMountMode('webdav')}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    mountMode === 'webdav'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  WebDAV
                </button>
                <button
                  type="button"
                  onClick={() => switchMountMode('custom')}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    mountMode === 'custom'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  自定义
                </button>
              </div>
            </div>

            {mountMode === 'custom' ? (
              <div className="flex h-[38px] gap-2">
                <input
                  type="text"
                  value={customMountPath}
                  onChange={(e) => {
                    userEditedMountRef.current = true;
                    setCustomMountPath(e.target.value);
                  }}
                  className="glass-input h-full flex-1 px-3 font-mono text-[12px]"
                  placeholder="/Users/.../MyVaultMount"
                />
                <button
                  type="button"
                  onClick={pickCustomMountDir}
                  className="btn-base btn-secondary h-full"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  选择
                </button>
              </div>
            ) : (
              <div className="glass-input flex h-[38px] items-center overflow-hidden p-0 focus-within:ring-2 focus-within:ring-slate-900/15">
                <span
                  className="flex h-full shrink-0 select-none items-center border-r border-slate-200/80 bg-slate-100/75 px-2.5 font-mono text-[11.5px] text-slate-500"
                  title={
                    mountMode === 'fuse_t'
                      ? prefixDefaults?.fuseTPrefix
                      : prefixDefaults?.webdavPrefix
                  }
                >
                  {shortPrefixLabel}
                </span>
                <input
                  type="text"
                  value={mountDriveName}
                  onChange={(e) => {
                    userEditedMountRef.current = true;
                    setMountDriveName(e.target.value);
                  }}
                  className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-[12.5px] font-medium text-slate-900 outline-none"
                  placeholder="驱动器名称，如 Yu"
                />
              </div>
            )}

            <div
              className="mt-1.5 overflow-x-auto whitespace-nowrap rounded-lg bg-slate-900/[0.03] px-2.5 py-1.5 font-mono text-[10.5px] leading-relaxed text-slate-500"
              title={resolvedMountPath || shortPrefixLabel}
            >
              <span className="font-sans text-slate-400">完整路径：</span>
              <span className={resolvedMountPath ? 'text-slate-700' : 'font-sans text-slate-400'}>
                {mountMode === 'custom'
                  ? resolvedMountPath || '尚未选择自定义挂载路径'
                  : resolvedMountPath || shortPrefixLabel}
              </span>
            </div>

            <p className="mt-1.5 text-[11px] text-slate-500">
              切换 FUSE-T / WebDAV 自动补齐对应前缀，只需核对末尾驱动器名称；锁定后图库会自动隐藏。
            </p>
          </div>

          {error && <p className="rounded-xl bg-red-500/10 px-3 py-2 text-[12px] text-red-600">{error}</p>}

          <div className="flex items-center justify-center gap-5 border-t border-slate-900/[0.06] pt-4">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="btn-base btn-secondary min-w-[112px] justify-center px-4"
            >
              <X className="h-3.5 w-3.5" />
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn-base btn-primary min-w-[136px] justify-center px-5"
            >
              <Check className="h-3.5 w-3.5" />
              {saving ? '保存中...' : '保存保险库'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
