import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ExifIntel } from '../src/image/exif';
import { extractLeads } from '../src/image/leads';

test('extractLeads pulls lawful selectors from OCR text + EXIF GPS', () => {
  const exif: ExifIntel = {
    hasExif: true,
    gps: { latitude: 48.8584, longitude: 2.2945, mapUrl: 'https://osm' },
    fields: {},
  };
  const leads = extractLeads(
    'contact me at jane@example.com or @jane_doe — site https://acme.io and acme.org',
    ['@another_handle'],
    exif,
  );
  const byType = (t: string) => leads.filter((l) => l.type === t).map((l) => l.value.toLowerCase());

  assert.ok(byType('email').includes('jane@example.com'));
  assert.ok(byType('username').includes('jane_doe'));
  assert.ok(byType('username').includes('another_handle'));
  assert.ok(byType('url').some((v) => v.includes('acme.io')));
  assert.ok(byType('domain').includes('acme.org'));
  assert.equal(byType('geo').length, 1);
});

// The boundary, encoded as a test: a face-only image with no text and no
// metadata yields NO leads — the module cannot identify a person from a face.
test('extractLeads returns nothing for a face-only image (no text, no EXIF)', () => {
  const leads = extractLeads('', [], { hasExif: false, fields: {} });
  assert.equal(leads.length, 0);
});
