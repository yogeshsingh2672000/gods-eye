import exifr from 'exifr';

/**
 * EXIF / metadata forensics. Reads the technical metadata embedded in an image
 * the operator lawfully holds: GPS where the photo was taken, the capture
 * device, and timestamps. This is standard digital forensics — it describes the
 * *image*, never a person's identity.
 */
export interface ExifIntel {
  hasExif: boolean;
  gps?: { latitude: number; longitude: number; mapUrl: string };
  device?: { make?: string; model?: string; lens?: string; software?: string };
  capturedAt?: string;
  fields: Record<string, unknown>;
}

function toIso(v: unknown): string | undefined {
  if (!v) return undefined;
  if (v instanceof Date) return v.toISOString();
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export async function extractExif(buffer: Buffer): Promise<ExifIntel> {
  let data: any;
  try {
    // `true` = parse all segments (EXIF/TIFF/GPS/XMP); GPS lat/lon are computed.
    data = await exifr.parse(buffer, true);
  } catch {
    data = null;
  }
  if (!data) return { hasExif: false, fields: {} };

  const lat = typeof data.latitude === 'number' ? data.latitude : undefined;
  const lon = typeof data.longitude === 'number' ? data.longitude : undefined;
  const gps =
    lat !== undefined && lon !== undefined
      ? {
          latitude: lat,
          longitude: lon,
          mapUrl: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`,
        }
      : undefined;

  const device = {
    make: data.Make,
    model: data.Model,
    lens: data.LensModel ?? data.Lens,
    software: data.Software,
  };
  const hasDevice = Object.values(device).some(Boolean);

  const fields: Record<string, unknown> = {};
  for (const k of [
    'Make',
    'Model',
    'LensModel',
    'Software',
    'DateTimeOriginal',
    'CreateDate',
    'ModifyDate',
    'ExposureTime',
    'FNumber',
    'ISO',
    'FocalLength',
    'Orientation',
    'GPSAltitude',
    'ImageWidth',
    'ImageHeight',
    'Artist',
    'Copyright',
  ]) {
    if (data[k] !== undefined) fields[k] = data[k] instanceof Date ? data[k].toISOString() : data[k];
  }

  return {
    hasExif: true,
    gps,
    device: hasDevice ? device : undefined,
    capturedAt: toIso(data.DateTimeOriginal ?? data.CreateDate ?? data.ModifyDate),
    fields,
  };
}
