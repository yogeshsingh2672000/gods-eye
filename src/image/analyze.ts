import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';

import { InputError } from '../core/errors';
import { extractExif, type ExifIntel } from './exif';
import { extractLeads, type Lead } from './leads';
import { analyzeImageWithVision, type ImageFormat, type VisionIntel } from './vision';

export interface ImageIntel {
  file: string;
  sizeBytes: number;
  sha256: string;
  format: ImageFormat;
  purpose: string;
  operator: string;
  exif: ExifIntel;
  vision?: VisionIntel;
  leads: Lead[];
  generatedAt: string;
}

const FORMAT_BY_EXT: Record<string, ImageFormat> = {
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.gif': 'gif',
  '.webp': 'webp',
};

export async function analyzeImage(opts: {
  path: string;
  purpose: string;
  operator: string;
  vision?: boolean;
}): Promise<ImageIntel> {
  if (!existsSync(opts.path)) throw new InputError(`image not found: ${opts.path}`);
  const ext = extname(opts.path).toLowerCase();
  const format = FORMAT_BY_EXT[ext];
  if (!format) throw new InputError(`unsupported image format "${ext}" (use jpg/png/gif/webp)`);

  const buffer = readFileSync(opts.path);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const exif = await extractExif(buffer);
  const vision = opts.vision === false ? undefined : await analyzeImageWithVision(buffer, format);
  const leads = extractLeads(vision?.ocrText ?? '', vision?.identifiers ?? [], exif);

  return {
    file: opts.path,
    sizeBytes: buffer.length,
    sha256,
    format,
    purpose: opts.purpose,
    operator: opts.operator,
    exif,
    vision,
    leads,
    generatedAt: new Date().toISOString(),
  };
}

export function imageIntelToMarkdown(r: ImageIntel): string {
  const L: string[] = [];
  L.push(`# Image-Forensics Report — ${r.file.split(/[\\/]/).pop()}`);
  L.push('');
  L.push(`**Purpose:** ${r.purpose}  `);
  L.push(`**Operator:** ${r.operator}  `);
  L.push(`**SHA-256:** \`${r.sha256}\`  `);
  L.push(`**Size:** ${r.sizeBytes} bytes · **Format:** ${r.format}  `);
  L.push(`**Generated:** ${r.generatedAt}  `);
  L.push('');

  L.push('## Metadata (EXIF)');
  L.push('');
  if (!r.exif.hasExif) {
    L.push('_No EXIF metadata present (stripped or never written)._');
  } else {
    if (r.exif.gps) {
      L.push(`- **GPS:** ${r.exif.gps.latitude}, ${r.exif.gps.longitude} — [map](${r.exif.gps.mapUrl})`);
    }
    if (r.exif.capturedAt) L.push(`- **Captured at:** ${r.exif.capturedAt}`);
    if (r.exif.device) {
      const d = r.exif.device;
      L.push(`- **Device:** ${[d.make, d.model, d.lens, d.software].filter(Boolean).join(' · ')}`);
    }
    for (const [k, v] of Object.entries(r.exif.fields)) L.push(`  - ${k}: ${String(v)}`);
  }
  L.push('');

  if (r.vision) {
    L.push('## Visual analysis (text + scene)');
    L.push('');
    if (r.vision.sceneDescription) {
      L.push(`**Scene:** ${r.vision.sceneDescription}`);
      L.push('');
    }
    if (r.vision.locationHypotheses.length) {
      L.push('**Location hypotheses:**');
      for (const h of r.vision.locationHypotheses) {
        if (!h.place) continue;
        L.push(`- ${h.place} (${(h.confidence * 100).toFixed(0)}%) — ${h.rationale}`);
      }
      L.push('');
    }
    if (r.vision.ocrText.trim()) {
      L.push('**Extracted text (OCR):**');
      L.push('');
      L.push('```');
      L.push(r.vision.ocrText.trim().slice(0, 4000));
      L.push('```');
      L.push('');
    }
  }

  L.push('## Lawful leads (operator decides whether to investigate)');
  L.push('');
  if (r.leads.length === 0) {
    L.push('_No selectors extracted from text or metadata._');
  } else {
    L.push('| Type | Value | From |');
    L.push('|---|---|---|');
    for (const lead of r.leads) L.push(`| ${lead.type} | ${lead.value} | ${lead.source} |`);
  }
  L.push('');
  L.push('---');
  L.push(
    '_Image forensics over an image you lawfully hold: metadata, scene/geolocation, and visible text only. ' +
      'This report does NOT perform facial recognition and does NOT identify any person. Leads come from published ' +
      'text and EXIF; investigate them only with a documented lawful basis._',
  );
  return L.join('\n');
}
