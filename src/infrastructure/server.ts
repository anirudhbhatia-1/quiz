import { createServer, type Server as HttpServer } from 'node:http';
import type express from 'express';
import { Server } from 'socket.io';
import type { Clock, QuizRepository } from '../application/ports.js';
import { QuizService } from '../application/quiz-service.js';
import { RoomEngine } from '../application/room-engine.js';
import { CLEANUP_INTERVAL_MS } from '../domain/constants.js';
import type { ClientToServerEvents, ServerToClientEvents } from '../domain/types.js';
import { createHttpApp, createPasscodeLimiter } from './http-app.js';
import { attachSocketGateway, createSocketBroadcaster, type SocketData } from './socket-gateway.js';
import { PostgresQuizRepository } from './postgres-quiz-repo.js';
import { SqliteQuizRepository } from './sqlite-quiz-repo.js';
import { createSupabaseAuthVerifier } from './supabase-auth.js';

export interface QuizServerOptions {
  dbPath?: string;
  /** Postgres (e.g. Supabase session pooler) URL; when set, quizzes are stored there instead of SQLite. */
  databaseUrl?: string;
  /** Supabase Auth: with both set, hosts log in and each owns their quizzes. */
  supabaseUrl?: string;
  supabasePublishableKey?: string;
  hostPasscode?: string;
  corsOrigin?: string;
  publicUrl?: string;
  trustProxy?: boolean | number | string;
  staticDir?: string;
  maxActiveRooms?: number;
  /** Reveal as soon as every online player has answered (default). When false, rounds always run to the timer. */
  closeWhenAllAnswered?: boolean;
}

export interface QuizServerInstance {
  app: express.Express;
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  httpServer: HttpServer;
  quizService: QuizService;
  roomEngine: RoomEngine;
  /** Resolves when storage is ready (Postgres migrations done); rejects if the database is unreachable. */
  ready: Promise<void>;
  shutdown(): Promise<void>;
}

export function createQuizServer(options?: QuizServerOptions): QuizServerInstance {
  const pgRepo = options?.databaseUrl ? new PostgresQuizRepository({ connectionString: options.databaseUrl }) : null;
  const repo: QuizRepository = pgRepo ?? new SqliteQuizRepository(options?.dbPath ?? './data/quiz.sqlite');
  const quizService = new QuizService(repo);
  const auth =
    options?.supabaseUrl && options.supabasePublishableKey
      ? {
          verifier: createSupabaseAuthVerifier(options.supabaseUrl),
          client: { url: options.supabaseUrl.replace(/\/+$/, ''), publishableKey: options.supabasePublishableKey },
        }
      : undefined;
  // Accounts mode seeds each new account on first visit instead (http-app GET /api/quizzes).
  const ready = (pgRepo ? pgRepo.whenReady() : Promise.resolve()).then(() =>
    auth ? undefined : quizService.ensureStarterQuiz(),
  );
  ready.catch(() => {});

  const clock: Clock = {
    nowMono: () => performance.now(),
    nowEpoch: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle),
  };

  let roomEngine!: RoomEngine;
  const passcodeLimiter = createPasscodeLimiter(() => clock.nowMono());

  let appHandler!: express.Express;
  const httpServer = createServer((req, res) => appHandler(req, res));
  const io = new Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>(
    httpServer,
    {
      serveClient: false,
      maxHttpBufferSize: 16 * 1024,
      pingInterval: 15_000,
      pingTimeout: 10_000,
      cors: options?.corsOrigin ? { origin: options.corsOrigin } : undefined,
    },
  );

  roomEngine = new RoomEngine(createSocketBroadcaster(io), clock, {
    maxActiveRooms: options?.maxActiveRooms,
    // Reveal once every online player has answered; otherwise when the timer ends or the host ends the round.
    closeWhenAllAnswered: options?.closeWhenAllAnswered ?? true,
    onQuestionClosed: (info) => console.log(JSON.stringify({ event: 'question_closed', ...info })),
  });

  appHandler = createHttpApp({
    quizService,
    roomEngine,
    hostPasscode: options?.hostPasscode,
    publicUrl: options?.publicUrl,
    corsOrigin: options?.corsOrigin,
    trustProxy: options?.trustProxy,
    staticDir: options?.staticDir,
    clock,
    passcodeLimiter,
    auth,
  });

  attachSocketGateway(io, roomEngine, clock);

  const cleanupTimer = globalThis.setInterval(() => {
    roomEngine.cleanupExpiredRooms();
    passcodeLimiter.prune();
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    globalThis.clearInterval(cleanupTimer);
    roomEngine.disposeAll();
    await new Promise<void>((resolve) => {
      io.close(() => resolve());
    });
    if (httpServer.listening) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    }
    await repo.close();
  };

  return { app: appHandler, io, httpServer, quizService, roomEngine, ready, shutdown };
}
