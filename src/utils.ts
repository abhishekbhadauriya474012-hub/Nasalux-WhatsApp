import crypto from 'node:crypto';

export class AppError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function formatIstTimestamp(date: Date = new Date()): string {
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(date);
  return `${formatted} IST`;
}

export function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount);
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function generateToken(): string {
  return crypto.randomBytes(12).toString('hex');
}

/**
 * Normalizes customer phone numbers into E.164 format (+<country><number>).
 * Defaults 10-digit local Indian mobile numbers (and 0-prefixed 11-digit numbers) to +91.
 */
export function normalizePhone(raw: string): string {
  if (typeof raw !== 'string') {
    throw new AppError(400, 'Phone number is required');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AppError(400, 'Phone number is required');
  }

  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');

  if (hasPlus) {
    if (digits.length < 8 || digits.length > 15) {
      throw new AppError(400, `Invalid phone number "${raw}"`);
    }
    return `+${digits}`;
  }

  if (digits.length === 10) {
    return `+91${digits}`;
  }

  if (digits.length === 11 && digits.startsWith('0')) {
    return `+91${digits.slice(1)}`;
  }

  if (digits.length >= 11 && digits.length <= 15) {
    return `+${digits}`;
  }

  throw new AppError(400, `Invalid phone number "${raw}"`);
}
