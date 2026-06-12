import { apiKeys, loadConfig } from '../config/env';
import { attachConsolePresenter } from '../core/console';
import { ConfigError, messageOf } from '../core/errors';
import { SimpleEventBus } from '../core/eventbus';
import { createRootLogger } from '../core/logger';
import { openDb } from '../db/index';
import { buildApp } from './app';
import { EventHub } from './hub';
import { InvestigationWorker } from './queue';

async function main(): Promise<void> {
  const config = loadConfig();
  const keys = apiKeys(config);
  if (keys.length === 0) {
    // Fail fast: never start an unauthenticated API.
    throw new ConfigError('API_KEYS must contain at least one bearer key to start the server');
  }

  const log = createRootLogger();
  const bus = new SimpleEventBus();
  attachConsolePresenter(bus); // operators see live activity in the server console too

  const db = openDb(config);
  db.migrate();

  const hub = new EventHub(bus);
  const worker = new InvestigationWorker({ db, bus, log, config });
  worker.start();

  const app = buildApp({ db, bus, log, config, hub, apiKeys: keys });
  await app.listen({ port: config.API_PORT, host: config.API_HOST });
  log.info(
    { url: `http://${config.API_HOST}:${config.API_PORT}`, keys: keys.length },
    "God's Eye API listening",
  );
  process.stdout.write(
    `\nGod's Eye API on http://${config.API_HOST}:${config.API_PORT}\n` +
      `  POST /investigations            (Bearer <API_KEY>)\n` +
      `  GET  /investigations/:id\n` +
      `  GET  /investigations/:id/stream (SSE)\n\n`,
  );

  const shutdown = async (sig: string): Promise<void> => {
    log.info({ sig }, 'shutting down');
    worker.stop();
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((e) => {
  process.stderr.write(`\n✗ server failed to start: ${messageOf(e)}\n`);
  process.exit(1);
});
