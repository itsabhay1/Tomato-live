import { z } from 'zod';

const durations = { s: 1, m: 60, h: 3600, d: 86400 };
const schema = z.object({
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
}).refine(env => env.NODE_ENV === 'test' || env.BCRYPT_ROUNDS >= 12, { path: ['BCRYPT_ROUNDS'] });

export function parseEnv(input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join('.'));
    throw new Error('Invalid environment variables: ' + fields.join(', '));
  }
  return result.data;
}
