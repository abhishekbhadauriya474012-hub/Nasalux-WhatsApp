import { restoreBackupSnapshot } from '../backupService.ts';
import { loadConfig } from '../config.ts';

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function main(): void {
  const config = loadConfig();
  const filePath = parseArg('--file');
  const force = process.argv.includes('--force');

  if (!filePath) {
    console.error('Usage: npm run restore -- --file <backup.db> --force');
    process.exit(1);
  }

  const result = restoreBackupSnapshot(filePath, config.dbPath, { force });
  console.log(JSON.stringify({ ok: true, mode: config.mode, ...result }, null, 2));
}

try {
  main();
} catch (err) {
  console.error('[restore] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
}
