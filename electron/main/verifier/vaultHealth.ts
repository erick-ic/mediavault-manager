import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { VaultTopologyIssue, VaultTopologyReport } from '../../../shared/types';
import {
  CONFLICT_COPY_NAME_RE,
  CRYPTOMATOR_FORMAT8_MIN_FILE_BYTES,
  SMALL_STRUCTURAL_META_NAMES,
  isCriticalCipherMeta
} from '../scanner/cipherMeta';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';
import { safeLog } from '../security/logger';

interface ScannedEntry {
  relPath: string;
  fileSize: number;
}

interface DirChildren {
  files: Set<string>;
  dirs: Set<string>;
}

const CRITICAL_CONFLICT_PREFIX_REGEX =
  /^(?:vault|masterkey|dir|dirid|name|symlink)\b/i;

function isConflictCopyName(baseName: string): boolean {
  if (!/\.(?:c9r|c9s|cryptomator|bkup)$/i.test(baseName) && !/\.c9[rs]\s*\(\d+\)$/i.test(baseName)) {
    return false;
  }
  if (CONFLICT_COPY_NAME_RE.test(baseName)) return true;
  // Valid Cryptomator cipher filenames never contain whitespace
  if (/\s/.test(baseName)) return true;
  return false;
}

/**
 * Performs a fast, read-only Cryptomator Vault Format 8 structural health check.
 * Detects cloud-sync conflict copies (including Baidu Netdisk `_YYYYMMDD_HHMMSS` & conflict directories),
 * truncated/0-byte cipher files, broken long-name `.c9s` pairs & `.c9r` subdirectories,
 * missing vault configs, and missing `dirid.c9r` backups — without decrypting any plaintext.
 */
export async function inspectVaultTopologyHealth(targetDir: string): Promise<VaultTopologyReport> {
  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('目标密文目录不存在或无法读取');
  }

  const files: ScannedEntry[] = [];
  const dirToChildren = new Map<string, DirChildren>();

  await walkTopology(resolved, resolved, files, dirToChildren);

  const issues: VaultTopologyIssue[] = [];
  let criticalMetaCount = 0;
  let criticalMetaBytes = 0;

  const rootChildren = dirToChildren.get('') ?? { files: new Set<string>(), dirs: new Set<string>() };
  const hasVaultConfig = rootChildren.files.has('vault.cryptomator');
  const hasMasterkey = rootChildren.files.has('masterkey.cryptomator');

  if (!hasMasterkey) {
    issues.push({
      code: 'missing_vault_config',
      severity: 'critical',
      cipherRelPath: 'masterkey.cryptomator',
      reason: '根目录缺失主密钥文件 masterkey.cryptomator，整个保险库将无法解锁'
    });
  }
  if (!hasVaultConfig) {
    issues.push({
      code: 'missing_vault_config',
      severity: hasMasterkey ? 'warning' : 'critical',
      cipherRelPath: 'vault.cryptomator',
      reason: hasMasterkey
        ? '根目录缺少 vault.cryptomator（若为 Format 8 保险库将无法解锁；旧版 Format 7 可忽略）'
        : '根目录缺失 vault.cryptomator 保险库配置文件'
    });
  }

  for (const file of files) {
    const base = path.posix.basename(file.relPath);

    // 1. Check cloud-sync / manual-upload conflict copies BEFORE counting critical metadata
    if (isConflictCopyName(base)) {
      const affectsCritical = CRITICAL_CONFLICT_PREFIX_REGEX.test(base);
      issues.push({
        code: 'conflict_copy',
        severity: affectsCritical ? 'critical' : 'warning',
        cipherRelPath: file.relPath,
        reason: affectsCritical
          ? '检测到关键元数据的网盘冲突副本（可能因上传未覆盖或自动备份冲突产生），建议核对后清理'
          : '检测到疑似网盘冲突副本或非法命名密文（可能因重复上传未覆盖或网盘同步冲突导致）'
      });
      continue;
    }

    const isMeta = isCriticalCipherMeta(file.relPath);
    if (isMeta) {
      criticalMetaCount += 1;
      criticalMetaBytes += file.fileSize;
    }

    // 2. Check 0-byte metadata or truncated (< 68B) AES-GCM encrypted ciphertext files
    const isUnencryptedSmallMeta =
      SMALL_STRUCTURAL_META_NAMES.has(base) ||
      base.endsWith('.cryptomator') ||
      base.endsWith('.bkup');

    if (isUnencryptedSmallMeta) {
      if (file.fileSize === 0) {
        issues.push({
          code: 'truncated_cipher',
          severity: 'critical',
          cipherRelPath: file.relPath,
          reason: '关键元数据文件大小为 0 字节，已损坏（可能导致保险库无法解锁或子目录失联）'
        });
      }
    } else if (base.endsWith('.c9r') && file.fileSize < CRYPTOMATOR_FORMAT8_MIN_FILE_BYTES) {
      issues.push({
        code: 'truncated_cipher',
        severity: 'critical',
        cipherRelPath: file.relPath,
        reason: `密文文件仅 ${file.fileSize} 字节（小于 Cryptomator 最小有效头部 ${CRYPTOMATOR_FORMAT8_MIN_FILE_BYTES} B），文件已截断或损坏`
      });
    }
  }

  // 3. Check conflict directories, long-filename `.c9s` pairing, short-name `.c9r` dir nodes, and `dirid.c9r`
  for (const [dirRel, children] of dirToChildren.entries()) {
    if (!dirRel) continue;
    const segments = dirRel.split('/');
    const dirBase = segments[segments.length - 1];

    // Conflict directories (e.g. `ABC.c9s (1)` or `ABC_20261215_120000.c9s`)
    if (isConflictCopyName(dirBase)) {
      issues.push({
        code: 'conflict_copy',
        severity: 'warning',
        cipherRelPath: dirRel,
        reason: '检测到疑似网盘冲突副本目录（可能因重复上传长文件名目录导致）'
      });
      continue;
    }

    if (dirBase.endsWith('.c9s')) {
      const hasName = children.files.has('name.c9s');
      const hasPayload =
        children.files.has('contents.c9r') ||
        children.files.has('dir.c9r') ||
        children.files.has('symlink.c9r');

      if (hasPayload && !hasName) {
        issues.push({
          code: 'orphan_long_name',
          severity: 'critical',
          cipherRelPath: `${dirRel}/name.c9s`,
          reason: '长文件名密文目录缺少 name.c9s，导致该文件或目录在解锁后无法显示'
        });
      } else if (hasName && !hasPayload) {
        issues.push({
          code: 'orphan_long_name',
          severity: 'warning',
          cipherRelPath: dirRel,
          reason: '存在 name.c9s 但缺少对应的 contents.c9r / dir.c9r（可能上传不完整或残留空壳）'
        });
      } else if (!hasName && !hasPayload) {
        issues.push({
          code: 'orphan_long_name',
          severity: 'warning',
          cipherRelPath: dirRel,
          reason: '检测到空的长文件名 .c9s 目录壳（缺少 name.c9s 与数据文件），可能残留自未完成的删除或同步'
        });
      }
    } else if (dirBase.endsWith('.c9r') && segments[0] === 'd') {
      // Short-name Cryptomator directory / symlink node (must contain dir.c9r or symlink.c9r)
      if (!children.files.has('dir.c9r') && !children.files.has('symlink.c9r')) {
        issues.push({
          code: 'orphan_long_name',
          severity: 'warning',
          cipherRelPath: dirRel,
          reason: '密文目录节点（*.c9r 文件夹）缺少 dir.c9r 或 symlink.c9r，可能导致对应子目录无法打开'
        });
      }
    }

    // Cryptomator data directories live at `d/<2-char>/<30-char>`
    if (
      segments.length === 3 &&
      segments[0] === 'd' &&
      segments[1].length === 2 &&
      (children.files.size > 0 || children.dirs.size > 0) &&
      !children.files.has('dirid.c9r')
    ) {
      issues.push({
        code: 'missing_dirid',
        severity: 'warning',
        cipherRelPath: `${dirRel}/dirid.c9r`,
        reason: '该加密数据目录缺少 dirid.c9r 备份文件（日常可解锁，但若父目录 dir.c9r 损坏会增加目录恢复难度）'
      });
    }
  }

  // Sort: critical first, then by code & path
  issues.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
    if (a.code !== b.code) return a.code.localeCompare(b.code);
    return a.cipherRelPath.localeCompare(b.cipherRelPath);
  });

  const criticalCount = issues.filter((i) => i.severity === 'critical').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const status: VaultTopologyReport['status'] =
    criticalCount > 0 ? 'critical' : warningCount > 0 ? 'warnings' : 'healthy';

  const checkedAt = new Date().toISOString();

  safeLog.info('VaultHealth', 'Completed Cryptomator topology health inspection', {
    scannedFiles: files.length,
    criticalMetaCount,
    status,
    criticalCount,
    warningCount
  });

  return {
    targetDir: resolved,
    scannedFiles: files.length,
    criticalMetaCount,
    criticalMetaBytes,
    status,
    criticalCount,
    warningCount,
    issues,
    checkedAt
  };
}

async function walkTopology(
  rootDir: string,
  currentDir: string,
  filesOut: ScannedEntry[],
  dirToChildren: Map<string, DirChildren>
): Promise<void> {
  let entries;
  try {
    entries = await fsPromises.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  const relDir = path.relative(rootDir, currentDir).split(path.sep).join('/');
  const normalizedRelDir = relDir === '.' ? '' : relDir;
  let childSet = dirToChildren.get(normalizedRelDir);
  if (!childSet) {
    childSet = { files: new Set<string>(), dirs: new Set<string>() };
    dirToChildren.set(normalizedRelDir, childSet);
  }

  for (const entry of entries) {
    if (shouldIgnoreEntry(entry.name)) continue;
    // Ignore symlinks so a symlink cannot mask a missing real file
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      childSet.dirs.add(entry.name);
      await walkTopology(rootDir, fullPath, filesOut, dirToChildren);
    } else if (entry.isFile()) {
      childSet.files.add(entry.name);
      try {
        const stat = await fsPromises.stat(fullPath);
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
        filesOut.push({ relPath, fileSize: stat.size });
      } catch {
        // Ignore transient unreadable file
      }
    }
  }
}
