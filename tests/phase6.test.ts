import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { restoreBackupSnapshot } from '../src/backupService.ts';
import { loadConfig, resolveDbPath, validateLiveAuthConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';

describe('Phase 6: Auth, Mode Isolation, Backup & Restore', () => {
  let tmpDir: string;
  let dbPath: string;
  let backupDir: string;
  let publicDir: string;
  let db: ReturnType<typeof createDatabase>;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;

  const ADMIN_PASSWORD = 'Nasalux-Test-Owner-Pass-2026!';
  const SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-phase6-'));
    dbPath = path.join(tmpDir, 'data', 'live', 'nasalux-live.db');
    backupDir = path.join(tmpDir, 'backups');
    publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Nasalux Phase 6 Test</h1>');

    const config = loadConfig({
      mode: 'live',
      host: '127.0.0.1',
      port: 3000,
      publicBaseUrl: 'http://127.0.0.1:3000',
      trustProxy: false,
      dbPath,
      backupDir,
      publicDir,
      dashboardAuth: {
        enabled: true,
        adminPassword: ADMIN_PASSWORD,
        sessionSecret: SESSION_SECRET,
      },
      hermes: {
        enabled: true,
        mode: 'http',
        endpoint: '',
        timeoutMs: 500,
        cliCommand: 'hermes',
      },
    });

    db = createDatabase(dbPath);
    const app = createApp({ db, config });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('requires password & session secret in live mode and isolates demo vs live DB paths', () => {
    assert.equal(
      resolveDbPath('demo', undefined, '/opt/nasalux'),
      path.resolve('/opt/nasalux', 'data', 'demo', 'nasalux-demo.db'),
    );
    assert.equal(
      resolveDbPath('live', undefined, '/opt/nasalux'),
      path.resolve('/opt/nasalux', 'data', 'live', 'nasalux-live.db'),
    );

    const missingSecretsConfig = loadConfig({
      mode: 'live',
      dbPath: path.join(tmpDir, 'missing.db'),
      dashboardAuth: {
        enabled: true,
        adminPassword: '',
        sessionSecret: '',
      },
    });
    assert.throws(() => validateLiveAuthConfig(missingSecretsConfig), /DASHBOARD_ADMIN_PASSWORD/);

    const disabledInLive = loadConfig({
      mode: 'live',
      dbPath: path.join(tmpDir, 'disabled.db'),
      dashboardAuth: {
        enabled: false,
        adminPassword: ADMIN_PASSWORD,
        sessionSecret: SESSION_SECRET,
      },
    });
    assert.throws(() => validateLiveAuthConfig(disabledInLive), /cannot be disabled in live mode/);
  });

  it('enforces dashboard authentication on /api/* and manages login/logout cookies cleanly', async () => {
    // 1. Unauthenticated session & minimal health
    const sessUnauth = (await (await fetch(`${baseUrl}/api/auth/session`)).json()) as {
      authRequired: boolean;
      authenticated: boolean;
      mode: string;
    };
    assert.equal(sessUnauth.authRequired, true);
    assert.equal(sessUnauth.authenticated, false);
    assert.equal(sessUnauth.mode, 'live');

    const healthUnauth = (await (await fetch(`${baseUrl}/api/health`)).json()) as Record<
      string,
      unknown
    >;
    assert.equal(healthUnauth.ok, true);
    assert.equal(healthUnauth.authRequired, true);
    assert.equal(healthUnauth.dbPath, undefined);

    // 2. Protected routes return 401 when unauthenticated
    for (const ep of ['/api/orders', '/api/integrations/status', '/api/alerts']) {
      const r = await fetch(`${baseUrl}${ep}`);
      assert.equal(r.status, 401, `Expected 401 on ${ep}`);
    }
    const backupUnauth = await fetch(`${baseUrl}/api/admin/backup`, { method: 'POST' });
    assert.equal(backupUnauth.status, 401);

    // 3. Invalid password -> 401
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    // 4. Valid login -> sets HttpOnly cookie
    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /nasalux_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookieHeader = setCookie.split(';')[0];

    // 5. Authenticated access succeeds
    const sessAuth = (await (
      await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: cookieHeader } })
    ).json()) as { authenticated: boolean };
    assert.equal(sessAuth.authenticated, true);

    const healthAuth = (await (
      await fetch(`${baseUrl}/api/health`, { headers: { cookie: cookieHeader } })
    ).json()) as Record<string, unknown>;
    assert.equal(healthAuth.dbPath, dbPath);

    const ordersAuth = await fetch(`${baseUrl}/api/orders`, { headers: { cookie: cookieHeader } });
    assert.equal(ordersAuth.status, 200);

    // 6. Logout clears cookie
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') ?? '', /Max-Age=0/);
  });

  it('takes live SQLite backup via /api/admin/backup and restores orders, messages, and timelines after DB wipe', async () => {
    // Login first
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

    // Create order and confirm it
    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({
        orderNumber: '#NLX-BK-101',
        customerName: 'Backup Restore User',
        phone: '+919855551234',
        paymentMethod: 'COD',
        amountInr: 1499,
        items: [{ title: 'Nasalux Strips', qty: 1, priceInr: 1499 }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      order: { id: string; actionToken: string; phone: string };
    };

    await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({
        orderId: created.order.id,
        buttonId: 'confirm',
        actionToken: created.order.actionToken,
        fromPhone: created.order.phone,
      }),
    });
    const beforeBackup = await (await fetch(`${baseUrl}/api/orders/${created.order.id}`, {
      headers: { cookie: cookieHeader },
    })).json() as { timeline: Array<{ eventType: string }> };
    assert.ok(beforeBackup.timeline.some(e => e.eventType === 'WHATSAPP_BUTTON_TAPPED'));
    assert.ok(beforeBackup.timeline.every(e => !e.eventType.includes('DISPATCH')));

    // Take live SQLite backup via POST /api/admin/backup
    const backupRes = await fetch(`${baseUrl}/api/admin/backup`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    assert.equal(backupRes.status, 200);
    const backupData = (await backupRes.json()) as {
      ok: boolean;
      backupPath: string;
      sizeBytes: number;
    };
    assert.equal(backupData.ok, true);
    assert.ok(fs.existsSync(backupData.backupPath));
    assert.ok(backupData.sizeBytes > 0);

    // Simulate total DB wipe / corruption
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.writeFileSync(dbPath, 'CORRUPTED_BYTES', 'utf8');

    // Restore requires --force
    assert.throws(() => restoreBackupSnapshot(backupData.backupPath, dbPath, { force: false }));

    // Restore cleanly
    const restored = restoreBackupSnapshot(backupData.backupPath, dbPath, { force: true });
    assert.equal(restored.integrityCheck, 'ok');
    assert.ok(restored.preRestoreBackupPath && fs.existsSync(restored.preRestoreBackupPath));

    // Reopen DB & restart server, verify full state survived
    db = createDatabase(dbPath);
    const config = loadConfig({
      mode: 'live',
      dbPath,
      backupDir,
      publicDir,
      dashboardAuth: {
        enabled: true,
        adminPassword: ADMIN_PASSWORD,
        sessionSecret: SESSION_SECRET,
      },
    });
    const restartedApp = createApp({ db, config });
    await new Promise<void>((resolve) => {
      server = restartedApp.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const detailAfterRestore = (await (
      await fetch(`${baseUrl}/api/orders/${created.order.id}`, {
        headers: { cookie: cookieHeader },
      })
    ).json()) as {
      order: { orderNumber: string; confirmationStatus: string; nextActionLabel: string };
      messages: unknown[];
      timeline: unknown[];
    };
    assert.equal(detailAfterRestore.order.orderNumber, '#NLX-BK-101');
    assert.equal(detailAfterRestore.order.confirmationStatus, 'CUSTOMER_CONFIRMED');
    assert.equal(detailAfterRestore.order.nextActionLabel, 'Confirmed');
    assert.equal('dispatchStatus' in detailAfterRestore.order, false);
    assert.equal('handoffs' in detailAfterRestore, false);
    assert.equal(detailAfterRestore.messages.length, 2);
    assert.deepEqual(detailAfterRestore.timeline, beforeBackup.timeline);

    // Verify CLI backup script works end-to-end
    const cliBackupPath = path.join(backupDir, 'cli-snapshot.db');
    const cliOut = execFileSync(
      process.execPath,
      ['dist/src/scripts/backup.js', '--out', cliBackupPath],
      {
        env: {
          ...process.env,
          NASALUX_MODE: 'live',
          DB_PATH: dbPath,
          DASHBOARD_ADMIN_PASSWORD: ADMIN_PASSWORD,
          DASHBOARD_SESSION_SECRET: SESSION_SECRET,
        },
        encoding: 'utf8',
      },
    );
    const parsedCli = JSON.parse(cliOut) as { ok: boolean; backupPath: string };
    assert.equal(parsedCli.ok, true);
    assert.ok(fs.existsSync(cliBackupPath));
  });
});
