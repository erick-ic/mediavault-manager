import Database from 'better-sqlite3-multiple-ciphers';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AppSettings,
  BatchCipherDiffItem,
  ChangeBatchDetail,
  ChangeBatchStatus,
  ChangeBatchSummary,
  CipherDiffType,
  CipherMatchConfidence,
  ConfirmedSnapshotInfo,
  CreateVaultInput,
  DuplicateGroup,
  MediaCipherMapping,
  MediaItem,
  MediaQueryOptions,
  MediaQueryResult,
  MediaStorageTier,
  MediaType,
  OffloadQueueAction,
  RetainedManifestEntry,
  SnapshotFolderSummary,
  TagRecord,
  UpdateVaultInput,
  VaultRecord,
  VaultStats,
  VerificationHistoryRecord,
  VerificationMode
} from '../../../shared/types';
import { safeLog } from '../security/logger';
import { assertHexKey32 } from '../security/pathGuard';
import { shouldIgnoreEntry } from '../scanner/mediaProcessor';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const VALID_ACCENT_SET = new Set<AppSettings['accentColor']>([
  'ink',
  'blue',
  'indigo',
  'violet',
  'klein',
  'emerald',
  'cyan',
  'orange',
  'pink',
  'rose',
  'slate',
  'custom'
]);
const VALID_GLASS_PRESET_SET = new Set<AppSettings['liquidGlass']['preset']>([
  'minimal',
  'subtle',
  'standard',
  'crystal',
  'custom'
]);

export interface UpsertMediaInput {
  id?: string;
  vaultId: string;
  relativePath: string;
  fileName: string;
  mediaType: MediaType;
  mimeExt: string;
  fileSize: number;
  mtimeMs: number;
  contentSha256: string | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  createdAt: string;
  modifiedAt: string;
  hasThumbnail: boolean;
}

export class VaultDatabase {
  private readonly db: Database.Database;

  constructor(dbPath: string, dbKeyHex: string) {
    assertHexKey32(dbKeyHex, 'dbKeyHex');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    // Enable SQLCipher AES-256 encryption before any reads/writes
    this.db.pragma(`cipher='sqlcipher'`);
    this.db.pragma(`key="x'${dbKeyHex}'"`);
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('synchronous = NORMAL');

    // Quick verification read to fail fast if key is wrong
    this.db.pragma('cipher_version');
    this.migrate();
    safeLog.info('Database', 'Encrypted SQLite database initialized');
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vaults (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cipher_root_path TEXT NOT NULL,
        mount_point_path TEXT NOT NULL,
        last_plain_scan_at TEXT,
        last_cipher_scan_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_items (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        media_type TEXT NOT NULL CHECK (media_type IN ('photo', 'video', 'audio', 'file')),
        mime_ext TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        content_sha256 TEXT,
        width INTEGER,
        height INTEGER,
        duration_sec REAL,
        created_at TEXT NOT NULL,
        modified_at TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        is_favorite INTEGER NOT NULL DEFAULT 0,
        lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('active', 'missing', 'deleted')),
        backup_state TEXT NOT NULL DEFAULT 'unbacked_up' CHECK (backup_state IN ('unbacked_up', 'in_batch', 'backed_up_confirmed')),
        has_thumbnail INTEGER NOT NULL DEFAULT 0,
        has_custom_thumbnail INTEGER NOT NULL DEFAULT 0,
        source_url TEXT,
        UNIQUE(vault_id, relative_path)
      );

      CREATE INDEX IF NOT EXISTS idx_media_vault_state ON media_items(vault_id, lifecycle_state);
      CREATE INDEX IF NOT EXISTS idx_media_vault_sha ON media_items(vault_id, content_sha256);
      CREATE INDEX IF NOT EXISTS idx_media_vault_type ON media_items(vault_id, media_type);
      CREATE INDEX IF NOT EXISTS idx_media_vault_backup ON media_items(vault_id, backup_state);

      CREATE TABLE IF NOT EXISTS media_events (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL CHECK (event_type IN ('added', 'renamed', 'moved', 'modified', 'missing', 'restored', 'deleted')),
        old_path TEXT,
        new_path TEXT,
        occurred_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL DEFAULT '#3b82f6'
      );

      CREATE TABLE IF NOT EXISTS media_tags (
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (media_id, tag_id)
      );

      CREATE TABLE IF NOT EXISTS cipher_snapshots (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        total_files INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        is_confirmed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cipher_entries (
        snapshot_id TEXT NOT NULL REFERENCES cipher_snapshots(id) ON DELETE CASCADE,
        cipher_rel_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        cipher_sha256 TEXT NOT NULL,
        is_critical_meta INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (snapshot_id, cipher_rel_path)
      );

      CREATE TABLE IF NOT EXISTS change_batches (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        batch_number INTEGER NOT NULL,
        base_snapshot_id TEXT REFERENCES cipher_snapshots(id) ON DELETE SET NULL,
        target_snapshot_id TEXT NOT NULL REFERENCES cipher_snapshots(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending_upload' CHECK (status IN ('pending_upload', 'confirmed_uploaded', 'cancelled')),
        plain_count INTEGER NOT NULL DEFAULT 0,
        cipher_added_count INTEGER NOT NULL DEFAULT 0,
        cipher_modified_count INTEGER NOT NULL DEFAULT 0,
        cipher_deleted_count INTEGER NOT NULL DEFAULT 0,
        cipher_upload_bytes INTEGER NOT NULL DEFAULT 0,
        user_note TEXT,
        created_at TEXT NOT NULL,
        confirmed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_batches_vault ON change_batches(vault_id, batch_number DESC);

      CREATE TABLE IF NOT EXISTS batch_cipher_diffs (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES change_batches(id) ON DELETE CASCADE,
        cipher_rel_path TEXT NOT NULL,
        diff_type TEXT NOT NULL CHECK (diff_type IN ('added', 'modified', 'deleted')),
        file_size INTEGER NOT NULL,
        cipher_sha256 TEXT,
        is_critical_meta INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_batch_diffs_batch ON batch_cipher_diffs(batch_id);

      CREATE TABLE IF NOT EXISTS batch_media_links (
        batch_id TEXT NOT NULL REFERENCES change_batches(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        PRIMARY KEY (batch_id, media_id)
      );

      CREATE TABLE IF NOT EXISTS restore_verifications (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        snapshot_id TEXT NOT NULL REFERENCES cipher_snapshots(id) ON DELETE CASCADE,
        batch_number INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('local_check', 'restore_staging')),
        overall_status TEXT NOT NULL CHECK (overall_status IN ('ok', 'issues_found')),
        ok_count INTEGER NOT NULL,
        missing_count INTEGER NOT NULL,
        corrupted_count INTEGER NOT NULL,
        extra_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_cipher_mappings (
        media_id TEXT PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        cipher_rel_path TEXT NOT NULL,
        cipher_file_size INTEGER NOT NULL,
        cipher_sha256 TEXT,
        confidence TEXT NOT NULL CHECK (confidence IN ('exact', 'candidate')),
        candidate_count INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cipher_map_vault_path
        ON media_cipher_mappings(vault_id, cipher_rel_path);

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cipher_cloud_audits (
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        cipher_rel_path TEXT NOT NULL,
        last_verified_sha256 TEXT NOT NULL,
        last_verified_at TEXT NOT NULL,
        verify_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (vault_id, cipher_rel_path)
      );

      CREATE TABLE IF NOT EXISTS offloaded_ciphers (
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        cipher_rel_path TEXT NOT NULL,
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        file_size INTEGER NOT NULL,
        cipher_sha256 TEXT,
        offloaded_at TEXT NOT NULL,
        PRIMARY KEY (vault_id, cipher_rel_path)
      );

      CREATE INDEX IF NOT EXISTS idx_offloaded_vault_media
        ON offloaded_ciphers(vault_id, media_id);

      CREATE TABLE IF NOT EXISTS offload_queue (
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
        action TEXT NOT NULL DEFAULT 'offload',
        queued_at TEXT NOT NULL,
        PRIMARY KEY (vault_id, media_id)
      );

      CREATE INDEX IF NOT EXISTS idx_offload_queue_vault_time
        ON offload_queue(vault_id, queued_at DESC);

      CREATE TABLE IF NOT EXISTS system_noise_ciphers (
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        cipher_rel_path TEXT NOT NULL,
        noise_kind TEXT NOT NULL DEFAULT 'ds_store',
        detected_at TEXT NOT NULL,
        PRIMARY KEY (vault_id, cipher_rel_path)
      );
    `);

    const queueCols = this.db
      .prepare(`PRAGMA table_info(offload_queue)`)
      .all() as Array<{ name: string }>;
    if (!queueCols.some((c) => c.name === 'action')) {
      this.db.exec(`ALTER TABLE offload_queue ADD COLUMN action TEXT NOT NULL DEFAULT 'offload'`);
    }

    // Idempotent column migration for existing M1/M2 databases
    const cols = this.db.prepare(`PRAGMA table_info(media_items)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'last_batch_id')) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN last_batch_id TEXT`);
    }
    if (!cols.some((c) => c.name === 'storage_tier')) {
      this.db.exec(
        `ALTER TABLE media_items ADD COLUMN storage_tier TEXT NOT NULL DEFAULT 'local'`
      );
    }
    if (!cols.some((c) => c.name === 'offloaded_at')) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN offloaded_at TEXT`);
    }
    if (!cols.some((c) => c.name === 'has_custom_thumbnail')) {
      this.db.exec(
        `ALTER TABLE media_items ADD COLUMN has_custom_thumbnail INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!cols.some((c) => c.name === 'source_url')) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN source_url TEXT`);
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_media_vault_tier ON media_items(vault_id, storage_tier)`
    );

    // Upgrade legacy media_items CHECK constraint to include ('photo', 'video', 'audio', 'file')
    // safely with foreign_keys OFF so referencing rows (tags, events, mappings, queue, offloaded) stay intact.
    const mediaTableDef = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'media_items'`)
      .get() as { sql?: string } | undefined;
    if (
      mediaTableDef?.sql &&
      (!mediaTableDef.sql.includes(`'file'`) || !mediaTableDef.sql.includes(`'audio'`))
    ) {
      this.db.pragma('foreign_keys = OFF');
      try {
        const rebuildMediaTx = this.db.transaction(() => {
          this.db.exec(`
            CREATE TABLE media_items_new (
              id TEXT PRIMARY KEY,
              vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
              relative_path TEXT NOT NULL,
              file_name TEXT NOT NULL,
              media_type TEXT NOT NULL CHECK (media_type IN ('photo', 'video', 'audio', 'file')),
              mime_ext TEXT NOT NULL,
              file_size INTEGER NOT NULL,
              mtime_ms INTEGER NOT NULL,
              content_sha256 TEXT,
              width INTEGER,
              height INTEGER,
              duration_sec REAL,
              created_at TEXT NOT NULL,
              modified_at TEXT NOT NULL,
              first_seen_at TEXT NOT NULL,
              is_favorite INTEGER NOT NULL DEFAULT 0,
              lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('active', 'missing', 'deleted')),
              backup_state TEXT NOT NULL DEFAULT 'unbacked_up' CHECK (backup_state IN ('unbacked_up', 'in_batch', 'backed_up_confirmed')),
              has_thumbnail INTEGER NOT NULL DEFAULT 0,
              has_custom_thumbnail INTEGER NOT NULL DEFAULT 0,
              source_url TEXT,
              last_batch_id TEXT,
              storage_tier TEXT NOT NULL DEFAULT 'local',
              offloaded_at TEXT,
              UNIQUE(vault_id, relative_path)
            );
            INSERT INTO media_items_new (
              id, vault_id, relative_path, file_name, media_type, mime_ext,
              file_size, mtime_ms, content_sha256, width, height, duration_sec,
              created_at, modified_at, first_seen_at, is_favorite, lifecycle_state,
              backup_state, has_thumbnail, has_custom_thumbnail, source_url,
              last_batch_id, storage_tier, offloaded_at
            )
            SELECT
              id, vault_id, relative_path, file_name, media_type, mime_ext,
              file_size, mtime_ms, content_sha256, width, height, duration_sec,
              created_at, modified_at, first_seen_at, is_favorite, lifecycle_state,
              backup_state, has_thumbnail, has_custom_thumbnail, source_url,
              last_batch_id, storage_tier, offloaded_at
            FROM media_items;
            DROP TABLE media_items;
            ALTER TABLE media_items_new RENAME TO media_items;
            CREATE INDEX IF NOT EXISTS idx_media_vault_state ON media_items(vault_id, lifecycle_state);
            CREATE INDEX IF NOT EXISTS idx_media_vault_sha ON media_items(vault_id, content_sha256);
            CREATE INDEX IF NOT EXISTS idx_media_vault_type ON media_items(vault_id, media_type);
            CREATE INDEX IF NOT EXISTS idx_media_vault_backup ON media_items(vault_id, backup_state);
            CREATE INDEX IF NOT EXISTS idx_media_vault_tier ON media_items(vault_id, storage_tier);
          `);
        });
        rebuildMediaTx();
        safeLog.info('Database', 'Migrated media_items constraint to support audio & file media_type');
      } finally {
        this.db.pragma('foreign_keys = ON');
      }
    }

    const snapCols = this.db
      .prepare(`PRAGMA table_info(cipher_snapshots)`)
      .all() as Array<{ name: string }>;
    if (!snapCols.some((c) => c.name === 'total_folders')) {
      this.db.exec(
        `ALTER TABLE cipher_snapshots ADD COLUMN total_folders INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!snapCols.some((c) => c.name === 'd_folders')) {
      this.db.exec(
        `ALTER TABLE cipher_snapshots ADD COLUMN d_folders INTEGER NOT NULL DEFAULT 0`
      );
    }

    const vaultCols = this.db.prepare(`PRAGMA table_info(vaults)`).all() as Array<{ name: string }>;
    if (!vaultCols.some((c) => c.name === 'sort_order')) {
      this.db.exec(`ALTER TABLE vaults ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`);
      const existing = this.db
        .prepare(`SELECT id FROM vaults ORDER BY created_at ASC`)
        .all() as Array<{ id: string }>;
      const initStmt = this.db.prepare(`UPDATE vaults SET sort_order = ? WHERE id = ?`);
      const initTx = this.db.transaction(() => {
        existing.forEach((row, index) => {
          initStmt.run(index, row.id);
        });
      });
      initTx();
    }

    // Performance & FK cascade indexes across hot query paths
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_media_tags_tag_media ON media_tags(tag_id, media_id);
      CREATE INDEX IF NOT EXISTS idx_media_vault_state_mod ON media_items(vault_id, lifecycle_state, modified_at DESC);
      CREATE INDEX IF NOT EXISTS idx_media_vault_state_fav ON media_items(vault_id, lifecycle_state, is_favorite);
      CREATE INDEX IF NOT EXISTS idx_media_events_media ON media_events(media_id);
      CREATE INDEX IF NOT EXISTS idx_media_events_vault ON media_events(vault_id);
      CREATE INDEX IF NOT EXISTS idx_cipher_snapshots_vault_conf ON cipher_snapshots(vault_id, is_confirmed, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_change_batches_target_snap ON change_batches(target_snapshot_id);
      CREATE INDEX IF NOT EXISTS idx_batch_media_links_media ON batch_media_links(media_id);
      CREATE INDEX IF NOT EXISTS idx_restore_verifications_vault_time ON restore_verifications(vault_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cipher_map_vault_size ON media_cipher_mappings(vault_id, cipher_file_size);
      CREATE INDEX IF NOT EXISTS idx_offloaded_media_id ON offloaded_ciphers(media_id);
    `);
  }

  // ---- Vaults ----

  listVaults(): VaultRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, cipher_root_path, mount_point_path, last_plain_scan_at, last_cipher_scan_at, created_at
         FROM vaults ORDER BY sort_order ASC, created_at ASC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(this.mapVaultRow);
  }

  getVault(id: string): VaultRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, name, cipher_root_path, mount_point_path, last_plain_scan_at, last_cipher_scan_at, created_at
         FROM vaults WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapVaultRow(row) : null;
  }

  createVault(input: CreateVaultInput): VaultRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const maxRow = this.db
        .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM vaults`)
        .get() as { max_order: number };
      const nextOrder = (maxRow?.max_order ?? -1) + 1;
      this.db
        .prepare(
          `INSERT INTO vaults (id, name, cipher_root_path, mount_point_path, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.name.trim(),
          input.cipherRootPath.trim(),
          input.mountPointPath.trim(),
          nextOrder,
          now
        );
    });
    tx();
    return this.getVault(id)!;
  }

  updateVault(input: UpdateVaultInput): VaultRecord {
    this.db
      .prepare(
        `UPDATE vaults SET name = ?, cipher_root_path = ?, mount_point_path = ? WHERE id = ?`
      )
      .run(input.name.trim(), input.cipherRootPath.trim(), input.mountPointPath.trim(), input.id);
    const updated = this.getVault(input.id);
    if (!updated) throw new Error('Vault not found');
    return updated;
  }

  removeVault(id: string): void {
    this.db.prepare(`DELETE FROM vaults WHERE id = ?`).run(id);
  }

  reorderVaults(orderedIds: string[]): void {
    const stmt = this.db.prepare(`UPDATE vaults SET sort_order = ? WHERE id = ?`);
    const tx = this.db.transaction((ids: string[]) => {
      ids.forEach((id, index) => {
        stmt.run(index, id);
      });
    });
    tx(orderedIds);
  }

  listMediaIdsByVault(vaultId: string): string[] {
    const rows = this.db
      .prepare(`SELECT id FROM media_items WHERE vault_id = ?`)
      .all(vaultId) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  getAllMediaIdSet(): Set<string> {
    const rows = this.db
      .prepare(`SELECT id FROM media_items`)
      .all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  vacuum(): void {
    try {
      this.db.exec('VACUUM');
    } catch (err) {
      safeLog.error('Database', 'VACUUM skipped', err);
    }
  }

  updateVaultPlainScanTimestamp(vaultId: string, isoTime: string): void {
    this.db.prepare(`UPDATE vaults SET last_plain_scan_at = ? WHERE id = ?`).run(isoTime, vaultId);
  }

  // ---- Media Indexing Helpers ----

  getExistingMediaMap(vaultId: string): Map<
    string,
    {
      id: string;
      relativePath: string;
      fileSize: number;
      mtimeMs: number;
      contentSha256: string | null;
      lifecycleState: string;
      storageTier: MediaStorageTier;
      hasThumbnail: boolean;
      hasCustomThumbnail: boolean;
    }
  > {
    const rows = this.db
      .prepare(
        `SELECT id, relative_path, file_size, mtime_ms, content_sha256, lifecycle_state, storage_tier, has_thumbnail, has_custom_thumbnail
         FROM media_items WHERE vault_id = ?`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    const map = new Map<
      string,
      {
        id: string;
        relativePath: string;
        fileSize: number;
        mtimeMs: number;
        contentSha256: string | null;
        lifecycleState: string;
        storageTier: MediaStorageTier;
        hasThumbnail: boolean;
        hasCustomThumbnail: boolean;
      }
    >();
    for (const r of rows) {
      map.set(String(r.relative_path), {
        id: String(r.id),
        relativePath: String(r.relative_path),
        fileSize: Number(r.file_size),
        mtimeMs: Number(r.mtime_ms),
        contentSha256: r.content_sha256 ? String(r.content_sha256) : null,
        lifecycleState: String(r.lifecycle_state),
        storageTier:
          String(r.storage_tier ?? 'local') === 'cloud_archived' ? 'cloud_archived' : 'local',
        hasThumbnail: Boolean(r.has_thumbnail),
        hasCustomThumbnail: Boolean(r.has_custom_thumbnail)
      });
    }
    return map;
  }

  upsertMediaBatch(items: UpsertMediaInput[]): Array<{ id: string; isNew: boolean }> {
    const now = new Date().toISOString();
    const results: Array<{ id: string; isNew: boolean }> = [];

    const findByPath = this.db.prepare(
      `SELECT id, file_size, mtime_ms, content_sha256, lifecycle_state FROM media_items WHERE vault_id = ? AND relative_path = ?`
    );
    const insertStmt = this.db.prepare(`
      INSERT INTO media_items (
        id, vault_id, relative_path, file_name, media_type, mime_ext,
        file_size, mtime_ms, content_sha256, width, height, duration_sec,
        created_at, modified_at, first_seen_at, lifecycle_state, backup_state, has_thumbnail
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'unbacked_up', ?)
    `);
    const updateStmt = this.db.prepare(`
      UPDATE media_items
      SET file_name = ?, media_type = ?, mime_ext = ?, file_size = ?, mtime_ms = ?,
          content_sha256 = ?, width = ?, height = ?, duration_sec = ?,
          created_at = ?, modified_at = ?, lifecycle_state = 'active',
          storage_tier = 'local', offloaded_at = NULL,
          backup_state = CASE
            WHEN content_sha256 IS NOT NULL AND content_sha256 = ? AND file_size = ? THEN backup_state
            ELSE 'unbacked_up'
          END,
          has_thumbnail = ?
      WHERE id = ?
    `);
    const delOffloadStmt = this.db.prepare(
      `DELETE FROM offloaded_ciphers WHERE vault_id = ? AND media_id = ?`
    );
    const eventStmt = this.db.prepare(`
      INSERT INTO media_events (id, vault_id, media_id, event_type, old_path, new_path, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction((batch: UpsertMediaInput[]) => {
      for (const item of batch) {
        const existing = findByPath.get(item.vaultId, item.relativePath) as
          | {
              id: string;
              file_size: number;
              mtime_ms: number;
              content_sha256: string | null;
              lifecycle_state: string;
            }
          | undefined;
        if (existing) {
          const contentChanged =
            existing.lifecycle_state !== 'active' ||
            Number(existing.file_size) !== item.fileSize ||
            Number(existing.mtime_ms) !== item.mtimeMs ||
            (existing.content_sha256 !== null &&
              item.contentSha256 !== null &&
              existing.content_sha256 !== item.contentSha256);
          updateStmt.run(
            item.fileName,
            item.mediaType,
            item.mimeExt,
            item.fileSize,
            item.mtimeMs,
            item.contentSha256,
            item.width,
            item.height,
            item.durationSec,
            item.createdAt,
            item.modifiedAt,
            item.contentSha256,
            item.fileSize,
            item.hasThumbnail ? 1 : 0,
            existing.id
          );
          delOffloadStmt.run(item.vaultId, existing.id);
          if (contentChanged) {
            eventStmt.run(
              crypto.randomUUID(),
              item.vaultId,
              existing.id,
              'modified',
              item.relativePath,
              item.relativePath,
              now
            );
          }
          results.push({ id: existing.id, isNew: false });
        } else {
          const id = item.id ?? crypto.randomUUID();
          insertStmt.run(
            id,
            item.vaultId,
            item.relativePath,
            item.fileName,
            item.mediaType,
            item.mimeExt,
            item.fileSize,
            item.mtimeMs,
            item.contentSha256,
            item.width,
            item.height,
            item.durationSec,
            item.createdAt,
            item.modifiedAt,
            now,
            item.hasThumbnail ? 1 : 0
          );
          eventStmt.run(
            crypto.randomUUID(),
            item.vaultId,
            id,
            'added',
            null,
            item.relativePath,
            now
          );
          results.push({ id, isNew: true });
        }
      }
    });

    tx(items);
    return results;
  }

  markPathsMissing(vaultId: string, missingPaths: string[]): number {
    if (missingPaths.length === 0) return 0;
    const now = new Date().toISOString();
    const findStmt = this.db.prepare(
      `SELECT id FROM media_items
       WHERE vault_id = ? AND relative_path = ? AND lifecycle_state = 'active' AND storage_tier = 'local'`
    );
    const updateStmt = this.db.prepare(
      `UPDATE media_items SET lifecycle_state = 'missing' WHERE id = ?`
    );
    const eventStmt = this.db.prepare(`
      INSERT INTO media_events (id, vault_id, media_id, event_type, old_path, new_path, occurred_at)
      VALUES (?, ?, ?, 'missing', ?, NULL, ?)
    `);

    let count = 0;
    const tx = this.db.transaction((paths: string[]) => {
      for (const relPath of paths) {
        const row = findStmt.get(vaultId, relPath) as { id: string } | undefined;
        if (row) {
          updateStmt.run(row.id);
          eventStmt.run(crypto.randomUUID(), vaultId, row.id, relPath, now);
          count += 1;
        }
      }
    });
    tx(missingPaths);
    return count;
  }

  restoreActiveState(mediaIds: string[]): void {
    if (mediaIds.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE media_items SET lifecycle_state = 'active', storage_tier = 'local', offloaded_at = NULL WHERE id = ?`
    );
    const delOffloadStmt = this.db.prepare(`DELETE FROM offloaded_ciphers WHERE media_id = ?`);
    const tx = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        stmt.run(id);
        delOffloadStmt.run(id);
      }
    });
    tx(mediaIds);
  }

  relocateMedia(params: {
    vaultId: string;
    mediaId: string;
    oldRelativePath: string;
    newRelativePath: string;
    newFileName: string;
    mtimeMs: number;
    modifiedAt: string;
    eventType: 'renamed' | 'moved';
    hasThumbnail?: boolean;
  }): void {
    const now = new Date().toISOString();
    // Moving/renaming a file inside Cryptomator creates a new ciphertext path,
    // so backup_state must reset to 'unbacked_up' until the next confirmed cipher batch.
    const deleteStaleDeletedAtTarget = this.db.prepare(`
      DELETE FROM media_items
      WHERE vault_id = ? AND relative_path = ? AND lifecycle_state = 'deleted' AND id != ?
    `);
    const updateStmt = this.db.prepare(`
      UPDATE media_items
      SET relative_path = ?, file_name = ?, mtime_ms = ?, modified_at = ?,
          lifecycle_state = 'active', backup_state = 'unbacked_up',
          has_thumbnail = CASE WHEN ? IS NOT NULL THEN ? ELSE has_thumbnail END
      WHERE id = ? AND vault_id = ?
    `);
    const eventStmt = this.db.prepare(`
      INSERT INTO media_events (id, vault_id, media_id, event_type, old_path, new_path, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const thumbVal =
      typeof params.hasThumbnail === 'boolean' ? (params.hasThumbnail ? 1 : 0) : null;
    const tx = this.db.transaction(() => {
      deleteStaleDeletedAtTarget.run(params.vaultId, params.newRelativePath, params.mediaId);
      updateStmt.run(
        params.newRelativePath,
        params.newFileName,
        params.mtimeMs,
        params.modifiedAt,
        thumbVal,
        thumbVal,
        params.mediaId,
        params.vaultId
      );
      eventStmt.run(
        crypto.randomUUID(),
        params.vaultId,
        params.mediaId,
        params.eventType,
        params.oldRelativePath,
        params.newRelativePath,
        now
      );
    });
    tx();
  }

  markMediaDeleted(vaultId: string, mediaIds: string[]): void {
    if (mediaIds.length === 0) return;
    const now = new Date().toISOString();
    const findStmt = this.db.prepare(
      `SELECT id, relative_path FROM media_items WHERE id = ? AND vault_id = ?`
    );
    const updateStmt = this.db.prepare(
      `UPDATE media_items
       SET lifecycle_state = 'deleted', storage_tier = 'local', offloaded_at = NULL, has_thumbnail = 0
       WHERE id = ? AND vault_id = ?`
    );
    const delOffloadStmt = this.db.prepare(
      `DELETE FROM offloaded_ciphers WHERE vault_id = ? AND media_id = ?`
    );
    const delQueueStmt = this.db.prepare(
      `DELETE FROM offload_queue WHERE vault_id = ? AND media_id = ?`
    );
    const eventStmt = this.db.prepare(`
      INSERT INTO media_events (id, vault_id, media_id, event_type, old_path, new_path, occurred_at)
      VALUES (?, ?, ?, 'deleted', ?, NULL, ?)
    `);
    const tx = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        const row = findStmt.get(id, vaultId) as { id: string; relative_path: string } | undefined;
        if (row) {
          updateStmt.run(id, vaultId);
          delOffloadStmt.run(vaultId, id);
          delQueueStmt.run(vaultId, id);
          eventStmt.run(crypto.randomUUID(), vaultId, id, row.relative_path, now);
        }
      }
    });
    tx(mediaIds);
  }

  /**
   * Dismisses user-acknowledged missing records (index-only; never touches disk files).
   */
  dismissMissingMedia(vaultId: string, mediaIds: string[]): number {
    if (mediaIds.length === 0) return 0;
    const now = new Date().toISOString();
    const findStmt = this.db.prepare(
      `SELECT id, relative_path FROM media_items
       WHERE id = ? AND vault_id = ? AND lifecycle_state = 'missing'`
    );
    const updateStmt = this.db.prepare(
      `UPDATE media_items SET lifecycle_state = 'deleted', storage_tier = 'local', offloaded_at = NULL, has_thumbnail = 0 WHERE id = ? AND vault_id = ?`
    );
    const delOffloadStmt = this.db.prepare(
      `DELETE FROM offloaded_ciphers WHERE vault_id = ? AND media_id = ?`
    );
    const delQueueStmt = this.db.prepare(
      `DELETE FROM offload_queue WHERE vault_id = ? AND media_id = ?`
    );
    const eventStmt = this.db.prepare(`
      INSERT INTO media_events (id, vault_id, media_id, event_type, old_path, new_path, occurred_at)
      VALUES (?, ?, ?, 'deleted', ?, NULL, ?)
    `);
    let count = 0;
    const tx = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        const row = findStmt.get(id, vaultId) as { id: string; relative_path: string } | undefined;
        if (row) {
          updateStmt.run(id, vaultId);
          delOffloadStmt.run(vaultId, id);
          delQueueStmt.run(vaultId, id);
          eventStmt.run(crypto.randomUUID(), vaultId, id, row.relative_path, now);
          count += 1;
        }
      }
    });
    tx(mediaIds);
    return count;
  }

  getMediaEvents(mediaId: string): Array<{
    id: string;
    eventType: string;
    oldPath: string | null;
    newPath: string | null;
    occurredAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, event_type, old_path, new_path, occurred_at
         FROM media_events WHERE media_id = ? ORDER BY occurred_at ASC`
      )
      .all(mediaId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      eventType: String(r.event_type),
      oldPath: r.old_path ? String(r.old_path) : null,
      newPath: r.new_path ? String(r.new_path) : null,
      occurredAt: String(r.occurred_at)
    }));
  }

  // ---- Favorites & Tags ----

  toggleFavorite(mediaId: string): boolean {
    const row = this.db
      .prepare(
        `UPDATE media_items SET is_favorite = 1 - is_favorite WHERE id = ? RETURNING is_favorite`
      )
      .get(mediaId) as { is_favorite: number } | undefined;
    if (!row) throw new Error('Media item not found');
    return Boolean(row.is_favorite);
  }

  getMediaItemById(mediaId: string): MediaItem | null {
    const row = this.db
      .prepare(
        `SELECT m.*, cb.batch_number AS last_batch_number,
                mcm.cipher_rel_path AS map_cipher_path,
                mcm.cipher_file_size AS map_cipher_size,
                mcm.cipher_sha256 AS map_cipher_sha,
                mcm.confidence AS map_confidence,
                mcm.candidate_count AS map_candidate_count,
                mcm.updated_at AS map_updated_at
         FROM media_items m
         LEFT JOIN change_batches cb ON cb.id = m.last_batch_id
         LEFT JOIN media_cipher_mappings mcm ON mcm.media_id = m.id
         WHERE m.id = ?`
      )
      .get(mediaId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const item = this.mapMediaRow(row);
    const tagsMap = this.getTagsForMediaIds([item.id]);
    item.tags = tagsMap.get(item.id) ?? [];
    return item;
  }

  updateMediaSourceUrl(mediaId: string, sourceUrl: string | null): MediaItem | null {
    const normalized = sourceUrl && sourceUrl.trim().length > 0 ? sourceUrl.trim().slice(0, 2048) : null;
    const res = this.db
      .prepare(`UPDATE media_items SET source_url = ? WHERE id = ?`)
      .run(normalized, mediaId);
    if (res.changes === 0) return null;
    return this.getMediaItemById(mediaId);
  }

  setMediaCustomThumbnail(
    mediaId: string,
    hasThumbnail: boolean,
    hasCustomThumbnail: boolean
  ): MediaItem | null {
    const res = this.db
      .prepare(`UPDATE media_items SET has_thumbnail = ?, has_custom_thumbnail = ? WHERE id = ?`)
      .run(hasThumbnail ? 1 : 0, hasCustomThumbnail ? 1 : 0, mediaId);
    if (res.changes === 0) return null;
    return this.getMediaItemById(mediaId);
  }

  listTags(vaultId: string): TagRecord[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.name, t.color,
          COUNT(CASE WHEN m.vault_id = ? AND m.lifecycle_state = 'active' THEN 1 END) AS media_count
         FROM tags t
         LEFT JOIN media_tags mt ON mt.tag_id = t.id
         LEFT JOIN media_items m ON m.id = mt.media_id
         GROUP BY t.id
         ORDER BY t.name ASC`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      color: String(r.color),
      mediaCount: Number(r.media_count ?? 0)
    }));
  }

  createTag(name: string, color = '#3b82f6'): TagRecord {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('标签名称不能为空');
    const existing = this.db
      .prepare(`SELECT id, name, color FROM tags WHERE name = ?`)
      .get(trimmed) as { id: string; name: string; color: string } | undefined;
    if (existing) {
      const cntRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM media_tags mt
           JOIN media_items m ON m.id = mt.media_id
           WHERE mt.tag_id = ? AND m.lifecycle_state = 'active'`
        )
        .get(existing.id) as { cnt: number };
      return {
        id: existing.id,
        name: existing.name,
        color: existing.color,
        mediaCount: Number(cntRow?.cnt ?? 0)
      };
    }
    const id = crypto.randomUUID();
    this.db.prepare(`INSERT INTO tags (id, name, color) VALUES (?, ?, ?)`).run(id, trimmed, color);
    return { id, name: trimmed, color, mediaCount: 0 };
  }

  deleteTag(tagId: string): void {
    this.db.prepare(`DELETE FROM tags WHERE id = ?`).run(tagId);
  }

  setMediaTags(mediaId: string, tagIds: string[]): TagRecord[] {
    const delStmt = this.db.prepare(`DELETE FROM media_tags WHERE media_id = ?`);
    const insStmt = this.db.prepare(
      `INSERT OR IGNORE INTO media_tags (media_id, tag_id) VALUES (?, ?)`
    );
    const tx = this.db.transaction(() => {
      delStmt.run(mediaId);
      for (const tagId of tagIds) {
        insStmt.run(mediaId, tagId);
      }
    });
    tx();
    return this.getTagsForMediaIds([mediaId]).get(mediaId) ?? [];
  }

  private getTagsForMediaIds(mediaIds: string[]): Map<string, TagRecord[]> {
    const map = new Map<string, TagRecord[]>();
    if (mediaIds.length === 0) return map;
    const CHUNK_SIZE = 500;
    for (let i = 0; i < mediaIds.length; i += CHUNK_SIZE) {
      const slice = mediaIds.slice(i, i + CHUNK_SIZE);
      const placeholders = slice.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT mt.media_id, t.id, t.name, t.color
           FROM media_tags mt
           JOIN tags t ON t.id = mt.tag_id
           WHERE mt.media_id IN (${placeholders})
           ORDER BY t.name ASC`
        )
        .all(...slice) as Array<Record<string, unknown>>;

      for (const r of rows) {
        const mId = String(r.media_id);
        const list = map.get(mId) ?? [];
        list.push({
          id: String(r.id),
          name: String(r.name),
          color: String(r.color),
          mediaCount: 0
        });
        map.set(mId, list);
      }
    }
    return map;
  }

  getDuplicateGroups(vaultId: string): DuplicateGroup[] {
    const rows = this.db
      .prepare(
        `WITH dup_hashes AS (
           SELECT content_sha256, MAX(file_size) AS max_file_size, COUNT(*) AS cnt
           FROM media_items
           WHERE vault_id = ? AND lifecycle_state = 'active' AND content_sha256 IS NOT NULL
           GROUP BY content_sha256
           HAVING COUNT(*) >= 2
         )
         SELECT m.*, dh.max_file_size AS dup_file_size, (dh.max_file_size * (dh.cnt - 1)) AS dup_reclaimable
         FROM media_items m
         JOIN dup_hashes dh ON dh.content_sha256 = m.content_sha256
         WHERE m.vault_id = ? AND m.lifecycle_state = 'active'
         ORDER BY dup_reclaimable DESC, m.content_sha256 ASC, m.modified_at ASC`
      )
      .all(vaultId, vaultId) as Array<Record<string, unknown>>;

    if (rows.length === 0) return [];

    const groupMap = new Map<string, DuplicateGroup>();
    const allIds: string[] = [];
    for (const r of rows) {
      const item = this.mapMediaRow(r);
      allIds.push(item.id);
      const sha = String(r.content_sha256);
      let group = groupMap.get(sha);
      if (!group) {
        group = {
          contentSha256: sha,
          fileSize: Number(r.dup_file_size ?? item.fileSize),
          reclaimableBytes: Number(r.dup_reclaimable ?? 0),
          items: []
        };
        groupMap.set(sha, group);
      }
      group.items.push(item);
    }

    const groups = Array.from(groupMap.values());
    const tagsMap = this.getTagsForMediaIds(allIds);
    for (const g of groups) {
      g.reclaimableBytes = g.fileSize * Math.max(0, g.items.length - 1);
      for (const item of g.items) {
        item.tags = tagsMap.get(item.id) ?? [];
      }
    }
    return groups;
  }

  /**
   * Lightweight media lookup for hot custom protocol handlers (`mv-thumb://`, `mv-media://`)
   * avoiding 3-table joins and tag queries.
   */
  getMediaAccessInfo(
    mediaId: string
  ): { id: string; vaultId: string; relativePath: string; mimeExt: string } | null {
    const row = this.db
      .prepare(`SELECT id, vault_id, relative_path, mime_ext FROM media_items WHERE id = ?`)
      .get(mediaId) as
      | { id: string; vault_id: string; relative_path: string; mime_ext: string }
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      vaultId: String(row.vault_id),
      relativePath: String(row.relative_path),
      mimeExt: String(row.mime_ext)
    };
  }

  getMediaById(mediaId: string): MediaItem | null {
    const row = this.db
      .prepare(
        `SELECT m.*, cb.batch_number AS last_batch_number,
                mcm.cipher_rel_path AS map_cipher_path,
                mcm.cipher_file_size AS map_cipher_size,
                mcm.cipher_sha256 AS map_cipher_sha,
                mcm.confidence AS map_confidence,
                mcm.candidate_count AS map_candidate_count,
                mcm.updated_at AS map_updated_at
         FROM media_items m
         LEFT JOIN change_batches cb ON cb.id = m.last_batch_id
         LEFT JOIN media_cipher_mappings mcm ON mcm.media_id = m.id
         WHERE m.id = ?`
      )
      .get(mediaId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const item = this.mapMediaRow(row);
    item.tags = this.getTagsForMediaIds([item.id]).get(item.id) ?? [];
    return item;
  }

  queryMedia(options: MediaQueryOptions): MediaQueryResult {
    const conditions: string[] = ['m.vault_id = ?'];
    const params: unknown[] = [options.vaultId];
    let joinClause = '';

    if (options.tagId) {
      joinClause = 'JOIN media_tags mt ON mt.media_id = m.id';
      conditions.push('mt.tag_id = ?');
      params.push(options.tagId);
    }

    const category = options.category ?? 'all';
    if (category === 'missing') {
      conditions.push(`m.lifecycle_state = 'missing'`);
    } else if (category === 'cloud_archived') {
      conditions.push(`m.lifecycle_state = 'active' AND m.storage_tier = 'cloud_archived'`);
    } else {
      conditions.push(`m.lifecycle_state = 'active'`);
      if (category === 'photos') {
        conditions.push(`m.media_type = 'photo'`);
      } else if (category === 'videos') {
        conditions.push(`m.media_type = 'video'`);
      } else if (category === 'audio') {
        conditions.push(`m.media_type = 'audio'`);
      } else if (category === 'files') {
        conditions.push(`m.media_type = 'file'`);
      } else if (category === 'favorites') {
        conditions.push(`m.is_favorite = 1`);
      } else if (category === 'unbacked_up') {
        conditions.push(`m.backup_state = 'unbacked_up'`);
      }
    }

    if (options.search && options.search.trim().length > 0) {
      const escaped = options.search.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const pattern = `%${escaped}%`;
      conditions.push(
        `(m.file_name LIKE ? ESCAPE '\\' OR m.relative_path LIKE ? ESCAPE '\\' OR COALESCE(m.source_url, '') LIKE ? ESCAPE '\\')`
      );
      params.push(pattern, pattern, pattern);
    }

    const whereClause = conditions.join(' AND ');

    const sortColumnMap: Record<string, string> = {
      modifiedAt: 'm.modified_at',
      createdAt: 'm.created_at',
      fileSize: 'm.file_size',
      fileName: 'm.file_name',
      format: 'LOWER(m.mime_ext)'
    };
    const sortCol =
      category === 'recent' && !options.sortBy
        ? 'm.first_seen_at'
        : sortColumnMap[options.sortBy ?? 'modifiedAt'] ?? 'm.modified_at';
    const sortDir = options.sortOrder === 'asc' ? 'ASC' : 'DESC';

    const limit = Math.min(Math.max(options.limit ?? 200, 1), 5000);
    const offset = Math.max(options.offset ?? 0, 0);

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM media_items m ${joinClause} WHERE ${whereClause}`)
      .get(...params) as { cnt: number };

    const rows = this.db
      .prepare(
        `SELECT m.*, cb.batch_number AS last_batch_number,
                mcm.cipher_rel_path AS map_cipher_path,
                mcm.cipher_file_size AS map_cipher_size,
                mcm.cipher_sha256 AS map_cipher_sha,
                mcm.confidence AS map_confidence,
                mcm.candidate_count AS map_candidate_count,
                mcm.updated_at AS map_updated_at
         FROM media_items m
         ${joinClause}
         LEFT JOIN change_batches cb ON cb.id = m.last_batch_id
         LEFT JOIN media_cipher_mappings mcm ON mcm.media_id = m.id
         WHERE ${whereClause}
         ORDER BY ${sortCol} ${sortDir}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    const items = rows.map((r) => this.mapMediaRow(r));
    const tagsMap = this.getTagsForMediaIds(items.map((i) => i.id));
    for (const item of items) {
      item.tags = tagsMap.get(item.id) ?? [];
    }

    return {
      items,
      total: Number(totalRow.cnt)
    };
  }

  getVaultStats(vaultId: string): VaultStats {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(CASE WHEN lifecycle_state = 'active' THEN 1 END) AS total_count,
          COUNT(CASE WHEN lifecycle_state = 'active' AND media_type = 'photo' THEN 1 END) AS photo_count,
          COUNT(CASE WHEN lifecycle_state = 'active' AND media_type = 'video' THEN 1 END) AS video_count,
          COUNT(CASE WHEN lifecycle_state = 'active' AND media_type = 'audio' THEN 1 END) AS audio_count,
          COUNT(CASE WHEN lifecycle_state = 'active' AND media_type = 'file' THEN 1 END) AS file_count,
          COALESCE(SUM(CASE WHEN lifecycle_state = 'active' THEN file_size ELSE 0 END), 0) AS total_bytes,
          COUNT(CASE WHEN lifecycle_state = 'active' AND storage_tier = 'local' THEN 1 END) AS local_active_count,
          COALESCE(SUM(CASE WHEN lifecycle_state = 'active' AND storage_tier = 'local' THEN file_size ELSE 0 END), 0) AS local_active_bytes,
          COUNT(CASE WHEN lifecycle_state = 'active' AND storage_tier = 'cloud_archived' THEN 1 END) AS cloud_archived_count,
          COALESCE(SUM(CASE WHEN lifecycle_state = 'active' AND storage_tier = 'cloud_archived' THEN file_size ELSE 0 END), 0) AS cloud_archived_bytes,
          COUNT(CASE WHEN lifecycle_state = 'active' AND backup_state = 'unbacked_up' THEN 1 END) AS unbacked_count,
          COALESCE(SUM(CASE WHEN lifecycle_state = 'active' AND backup_state = 'unbacked_up' THEN file_size ELSE 0 END), 0) AS unbacked_bytes,
          COUNT(CASE WHEN lifecycle_state = 'active' AND backup_state = 'in_batch' THEN 1 END) AS in_batch_count,
          COUNT(CASE WHEN lifecycle_state = 'active' AND backup_state = 'backed_up_confirmed' THEN 1 END) AS backed_up_count,
          COUNT(CASE WHEN lifecycle_state = 'missing' THEN 1 END) AS missing_count,
          COUNT(CASE WHEN lifecycle_state = 'active' AND is_favorite = 1 THEN 1 END) AS favorite_count
         FROM media_items WHERE vault_id = ?`
      )
      .get(vaultId) as Record<string, unknown>;

    const dupRow = this.db
      .prepare(
        `SELECT COUNT(*) AS dup_groups FROM (
          SELECT content_sha256
          FROM media_items
          WHERE vault_id = ? AND lifecycle_state = 'active' AND content_sha256 IS NOT NULL
          GROUP BY content_sha256
          HAVING COUNT(*) >= 2
        )`
      )
      .get(vaultId) as { dup_groups: number };

    const batchRow = this.db
      .prepare(
        `SELECT
          COUNT(CASE WHEN status = 'pending_upload' THEN 1 END) AS pending_batches,
          MAX(CASE WHEN status = 'confirmed_uploaded' THEN confirmed_at END) AS last_confirmed_at
         FROM change_batches WHERE vault_id = ?`
      )
      .get(vaultId) as { pending_batches: number; last_confirmed_at: string | null };

    const queueRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM offload_queue q
         JOIN media_items m ON m.id = q.media_id
         WHERE q.vault_id = ? AND m.lifecycle_state != 'deleted'`
      )
      .get(vaultId) as { cnt: number };

    return {
      totalCount: Number(row.total_count ?? 0),
      photoCount: Number(row.photo_count ?? 0),
      videoCount: Number(row.video_count ?? 0),
      audioCount: Number(row.audio_count ?? 0),
      fileCount: Number(row.file_count ?? 0),
      totalBytes: Number(row.total_bytes ?? 0),
      localActiveCount: Number(row.local_active_count ?? 0),
      localActiveBytes: Number(row.local_active_bytes ?? 0),
      cloudArchivedCount: Number(row.cloud_archived_count ?? 0),
      cloudArchivedBytes: Number(row.cloud_archived_bytes ?? 0),
      offloadQueueCount: Number(queueRow?.cnt ?? 0),
      unbackedUpCount: Number(row.unbacked_count ?? 0),
      unbackedUpBytes: Number(row.unbacked_bytes ?? 0),
      inBatchCount: Number(row.in_batch_count ?? 0),
      backedUpCount: Number(row.backed_up_count ?? 0),
      missingCount: Number(row.missing_count ?? 0),
      favoriteCount: Number(row.favorite_count ?? 0),
      duplicateGroupCount: Number(dupRow?.dup_groups ?? 0),
      pendingBatchCount: Number(batchRow?.pending_batches ?? 0),
      lastConfirmedUploadAt: batchRow?.last_confirmed_at ?? null
    };
  }

  // ---- M3: Cipher Snapshots & Change Batches ----

  getLatestConfirmedSnapshot(vaultId: string): { id: string; createdAt: string } | null {
    const row = this.db
      .prepare(
        `SELECT id, created_at FROM cipher_snapshots
         WHERE vault_id = ? AND is_confirmed = 1
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(vaultId) as { id: string; created_at: string } | undefined;
    return row ? { id: row.id, createdAt: row.created_at } : null;
  }

  getSnapshotEntriesMap(snapshotId: string): Map<
    string,
    {
      cipherRelPath: string;
      fileSize: number;
      mtimeMs: number;
      cipherSha256: string;
      isCriticalMeta: boolean;
    }
  > {
    const rows = this.db
      .prepare(
        `SELECT cipher_rel_path, file_size, mtime_ms, cipher_sha256, is_critical_meta
         FROM cipher_entries WHERE snapshot_id = ?`
      )
      .all(snapshotId) as Array<Record<string, unknown>>;
    const map = new Map<
      string,
      {
        cipherRelPath: string;
        fileSize: number;
        mtimeMs: number;
        cipherSha256: string;
        isCriticalMeta: boolean;
      }
    >();
    for (const r of rows) {
      map.set(String(r.cipher_rel_path), {
        cipherRelPath: String(r.cipher_rel_path),
        fileSize: Number(r.file_size),
        mtimeMs: Number(r.mtime_ms),
        cipherSha256: String(r.cipher_sha256),
        isCriticalMeta: Boolean(r.is_critical_meta)
      });
    }
    return map;
  }

  getUnbackedActiveMediaIds(vaultId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM media_items
         WHERE vault_id = ? AND lifecycle_state = 'active' AND backup_state = 'unbacked_up'`
      )
      .all(vaultId) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /**
   * When the local cipher directory is 100% byte-for-byte identical to the latest confirmed
   * cloud baseline (0 cipher diffs), reconcile any stale `unbacked_up` flags back to
   * `backed_up_confirmed` so no bogus 0-byte empty upload batch is ever created.
   */
  reconcileUnbackedMediaToLatestConfirmedBatch(vaultId: string): number {
    const latestBatch = this.db
      .prepare(
        `SELECT id FROM change_batches
         WHERE vault_id = ? AND status = 'confirmed_uploaded'
         ORDER BY batch_number DESC
         LIMIT 1`
      )
      .get(vaultId) as { id: string } | undefined;

    if (!latestBatch) return 0;

    const info = this.db
      .prepare(
        `UPDATE media_items
         SET backup_state = 'backed_up_confirmed',
             last_batch_id = COALESCE(last_batch_id, ?)
         WHERE vault_id = ? AND lifecycle_state = 'active' AND backup_state = 'unbacked_up'`
      )
      .run(latestBatch.id, vaultId);
    return Number(info.changes ?? 0);
  }

  createCipherChangeBatch(params: {
    vaultId: string;
    baseSnapshotId: string | null;
    entries: Array<{
      cipherRelPath: string;
      fileSize: number;
      mtimeMs: number;
      cipherSha256: string;
      isCriticalMeta: boolean;
    }>;
    diffs: Array<{
      cipherRelPath: string;
      diffType: CipherDiffType;
      fileSize: number;
      cipherSha256: string | null;
      isCriticalMeta: boolean;
    }>;
    linkedMediaIds: string[];
    totalFolders?: number;
    dFolders?: number;
  }): ChangeBatchSummary {
    const now = new Date().toISOString();
    const snapshotId = crypto.randomUUID();
    const batchId = crypto.randomUUID();

    const totalBytes = params.entries.reduce((acc, e) => acc + e.fileSize, 0);
    let addedCount = 0;
    let modifiedCount = 0;
    let deletedCount = 0;
    let uploadBytes = 0;

    for (const d of params.diffs) {
      if (d.diffType === 'added') {
        addedCount += 1;
        uploadBytes += d.fileSize;
      } else if (d.diffType === 'modified') {
        modifiedCount += 1;
        uploadBytes += d.fileSize;
      } else {
        deletedCount += 1;
      }
    }

    const insertSnap = this.db.prepare(`
      INSERT INTO cipher_snapshots (id, vault_id, total_files, total_bytes, total_folders, d_folders, is_confirmed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `);
    const insertEntry = this.db.prepare(`
      INSERT INTO cipher_entries (snapshot_id, cipher_rel_path, file_size, mtime_ms, cipher_sha256, is_critical_meta)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertBatch = this.db.prepare(`
      INSERT INTO change_batches (
        id, vault_id, batch_number, base_snapshot_id, target_snapshot_id, status,
        plain_count, cipher_added_count, cipher_modified_count, cipher_deleted_count,
        cipher_upload_bytes, user_note, created_at, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, 'pending_upload', ?, ?, ?, ?, ?, NULL, ?, NULL)
    `);
    const insertDiff = this.db.prepare(`
      INSERT INTO batch_cipher_diffs (id, batch_id, cipher_rel_path, diff_type, file_size, cipher_sha256, is_critical_meta)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertLink = this.db.prepare(`
      INSERT OR IGNORE INTO batch_media_links (batch_id, media_id) VALUES (?, ?)
    `);
    const markMediaInBatch = this.db.prepare(`
      UPDATE media_items SET backup_state = 'in_batch' WHERE id = ? AND backup_state = 'unbacked_up'
    `);

    const tx = this.db.transaction(() => {
      const nextNumRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(batch_number), 0) + 1 AS next_num FROM change_batches WHERE vault_id = ?`
        )
        .get(params.vaultId) as { next_num: number };
      const batchNumber = Number(nextNumRow.next_num);

      insertSnap.run(
        snapshotId,
        params.vaultId,
        params.entries.length,
        totalBytes,
        params.totalFolders ?? 0,
        params.dFolders ?? 0,
        now
      );
      for (const e of params.entries) {
        insertEntry.run(
          snapshotId,
          e.cipherRelPath,
          e.fileSize,
          e.mtimeMs,
          e.cipherSha256,
          e.isCriticalMeta ? 1 : 0
        );
      }

      insertBatch.run(
        batchId,
        params.vaultId,
        batchNumber,
        params.baseSnapshotId,
        snapshotId,
        params.linkedMediaIds.length,
        addedCount,
        modifiedCount,
        deletedCount,
        uploadBytes,
        now
      );

      for (const d of params.diffs) {
        insertDiff.run(
          crypto.randomUUID(),
          batchId,
          d.cipherRelPath,
          d.diffType,
          d.fileSize,
          d.cipherSha256,
          d.isCriticalMeta ? 1 : 0
        );
      }

      for (const mediaId of params.linkedMediaIds) {
        insertLink.run(batchId, mediaId);
        markMediaInBatch.run(mediaId);
      }
    });

    tx();
    return this.getChangeBatchSummary(batchId)!;
  }

  listChangeBatches(vaultId: string): ChangeBatchSummary[] {
    const rows = this.db
      .prepare(`SELECT * FROM change_batches WHERE vault_id = ? ORDER BY batch_number DESC`)
      .all(vaultId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapBatchRow(r));
  }

  getChangeBatchSummary(batchId: string): ChangeBatchSummary | null {
    const row = this.db
      .prepare(`SELECT * FROM change_batches WHERE id = ?`)
      .get(batchId) as Record<string, unknown> | undefined;
    return row ? this.mapBatchRow(row) : null;
  }

  /**
   * Lightweight query returning only added/modified cipher paths in a batch (avoids loading
   * linked media, full snapshot summaries, or touching the filesystem).
   */
  getBatchChangedCipherPaths(batchId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT cipher_rel_path FROM batch_cipher_diffs
         WHERE batch_id = ? AND diff_type IN ('added', 'modified')`
      )
      .all(batchId) as Array<{ cipher_rel_path: string }>;
    return new Set(rows.map((r) => String(r.cipher_rel_path)));
  }

  getChangeBatchDetail(batchId: string, includePlainMedia: boolean): ChangeBatchDetail | null {
    const batch = this.getChangeBatchSummary(batchId);
    if (!batch) return null;

    const diffRows = this.db
      .prepare(
        `SELECT d.*,
                mcm.media_id AS matched_media_id,
                mcm.confidence AS matched_confidence,
                mi.file_name AS matched_plain_name
         FROM batch_cipher_diffs d
         LEFT JOIN media_cipher_mappings mcm
           ON mcm.vault_id = ? AND mcm.cipher_rel_path = d.cipher_rel_path
         LEFT JOIN media_items mi ON mi.id = mcm.media_id
         WHERE d.batch_id = ?
         ORDER BY d.is_critical_meta DESC, d.diff_type ASC, d.cipher_rel_path ASC`
      )
      .all(batch.vaultId, batchId) as Array<Record<string, unknown>>;

    const cipherDiffs: BatchCipherDiffItem[] = diffRows.map((r) => ({
      id: String(r.id),
      batchId: String(r.batch_id),
      cipherRelPath: String(r.cipher_rel_path),
      diffType: String(r.diff_type) as CipherDiffType,
      fileSize: Number(r.file_size),
      cipherSha256: r.cipher_sha256 ? String(r.cipher_sha256) : null,
      isCriticalMeta: Boolean(r.is_critical_meta),
      matchedPlainName: includePlainMedia && r.matched_plain_name ? String(r.matched_plain_name) : null,
      matchedMediaId: includePlainMedia && r.matched_media_id ? String(r.matched_media_id) : null,
      matchedConfidence:
        includePlainMedia && r.matched_confidence
          ? (String(r.matched_confidence) as CipherMatchConfidence)
          : null
    }));

    let linkedMedia: MediaItem[] = [];
    if (includePlainMedia) {
      const mediaRows = this.db
        .prepare(
          `SELECT m.*, cb.batch_number AS last_batch_number
           FROM batch_media_links bml
           JOIN media_items m ON m.id = bml.media_id
           LEFT JOIN change_batches cb ON cb.id = m.last_batch_id
           WHERE bml.batch_id = ?
           ORDER BY m.modified_at DESC`
        )
        .all(batchId) as Array<Record<string, unknown>>;
      linkedMedia = mediaRows.map((r) => this.mapMediaRow(r));
      const tagsMap = this.getTagsForMediaIds(linkedMedia.map((i) => i.id));
      for (const item of linkedMedia) {
        item.tags = tagsMap.get(item.id) ?? [];
      }
    }

    const vault = this.getVault(batch.vaultId);
    const latestSnap = this.getLatestConfirmedSnapshot(batch.vaultId);
    const isLatestOrPending =
      batch.status === 'pending_upload' || latestSnap?.id === batch.targetSnapshotId;

    return {
      batch,
      cipherDiffs,
      linkedMedia,
      linkedMediaHiddenBecauseLocked: !includePlainMedia,
      snapshotSummary: this.getSnapshotFolderSummary(
        batch.targetSnapshotId,
        isLatestOrPending && vault ? vault.cipherRootPath : undefined
      )
    };
  }

  getSnapshotFolderSummary(
    snapshotId: string,
    liveCipherRootFallback?: string
  ): SnapshotFolderSummary {
    const snapRow = this.db
      .prepare(`SELECT total_folders, d_folders FROM cipher_snapshots WHERE id = ?`)
      .get(snapshotId) as { total_folders?: number; d_folders?: number } | undefined;
    const storedFolders = Number(snapRow?.total_folders ?? 0);
    const storedDFolders = Number(snapRow?.d_folders ?? 0);

    const rows = this.db
      .prepare(
        `SELECT cipher_rel_path, file_size
         FROM cipher_entries
         WHERE snapshot_id = ?
         ORDER BY cipher_rel_path ASC`
      )
      .all(snapshotId) as Array<Record<string, unknown>>;

    let totalFiles = 0;
    let totalBytes = 0;
    let dFolderFiles = 0;
    const folderSet = new Set<string>();
    const dFolderSet = new Set<string>();
    const nonDFiles: Array<{ cipherRelPath: string; fileSize: number }> = [];

    for (const r of rows) {
      const relPath = String(r.cipher_rel_path);
      const base = path.posix.basename(relPath);
      if (shouldIgnoreEntry(base)) continue;

      const size = Number(r.file_size ?? 0);
      totalFiles += 1;
      totalBytes += size;

      if (relPath.startsWith('d/')) {
        dFolderFiles += 1;
      } else if (nonDFiles.length < 30) {
        nonDFiles.push({ cipherRelPath: relPath, fileSize: size });
      }

      const parts = relPath.split('/');
      if (parts.length > 1) {
        let acc = '';
        for (let i = 0; i < parts.length - 1; i++) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i];
          folderSet.add(acc);
          if (i >= 1 && parts[0] === 'd') {
            dFolderSet.add(acc);
          }
        }
      }
    }

    let folderCount = storedFolders > 0 ? storedFolders : folderSet.size;
    if (storedFolders === 0 && liveCipherRootFallback && fs.existsSync(liveCipherRootFallback)) {
      const liveCount = countAllSubdirectoriesSync(liveCipherRootFallback);
      if (liveCount >= folderSet.size) {
        folderCount = liveCount;
      }
    }

    let dFolderFolders = storedDFolders > 0 ? storedDFolders : dFolderSet.size;
    if (storedDFolders === 0 && liveCipherRootFallback) {
      const liveDDir = path.join(liveCipherRootFallback, 'd');
      if (fs.existsSync(liveDDir)) {
        const liveDCount = countAllSubdirectoriesSync(liveDDir);
        if (liveDCount >= dFolderSet.size) {
          dFolderFolders = liveDCount;
        }
      }
    }

    return {
      totalFiles,
      totalBytes,
      folderCount,
      dFolderFiles,
      dFolderFolders,
      nonDFiles
    };
  }

  getCloudAuditMap(
    vaultId: string
  ): Map<string, { lastVerifiedSha256: string; lastVerifiedAt: string; verifyCount: number }> {
    const rows = this.db
      .prepare(
        `SELECT cipher_rel_path, last_verified_sha256, last_verified_at, verify_count
         FROM cipher_cloud_audits
         WHERE vault_id = ?`
      )
      .all(vaultId) as Array<Record<string, unknown>>;
    const map = new Map<
      string,
      { lastVerifiedSha256: string; lastVerifiedAt: string; verifyCount: number }
    >();
    for (const r of rows) {
      map.set(String(r.cipher_rel_path), {
        lastVerifiedSha256: String(r.last_verified_sha256),
        lastVerifiedAt: String(r.last_verified_at),
        verifyCount: Number(r.verify_count ?? 1)
      });
    }
    return map;
  }

  upsertCloudAuditRecords(
    vaultId: string,
    records: Array<{ cipherRelPath: string; sha256: string }>
  ): void {
    if (records.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO cipher_cloud_audits (vault_id, cipher_rel_path, last_verified_sha256, last_verified_at, verify_count)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(vault_id, cipher_rel_path) DO UPDATE SET
         last_verified_sha256 = excluded.last_verified_sha256,
         last_verified_at = excluded.last_verified_at,
         verify_count = cipher_cloud_audits.verify_count + 1`
    );
    const tx = this.db.transaction(() => {
      for (const rec of records) {
        stmt.run(vaultId, rec.cipherRelPath, rec.sha256, now);
      }
    });
    tx();
  }

  getCipherToPlainNameMap(vaultId: string): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT mcm.cipher_rel_path, mi.file_name
         FROM media_cipher_mappings mcm
         JOIN media_items mi ON mi.id = mcm.media_id
         WHERE mcm.vault_id = ?`
      )
      .all(vaultId) as Array<Record<string, unknown>>;
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(String(r.cipher_rel_path), String(r.file_name));
    }
    return map;
  }

  confirmChangeBatchUploaded(batchId: string, userNote?: string): ChangeBatchSummary {
    const batch = this.getChangeBatchSummary(batchId);
    if (!batch) throw new Error('批次不存在');
    if (batch.status !== 'pending_upload') {
      throw new Error('仅待上传状态的批次可以确认上传');
    }

    const now = new Date().toISOString();
    const note = userNote && userNote.trim().length > 0 ? userNote.trim() : null;

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE change_batches SET status = 'confirmed_uploaded', user_note = ?, confirmed_at = ? WHERE id = ?`
        )
        .run(note, now, batchId);

      this.db
        .prepare(`UPDATE cipher_snapshots SET is_confirmed = 1 WHERE id = ?`)
        .run(batch.targetSnapshotId);

      this.db
        .prepare(`UPDATE vaults SET last_cipher_scan_at = ? WHERE id = ?`)
        .run(now, batch.vaultId);

      // Atomically link all media items in this batch to 'backed_up_confirmed'
      this.db
        .prepare(
          `UPDATE media_items
           SET backup_state = 'backed_up_confirmed', last_batch_id = ?
           WHERE id IN (SELECT media_id FROM batch_media_links WHERE batch_id = ?)`
        )
        .run(batchId, batchId);
    });

    tx();
    return this.getChangeBatchSummary(batchId)!;
  }

  cancelChangeBatch(batchId: string): ChangeBatchSummary {
    const batch = this.getChangeBatchSummary(batchId);
    if (!batch) throw new Error('批次不存在');
    if (batch.status !== 'pending_upload') {
      throw new Error('仅待上传状态的批次可以作废');
    }

    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE change_batches SET status = 'cancelled' WHERE id = ?`).run(batchId);
      // Roll back linked 'in_batch' media items to 'unbacked_up' so they are never lost
      this.db
        .prepare(
          `UPDATE media_items
           SET backup_state = 'unbacked_up'
           WHERE backup_state = 'in_batch'
             AND id IN (SELECT media_id FROM batch_media_links WHERE batch_id = ?)`
        )
        .run(batchId);
    });

    tx();
    return this.getChangeBatchSummary(batchId)!;
  }

  // ---- M4: Confirmed Snapshots, Verification History & Safe Backup Export ----

  listConfirmedSnapshots(vaultId: string): ConfirmedSnapshotInfo[] {
    const rows = this.db
      .prepare(
        `SELECT cs.id AS snapshot_id, cb.id AS batch_id, cb.batch_number,
                cs.total_files, cs.total_bytes, cb.confirmed_at, cb.user_note
         FROM change_batches cb
         JOIN cipher_snapshots cs ON cs.id = cb.target_snapshot_id
         WHERE cb.vault_id = ? AND cb.status = 'confirmed_uploaded' AND cs.is_confirmed = 1
         ORDER BY cb.batch_number DESC`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      snapshotId: String(r.snapshot_id),
      batchId: String(r.batch_id),
      batchNumber: Number(r.batch_number),
      totalFiles: Number(r.total_files),
      totalBytes: Number(r.total_bytes),
      confirmedAt: String(r.confirmed_at),
      userNote: r.user_note ? String(r.user_note) : null
    }));
  }

  /**
   * Returns a lookup of all historical cipher entries and recorded deleted diffs for this vault,
   * keyed by cipher_sha256, so downloaded cloud files can be verified against past batches.
   */
  getHistoricalCipherLookup(vaultId: string): Map<
    string,
    {
      cipherRelPath: string;
      allRelPaths: string[];
      fileSize: number;
      isCriticalMeta: boolean;
      lastSeenBatchNumber: number | null;
      deletedInBatchNumber: number | null;
    }
  > {
    const map = new Map<
      string,
      {
        cipherRelPath: string;
        allRelPaths: string[];
        fileSize: number;
        isCriticalMeta: boolean;
        lastSeenBatchNumber: number | null;
        deletedInBatchNumber: number | null;
      }
    >();

    // 1. Confirmed/non-cancelled historical snapshot entries for this vault (newest batch first)
    const snapRows = this.db
      .prepare(
        `SELECT ce.cipher_rel_path, ce.file_size, ce.cipher_sha256, ce.is_critical_meta,
                cb.batch_number
         FROM cipher_entries ce
         JOIN cipher_snapshots cs ON cs.id = ce.snapshot_id
         LEFT JOIN change_batches cb ON cb.target_snapshot_id = cs.id
         WHERE cs.vault_id = ?
           AND ce.cipher_sha256 IS NOT NULL
           AND (cs.is_confirmed = 1 OR (cb.id IS NOT NULL AND cb.status != 'cancelled'))
         ORDER BY COALESCE(cb.batch_number, 0) DESC, cs.created_at DESC`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    for (const r of snapRows) {
      const sha = String(r.cipher_sha256);
      if (!sha) continue;
      const relPath = String(r.cipher_rel_path);
      const existing = map.get(sha);
      if (existing) {
        if (!existing.allRelPaths.includes(relPath)) {
          existing.allRelPaths.push(relPath);
        }
        continue;
      }
      map.set(sha, {
        cipherRelPath: relPath,
        allRelPaths: [relPath],
        fileSize: Number(r.file_size),
        isCriticalMeta: Boolean(r.is_critical_meta),
        lastSeenBatchNumber:
          r.batch_number !== null && r.batch_number !== undefined ? Number(r.batch_number) : null,
        deletedInBatchNumber: null
      });
    }

    // 2. Explicit deleted diffs across confirmed or pending batches
    const delRows = this.db
      .prepare(
        `SELECT d.cipher_rel_path, d.file_size, d.cipher_sha256, d.is_critical_meta,
                cb.batch_number
         FROM batch_cipher_diffs d
         JOIN change_batches cb ON cb.id = d.batch_id
         WHERE cb.vault_id = ?
           AND cb.status != 'cancelled'
           AND d.diff_type = 'deleted'
           AND d.cipher_sha256 IS NOT NULL
         ORDER BY cb.batch_number DESC`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    for (const r of delRows) {
      const sha = String(r.cipher_sha256);
      if (!sha) continue;
      const relPath = String(r.cipher_rel_path);
      const existing = map.get(sha);
      const delBatch = Number(r.batch_number);
      if (existing) {
        if (!existing.allRelPaths.includes(relPath)) {
          existing.allRelPaths.push(relPath);
        }
        if (existing.deletedInBatchNumber === null || delBatch > existing.deletedInBatchNumber) {
          existing.deletedInBatchNumber = delBatch;
        }
      } else {
        map.set(sha, {
          cipherRelPath: relPath,
          allRelPaths: [relPath],
          fileSize: Number(r.file_size),
          isCriticalMeta: Boolean(r.is_critical_meta),
          lastSeenBatchNumber: null,
          deletedInBatchNumber: delBatch
        });
      }
    }

    return map;
  }

  recordVerification(record: Omit<VerificationHistoryRecord, 'id' | 'createdAt'>): VerificationHistoryRecord {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO restore_verifications (
          id, vault_id, snapshot_id, batch_number, mode, overall_status,
          ok_count, missing_count, corrupted_count, extra_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        record.vaultId,
        record.snapshotId,
        record.batchNumber,
        record.mode,
        record.overallStatus,
        record.okCount,
        record.missingCount,
        record.corruptedCount,
        record.extraCount,
        createdAt
      );
    return { ...record, id, createdAt };
  }

  listVerificationHistory(vaultId: string): VerificationHistoryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM restore_verifications WHERE vault_id = ? ORDER BY created_at DESC LIMIT 30`
      )
      .all(vaultId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      vaultId: String(r.vault_id),
      snapshotId: String(r.snapshot_id),
      batchNumber: Number(r.batch_number),
      mode: String(r.mode) as VerificationMode,
      overallStatus: String(r.overall_status) as 'ok' | 'issues_found',
      okCount: Number(r.ok_count),
      missingCount: Number(r.missing_count),
      corruptedCount: Number(r.corrupted_count),
      extraCount: Number(r.extra_count),
      createdAt: String(r.created_at)
    }));
  }

  /**
   * Flushes WAL and writes a clean, SQLCipher-encrypted copy directly rekeyed to `targetKeyHex`.
   * Zero plaintext SQLite bytes ever touch disk.
   */
  exportEncryptedCopyWithKey(
    tempEncryptedPath: string,
    currentDbKeyHex: string,
    targetKeyHex: string
  ): void {
    assertHexKey32(currentDbKeyHex, 'currentDbKeyHex');
    assertHexKey32(targetKeyHex, 'targetKeyHex');
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    if (fs.existsSync(tempEncryptedPath)) {
      fs.unlinkSync(tempEncryptedPath);
    }
    const escaped = tempEncryptedPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);

    const copyDb = new Database(tempEncryptedPath);
    try {
      copyDb.pragma(`cipher='sqlcipher'`);
      copyDb.pragma(`key="x'${currentDbKeyHex}'"`);
      copyDb.pragma(`rekey="x'${targetKeyHex}'"`);
    } finally {
      copyDb.close();
    }
  }

  /**
   * Rekeys an already-SQLCipher-encrypted database file directly from `sourceKeyHex` to `targetKeyHex`.
   * Zero plaintext SQLite bytes ever touch disk.
   */
  static rekeyEncryptedDb(
    encryptedDbPath: string,
    sourceKeyHex: string,
    targetKeyHex: string
  ): void {
    assertHexKey32(sourceKeyHex, 'sourceKeyHex');
    assertHexKey32(targetKeyHex, 'targetKeyHex');
    const encDb = new Database(encryptedDbPath);
    try {
      encDb.pragma(`cipher='sqlcipher'`);
      encDb.pragma(`key="x'${sourceKeyHex}'"`);
      // Verify decryption succeeds before rekeying
      encDb.prepare(`SELECT count(*) FROM sqlite_master`).get();
      encDb.pragma(`rekey="x'${targetKeyHex}'"`);
    } finally {
      encDb.close();
    }
  }

  /**
   * Imports a legacy plaintext SQLite file (MVBK01 compatibility) into a fresh SQLCipher-encrypted target file.
   */
  static importPlaintextIntoEncryptedDb(
    tempPlainPath: string,
    targetEncryptedPath: string,
    dbKeyHex: string
  ): void {
    assertHexKey32(dbKeyHex, 'dbKeyHex');
    fs.copyFileSync(tempPlainPath, targetEncryptedPath);
    const encDb = new Database(targetEncryptedPath);
    try {
      encDb.pragma(`cipher='sqlcipher'`);
      encDb.pragma(`rekey="x'${dbKeyHex}'"`);
    } finally {
      encDb.close();
    }
  }

  private mapVaultRow(row: Record<string, unknown>): VaultRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      cipherRootPath: String(row.cipher_root_path),
      mountPointPath: String(row.mount_point_path),
      lastPlainScanAt: row.last_plain_scan_at ? String(row.last_plain_scan_at) : null,
      lastCipherScanAt: row.last_cipher_scan_at ? String(row.last_cipher_scan_at) : null,
      createdAt: String(row.created_at)
    };
  }

  private mapMediaRow(row: Record<string, unknown>): MediaItem {
    return {
      id: String(row.id),
      vaultId: String(row.vault_id),
      relativePath: String(row.relative_path),
      fileName: String(row.file_name),
      mediaType:
        row.media_type === 'video'
          ? 'video'
          : row.media_type === 'audio'
            ? 'audio'
            : row.media_type === 'file'
              ? 'file'
              : 'photo',
      mimeExt: String(row.mime_ext),
      fileSize: Number(row.file_size),
      mtimeMs: Number(row.mtime_ms),
      contentSha256: row.content_sha256 ? String(row.content_sha256) : null,
      width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
      height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
      durationSec:
        row.duration_sec !== null && row.duration_sec !== undefined ? Number(row.duration_sec) : null,
      createdAt: String(row.created_at),
      modifiedAt: String(row.modified_at),
      firstSeenAt: String(row.first_seen_at),
      isFavorite: Boolean(row.is_favorite),
      lifecycleState: String(row.lifecycle_state) as MediaItem['lifecycleState'],
      storageTier:
        String(row.storage_tier ?? 'local') === 'cloud_archived' ? 'cloud_archived' : 'local',
      offloadedAt: row.offloaded_at ? String(row.offloaded_at) : null,
      backupState: String(row.backup_state) as MediaItem['backupState'],
      lastBatchId: row.last_batch_id ? String(row.last_batch_id) : null,
      lastBatchNumber:
        row.last_batch_number !== null && row.last_batch_number !== undefined
          ? Number(row.last_batch_number)
          : null,
      hasThumbnail: Boolean(row.has_thumbnail),
      hasCustomThumbnail: Boolean(row.has_custom_thumbnail),
      sourceUrl: row.source_url ? String(row.source_url) : null,
      tags: [],
      cipherMapping: row.map_cipher_path
        ? ({
            mediaId: String(row.id),
            cipherRelPath: String(row.map_cipher_path),
            cipherFileSize: Number(row.map_cipher_size),
            cipherSha256: row.map_cipher_sha ? String(row.map_cipher_sha) : null,
            confidence: String(row.map_confidence) as CipherMatchConfidence,
            candidateCount: Number(row.map_candidate_count ?? 1),
            updatedAt: String(row.map_updated_at)
          } satisfies MediaCipherMapping)
        : null
    };
  }

  // ---- Single-file Media <-> Cipher Mapping Helpers ----

  getActiveMediaForMapping(
    vaultId: string
  ): Array<{ id: string; fileSize: number; mtimeMs: number }> {
    const rows = this.db
      .prepare(
        `SELECT id, file_size, mtime_ms FROM media_items
         WHERE vault_id = ? AND lifecycle_state = 'active' AND storage_tier = 'local'`
      )
      .all(vaultId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      fileSize: Number(r.file_size),
      mtimeMs: Number(r.mtime_ms)
    }));
  }

  getActiveMediaHashesByRelPath(vaultId: string): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT relative_path, content_sha256 FROM media_items
         WHERE vault_id = ? AND lifecycle_state = 'active' AND content_sha256 IS NOT NULL`
      )
      .all(vaultId) as Array<Record<string, unknown>>;
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(String(r.relative_path), String(r.content_sha256));
    }
    return map;
  }

  getMissingMediaWithoutMapping(
    vaultId: string
  ): Array<{ id: string; fileSize: number; mtimeMs: number; lastBatchId: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.file_size, m.mtime_ms, m.last_batch_id
         FROM media_items m
         LEFT JOIN media_cipher_mappings mcm ON mcm.media_id = m.id
         WHERE m.vault_id = ? AND m.lifecycle_state = 'missing' AND mcm.media_id IS NULL`
      )
      .all(vaultId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      fileSize: Number(r.file_size),
      mtimeMs: Number(r.mtime_ms),
      lastBatchId: r.last_batch_id ? String(r.last_batch_id) : null
    }));
  }

  replaceActiveVaultCipherMappings(
    vaultId: string,
    mappings: Array<{
      mediaId: string;
      cipherRelPath: string;
      cipherFileSize: number;
      cipherSha256: string | null;
      confidence: CipherMatchConfidence;
      candidateCount: number;
    }>
  ): void {
    const now = new Date().toISOString();
    // Preserve existing cipher_sha256 when fast sync provides null and (cipher_rel_path, cipher_file_size) matches
    const prevRows = this.db
      .prepare(
        `SELECT media_id, cipher_rel_path, cipher_file_size, cipher_sha256
         FROM media_cipher_mappings
         WHERE vault_id = ? AND cipher_sha256 IS NOT NULL`
      )
      .all(vaultId) as Array<{
      media_id: string;
      cipher_rel_path: string;
      cipher_file_size: number;
      cipher_sha256: string;
    }>;
    const prevShaMap = new Map<string, string>();
    for (const r of prevRows) {
      prevShaMap.set(`${r.media_id}|${r.cipher_rel_path}|${Number(r.cipher_file_size)}`, r.cipher_sha256);
    }

    const delStmt = this.db.prepare(`
      DELETE FROM media_cipher_mappings
      WHERE vault_id = ?
        AND media_id IN (
          SELECT id FROM media_items
          WHERE vault_id = ? AND lifecycle_state = 'active' AND storage_tier = 'local'
        )
    `);
    const insStmt = this.db.prepare(`
      INSERT OR REPLACE INTO media_cipher_mappings (
        media_id, vault_id, cipher_rel_path, cipher_file_size, cipher_sha256,
        confidence, candidate_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      delStmt.run(vaultId, vaultId);
      for (const m of mappings) {
        const preservedSha =
          m.cipherSha256 ??
          prevShaMap.get(`${m.mediaId}|${m.cipherRelPath}|${m.cipherFileSize}`) ??
          null;
        insStmt.run(
          m.mediaId,
          vaultId,
          m.cipherRelPath,
          m.cipherFileSize,
          preservedSha,
          m.confidence,
          m.candidateCount,
          now
        );
      }
    });
    tx();
  }

  upsertCipherMappings(
    vaultId: string,
    mappings: Array<{
      mediaId: string;
      cipherRelPath: string;
      cipherFileSize: number;
      cipherSha256: string | null;
      confidence: CipherMatchConfidence;
      candidateCount: number;
    }>
  ): void {
    if (mappings.length === 0) return;
    const now = new Date().toISOString();
    const insStmt = this.db.prepare(`
      INSERT OR REPLACE INTO media_cipher_mappings (
        media_id, vault_id, cipher_rel_path, cipher_file_size, cipher_sha256,
        confidence, candidate_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      for (const m of mappings) {
        insStmt.run(
          m.mediaId,
          vaultId,
          m.cipherRelPath,
          m.cipherFileSize,
          m.cipherSha256,
          m.confidence,
          m.candidateCount,
          now
        );
      }
    });
    tx();
  }

  // ---- Cloud Archive (Offload) & Authoritative Retained Manifest ----

  getOffloadedCiphersMap(vaultId: string): Map<
    string,
    {
      mediaId: string;
      cipherRelPath: string;
      fileSize: number;
      cipherSha256: string | null;
      offloadedAt: string;
    }
  > {
    const rows = this.db
      .prepare(
        `SELECT media_id, cipher_rel_path, file_size, cipher_sha256, offloaded_at
         FROM offloaded_ciphers
         WHERE vault_id = ?`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    const map = new Map<
      string,
      {
        mediaId: string;
        cipherRelPath: string;
        fileSize: number;
        cipherSha256: string | null;
        offloadedAt: string;
      }
    >();
    for (const r of rows) {
      map.set(String(r.cipher_rel_path), {
        mediaId: String(r.media_id),
        cipherRelPath: String(r.cipher_rel_path),
        fileSize: Number(r.file_size),
        cipherSha256: r.cipher_sha256 ? String(r.cipher_sha256) : null,
        offloadedAt: String(r.offloaded_at)
      });
    }
    return map;
  }

  markMediaOffloaded(
    vaultId: string,
    entries: Array<{
      mediaId: string;
      cipherRelPath: string;
      cipherFileSize: number;
      cipherSha256: string | null;
    }>
  ): void {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    const updateMediaStmt = this.db.prepare(`
      UPDATE media_items
      SET storage_tier = 'cloud_archived', offloaded_at = ?
      WHERE id = ? AND vault_id = ? AND lifecycle_state = 'active'
    `);
    const insOffloadStmt = this.db.prepare(`
      INSERT OR REPLACE INTO offloaded_ciphers (
        vault_id, cipher_rel_path, media_id, file_size, cipher_sha256, offloaded_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    const delQueueStmt = this.db.prepare(
      `DELETE FROM offload_queue WHERE vault_id = ? AND media_id = ?`
    );
    const tx = this.db.transaction(() => {
      for (const e of entries) {
        updateMediaStmt.run(now, e.mediaId, vaultId);
        insOffloadStmt.run(
          vaultId,
          e.cipherRelPath,
          e.mediaId,
          e.cipherFileSize,
          e.cipherSha256,
          now
        );
        delQueueStmt.run(vaultId, e.mediaId);
      }
    });
    tx();
  }

  listOffloadQueueEntries(
    vaultId: string
  ): Array<{ mediaId: string; action: OffloadQueueAction; queuedAt: string }> {
    const rows = this.db
      .prepare(
        `SELECT oq.media_id, oq.action, oq.queued_at
         FROM offload_queue oq
         JOIN media_items m ON m.id = oq.media_id
         WHERE oq.vault_id = ? AND m.lifecycle_state != 'deleted'
         ORDER BY oq.queued_at DESC`
      )
      .all(vaultId) as Array<{ media_id: string; action: string; queued_at: string }>;
    return rows.map((r) => ({
      mediaId: String(r.media_id),
      action: r.action === 'delete' ? 'delete' : 'offload',
      queuedAt: String(r.queued_at)
    }));
  }

  addToOffloadQueue(
    vaultId: string,
    mediaIds: string[],
    action: OffloadQueueAction = 'offload'
  ): number {
    if (mediaIds.length === 0) return 0;
    const now = new Date().toISOString();
    const checkOffloadStmt = this.db.prepare(`
      SELECT id FROM media_items
      WHERE id = ? AND vault_id = ? AND lifecycle_state = 'active' AND storage_tier = 'local'
    `);
    const checkDeleteStmt = this.db.prepare(`
      SELECT id FROM media_items
      WHERE id = ? AND vault_id = ? AND lifecycle_state != 'deleted'
    `);
    const upsertStmt = this.db.prepare(`
      INSERT INTO offload_queue (vault_id, media_id, action, queued_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(vault_id, media_id) DO UPDATE SET action = excluded.action, queued_at = excluded.queued_at
    `);
    let count = 0;
    const tx = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        const exists = (action === 'delete' ? checkDeleteStmt : checkOffloadStmt).get(
          id,
          vaultId
        ) as { id: string } | undefined;
        if (!exists) continue;
        upsertStmt.run(vaultId, id, action, now);
        count += 1;
      }
    });
    tx(mediaIds);
    return count;
  }

  hasIdenticalContentForSameCipherSize(
    vaultId: string,
    expectedCipherSize: number,
    contentSha256: string | null,
    expectedCandidateCount?: number
  ): boolean {
    if (!contentSha256) return false;
    const rows = this.db
      .prepare(
        `SELECT m.id, m.content_sha256
         FROM media_items m
         JOIN media_cipher_mappings mcm ON mcm.media_id = m.id
         WHERE m.vault_id = ? AND m.lifecycle_state = 'active' AND m.storage_tier = 'local'
           AND mcm.cipher_file_size = ?`
      )
      .all(vaultId, expectedCipherSize) as Array<{ id: string; content_sha256: string | null }>;
    if (rows.length === 0) return false;
    // Refuse if unindexed cipher files share this exact ciphertext size
    if (
      typeof expectedCandidateCount === 'number' &&
      expectedCandidateCount > 0 &&
      rows.length !== expectedCandidateCount
    ) {
      return false;
    }
    return rows.every((r) => r.content_sha256 === contentSha256);
  }

  /**
   * Rolls back a single write-ahead offload record if unlinking the local ciphertext failed.
   */
  rollbackMediaOffload(vaultId: string, mediaId: string, cipherRelPath: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE media_items SET storage_tier = 'local', offloaded_at = NULL
           WHERE id = ? AND vault_id = ? AND lifecycle_state = 'active'`
        )
        .run(mediaId, vaultId);
      this.db
        .prepare(`DELETE FROM offloaded_ciphers WHERE vault_id = ? AND cipher_rel_path = ?`)
        .run(vaultId, cipherRelPath);
    });
    tx();
  }

  removeFromOffloadQueue(vaultId: string, mediaIds: string[]): number {
    if (mediaIds.length === 0) return 0;
    const delStmt = this.db.prepare(
      `DELETE FROM offload_queue WHERE vault_id = ? AND media_id = ?`
    );
    let removed = 0;
    const tx = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        const info = delStmt.run(vaultId, id);
        if (info.changes > 0) removed += 1;
      }
    });
    tx(mediaIds);
    return removed;
  }

  clearOffloadQueue(vaultId: string): number {
    const info = this.db.prepare(`DELETE FROM offload_queue WHERE vault_id = ?`).run(vaultId);
    return info.changes;
  }

  isMediaInOffloadQueue(vaultId: string, mediaId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM offload_queue WHERE vault_id = ? AND media_id = ?`)
      .get(vaultId, mediaId) as { ok: number } | undefined;
    return Boolean(row);
  }

  replaceSystemNoiseCiphers(
    vaultId: string,
    entries: Array<{ cipherRelPath: string; noiseKind: 'ds_store' | 'apple_double' }>
  ): void {
    const now = new Date().toISOString();
    const delStmt = this.db.prepare(`DELETE FROM system_noise_ciphers WHERE vault_id = ?`);
    const insStmt = this.db.prepare(`
      INSERT OR REPLACE INTO system_noise_ciphers (vault_id, cipher_rel_path, noise_kind, detected_at)
      VALUES (?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      delStmt.run(vaultId);
      for (const e of entries) {
        insStmt.run(vaultId, e.cipherRelPath, e.noiseKind, now);
      }
    });
    tx();
  }

  upsertSystemNoiseCiphers(
    vaultId: string,
    entries: Array<{ cipherRelPath: string; noiseKind: 'ds_store' | 'apple_double' }>
  ): void {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO system_noise_ciphers (vault_id, cipher_rel_path, noise_kind, detected_at)
      VALUES (?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      for (const e of entries) {
        stmt.run(vaultId, e.cipherRelPath, e.noiseKind, now);
      }
    });
    tx();
  }

  getSystemNoiseCipherSet(vaultId: string): Set<string> {
    const rows = this.db
      .prepare(`SELECT cipher_rel_path FROM system_noise_ciphers WHERE vault_id = ?`)
      .all(vaultId) as Array<{ cipher_rel_path: string }>;
    return new Set(rows.map((r) => String(r.cipher_rel_path)));
  }

  getDeletedMediaCipherSet(vaultId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT mcm.cipher_rel_path
         FROM media_cipher_mappings mcm
         JOIN media_items m ON m.id = mcm.media_id
         WHERE mcm.vault_id = ? AND m.lifecycle_state = 'deleted'`
      )
      .all(vaultId) as Array<{ cipher_rel_path: string }>;
    return new Set(rows.map((r) => String(r.cipher_rel_path)));
  }

  restoreOffloadedByCipherPaths(vaultId: string, cipherRelPaths: string[]): number {
    if (cipherRelPaths.length === 0) return 0;
    const findStmt = this.db.prepare(`
      SELECT media_id FROM offloaded_ciphers
      WHERE vault_id = ? AND cipher_rel_path = ?
    `);
    const findByMappingStmt = this.db.prepare(`
      SELECT media_id FROM media_cipher_mappings
      WHERE vault_id = ? AND cipher_rel_path = ?
    `);
    const updateMediaStmt = this.db.prepare(`
      UPDATE media_items
      SET lifecycle_state = 'active', storage_tier = 'local', offloaded_at = NULL
      WHERE id = ? AND vault_id = ? AND lifecycle_state != 'deleted'
    `);
    const delOffloadStmt = this.db.prepare(`
      DELETE FROM offloaded_ciphers WHERE vault_id = ? AND cipher_rel_path = ?
    `);

    let restored = 0;
    const tx = this.db.transaction((paths: string[]) => {
      for (const relPath of paths) {
        const offRow = findStmt.get(vaultId, relPath) as { media_id: string } | undefined;
        const mapRows = findByMappingStmt.all(vaultId, relPath) as Array<{ media_id: string }>;
        const targetIds = new Set<string>();
        if (offRow?.media_id) targetIds.add(offRow.media_id);
        for (const mr of mapRows) targetIds.add(mr.media_id);

        if (offRow) {
          delOffloadStmt.run(vaultId, relPath);
        }
        for (const id of targetIds) {
          const info = updateMediaStmt.run(id, vaultId);
          if (info.changes > 0) restored += 1;
        }
      }
    });
    tx(cipherRelPaths);
    return restored;
  }

  listCloudOrMissingMediaIds(vaultId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM media_items
         WHERE vault_id = ?
           AND (
             (lifecycle_state = 'active' AND storage_tier = 'cloud_archived')
             OR lifecycle_state = 'missing'
           )
         ORDER BY file_size DESC, modified_at DESC`
      )
      .all(vaultId) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  listRetainedMediaForManifest(vaultId: string): {
    entries: RetainedManifestEntry[];
    excludedDeletedCount: number;
  } {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.file_size, m.media_type, m.content_sha256,
                m.storage_tier, m.lifecycle_state, m.backup_state, m.offloaded_at,
                COALESCE(oc.cipher_rel_path, mcm.cipher_rel_path) AS cipher_rel_path,
                COALESCE(oc.file_size, mcm.cipher_file_size) AS cipher_file_size,
                COALESCE(oc.cipher_sha256, mcm.cipher_sha256) AS cipher_sha256
         FROM media_items m
         LEFT JOIN offloaded_ciphers oc ON oc.media_id = m.id AND oc.vault_id = m.vault_id
         LEFT JOIN media_cipher_mappings mcm ON mcm.media_id = m.id
         WHERE m.vault_id = ? AND m.lifecycle_state != 'deleted'
         ORDER BY m.storage_tier ASC, m.file_size DESC, m.id ASC`
      )
      .all(vaultId) as Array<Record<string, unknown>>;

    const delRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM media_items
         WHERE vault_id = ? AND lifecycle_state = 'deleted'`
      )
      .get(vaultId) as { cnt: number };

    const entries: RetainedManifestEntry[] = rows.map((r) => ({
      mediaId: String(r.id),
      cipherRelPath: r.cipher_rel_path ? String(r.cipher_rel_path) : null,
      cipherFileSize:
        r.cipher_file_size !== null && r.cipher_file_size !== undefined
          ? Number(r.cipher_file_size)
          : null,
      cipherSha256: r.cipher_sha256 ? String(r.cipher_sha256) : null,
      contentSha256: r.content_sha256 ? String(r.content_sha256) : null,
      fileSize: Number(r.file_size),
      mediaType:
        r.media_type === 'video'
          ? 'video'
          : r.media_type === 'audio'
            ? 'audio'
            : r.media_type === 'file'
              ? 'file'
              : 'photo',
      storageTier:
        String(r.storage_tier ?? 'local') === 'cloud_archived' ? 'cloud_archived' : 'local',
      lifecycleState: String(r.lifecycle_state) === 'missing' ? 'missing' : 'active',
      backupState: String(r.backup_state) as RetainedManifestEntry['backupState'],
      offloadedAt: r.offloaded_at ? String(r.offloaded_at) : null
    }));

    return {
      entries,
      excludedDeletedCount: Number(delRow?.cnt ?? 0)
    };
  }

  // ---- App Settings ----

  getSettings(): AppSettings {
    const defaults: AppSettings = {
      themeMode: 'system',
      accentColor: 'blue',
      customAccentHex: '#2563EB',
      liquidGlass: {
        preset: 'standard',
        blurPx: 24,
        opacity: 72,
        saturation: 175,
        specular: 85
      },
      scanConcurrency: 3,
      unbackedReminderDays: 14,
      spotCheckSampleLimit: 20,
      splashDurationMs: 800,
      dotColors: {
        missing: '#F43F5E',
        unbackedUp: '#F59E0B',
        inBatch: '#3B82F6',
        backedUp: '#10B981'
      }
    };
    const rows = this.db.prepare(`SELECT key, value FROM app_settings`).all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));

    const theme = map.get('themeMode');
    if (theme === 'light' || theme === 'dark' || theme === 'system') {
      defaults.themeMode = theme;
    }
    const legacyAccentMap: Record<string, AppSettings['accentColor']> = {
      purple: 'violet',
      teal: 'emerald',
      sky: 'klein',
      coral: 'rose',
      amber: 'orange',
      graphite: 'slate'
    };
    const rawAccent = map.get('accentColor');
    if (rawAccent) {
      const mapped = legacyAccentMap[rawAccent] ?? (rawAccent as AppSettings['accentColor']);
      if (VALID_ACCENT_SET.has(mapped)) {
        defaults.accentColor = mapped;
      }
    }
    const customAccentHex = map.get('customAccentHex');
    if (customAccentHex && HEX_COLOR_RE.test(customAccentHex)) {
      defaults.customAccentHex = customAccentHex;
    }
    const rawGlass = map.get('liquidGlass');
    if (rawGlass) {
      try {
        const parsed = JSON.parse(rawGlass) as Partial<AppSettings['liquidGlass']>;
        if (parsed.preset && VALID_GLASS_PRESET_SET.has(parsed.preset)) {
          defaults.liquidGlass.preset = parsed.preset;
        }
        if (typeof parsed.blurPx === 'number' && Number.isFinite(parsed.blurPx)) {
          defaults.liquidGlass.blurPx = Math.min(44, Math.max(0, Math.round(parsed.blurPx)));
        }
        if (typeof parsed.opacity === 'number' && Number.isFinite(parsed.opacity)) {
          defaults.liquidGlass.opacity = Math.min(100, Math.max(40, Math.round(parsed.opacity)));
        }
        if (typeof parsed.saturation === 'number' && Number.isFinite(parsed.saturation)) {
          defaults.liquidGlass.saturation = Math.min(240, Math.max(100, Math.round(parsed.saturation)));
        }
        if (typeof parsed.specular === 'number' && Number.isFinite(parsed.specular)) {
          defaults.liquidGlass.specular = Math.min(100, Math.max(0, Math.round(parsed.specular)));
        }
      } catch {
        // Ignore malformed JSON
      }
    }
    const conc = Number(map.get('scanConcurrency'));
    if (Number.isInteger(conc) && conc >= 1 && conc <= 6) {
      defaults.scanConcurrency = conc;
    }
    const reminder = Number(map.get('unbackedReminderDays'));
    if (Number.isInteger(reminder) && reminder >= 0 && reminder <= 365) {
      defaults.unbackedReminderDays = reminder;
    }
    const sample = Number(map.get('spotCheckSampleLimit'));
    if (Number.isInteger(sample) && sample >= 5 && sample <= 100) {
      defaults.spotCheckSampleLimit = sample;
    }
    const rawSplash = map.get('splashDurationMs');
    if (rawSplash !== undefined) {
      const splash = Number(rawSplash);
      if (Number.isInteger(splash) && splash >= 0 && splash <= 3000) {
        defaults.splashDurationMs = splash;
      }
    }
    const rawColors = map.get('dotColors');
    if (rawColors) {
      try {
        const parsed = JSON.parse(rawColors) as Partial<AppSettings['dotColors']>;
        const hexRe = /^#[0-9a-fA-F]{6}$/;
        if (parsed.missing && hexRe.test(parsed.missing)) defaults.dotColors.missing = parsed.missing;
        if (parsed.unbackedUp && hexRe.test(parsed.unbackedUp))
          defaults.dotColors.unbackedUp = parsed.unbackedUp;
        if (parsed.inBatch && hexRe.test(parsed.inBatch)) defaults.dotColors.inBatch = parsed.inBatch;
        if (parsed.backedUp && hexRe.test(parsed.backedUp))
          defaults.dotColors.backedUp = parsed.backedUp;
      } catch {
        // Ignore malformed color JSON and fall back to defaults
      }
    }
    return defaults;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    const nextColors = {
      missing:
        patch.dotColors?.missing && HEX_COLOR_RE.test(patch.dotColors.missing)
          ? patch.dotColors.missing
          : current.dotColors.missing,
      unbackedUp:
        patch.dotColors?.unbackedUp && HEX_COLOR_RE.test(patch.dotColors.unbackedUp)
          ? patch.dotColors.unbackedUp
          : current.dotColors.unbackedUp,
      inBatch:
        patch.dotColors?.inBatch && HEX_COLOR_RE.test(patch.dotColors.inBatch)
          ? patch.dotColors.inBatch
          : current.dotColors.inBatch,
      backedUp:
        patch.dotColors?.backedUp && HEX_COLOR_RE.test(patch.dotColors.backedUp)
          ? patch.dotColors.backedUp
          : current.dotColors.backedUp
    };
    const nextGlass: AppSettings['liquidGlass'] = {
      preset:
        patch.liquidGlass?.preset && VALID_GLASS_PRESET_SET.has(patch.liquidGlass.preset)
          ? patch.liquidGlass.preset
          : current.liquidGlass.preset,
      blurPx: isFiniteNum(patch.liquidGlass?.blurPx)
        ? Math.min(44, Math.max(0, Math.round(patch.liquidGlass.blurPx)))
        : current.liquidGlass.blurPx,
      opacity: isFiniteNum(patch.liquidGlass?.opacity)
        ? Math.min(100, Math.max(40, Math.round(patch.liquidGlass.opacity)))
        : current.liquidGlass.opacity,
      saturation: isFiniteNum(patch.liquidGlass?.saturation)
        ? Math.min(240, Math.max(100, Math.round(patch.liquidGlass.saturation)))
        : current.liquidGlass.saturation,
      specular: isFiniteNum(patch.liquidGlass?.specular)
        ? Math.min(100, Math.max(0, Math.round(patch.liquidGlass.specular)))
        : current.liquidGlass.specular
    };
    const next: AppSettings = {
      themeMode:
        patch.themeMode === 'light' || patch.themeMode === 'dark' || patch.themeMode === 'system'
          ? patch.themeMode
          : current.themeMode,
      accentColor:
        patch.accentColor && VALID_ACCENT_SET.has(patch.accentColor)
          ? patch.accentColor
          : current.accentColor,
      customAccentHex:
        patch.customAccentHex && HEX_COLOR_RE.test(patch.customAccentHex)
          ? patch.customAccentHex
          : current.customAccentHex,
      liquidGlass: nextGlass,
      scanConcurrency: isFiniteNum(patch.scanConcurrency)
        ? Math.min(6, Math.max(1, Math.round(patch.scanConcurrency)))
        : current.scanConcurrency,
      unbackedReminderDays: isFiniteNum(patch.unbackedReminderDays)
        ? Math.min(365, Math.max(0, Math.round(patch.unbackedReminderDays)))
        : current.unbackedReminderDays,
      spotCheckSampleLimit: isFiniteNum(patch.spotCheckSampleLimit)
        ? Math.min(100, Math.max(5, Math.round(patch.spotCheckSampleLimit)))
        : current.spotCheckSampleLimit,
      splashDurationMs: isFiniteNum(patch.splashDurationMs)
        ? Math.min(3000, Math.max(0, Math.round(patch.splashDurationMs)))
        : current.splashDurationMs,
      dotColors: nextColors
    };

    const upsert = this.db.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    const tx = this.db.transaction(() => {
      upsert.run('themeMode', next.themeMode);
      upsert.run('accentColor', next.accentColor);
      upsert.run('customAccentHex', next.customAccentHex);
      upsert.run('liquidGlass', JSON.stringify(next.liquidGlass));
      upsert.run('scanConcurrency', String(next.scanConcurrency));
      upsert.run('unbackedReminderDays', String(next.unbackedReminderDays));
      upsert.run('spotCheckSampleLimit', String(next.spotCheckSampleLimit));
      upsert.run('splashDurationMs', String(next.splashDurationMs));
      upsert.run('dotColors', JSON.stringify(next.dotColors));
    });
    tx();
    return next;
  }

  private mapBatchRow(row: Record<string, unknown>): ChangeBatchSummary {
    return {
      id: String(row.id),
      vaultId: String(row.vault_id),
      batchNumber: Number(row.batch_number),
      baseSnapshotId: row.base_snapshot_id ? String(row.base_snapshot_id) : null,
      targetSnapshotId: String(row.target_snapshot_id),
      status: String(row.status) as ChangeBatchStatus,
      plainCount: Number(row.plain_count ?? 0),
      cipherAddedCount: Number(row.cipher_added_count ?? 0),
      cipherModifiedCount: Number(row.cipher_modified_count ?? 0),
      cipherDeletedCount: Number(row.cipher_deleted_count ?? 0),
      cipherUploadBytes: Number(row.cipher_upload_bytes ?? 0),
      userNote: row.user_note ? String(row.user_note) : null,
      createdAt: String(row.created_at),
      confirmedAt: row.confirmed_at ? String(row.confirmed_at) : null
    };
  }
}

function countAllSubdirectoriesSync(rootDir: string): number {
  let count = 0;
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (shouldIgnoreEntry(e.name)) continue;
      if (e.isDirectory()) {
        count += 1;
        stack.push(path.join(current, e.name));
      }
    }
  }
  return count;
}
