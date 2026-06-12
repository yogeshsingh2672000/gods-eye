import { loadConfig } from '../config/env';
import { openDb } from './index';

/** `npm run migrate` — applies all pending migrations, idempotently. */
function main(): void {
  const cfg = loadConfig();
  const db = openDb(cfg);
  db.migrate();
  process.stdout.write(`✓ migrations applied — database ready at ${cfg.DATABASE_URL}\n`);
  db.close();
}

main();
