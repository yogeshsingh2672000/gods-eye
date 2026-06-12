import { mkdirSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { loadConfig } from './config/env';
import { attachConsolePresenter } from './core/console';
import { SimpleEventBus } from './core/eventbus';
import { messageOf } from './core/errors';
import { createRootLogger } from './core/logger';
import type { SelectorType } from './core/types';
import { openDb } from './db/index';
import { runInvestigation, type RunMode } from './engine';

const HELP = `
God's Eye — OSINT investigation CLI

Usage:
  npm run investigate -- --email <addr> --purpose "<why>" [options]
  npm run investigate -- --username <handle> --purpose "<why>" [--agentic]
  npm run investigate -- --domain <domain> --purpose "<why>"
  npm run investigate -- --phone <e164> --purpose "<why>"
  npm run investigate -- --name "<full name>" --purpose "<why>"

Selector (exactly one required):
  --email, --username, --phone, --domain, --name

Required:
  --purpose "<text>"      Stated purpose (compliance gate — fails fast if missing)

Options:
  --operator <id>         Operator id (default: OS user)
  --profile <p>           passive | active            (default: from config)
  --mode <m>              deterministic | agentic     (default: deterministic)
  --agentic               Shortcut for --mode agentic (requires AWS Bedrock)
  --max-depth <n>         Cascade depth bound          (default: from config)
  --skip-correlation      Skip the Phase-3 correlation pass
  --out <dir>             Write dossier .md/.json here  (default: ./data/dossiers)
  --json                  Print the dossier JSON to stdout at the end
  --help                  Show this help
`;

function pickSelector(values: Record<string, unknown>): { type: SelectorType; value: string } {
  const map: [SelectorType, string][] = [
    ['email', 'email'],
    ['username', 'username'],
    ['phone', 'phone'],
    ['domain', 'domain'],
    ['name', 'name'],
  ];
  const provided = map.filter(([k]) => typeof values[k] === 'string' && values[k]);
  if (provided.length === 0) {
    throw new Error('no selector given — provide one of --email/--username/--phone/--domain/--name');
  }
  if (provided.length > 1) {
    throw new Error('provide exactly one selector type');
  }
  const [type] = provided[0]!;
  return { type, value: String(values[type]) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      username: { type: 'string' },
      phone: { type: 'string' },
      domain: { type: 'string' },
      name: { type: 'string' },
      purpose: { type: 'string' },
      operator: { type: 'string' },
      profile: { type: 'string' },
      mode: { type: 'string' },
      agentic: { type: 'boolean' },
      'max-depth': { type: 'string' },
      'skip-correlation': { type: 'boolean' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    allowPositionals: true,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  // Compliance gate from day one: purpose is mandatory, fail fast.
  if (!values.purpose || !String(values.purpose).trim()) {
    throw new Error('--purpose is required (compliance: every run must state a purpose)');
  }

  const selector = pickSelector(values);
  const config = loadConfig();
  const log = createRootLogger();
  const bus = new SimpleEventBus();
  attachConsolePresenter(bus);

  const db = openDb(config);
  db.migrate();

  const mode: RunMode = values.agentic || values.mode === 'agentic' ? 'agentic' : 'deterministic';
  const profile = values.profile === 'active' ? 'active' : values.profile === 'passive' ? 'passive' : undefined;

  const result = await runInvestigation(
    {
      selectorType: selector.type,
      selector: selector.value,
      purpose: String(values.purpose),
      operatorId: values.operator ? String(values.operator) : userInfo().username || 'cli',
      scanProfile: profile,
      mode,
      maxDepth: values['max-depth'] ? Number(values['max-depth']) : undefined,
      correlate: !values['skip-correlation'],
    },
    { db, bus, log, config },
  );

  // Persist the dossier as files for convenience.
  const inv = db.getInvestigation(result.investigationId)!;
  const outDir = values.out ? String(values.out) : join(process.cwd(), 'data', 'dossiers');
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, result.investigationId);
  if (inv.dossier_md) writeFileSync(`${base}.md`, inv.dossier_md, 'utf8');
  if (inv.dossier_json) writeFileSync(`${base}.json`, inv.dossier_json, 'utf8');

  process.stdout.write(`\nDossier saved:\n  ${base}.md\n  ${base}.json\n`);
  if (values.json && inv.dossier_json) {
    process.stdout.write('\n' + inv.dossier_json + '\n');
  }

  db.close();
}

main().catch((e) => {
  process.stderr.write(`\n✗ ${messageOf(e)}\n`);
  process.exitCode = 1;
});
