import { parseArgs } from 'node:util';
import { loadConfig } from '../config/env';
import { openDb } from '../db/index';
import { eraseSubject, purgeExpired } from './retention';

/**
 * `npm run purge` — enforce retention TTL.
 * `npm run purge -- --erase <selector>` — data-subject erasure request.
 */
function main(): void {
  const { values } = parseArgs({
    options: {
      erase: { type: 'string' },
      days: { type: 'string' },
    },
  });
  const cfg = loadConfig();
  const db = openDb(cfg);
  db.migrate();

  if (values.erase) {
    const res = eraseSubject(db, values.erase);
    process.stdout.write(
      `✓ erasure: removed ${res.investigations} investigation(s) for "${values.erase}"\n`,
    );
  } else {
    const days = values.days ? Number(values.days) : cfg.RETENTION_DAYS;
    const res = purgeExpired(db, days);
    process.stdout.write(
      `✓ purge: removed ${res.investigations} investigation(s) finished before ${res.cutoff} (retention ${days}d)\n`,
    );
  }
  db.close();
}

main();
