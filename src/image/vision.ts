import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { loadConfig } from '../config/env';
import { LlmError } from '../core/errors';

export interface VisionIntel {
  ocrText: string;
  identifiers: string[];
  sceneDescription: string;
  locationHypotheses: { place: string; confidence: number; rationale: string }[];
}

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

/**
 * The boundary is baked into the prompt: extract TEXT and SCENE/GEO clues only;
 * never identify, name, or biometrically describe a person. This is image
 * forensics (what's written/where it was taken), not face recognition.
 */
const SYSTEM = `You are an image-forensics assistant for lawful OSINT. From the image provided, extract ONLY:
(1) ocr_text: all visible text, verbatim;
(2) identifiers: usernames/@handles, emails, and URLs that appear AS TEXT in the image;
(3) scene_description: a neutral description of the setting/objects;
(4) location_hypotheses: where the photo was likely taken, inferred from visible clues only — signs, language, scripts, architecture, license-plate region, vegetation, landmarks.

HARD RULES (refuse, do not comply otherwise):
- Do NOT identify, name, or guess the identity of any person.
- Do NOT describe a person's face, biometrics, ethnicity, or physical appearance for identification.
- If the image is mainly a person/face with no text or scene clues, return empty ocr_text and identifiers and say so in scene_description.

Respond with ONLY a JSON object, no prose, no code fences:
{"ocr_text":"","identifiers":[],"scene_description":"","location_hypotheses":[{"place":"","confidence":0.0,"rationale":""}]}`;

function extractJson(text: string): VisionIntel {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      return {
        ocrText: String(obj.ocr_text ?? ''),
        identifiers: Array.isArray(obj.identifiers) ? obj.identifiers.map(String) : [],
        sceneDescription: String(obj.scene_description ?? ''),
        locationHypotheses: Array.isArray(obj.location_hypotheses)
          ? obj.location_hypotheses.map((h: any) => ({
              place: String(h.place ?? ''),
              confidence: Number(h.confidence ?? 0),
              rationale: String(h.rationale ?? ''),
            }))
          : [],
      };
    } catch {
      /* fall through */
    }
  }
  // Tolerant of non-JSON model output: keep the prose as the scene description.
  return { ocrText: '', identifiers: [], sceneDescription: text.slice(0, 2000), locationHypotheses: [] };
}

export async function analyzeImageWithVision(buffer: Buffer, format: ImageFormat): Promise<VisionIntel> {
  const cfg = loadConfig();
  const client = new BedrockRuntimeClient({ region: cfg.AWS_REGION });
  try {
    const res = await client.send(
      new ConverseCommand({
        modelId: cfg.BEDROCK_MODEL_ID,
        system: [{ text: SYSTEM }],
        messages: [
          {
            role: 'user',
            content: [
              { image: { format, source: { bytes: new Uint8Array(buffer) } } },
              { text: 'Analyze this image per your instructions. Return only the JSON.' },
            ],
          },
        ],
        inferenceConfig: { maxTokens: 1500, temperature: 0 },
      }),
    );
    const text =
      (res.output?.message?.content ?? [])
        .filter((b: any) => typeof b.text === 'string')
        .map((b: any) => b.text)
        .join('') || '';
    return extractJson(text);
  } catch (e) {
    const name = (e as any)?.name ?? '';
    const msg = e instanceof Error ? e.message : String(e);
    if (/prompt caching/i.test(msg)) {
      throw new LlmError(
        `Vision call failed: ${name}: ${msg}. Set BEDROCK_PROMPT_CACHING=false (this model can't cache). No fallback.`,
        { cause: e },
      );
    }
    throw new LlmError(`Vision (Bedrock) call failed: ${name}: ${msg}. No fallback.`, { cause: e });
  }
}
