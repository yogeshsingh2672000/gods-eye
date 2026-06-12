import { mkdirSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { messageOf } from '../core/errors';
import { analyzeImage, imageIntelToMarkdown } from './analyze';

const HELP = `
God's Eye — Image-Forensics CLI

Analyzes an image you LAWFULLY HOLD: EXIF/GPS metadata, scene geolocation, and
visible text (OCR). It extracts lawful leads (a username on a screen, an email on
a sign, the GPS where the photo was taken) for you to investigate with the main
engine. It does NOT perform facial recognition and does NOT identify people.

Usage:
  npm run image -- --image <path> --purpose "<why>" [options]

Required:
  --image <path>     Path to the image (jpg/png/gif/webp)
  --purpose "<text>" Stated purpose (compliance gate)

Options:
  --operator <id>    Operator id (default: OS user)
  --no-vision        Skip the Claude visual analysis (EXIF/metadata only, offline)
  --out <dir>        Where to write the report (default: ./data/image-intel)
  --json             Print the JSON report at the end
  --help
`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      image: { type: 'string' },
      purpose: { type: 'string' },
      operator: { type: 'string' },
      'no-vision': { type: 'boolean' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!values.image) throw new Error('--image <path> is required');
  if (!values.purpose || !String(values.purpose).trim()) {
    throw new Error('--purpose is required (compliance: every analysis must state a purpose)');
  }

  const report = await analyzeImage({
    path: String(values.image),
    purpose: String(values.purpose),
    operator: values.operator ? String(values.operator) : userInfo().username || 'cli',
    vision: !values['no-vision'],
  });

  const md = imageIntelToMarkdown(report);
  process.stdout.write('\n' + md + '\n');

  const outDir = values.out ? String(values.out) : join(process.cwd(), 'data', 'image-intel');
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, report.sha256.slice(0, 16));
  writeFileSync(`${base}.md`, md, 'utf8');
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2), 'utf8');
  process.stdout.write(`\nSaved:\n  ${base}.md\n  ${base}.json\n`);
  if (values.json) process.stdout.write('\n' + JSON.stringify(report, null, 2) + '\n');
}

main().catch((e) => {
  process.stderr.write(`\n✗ ${messageOf(e)}\n`);
  process.exitCode = 1;
});
