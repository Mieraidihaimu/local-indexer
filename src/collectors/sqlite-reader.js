import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Safely runs a read-only callback against an external SQLite database.
 * Tries direct read-only open first; if locked by an active app in WAL mode,
 * snapshots the db + wal/shm sidecars into a temp directory and reads cleanly.
 */
export function withReadonlySqlite(dbPath, fn) {
  if (!dbPath || !existsSync(dbPath)) return null;

  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000;');
      return fn(db);
    } finally {
      db.close();
    }
  } catch (openErr) {
    const tempDir = mkdtempSync(join(tmpdir(), 'local-indexer-sqlite-'));
    const tempDb = join(tempDir, basename(dbPath));
    try {
      copyFileSync(dbPath, tempDb);
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) {
          copyFileSync(dbPath + suffix, tempDb + suffix);
        }
      }
      const db = new DatabaseSync(tempDb, { readOnly: true });
      try {
        return fn(db);
      } finally {
        db.close();
      }
    } catch (copyErr) {
      const code = copyErr?.code || openErr?.code;
      if (code === 'EPERM' || code === 'EACCES') {
        console.error(`[local-indexer] skipping protected SQLite (${dbPath}): ${code}`);
        return null;
      }
      throw copyErr;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export function tableExists(db, tableName) {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row?.ok);
}

export function getTableColumns(db, tableName) {
  return new Set(
    db.prepare(`PRAGMA table_info("${tableName}")`).all().map((c) => c.name)
  );
}

const APPLE_EPOCH_OFFSET_SECONDS = 978307200;

export function appleTimestampToIso(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return null;
  const num = Number(val);
  // Heuristic: values < 2_000_000_000 in CoreData/SwiftData are seconds since 2001-01-01.
  const unixMs = num < 2_000_000_000
    ? (num + APPLE_EPOCH_OFFSET_SECONDS) * 1000
    : num * 1000;
  const date = new Date(unixMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
