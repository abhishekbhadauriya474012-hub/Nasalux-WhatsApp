import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig, ClockState, TimingSettings } from './types.ts';
import { AppError, formatIstTimestamp } from './utils.ts';

interface StoredClock {
  mode: 'real' | 'virtual';
  offsetMs: number;
}

const CLOCK_KEY = 'demo_clock';
const TIMINGS_KEY = 'timings';

function readClockRecord(db: DatabaseSync): StoredClock {
  const row = db
    .prepare('SELECT value_json FROM app_settings WHERE key = ?')
    .get(CLOCK_KEY) as { value_json?: string } | undefined;

  if (!row?.value_json) {
    return { mode: 'real', offsetMs: 0 };
  }

  try {
    const parsed = JSON.parse(row.value_json) as Partial<StoredClock>;
    if (parsed.mode === 'virtual' && typeof parsed.offsetMs === 'number' && Number.isFinite(parsed.offsetMs)) {
      return { mode: 'virtual', offsetMs: parsed.offsetMs };
    }
  } catch {
    // Fall back to real clock if setting JSON is malformed
  }

  return { mode: 'real', offsetMs: 0 };
}

function writeClockRecord(db: DatabaseSync, record: StoredClock): void {
  const updatedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(CLOCK_KEY, JSON.stringify(record), updatedAt);
}

export function getNowDate(db: DatabaseSync): Date {
  const stored = readClockRecord(db);
  return new Date(Date.now() + (stored.mode === 'virtual' ? stored.offsetMs : 0));
}

export function getNowIso(db: DatabaseSync): string {
  return getNowDate(db).toISOString();
}

export function getClockState(db: DatabaseSync): ClockState {
  const stored = readClockRecord(db);
  const offsetMs = stored.mode === 'virtual' ? stored.offsetMs : 0;
  const nowDate = new Date(Date.now() + offsetMs);
  return {
    mode: stored.mode,
    nowUtc: nowDate.toISOString(),
    nowIst: formatIstTimestamp(nowDate),
    offsetMs,
  };
}

export function advanceClock(
  db: DatabaseSync,
  input: { minutes?: number; hours?: number },
): ClockState {
  const minutes = input?.minutes === undefined ? 0 : Number(input.minutes);
  const hours = input?.hours === undefined ? 0 : Number(input.hours);

  if (!Number.isFinite(minutes) || !Number.isFinite(hours) || minutes < 0 || hours < 0) {
    throw new AppError(400, 'minutes and hours must be non-negative numbers');
  }

  const deltaMs = Math.round((hours * 60 + minutes) * 60_000);
  if (deltaMs <= 0) {
    throw new AppError(400, 'Specify a positive number of minutes or hours to advance');
  }

  const current = readClockRecord(db);
  const nextOffset = (current.mode === 'virtual' ? current.offsetMs : 0) + deltaMs;
  writeClockRecord(db, { mode: 'virtual', offsetMs: nextOffset });
  return getClockState(db);
}

export function setClock(db: DatabaseSync, isoTime: string): ClockState {
  if (typeof isoTime !== 'string' || !isoTime.trim()) {
    throw new AppError(400, 'isoTime is required');
  }
  const targetMs = Date.parse(isoTime.trim());
  if (!Number.isFinite(targetMs)) {
    throw new AppError(400, `Invalid isoTime "${isoTime}"`);
  }
  const offsetMs = targetMs - Date.now();
  writeClockRecord(db, { mode: 'virtual', offsetMs });
  return getClockState(db);
}

export function resetClock(db: DatabaseSync): ClockState {
  writeClockRecord(db, { mode: 'real', offsetMs: 0 });
  return getClockState(db);
}

export function getTimingSettings(
  db: DatabaseSync,
  defaults: AppConfig['defaultTimings'],
): TimingSettings {
  const row = db
    .prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?')
    .get(TIMINGS_KEY) as { value_json?: string; updated_at?: string } | undefined;

  if (row?.value_json) {
    try {
      const parsed = JSON.parse(row.value_json) as Partial<TimingSettings>;
      return {
        reminder1DelayMinutes:
          typeof parsed.reminder1DelayMinutes === 'number' && parsed.reminder1DelayMinutes > 0
            ? parsed.reminder1DelayMinutes
            : defaults.reminder1DelayMinutes,
        reminder2DelayMinutes:
          typeof parsed.reminder2DelayMinutes === 'number' && parsed.reminder2DelayMinutes > 0
            ? parsed.reminder2DelayMinutes
            : defaults.reminder2DelayMinutes,
        updatedAt: row.updated_at ?? new Date().toISOString(),
      };
    } catch {
      // fall back to defaults
    }
  }

  return {
    reminder1DelayMinutes: defaults.reminder1DelayMinutes,
    reminder2DelayMinutes: defaults.reminder2DelayMinutes,
    updatedAt: getNowIso(db),
  };
}

export function updateTimingSettings(
  db: DatabaseSync,
  defaults: AppConfig['defaultTimings'],
  patch: Partial<{
    reminder1DelayMinutes: number;
    reminder2DelayMinutes: number;
  }>,
): TimingSettings {
  const current = getTimingSettings(db, defaults);
  const next = {
    reminder1DelayMinutes:
      patch.reminder1DelayMinutes !== undefined
        ? Number(patch.reminder1DelayMinutes)
        : current.reminder1DelayMinutes,
    reminder2DelayMinutes:
      patch.reminder2DelayMinutes !== undefined
        ? Number(patch.reminder2DelayMinutes)
        : current.reminder2DelayMinutes,
  };

  for (const [k, v] of Object.entries(next)) {
    if (!Number.isFinite(v) || v <= 0) {
      throw new AppError(400, `${k} must be a positive number of minutes`);
    }
  }

  if (next.reminder2DelayMinutes <= next.reminder1DelayMinutes) {
    throw new AppError(400, 'reminder2DelayMinutes must be greater than reminder1DelayMinutes');
  }

  const updatedAt = getNowIso(db);
  db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(TIMINGS_KEY, JSON.stringify(next), updatedAt);

  return {
    ...next,
    updatedAt,
  };
}
