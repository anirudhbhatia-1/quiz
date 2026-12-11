import { createServer, type Server as HttpServer } from 'node:http';
import type express from 'express';
import { Server } from 'socket.io';
import type { Clock } from '../application/ports.js';
import { QuizService } from '../application/quiz-service.js';
import { RoomEngine } from '../application/room-engine.js';
import { CLEANUP_INTERVAL_MS } from '../domain/constants.js';
import type { ClientToServerEvents, ServerToClientEvents } from '../domain/types.js';
import { createHttpApp, createPasscodeLimiter } from './http-app.js';
import { attachSocketGateway, createSocketBroadcaster, type SocketData } from './socket-gateway.js';
import { SqliteQuizRepository } from './sqlite-quiz-repo.js';

export interface QuizServerOptions {
  dbPath?: string;
  hostPasscode?: string;
  corsOrigin?: string;
  publicUrl?: string;
  trustProxy?: boolean | number | string;
  staticDir?: string;
  maxActiveRooms?: number;
}

export interface QuizServerInstance {
  app: express.Express;
  io: Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
  httpServer: HttpServer;
  quizService: QuizService;
  roomEngine: RoomEngine;
  shutdown(): Promise<void>;
}

export function createQuizServer(options?: QuizServerOptions): QuizServerInstance {
  const repo = new SqliteQuizRepository(options?.dbPath ?? './data/quiz.sqlite');
  const quizService = new QuizService(repo);
  quizService.ensureStarterQuiz();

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
    repo.close();
  };

  return { app: appHandler, io, httpServer, quizService, roomEngine, shutdown };
}
