import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createQuizServer } from './server.js';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DB_PATH: z.string().min(1).default('./data/quiz.sqlite'),
  HOST_PASSCODE: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  PUBLIC_URL: z
    .string()
    .url()
    .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
      message: 'PUBLIC_URL must start with http:// or https://',
    })
    .optional(),
  TRUST_PROXY: z.string().optional(),
  STATIC_DIR: z.string().optional(),
});

const rawEnv = {
  PORT: process.env.PORT,
  DB_PATH: process.env.DB_PATH,
  HOST_PASSCODE: process.env.HOST_PASSCODE || undefined,
  CORS_ORIGIN: process.env.CORS_ORIGIN || undefined,
  PUBLIC_URL: process.env.PUBLIC_URL || undefined,
  TRUST_PROXY: process.env.TRUST_PROXY || undefined,
  STATIC_DIR: process.env.STATIC_DIR || undefined,
};

const parsed = envSchema.safeParse(rawEnv);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.issues);
  process.exit(1);
}

const env = parsed.data;
const trustProxyValue =
  env.TRUST_PROXY === undefined
    ? undefined
    : env.TRUST_PROXY === 'true'
      ? true
      : env.TRUST_PROXY === 'false'
        ? false
        : /^\d+$/.test(env.TRUST_PROXY)
          ? Number(env.TRUST_PROXY)
          : env.TRUST_PROXY;

const defaultStaticDir = fileURLToPath(new URL('../../client/', import.meta.url));
const server = createQuizServer({
  dbPath: env.DB_PATH,
  hostPasscode: env.HOST_PASSCODE,
  corsOrigin: env.CORS_ORIGIN,
  publicUrl: env.PUBLIC_URL,
  trustProxy: trustProxyValue,
  staticDir: env.STATIC_DIR ?? defaultStaticDir,
});

server.httpServer.listen(env.PORT, () => {
  console.log(JSON.stringify({ event: 'server_started', port: env.PORT, dbPath: env.DB_PATH }));
});

let exiting = false;
const handleSignal = (signal: string) => {
  if (exiting) {
    process.exit(1);
  }
  exiting = true;
  console.log(JSON.stringify({ event: 'server_shutting_down', signal }));
  const watchdog = globalThis.setTimeout(() => process.exit(1), 10_000);
  watchdog.unref();
  void server.shutdown().then(() => process.exit(0));
};

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));
