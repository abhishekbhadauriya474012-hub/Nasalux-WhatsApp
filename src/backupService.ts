import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { AppConfig } from './types.ts';

export interface BackupSnapshotResult {
  backupPath: string;
  filename: string;
  sizeBytes: number;
  pagesCopied: number;
  createdAt: string;
}

export interface RestoreSnapshotResult {
  restoredFrom: string;
  targetDbPath: string;
  preRestoreBackupPath: string | null;
  integrityCheck: string;
}

function formatBackupTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function checkDatabaseIntegrity(dbFilePath: string): string {
  const checkDb = new DatabaseSync(dbFilePath);
  try {
    const row = checkDb.prepare('PRAGMA integrity_check;').get() as
      | { integrity_check?: string }
      | undefined;
    const status = String(row?.integrity_check ?? '').toLowerCase();
    if (status !== 'ok') {
      throw new Error(`SQLite integrity_check failed for "${dbFilePath}": ${status}`);
    }
    return status;
  } finally {
    checkDb.close();
  }
}

export async function createBackupSnapshot(
  sourceDb: DatabaseSync,
  config: AppConfig,
  outPath?: string,
): Promise<BackupSnapshotResult> {
  const createdAt = new Date().toISOString();
  const destPath = outPath
    ? path.isAbsolute(outPath)
      ? outPath
      : path.resolve(process.cwd(), outPath)
    : path.join(config.backupDir, `${config.mode}-${formatBackupTimestamp()}.db`);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) {
    fs.rmSync(destPath, { force: true });
  }

  const pagesCopied = await backup(sourceDb, destPath);
  checkDatabaseIntegrity(destPath);
  const sizeBytes = fs.statSync(destPath).size;

  return {
    backupPath: destPath,
    filename: path.basename(destPath),
    sizeBytes,
    pagesCopied,
    createdAt,
  };
}

export function restoreBackupSnapshot(
  backupFilePath: string,
  targetDbPath: string,
  options: { force?: boolean } = {},
): RestoreSnapshotResult {
  if (!options.force) {
    throw new Error('Refusing to overwrite target database without --force flag.');
  }

  const resolvedBackup = path.isAbsolute(backupFilePath)
    ? backupFilePath
    : path.resolve(process.cwd(), backupFilePath);
  if (!fs.existsSync(resolvedBackup)) {
    throw new Error(`Backup file not found: "${resolvedBackup}"`);
  }

  checkDatabaseIntegrity(resolvedBackup);

  const resolvedTarget = path.isAbsolute(targetDbPath)
    ? targetDbPath
    : path.resolve(process.cwd(), targetDbPath);
  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });

  let preRestoreBackupPath: string | null = null;
  if (fs.existsSync(resolvedTarget)) {
    preRestoreBackupPath = `${resolvedTarget}.pre-restore.${formatBackupTimestamp()}.bak`;
    fs.copyFileSync(resolvedTarget, preRestoreBackupPath);
  }

  // Remove stale WAL/SHM sidecars before replacing main DB file
  fs.rmSync(`${resolvedTarget}-wal`, { force: true });
  fs.rmSync(`${resolvedTarget}-shm`, { force: true });

  fs.copyFileSync(resolvedBackup, resolvedTarget);

  const restoredDb = new DatabaseSync(resolvedTarget);
  try {
    restoredDb.exec('PRAGMA journal_mode = WAL;');
  } finally {
    restoredDb.close();
  }

  const integrityCheck = checkDatabaseIntegrity(resolvedTarget);

  return {
    restoredFrom: resolvedBackup,
    targetDbPath: resolvedTarget,
    preRestoreBackupPath,
    integrityCheck,
  };
}
