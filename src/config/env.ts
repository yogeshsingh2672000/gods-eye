import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/**
 * Load `.env` (if present) into process.env, then validate the whole config
 * with zod. There are NO silent fallbacks: any missing/invalid required value
 * throws a readable error and the process exits. Defaults exist only for values
 * that are genuinely optional with a single sensible setting.
 */

// Load a .env file if one exists. Env may also come from the real environment
// (CI, container, exported shell vars) — that is not a fallback, it's the
// standard precedence. We never invent values.
const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const boolFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((v, ctx) => {
    if (typeof v === 'boolean') return v;
    const s = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off', ''].includes(s)) return false;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `not a boolean: "${v}"` });
    return z.NEVER;
  });

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
      .default('info'),

    DATABASE_URL: z.string().min(1).default('./data/godseye.db'),

    MAX_DEPTH: z.coerce.number().int().min(0).max(10).default(3),
    QUEUE_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(6),
    SCAN_PROFILE: z.enum(['passive', 'active']).default('passive'),
    HTTP_USER_AGENT: z
      .string()
      .min(1)
      .default('godseye-osint-poc/0.1 (+contact: security@example.com)'),
    HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
    HTTP_RETRIES: z.coerce.number().int().min(0).max(10).default(3),
    ROBOTS_OVERRIDE: boolFromEnv.default(false),
    CIRCUIT_THRESHOLD: z.coerce.number().int().min(1).default(5),
    RETENTION_DAYS: z.coerce.number().int().min(1).default(90),

    AWS_REGION: z.string().min(1).default('ap-south-1'),
    BEDROCK_MODEL_ID: z
      .string()
      .min(1)
      .default('anthropic.claude-3-sonnet-20240229-v1:0'),
    BEDROCK_MAX_STEPS: z.coerce.number().int().min(1).max(50).default(12),
    BEDROCK_MAX_TOKENS: z.coerce.number().int().min(256).max(8192).default(2048),
    BEDROCK_TEMPERATURE: z.coerce.number().min(0).max(1).default(0.2),
    BEDROCK_PROMPT_CACHING: boolFromEnv.default(true),
    // Stream the assistant turn (ConverseStream → needs InvokeModelWithResponseStream).
    // Set false for models/accounts that only grant InvokeModel (e.g. Claude 3 Sonnet):
    // the agent still runs the full tool-use loop, just without token-by-token narration.
    BEDROCK_STREAMING: boolFromEnv.default(true),

    // WhatsMyName username enumeration tuning.
    WMN_MAX_SITES: z.coerce.number().int().min(1).max(1000).default(60),
    WMN_RESPECT_ROBOTS: boolFromEnv.default(false),
    WMN_DATA_URL: z
      .string()
      .url()
      .default('https://raw.githubusercontent.com/WebBreacher/WhatsMyName/main/wmn-data.json'),

    ENABLE_HIBP: boolFromEnv.default(false),
    HIBP_API_KEY: z.string().optional(),
    ENABLE_NUMVERIFY: boolFromEnv.default(false),
    NUMVERIFY_API_KEY: z.string().optional(),
    GITHUB_TOKEN: z.string().optional(),

    API_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_KEYS: z.string().default(''),
  })
  .superRefine((cfg, ctx) => {
    // Fail fast if a key-gated source is enabled without its key.
    if (cfg.ENABLE_HIBP && !cfg.HIBP_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['HIBP_API_KEY'],
        message: 'ENABLE_HIBP=true but HIBP_API_KEY is not set',
      });
    }
    if (cfg.ENABLE_NUMVERIFY && !cfg.NUMVERIFY_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['NUMVERIFY_API_KEY'],
        message: 'ENABLE_NUMVERIFY=true but NUMVERIFY_API_KEY is not set',
      });
    }
  });

export type Config = z.infer<typeof Schema>;

let cached: Config | undefined;

export function loadConfig(): Config {
  if (cached) return cached;
  const parsed = Schema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(
      `Invalid configuration (fix your .env / environment):\n${lines.join('\n')}`,
    );
  }
  cached = parsed.data;
  return cached;
}

/** Parsed bearer keys for the API. Empty array means the server must refuse to start. */
export function apiKeys(cfg: Config): string[] {
  return cfg.API_KEYS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
