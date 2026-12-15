import crypto from 'node:crypto';
import type { Request } from 'express';
import type { AppConfig } from './types.ts';

export const SESSION_COOKIE_NAME = 'nasalux_session';
const SESSION_TTL_SECONDS = 24 * 60 * 60;

export function verifyPassword(provided: string, expected: string): boolean {
  if (!provided || !expected) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function signSessionToken(
  sessionSecret: string,
  nowMs: number = Date.now(),
  ttlSeconds: number = SESSION_TTL_SECONDS,
): string {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ iat, exp }), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', sessionSecret)
    .update(payload, 'utf8')
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined,
  sessionSecret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!token || !sessionSecret) {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return false;
  }
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) {
    return false;
  }

  const expectedSigBuf = crypto
    .createHmac('sha256', sessionSecret)
    .update(payload, 'utf8')
    .digest();
  let actualSigBuf: Buffer;
  try {
    actualSigBuf = Buffer.from(providedSig, 'base64url');
  } catch {
    return false;
  }

  if (expectedSigBuf.length === 0 || expectedSigBuf.length !== actualSigBuf.length) {
    return false;
  }
  if (!crypto.timingSafeEqual(expectedSigBuf, actualSigBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    const nowSec = Math.floor(nowMs / 1000);
    return typeof parsed.exp === 'number' && parsed.exp > nowSec;
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

export function isRequestAuthenticated(req: Request, config: AppConfig): boolean {
  if (!config.dashboardAuth.enabled) {
    return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  return verifySessionToken(token, config.dashboardAuth.sessionSecret);
}

export function shouldUseSecureCookie(config: AppConfig, req?: Request): boolean {
  if (config.publicBaseUrl.toLowerCase().startsWith('https://')) {
    return true;
  }
  if (config.trustProxy && req?.secure) {
    return true;
  }
  return config.trustProxy;
}

export function buildSessionCookie(token: string, config: AppConfig, req?: Request): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (shouldUseSecureCookie(config, req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookie(config: AppConfig, req?: Request): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (shouldUseSecureCookie(config, req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
