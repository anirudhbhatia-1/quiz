import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createQuizServer } from './server.js';

// Local secrets live in .env (gitignored); real environment variables win over it.
if (existsSync('.env')) process.loadEnvFile('.env');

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
  DATABASE_URL: z
    .string()
    .refine((u) => /^postgres(ql)?:\/\//.test(u), { message: 'DATABASE_URL must start with postgresql://' })
    .optional(),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(20).optional(),
});

const rawEnv = {
  PORT: process.env.PORT,
  DB_PATH: process.env.DB_PATH,
  HOST_PASSCODE: process.env.HOST_PASSCODE || undefined,
  CORS_ORIGIN: process.env.CORS_ORIGIN || undefined,
  PUBLIC_URL: process.env.PUBLIC_URL || undefined,
  TRUST_PROXY: process.env.TRUST_PROXY || undefined,
  STATIC_DIR: process.env.STATIC_DIR || undefined,
  DATABASE_URL: process.env.DATABASE_URL || undefined,
  SUPABASE_URL: process.env.SUPABASE_URL || undefined,
  SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY || undefined,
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
  databaseUrl: env.DATABASE_URL,
  supabaseUrl: env.SUPABASE_URL,
  supabasePublishableKey: env.SUPABASE_PUBLISHABLE_KEY,
  hostPasscode: env.HOST_PASSCODE,
  corsOrigin: env.CORS_ORIGIN,
  publicUrl: env.PUBLIC_URL,
  trustProxy: trustProxyValue,
  staticDir: env.STATIC_DIR ?? defaultStaticDir,
});

server.httpServer.on('error', (err: NodeJS.ErrnoException) => {
  const message =
    err.code === 'EADDRINUSE'
      ? `Port ${env.PORT} is already in use. Stop the other process or set PORT to a free port.`
      : err.message;
  console.error(JSON.stringify({ event: 'server_listen_failed', code: err.code, message }));
  void server.shutdown().finally(() => process.exit(1));
});

const storage = env.DATABASE_URL ? 'postgres' : 'sqlite';
const accounts = env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY ? 'supabase' : 'off';
if (env.SUPABASE_URL && !env.SUPABASE_PUBLISHABLE_KEY) {
  console.warn(
    JSON.stringify({
      event: 'accounts_disabled',
      message: 'SUPABASE_URL is set but SUPABASE_PUBLISHABLE_KEY is missing, so host login is off.',
    }),
  );
}

server.ready
  .then(() => {
    server.httpServer.listen(env.PORT, () => {
      console.log(
        JSON.stringify({
          event: 'server_started',
          port: env.PORT,
          storage,
          accounts,
          ...(storage === 'sqlite' ? { dbPath: env.DB_PATH } : {}),
        }),
      );
    });
  })
  .catch((err: Error) => {
    // Never log the URL itself: it contains the database password.
    console.error(JSON.stringify({ event: 'database_unreachable', message: err.message }));
    process.exit(1);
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
