import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Loader2,
  Search,
  ShieldAlert,
  X
} from 'lucide-react';
import type {
  MediaItem,
  MoveMediaResult,
  VaultImportDirInfo,
  VaultWithStatus
} from '@shared/types';
import { ESC_PRIORITY, useEscClose } from '../utils/escManager';

interface MoveMediaModalProps {
  vault: VaultWithStatus;
  items: MediaItem[];
  initialSubDir: string;
  onClose: () => void;
  onMoved: (result: MoveMediaResult, destLabel: string) => void;
}

interface DirTreeNode {
  name: string;
  relPath: string;
  isNestedVault: boolean;
  children: DirTreeNode[];
}

function normalizeInputSubDir(raw: string): { clean: string; invalid: boolean } {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/') {
    return { clean: '', invalid: false };
  }
  const parts = trimmed
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== '.');
  if (parts.some((p) => p === '..' || p.includes('\0'))) {
    return { clean: '', invalid: true };
  }
  return { clean: parts.join('/'), invalid: false };
}

function getAncestorPaths(relPath: string): string[] {
  const parts = relPath.split('/').filter(Boolean);
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    ancestors.push(parts.slice(0, i).join('/'));
  }
  return ancestors;
}

function buildDirTree(dirs: VaultImportDirInfo[]): DirTreeNode[] {
  const nodeMap = new Map<string, DirTreeNode>();
  const roots: DirTreeNode[] = [];

  for (const dir of dirs) {
    const parts = dir.relPath.split('/').filter(Boolean);
    let currentPath = '';
    let parentNode: DirTreeNode | null = null;

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const isLeaf = i === parts.length - 1;
      let node = nodeMap.get(currentPath);
      if (!node) {
        node = {
          name: part,
          relPath: currentPath,
          isNestedVault: isLeaf ? dir.isNestedVault : false,
          children: []
        };
        nodeMap.set(currentPath, node);
        if (parentNode) {
          parentNode.children.push(node);
        } else {
          roots.push(node);
        }
      } else if (isLeaf && dir.isNestedVault) {
        node.isNestedVault = true;
      }
      parentNode = node;
    }
  }

  const sortNodes = (nodes: DirTreeNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const n of nodes) {
      if (n.children.length > 0) sortNodes(n.children);
    }
  };
  sortNodes(roots);
  return roots;
}

function filterDirTree(nodes: DirTreeNode[], queryLower: string): DirTreeNode[] {
  const result: DirTreeNode[] = [];
  for (const node of nodes) {
    const selfMatches =
      node.name.toLowerCase().includes(queryLower) ||
      node.relPath.toLowerCase().includes(queryLower);
    const filteredChildren = filterDirTree(node.children, queryLower);
    if (selfMatches || filteredChildren.length > 0) {
      result.push({
        ...node,
        children: selfMatches ? node.children : filteredChildren
      });
    }
  }
  return result;
}

export const MoveMediaModal: React.FC<MoveMediaModalProps> = ({
  vault,
  items,
  initialSubDir,
  onClose,
  onMoved
}) => {
  const [dirs, setDirs] = useState<VaultImportDirInfo[]>([]);
  const [loadingDirs, setLoadingDirs] = useState(true);
  const [subDirInput, setSubDirInput] = useState(initialSubDir);
  const [dirSearch, setDirSearch] = useState('');
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => {
    const initial = normalizeInputSubDir(initialSubDir).clean;
    return new Set(initial ? getAncestorPaths(initial) : []);
  });
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEscClose(true, onClose, moving, ESC_PRIORITY.MODAL);

  useEffect(() => {
    let cancelled = false;
    setLoadingDirs(true);
    void window.mediaVault
      .listVaultImportDirs(vault.id)
      .then((list) => {
        if (!cancelled) setDirs(list);
      })
      .catch(() => {
        if (!cancelled) setDirs([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingDirs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [vault.id]);

  const nestedVaultPaths = useMemo(
    () => dirs.filter((d) => d.isNestedVault).map((d) => d.relPath),
    [dirs]
  );

  const normalized = useMemo(() => normalizeInputSubDir(subDirInput), [subDirInput]);

  const matchedNestedVault = useMemo(() => {
    if (!normalized.clean) return null;
    const lowerTarget = normalized.clean.toLowerCase();
    for (const nv of nestedVaultPaths) {
      const lowerNv = nv.toLowerCase();
      if (lowerTarget === lowerNv || lowerTarget.startsWith(`${lowerNv}/`)) {
        return nv;
      }
    }
    return null;
  }, [normalized.clean, nestedVaultPaths]);

  const isNewDirectory = useMemo(() => {
    if (!normalized.clean || normalized.invalid || matchedNestedVault) return false;
    const lowerTarget = normalized.clean.toLowerCase();
    return !dirs.some((d) => d.relPath.toLowerCase() === lowerTarget);
  }, [normalized, matchedNestedVault, dirs]);

  const allAlreadyInTarget = useMemo(() => {
    if (items.length === 0 || normalized.invalid) return false;
    return items.every((item) => {
      const idx = item.relativePath.lastIndexOf('/');
      const currentDir = idx >= 0 ? item.relativePath.slice(0, idx) : '';
      return currentDir === normalized.clean;
    });
  }, [items, normalized]);

  const dirTree = useMemo(() => buildDirTree(dirs), [dirs]);

  const trimmedSearch = dirSearch.trim().toLowerCase();
  const visibleTree = useMemo(
    () => (trimmedSearch ? filterDirTree(dirTree, trimmedSearch) : dirTree),
    [dirTree, trimmedSearch]
  );

  const toggleExpand = (relPath: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const destLabel = normalized.clean ? `/${normalized.clean}` : '保险库根目录';
  const canProceed =
    !moving && !normalized.invalid && !matchedNestedVault && !allAlreadyInTarget && items.length > 0;

  const handleConfirmMove = async () => {
    if (!canProceed) return;
    setError(null);
    setMoving(true);
    try {
      const res = await window.mediaVault.moveMediaFiles(
        vault.id,
        items.map((i) => i.id),
        normalized.clean
      );
      if (res.movedCount === 0 && res.failedCount > 0 && res.firstError) {
        setError(res.firstError);
        return;
      }
      onMoved(res, destLabel);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '移动文件失败，请重试');
    } finally {
      setMoving(false);
    }
  };

  const renderTreeNodes = (nodes: DirTreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isExpanded = hasChildren && (Boolean(trimmedSearch) || expandedPaths.has(node.relPath));
      const selected =
        !node.isNestedVault && normalized.clean.toLowerCase() === node.relPath.toLowerCase();

      return (
        <div key={node.relPath}>
          <div
            style={{ paddingLeft: `${depth * 16 + 4}px` }}
            className={`mt-0.5 flex items-center gap-1 rounded-lg pr-2 transition-colors ${
              node.isNestedVault
                ? 'opacity-70'
                : selected
                  ? 'accent-soft-bg font-semibold'
                  : 'text-slate-700 hover:bg-slate-900/5'
            }`}
          >
            {hasChildren ? (
              <button
                type="button"
                disabled={moving}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpand(node.relPath);
                }}
                aria-label={isExpanded ? `折叠 ${node.name}` : `展开 ${node.name}`}
                className="flex h-6 w-5 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-900/6 hover:text-slate-700"
              >
                {isExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </button>
            ) : (
              <span className="inline-block h-6 w-5 shrink-0" aria-hidden="true" />
            )}

            <button
              type="button"
              disabled={moving || node.isNestedVault}
              onClick={() => {
                setSubDirInput(node.relPath);
                setError(null);
              }}
              onDoubleClick={() => {
                if (hasChildren) toggleExpand(node.relPath);
              }}
              title={
                node.isNestedVault
                  ? '检测到嵌套 Cryptomator 子保险库，禁止直接移入明文'
                  : `/${node.relPath}`
              }
              className={`flex min-w-0 flex-1 items-center justify-between gap-2 py-1.5 text-left text-[12px] ${
                node.isNestedVault ? 'cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {node.isNestedVault ? (
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                ) : isExpanded ? (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 opacity-80" />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 opacity-75" />
                )}
                <span className="truncate font-mono text-[11.5px]">{node.name}</span>
                {hasChildren && !isExpanded && (
                  <span className="shrink-0 rounded bg-slate-900/[0.06] px-1 py-0.25 text-[9.5px] font-normal text-slate-500">
                    {node.children.length}
                  </span>
                )}
              </span>

              {node.isNestedVault ? (
                <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                  嵌套子保险库
                </span>
              ) : selected ? (
                <Check className="h-3.5 w-3.5 shrink-0" />
              ) : null}
            </button>
          </div>

          {isExpanded && renderTreeNodes(node.children, depth + 1)}
        </div>
      );
    });

  return (
    <div
      onClick={() => {
        if (!moving) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-sm"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="移动文件到其他目录"
        onClick={(e) => e.stopPropagation()}
        className="glass-modal flex max-h-[84vh] w-full max-w-lg flex-col rounded-2xl p-5"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[15px] font-semibold text-slate-900">
              {items.length === 1 ? '移动文件到其他目录' : `批量移动 ${items.length} 个文件`}
            </h2>
            <p className="mt-0.5 truncate text-[11.5px] text-slate-500">
              {items.length === 1 ? (
                <>
                  文件：<span className="font-medium text-slate-700">{items[0].fileName}</span>
                </>
              ) : (
                <>自动保留收藏、标签、封面与来源链接；移动后需在锁库时同步新批次</>
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={moving}
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-900/5 hover:text-slate-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Target SubDir Input */}
        <div className="mt-4">
          <div className="mb-1.5 flex items-center justify-between">
            <label className="text-[12px] font-medium text-slate-700">
              目标目录（留空表示根目录，支持输入新路径自动创建）
            </label>
            {isNewDirectory && (
              <span className="accent-soft-badge inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium">
                <FolderPlus className="h-3 w-3" />
                将自动新建目录
              </span>
            )}
          </div>
          <div className="glass-input flex h-9 items-center overflow-hidden p-0 focus-within:ring-2 focus-within:ring-slate-900/15">
            <span className="flex h-full shrink-0 select-none items-center border-r border-slate-200/80 bg-slate-100/75 px-2.5 font-mono text-[11.5px] text-slate-500">
              /
            </span>
            <input
              type="text"
              value={subDirInput}
              disabled={moving}
              onChange={(e) => {
                setSubDirInput(e.target.value);
                setError(null);
              }}
              placeholder="留空移动到根目录，或输入如 voice/收藏"
              className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-[12px] text-slate-900 outline-none"
            />
            {subDirInput && (
              <button
                type="button"
                disabled={moving}
                onClick={() => setSubDirInput('')}
                title="清空为根目录"
                className="mr-1.5 rounded-md p-1 text-slate-400 hover:bg-slate-900/6 hover:text-slate-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {normalized.invalid && (
            <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-red-600">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              非法目录路径：不允许包含 `..` 上级目录跳转。
            </p>
          )}

          {allAlreadyInTarget && !normalized.invalid && (
            <p className="mt-1.5 text-[11px] text-amber-600">
              所选文件已在「{destLabel}」中，请选择其他目标目录。
            </p>
          )}

          {matchedNestedVault && (
            <div className="mt-2 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-[11.5px] leading-relaxed text-red-700">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <div className="font-semibold">
                  安全拦截：/{matchedNestedVault} 是嵌套子保险库目录
                </div>
                <div className="mt-0.5 text-[11px] opacity-90">
                  禁止将明文文件直接移入嵌套子保险库目录内。
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Existing Directories Collapsible Tree Picker */}
        <div className="mt-4 flex min-h-0 flex-1 flex-col">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-slate-600">
              从保险库已有目录快速选择
            </span>
            {dirs.length > 6 && (
              <div className="relative w-44">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={dirSearch}
                  onChange={(e) => setDirSearch(e.target.value)}
                  placeholder="筛选目录…"
                  className="glass-input h-6 w-full pl-6 pr-2 text-[11px]"
                />
              </div>
            )}
          </div>

          <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-900/8 bg-white/55 p-1.5">
            <button
              type="button"
              disabled={moving}
              onClick={() => {
                setSubDirInput('');
                setError(null);
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                normalized.clean === '' && !normalized.invalid
                  ? 'accent-soft-bg font-semibold'
                  : 'text-slate-700 hover:bg-slate-900/5'
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Folder className="h-3.5 w-3.5 shrink-0 opacity-75" />
                <span className="truncate">保险库根目录 ( / )</span>
              </span>
              {normalized.clean === '' && !normalized.invalid && (
                <Check className="h-3.5 w-3.5 shrink-0" />
              )}
            </button>

            {loadingDirs ? (
              <div className="flex items-center justify-center gap-1.5 py-5 text-[11.5px] text-slate-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在读取保险库目录结构…
              </div>
            ) : visibleTree.length === 0 ? (
              <div className="py-4 text-center text-[11px] text-slate-400">
                {dirs.length === 0 ? '当前保险库暂无子目录，可直接在上方输入新建' : '无匹配的目录'}
              </div>
            ) : (
              renderTreeNodes(visibleTree, 0)
            )}
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-xl border border-red-200 bg-red-50/80 px-3 py-2 text-[11.5px] text-red-700">
            {error}
          </div>
        )}

        {/* Footer */}
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-slate-900/[0.06] pt-3.5">
          <div className="min-w-0 truncate text-[11px] text-slate-500">
            将移至：<span className="font-mono font-medium text-slate-700">{destLabel}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={moving}
              onClick={onClose}
              className="btn-base btn-secondary px-3.5"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!canProceed}
              onClick={() => void handleConfirmMove()}
              className="btn-base btn-primary px-4"
            >
              {moving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  移动中…
                </>
              ) : (
                <>
                  <FolderInput className="h-3.5 w-3.5" />
                  移动到此处
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
