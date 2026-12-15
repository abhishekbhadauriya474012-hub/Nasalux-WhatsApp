import { createApp } from './app.ts';
import { loadConfig, validateLiveAuthConfig } from './config.ts';
import { createDatabase } from './db.ts';
import { getRealtimeHub } from './realtime.ts';
import { startBackgroundScheduler } from './schedulerService.ts';

const config = loadConfig();
validateLiveAuthConfig(config);
const db = createDatabase(config.dbPath);
const app = createApp({ db, config });
let scheduler: ReturnType<typeof startBackgroundScheduler> | undefined;

async function reportListenError(error: NodeJS.ErrnoException): Promise<void> {
  if (error.code === 'EADDRINUSE' && config.mode === 'demo' &&
      ['127.0.0.1', 'localhost', '0.0.0.0'].includes(config.host)) {
    const url = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
    try {
      const response = await fetch(`${url}/api/health`, {
        redirect: 'error', signal: AbortSignal.timeout(1500),
      });
      const health = await response.json();
      if (response.ok && health.ok && health.service === 'nasalux-whatsapp' &&
          health.mode === 'demo' && health.staging === false) {
        console.log(`[start-demo] Nasalux demo is already running. Open ${url} in your browser.`);
        console.log('[start-demo] You can close this extra window.');
        return;
      }
    } catch {
      // A different application may be using this port.
    }
    console.error(`[start-demo] Port ${config.port} is busy. Could not verify a Nasalux demo there.`);
    return;
  }
  console.error('[nasalux-whatsapp] Server failed to start:', error.message);
}

const server = app.listen(config.port, config.host, (error) => {
  if (error) {
    process.exitCode = 1;
    db.close();
    void reportListenError(error);
    return;
  }
  scheduler = startBackgroundScheduler(db, config, 5000);
  console.log(
    `[nasalux-whatsapp] Listening on http://${config.host}:${config.port} (mode=${config.mode}, db=${config.dbPath})`,
  );
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`[nasalux-whatsapp] Received ${signal}, shutting down...`);
  scheduler?.stop();
  getRealtimeHub(db).closeAll();
  server.close(() => {
    try {
      db.close();
    } catch {
      // Ignore close errors during shutdown
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
