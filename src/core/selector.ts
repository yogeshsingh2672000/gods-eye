import { InputError } from './errors';
import type { SelectorType } from './types';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/i;
const PHONE_RE = /^\+?[0-9][0-9\s().-]{5,}$/;
const USERNAME_RE = /^[a-z0-9](?:[a-z0-9._-]{1,38})$/i;

/**
 * Best-effort detection used for LLM pivots (the CLI passes an explicit type).
 * Order matters: email and domain are unambiguous; phone before username so
 * `+1...` isn't read as a username; name is the catch-all for spaces.
 */
export function detectSelectorType(raw: string): SelectorType {
  const s = raw.trim();
  if (EMAIL_RE.test(s)) return 'email';
  const digitCount = s.replace(/\D/g, '').length;
  if (PHONE_RE.test(s) && digitCount >= 7) return 'phone';
  if (DOMAIN_RE.test(s) && !s.includes(' ')) return 'domain';
  if (s.includes(' ')) return 'name';
  if (USERNAME_RE.test(s)) return 'username';
  return 'name';
}

/** Normalize a selector to a stable canonical form for dedup/entity keys. */
export function normalizeSelector(type: SelectorType, raw: string): string {
  const s = raw.trim();
  if (!s) throw new InputError('empty selector');
  switch (type) {
    case 'email':
      return s.toLowerCase();
    case 'username':
      return s.toLowerCase();
    case 'domain':
      return s
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/^www\./, '');
    case 'phone':
      // Keep a leading + and digits; the phone source does real E.164 parsing.
      return s.replace(/[^\d+]/g, '');
    case 'name':
      return s.replace(/\s+/g, ' ').trim();
  }
}

export function validateSelector(type: SelectorType, raw: string): string {
  const s = raw.trim();
  switch (type) {
    case 'email':
      if (!EMAIL_RE.test(s)) throw new InputError(`not a valid email: "${raw}"`);
      break;
    case 'domain':
      if (!DOMAIN_RE.test(s)) throw new InputError(`not a valid domain: "${raw}"`);
      break;
    case 'phone':
      if (!PHONE_RE.test(s)) throw new InputError(`not a plausible phone number: "${raw}"`);
      break;
    case 'username':
      if (!USERNAME_RE.test(s)) throw new InputError(`not a valid username: "${raw}"`);
      break;
    case 'name':
      if (s.length < 2) throw new InputError(`name too short: "${raw}"`);
      break;
  }
  return normalizeSelector(type, raw);
}

/** Extract the domain part of an email (lowercased). */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  return email.slice(at + 1).toLowerCase();
}

/** Extract the local part of an email — a plausible username pivot. */
export function emailLocalPart(email: string): string | null {
  const at = email.indexOf('@');
  if (at <= 0) return null;
  return email.slice(0, at);
}
