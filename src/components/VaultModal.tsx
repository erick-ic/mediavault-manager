import React, { useState } from 'react';
import { Check, FolderOpen, X } from 'lucide-react';
import type { CreateVaultInput, VaultWithStatus } from '@shared/types';
import { useEscClose } from '../utils/escManager';

interface VaultModalProps {
  initial?: VaultWithStatus | null;
  onClose: () => void;
  onSubmit: (input: CreateVaultInput, editId?: string) => Promise<void>;
}

export const VaultModal: React.FC<VaultModalProps> = ({ initial, onClose, onSubmit }) => {
  const [name, setName] = useState(initial?.name ?? '我的媒体保险库');
  const [cipherRootPath, setCipherRootPath] = useState(initial?.cipherRootPath ?? '');
  const [mountPointPath, setMountPointPath] = useState(initial?.mountPointPath ?? '/Volumes/');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEscClose(true, onClose, saving);

  const pickCipherDir = async () => {
    const picked = await window.mediaVault.pickDirectory('选择 Cryptomator 本地密文目录');
    if (picked) setCipherRootPath(picked);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedMount = mountPointPath.trim();
    if (!name.trim() || !cipherRootPath.trim() || !trimmedMount || trimmedMount === '/Volumes/' || trimmedMount === '/Volumes') {
      setError('请完整填写保险库名称、本地密文目录和解锁挂载路径（例如 /Volumes/MyVault）');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit(
        {
          name: name.trim(),
          cipherRootPath: cipherRootPath.trim(),
          mountPointPath: mountPointPath.trim()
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 backdrop-blur-sm">
      <div className="glass-modal w-full max-w-lg rounded-2xl p-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold text-slate-900">
            {initial ? '编辑 Cryptomator 保险库' : '添加已有 Cryptomator 保险库'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-900/5 hover:text-slate-700"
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
            <label className="mb-1.5 block text-[12px] font-medium text-slate-700">
              解锁后的明文挂载目录（Cryptomator 解锁时显示的路径）
            </label>
            <input
              type="text"
              value={mountPointPath}
              onChange={(e) => setMountPointPath(e.target.value)}
              className="glass-input w-full px-3 py-2 font-mono text-[12px]"
              placeholder="/Volumes/MyVault"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              默认已填入 /Volumes/ 前缀，直接补充 Cryptomator 显示的驱动器名称即可；锁定后图库会自动隐藏。
            </p>
          </div>

          {error && <p className="rounded-xl bg-red-500/10 px-3 py-2 text-[12px] text-red-600">{error}</p>}

          <div className="flex justify-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="btn-base btn-secondary"
            >
              <X className="h-3.5 w-3.5" />
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn-base btn-primary"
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
