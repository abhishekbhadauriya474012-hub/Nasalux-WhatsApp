import { createBackupSnapshot } from '../backupService.ts';
import { loadConfig } from '../config.ts';
import { createDatabase } from '../db.ts';

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const outPath = parseArg('--out');
  const db = createDatabase(config.dbPath);
  try {
    const result = await createBackupSnapshot(db, config, outPath);
    console.log(JSON.stringify({ ok: true, mode: config.mode, ...result }, null, 2));
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error('[backup] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
