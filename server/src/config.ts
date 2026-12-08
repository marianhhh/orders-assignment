import 'dotenv/config';
import { z } from 'zod';

const rate = z.coerce.number().min(0).max(1);

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/fena_orders'),
  TEST_DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/fena_orders_test'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  QUEUE_PREFIX: z.string().default('fena'), // BullMQ key prefix; tests use their own so a running dev worker never steals test jobs
  API_PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().default('info'),
  ORDER_TTL_SECONDS: z.coerce.number().int().positive().default(600),
  EXPIRY_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  EMAIL_OUTPUT_DIR: z.string().default('./tmp/emails'),
  EMAIL_FAILURE_RATE: rate.default(0),
  EMAIL_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  REFUND_FAILURE_RATE: rate.default(0),
  REFUND_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
});

export type Config = z.infer<typeof schema>;
export const config: Config = schema.parse(process.env);
