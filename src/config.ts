import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig, HermesMode, IntegrationStatus, NasaluxMode } from './types.ts';

let dotEnvLoaded = false;

export function loadDotEnvIfPresent(cwd = process.cwd()): void {
  if (dotEnvLoaded) return;
  dotEnvLoaded = true;
  const envPath = path.resolve(cwd, '.env');
  if (!fs.existsSync(envPath)) return;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function resolveDbPath(mode: NasaluxMode, explicitPath?: string, cwd = process.cwd()): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return path.isAbsolute(explicitPath) ? explicitPath : path.resolve(cwd, explicitPath);
  }
  const filename = mode === 'live' ? 'nasalux-live.db' : 'nasalux-demo.db';
  return path.resolve(cwd, 'data', mode, filename);
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name} "${raw}". Expected a positive number.`);
  }
  return Math.floor(parsed);
}

export function validateLiveAuthConfig(config: AppConfig): void {
  if (config.mode === 'live') {
    if (!config.dashboardAuth.enabled) {
      throw new Error(
        'DASHBOARD_AUTH_ENABLED cannot be disabled in live mode. Owner authentication is required in live mode.',
      );
    }
    if (!config.dashboardAuth.adminPassword || !config.dashboardAuth.sessionSecret) {
      throw new Error(
        'Live mode requires both DASHBOARD_ADMIN_PASSWORD and DASHBOARD_SESSION_SECRET to be configured.',
      );
    }
  } else if (config.dashboardAuth.enabled) {
    if (!config.dashboardAuth.adminPassword || !config.dashboardAuth.sessionSecret) {
      throw new Error(
        'DASHBOARD_AUTH_ENABLED=true requires both DASHBOARD_ADMIN_PASSWORD and DASHBOARD_SESSION_SECRET.',
      );
    }
  }
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const cwd = process.cwd();
  loadDotEnvIfPresent(cwd);

  const rawMode = (overrides.mode ?? process.env.NASALUX_MODE ?? 'demo').toLowerCase().trim();
  if (rawMode !== 'demo' && rawMode !== 'live') {
    throw new Error(`Invalid NASALUX_MODE "${rawMode}". Expected "demo" or "live".`);
  }
  const mode: NasaluxMode = rawMode;

  const rawPort = overrides.port ?? Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(rawPort) || rawPort <= 0 || rawPort > 65535) {
    throw new Error(`Invalid PORT "${String(rawPort)}".`);
  }

  const host = (overrides.host ?? process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const dbPath = resolveDbPath(mode, overrides.dbPath ?? process.env.DB_PATH, cwd);
  const rawBackupDir = (overrides.backupDir ?? process.env.BACKUP_DIR ?? 'backups').trim() || 'backups';
  const backupDir = path.isAbsolute(rawBackupDir)
    ? rawBackupDir
    : path.resolve(cwd, rawBackupDir);
  const publicDir = overrides.publicDir ?? path.resolve(cwd, 'public');

  const publicBaseUrl = (
    overrides.publicBaseUrl ??
    process.env.PUBLIC_BASE_URL ??
    `http://${host}:${rawPort}`
  )
    .trim()
    .replace(/\/+$/, '');

  const trustProxy =
    overrides.trustProxy ??
    (process.env.TRUST_PROXY ?? 'false').toLowerCase().trim() === 'true';

  const rawAuthEnabled = process.env.DASHBOARD_AUTH_ENABLED?.toLowerCase().trim();
  const authEnabled =
    overrides.dashboardAuth?.enabled ??
    (rawAuthEnabled === undefined || rawAuthEnabled === ''
      ? mode === 'live'
      : rawAuthEnabled !== 'false');

  const dashboardAuth = overrides.dashboardAuth ?? {
    enabled: authEnabled,
    adminPassword: process.env.DASHBOARD_ADMIN_PASSWORD ?? '',
    sessionSecret: process.env.DASHBOARD_SESSION_SECRET ?? '',
  };

  const defaultTimings = overrides.defaultTimings ?? {
    reminder1DelayMinutes: parsePositiveInt(
      process.env.REMINDER_1_DELAY_MINUTES,
      120,
      'REMINDER_1_DELAY_MINUTES',
    ),
    reminder2DelayMinutes: parsePositiveInt(
      process.env.REMINDER_2_DELAY_MINUTES,
      240,
      'REMINDER_2_DELAY_MINUTES',
    ),
  };

  const rawMailboxMode = (overrides.mailboxMode ?? process.env.MAILBOX_MODE ?? 'local')
    .toLowerCase()
    .trim();
  const mailboxMode: 'local' | 'smtp' = rawMailboxMode === 'smtp' ? 'smtp' : 'local';
  const ownerAlertEmail =
    (overrides.ownerAlertEmail ?? process.env.OWNER_ALERT_EMAIL ?? 'owner@nasalux.store').trim() ||
    'owner@nasalux.store';

  const smtp = overrides.smtp ?? {
    host: (process.env.SMTP_HOST ?? '').trim(),
    port: parsePositiveInt(process.env.SMTP_PORT, 587, 'SMTP_PORT'),
    secure: (process.env.SMTP_SECURE ?? 'false').toLowerCase().trim() === 'true',
    user: (process.env.SMTP_USER ?? '').trim(),
    pass: process.env.SMTP_PASS ?? '',
    from: (process.env.SMTP_FROM ?? 'alerts@nasalux.store').trim() || 'alerts@nasalux.store',
  };

  const shopify = overrides.shopify ?? {
    shopDomain: (
      process.env.SHOPIFY_SHOP_DOMAIN ??
      process.env.SHOPIFY_STORE_DOMAIN ??
      ''
    ).trim(),
    accessToken: (process.env.SHOPIFY_ACCESS_TOKEN ?? '').trim(),
    webhookSecret: (process.env.SHOPIFY_WEBHOOK_SECRET ?? '').trim(),
    apiVersion: (process.env.SHOPIFY_API_VERSION ?? '2025-01').trim() || '2025-01',
  };

  const meta = overrides.meta ?? {
    accessToken: (
      process.env.META_ACCESS_TOKEN ??
      process.env.WHATSAPP_CLOUD_API_TOKEN ??
      ''
    ).trim(),
    phoneNumberId: (
      process.env.META_PHONE_NUMBER_ID ??
      process.env.WHATSAPP_PHONE_NUMBER_ID ??
      ''
    ).trim(),
    appSecret: (process.env.META_APP_SECRET ?? '').trim(),
    webhookVerifyToken: (process.env.META_WEBHOOK_VERIFY_TOKEN ?? '').trim(),
    templateName:
      (process.env.META_TEMPLATE_NAME ?? 'nasalux_order_confirmation').trim() ||
      'nasalux_order_confirmation',
    templateLanguage: (process.env.META_TEMPLATE_LANGUAGE ?? 'en').trim() || 'en',
    apiVersion: (process.env.META_API_VERSION ?? 'v21.0').trim() || 'v21.0',
  };

  const rawHermesMode = (process.env.HERMES_MODE ?? 'auto').toLowerCase().trim();
  const hermesMode: HermesMode =
    rawHermesMode === 'cli' || rawHermesMode === 'http' ? rawHermesMode : 'auto';

  const hermes = overrides.hermes ?? {
    enabled: (process.env.HERMES_ENABLED ?? 'true').toLowerCase().trim() !== 'false',
    mode: hermesMode,
    endpoint: (process.env.HERMES_ENDPOINT ?? '').trim(),
    timeoutMs: parsePositiveInt(process.env.HERMES_TIMEOUT_MS, 5000, 'HERMES_TIMEOUT_MS'),
    cliCommand: (process.env.HERMES_CLI_COMMAND ?? 'hermes').trim() || 'hermes',
  };

  return {
    mode,
    stagingRecipient: overrides.stagingRecipient,
    host,
    port: rawPort,
    publicBaseUrl,
    trustProxy,
    dbPath,
    backupDir,
    publicDir,
    dashboardAuth,
    defaultTimings,
    mailboxMode,
    ownerAlertEmail,
    smtp,
    shopify,
    meta,
    hermes,
  };
}

export function getIntegrationStatus(config: AppConfig): IntegrationStatus {
  const shopifyConfigured = Boolean(
    config.shopify.shopDomain && config.shopify.accessToken && config.shopify.apiVersion,
  );
  const whatsappConfigured = Boolean(config.meta.accessToken && config.meta.phoneNumberId);
  const whatsappProvider =
    config.mode === 'live' ? 'MetaCloudWhatsAppProvider' : 'SimulatedWhatsAppProvider';
  const statusSummary =
    config.mode === 'live'
      ? whatsappConfigured
        ? 'WhatsApp: Meta Cloud API'
        : 'WhatsApp: Meta Credentials Missing'
      : 'WhatsApp: Simulated (Demo)';

  return {
    mode: config.mode,
    shopifyConfigured,
    shopifyShopDomain: config.shopify.shopDomain || null,
    shopifyWebhookSecretConfigured: Boolean(config.shopify.webhookSecret),
    shopifyReadOnly: true,
    whatsappConfigured,
    whatsappProvider,
    metaWebhookVerifyConfigured: Boolean(config.meta.webhookVerifyToken),
    metaAppSecretConfigured: Boolean(config.meta.appSecret),
    statusSummary,
    mailboxMode: config.mailboxMode,
    smtpConfigured: Boolean(config.smtp.host),
  };
}
