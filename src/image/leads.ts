import type { ExifIntel } from './exif';

/**
 * Turn the *text and metadata* found in an image into lawful selectors the
 * operator can choose to investigate (a username on a screen, an email on a
 * sign, the GPS where the photo was taken). These come from published text and
 * EXIF — never from a person's face.
 */
export type LeadType = 'email' | 'url' | 'domain' | 'username' | 'phone' | 'geo';

export interface Lead {
  type: LeadType;
  value: string;
  source: string;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const HANDLE_RE = /(?:^|[\s(])@([a-z0-9._]{2,30})/gi;
const DOMAIN_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|gov|edu|co|in|info|me|app|dev)\b/gi;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/g;

function add(out: Map<string, Lead>, type: LeadType, value: string, source: string): void {
  const v = value.trim();
  if (!v) return;
  out.set(`${type}:${v.toLowerCase()}`, { type, value: v, source });
}

export function extractLeads(text: string, identifiers: string[], exif: ExifIntel): Lead[] {
  const out = new Map<string, Lead>();
  const haystack = [text, ...identifiers].join('\n');

  for (const m of haystack.matchAll(EMAIL_RE)) add(out, 'email', m[0], 'ocr');
  for (const m of haystack.matchAll(URL_RE)) add(out, 'url', m[0].replace(/[.,)]+$/, ''), 'ocr');

  // Strip emails + URLs so their hosts aren't re-extracted as bare domains.
  const residue = haystack.replace(EMAIL_RE, ' ').replace(URL_RE, ' ');
  for (const m of residue.matchAll(HANDLE_RE)) add(out, 'username', m[1]!, 'ocr');
  for (const m of residue.matchAll(DOMAIN_RE)) add(out, 'domain', m[0], 'ocr');
  for (const m of residue.matchAll(PHONE_RE)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) add(out, 'phone', m[0].trim(), 'ocr');
  }

  if (exif.gps) {
    add(out, 'geo', `${exif.gps.latitude},${exif.gps.longitude}`, 'exif-gps');
  }

  return [...out.values()];
}
