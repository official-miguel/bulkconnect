import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().default(4000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),

  MOBIVAS_BASE_URL: z.string().url(),
  MOBIVAS_API_KEY: z.string().min(1),
  MOBIVAS_CLIENT_ID: z.string().min(1),
  MOBIVAS_DLR_TOKEN: z.string().min(16, 'MOBIVAS_DLR_TOKEN must be at least 16 characters'),
  MOBIVAS_BULK_BATCH_SIZE: z.coerce.number().int().positive().default(100),
  MOBIVAS_LOW_BALANCE_UNITS: z.coerce.number().default(500),
  BULK_MAX_REQUESTS_PER_SEC: z.coerce.number().positive().default(5),

  DEFAULT_SENDER_ID: z.string().min(1).default('BULKCONNECT'),
  // The only email that can ever be a platform admin (the admin tab and /admin API)
  ADMIN_EMAIL: z.string().email().transform((v) => v.trim().toLowerCase()).default('trillionairedesigns@gmail.com'),
  FAST_LANE_MAX_RECIPIENTS: z.coerce.number().int().positive().default(20),
  DEFAULT_PRICE_PER_SEGMENT_CENTS: z.coerce.number().int().positive().default(50),
  REFUND_ON_DLR_FAILURE: bool,

  /**
   * Test mode for a live server before real launch: allows the mock SMSMobivas, free test credit and
   * load-test accounts. Refused together with the real SMSMobivas address (see below).
   */
  TEST_MODE: bool,
  /** How many reverse proxies (Caddy) sit in front of the API, for reading the real client IP. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration (see .env.example):\n${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.TEST_MODE && /smsmobivas/i.test(cfg.MOBIVAS_BASE_URL)) {
    throw new Error('TEST_MODE gives out free test credit, so it must never point at the real SMSMobivas. Use the mock, or set TEST_MODE=false.');
  }
  if (cfg.NODE_ENV === 'production' && !cfg.TEST_MODE && !cfg.MOBIVAS_BASE_URL.startsWith('https://')) {
    throw new Error('MOBIVAS_BASE_URL must use https:// in production so the API key is never sent in clear text');
  }
  return cfg;
}

export const config = load();

/** Free test credit, load-test accounts and the mock provider are allowed (local dev, or a server in TEST_MODE). */
export const testFeatures = config.NODE_ENV !== 'production' || config.TEST_MODE;
