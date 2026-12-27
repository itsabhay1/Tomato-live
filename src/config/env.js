import { z } from 'zod';

const durations = { s: 1, m: 60, h: 3600, d: 86400 };
const integer = (min, max, fallback) => z.coerce.number().int().min(min).max(max).default(fallback);
const queueKey = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const schema = z.object({
  GEMINI_API_KEY: z.string().trim().max(1024).default(''),
  GEMINI_MODEL: z.string().trim().regex(/^(gemini-[a-zA-Z0-9.-]{1,90})?$/)
    .default('').transform(value => value || 'gemini-3.1-flash-lite'),
  SUPPORT_AI_ENABLED: z.enum(['true','false']).default('true').transform(v => v === 'true'),
  SUPPORT_AI_TIMEOUT_MS: integer(100, 30000, 12000),
  SUPPORT_AI_MAX_TOOL_ROUNDS: integer(1, 5, 3),
  SUPPORT_AI_MAX_TOOL_CALLS: integer(1, 16, 6),
  SUPPORT_AI_MAX_OUTPUT_TOKENS: integer(64, 2048, 512),
  SUPPORT_AI_MAX_CONCURRENT_REQUESTS: integer(1, 32, 5),
  ORDER_CREATE_RATE_LIMIT: integer(1, 10000, 240),
  LOCATION_RATE_LIMIT: integer(1, 10000, 240),
  OFFER_ACCEPT_RATE_LIMIT: integer(1, 10000, 240),
  SUPPORT_RATE_LIMIT: integer(1, 10000, 10),
  SUPPORT_RATE_WINDOW_MS: integer(1000, 3600000, 60000),
  SUPPORT_RESTAURANT_ACCEPTANCE_THRESHOLD_SECONDS: integer(1, 86400, 300),
  SUPPORT_PREPARATION_THRESHOLD_SECONDS: integer(1, 86400, 1200),
  SUPPORT_DISPATCH_THRESHOLD_SECONDS: integer(1, 86400, 60),
  SUPPORT_PICKUP_THRESHOLD_SECONDS: integer(1, 86400, 900),
  SUPPORT_DELIVERY_THRESHOLD_SECONDS: integer(1, 86400, 1800),
  TRACKING_HEARTBEAT_INTERVAL_MS: integer(250, 60000, 15000),
  TRACKING_MAX_CONNECTIONS: integer(1, 10000, 1000),
  TRACKING_MAX_CONNECTIONS_PER_USER: integer(1, 1000, 5),
  TRACKING_RECONCILE_INTERVAL_MS: integer(250, 60000, 5000),
  ETA_AVERAGE_SPEED_KMH: z.coerce.number().min(1).max(150).default(20),
  ETA_ROAD_DISTANCE_MULTIPLIER: z.coerce.number().min(1).max(5).default(1.3),
  ETA_PICKUP_BUFFER_SECONDS: integer(0, 3600, 120),
  DISPATCH_QUEUE_NAME: queueKey.default('order-dispatch'),
  DISPATCH_QUEUE_PREFIX: queueKey.default('tomato-dispatch'),
  DISPATCH_WORKER_CONCURRENCY: integer(1, 32, 5),
  DISPATCH_JOB_ATTEMPTS: integer(1, 10, 5),
  DISPATCH_JOB_BACKOFF_MS: integer(100, 60000, 1000),
  DISPATCH_RETRY_DELAY_MS: integer(250, 300000, 5000),
  DISPATCH_OFFER_TTL_SECONDS: integer(1, 300, 30),
  DISPATCH_EXPIRY_POLL_INTERVAL_MS: integer(50, 60000, 500),
  DISPATCH_EXPIRY_BATCH_SIZE: integer(1, 200, 50),
  DISPATCH_REOFFER_DELAY_MS: integer(1000, 3600000, 60000),
  DISPATCH_RECOVERY_MS: integer(1000, 3600000, 60000),
  OUTBOX_POLL_INTERVAL_MS: integer(50, 60000, 500),
  OUTBOX_BATCH_SIZE: integer(1, 100, 25),
  OUTBOX_LEASE_SECONDS: integer(5, 600, 30),
  OUTBOX_RETRY_BASE_MS: integer(100, 60000, 1000),
  OUTBOX_RETRY_MAX_MS: integer(100, 3600000, 60000),
  RIDER_REDIS_NAMESPACE: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default('tomato'),
  RIDER_OFFLINE_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  RIDER_LOCATION_TTL_SECONDS: z.coerce.number().int().min(1).max(86400).default(120),
  RIDER_STALE_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(100).max(3600000).default(10000),
  RIDER_STALE_CLEANUP_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(200),
  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().positive().max(100).default(5),
  DISPATCH_MAX_CANDIDATES: z.coerce.number().int().min(1).max(500).default(50),
  DISPATCH_MAX_GEO_SCAN: z.coerce.number().int().min(1).max(2000).default(500),
  PAYMENT_WEBHOOK_SECRET: z.union([
    z.literal(''), z.string().min(16).max(1024).refine(value => value === value.trim()),
  ]).optional(),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
  ENABLE_EVAL_ENDPOINTS: z.enum(['true', 'false']).default('false').transform(v => v === 'true'),
  EVAL_MAX_RIDERS: z.coerce.number().int().positive().default(1000),
  EVAL_MAX_RESTAURANTS: z.coerce.number().int().positive().default(500),
  EVAL_MAX_CUSTOMERS: z.coerce.number().int().positive().default(1000),
  EVAL_MAX_TOTAL: z.coerce.number().int().positive().default(2000),
  EVAL_MAX_RIDER_CAPACITY: z.coerce.number().int().min(1).max(2147483647).default(20),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  JWT_SECRET: z.string().refine(value =>
    Buffer.byteLength(value.trim()) >= 32 && new Set(value).size >= 12),
  JWT_EXPIRES_IN: z.string().regex(/^[1-9]\d{0,5}[smhd]$/).default('24h')
    .transform(value => Number(value.slice(0, -1)) * durations[value.at(-1)])
    .pipe(z.number().int().min(1).max(604800)),
  JWT_ISSUER: z.string().trim().min(1).default('tomato-live'),
  JWT_AUDIENCE: z.string().trim().min(1).default('tomato-live-api'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
  AUTH_RATE_LIMIT: z.coerce.number().int().positive().default(20),
  AUTH_WINDOW_MS: z.coerce.number().int().min(1000).max(86400000).default(900000),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, hostname: /.+/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/, hostname: /.+/ }),
}).refine(env => env.OUTBOX_RETRY_BASE_MS <= env.OUTBOX_RETRY_MAX_MS, { path: ['OUTBOX_RETRY_MAX_MS'] })
  .refine(env => env.DISPATCH_RECOVERY_MS >= env.DISPATCH_RETRY_DELAY_MS, { path: ['DISPATCH_RECOVERY_MS'] })
  .refine(env => env.NODE_ENV === 'test' || env.BCRYPT_ROUNDS >= 12, { path: ['BCRYPT_ROUNDS'] })
  .refine(env => env.RIDER_LOCATION_TTL_SECONDS >= env.RIDER_OFFLINE_TIMEOUT_SECONDS,
    { path: ['RIDER_LOCATION_TTL_SECONDS'] })
  .refine(env => env.DISPATCH_MAX_GEO_SCAN >= env.DISPATCH_MAX_CANDIDATES,
    { path: ['DISPATCH_MAX_GEO_SCAN'] });

export function parseEnv(input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join('.'));
    throw new Error('Invalid environment variables: ' + fields.join(', '));
  }
  return result.data;
}
