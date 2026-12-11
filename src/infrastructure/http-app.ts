import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { LOCAL_OWNER_ID, type AuthVerifier, type Clock } from '../application/ports.js';
import type { QuizService } from '../application/quiz-service.js';
import type { RoomEngine } from '../application/room-engine.js';
import { safeEqualSecret } from '../application/safe-equal.js';
import { ERROR_MESSAGES } from '../domain/constants.js';

const PASSCODE_WINDOW_MS = 60_000;
const PASSCODE_MAX_FAILURES = 10;

const createRoomBodySchema = z.object({
  quizId: z.string().min(1, 'quizId is required.'),
});

export interface PasscodeLimiter {
  isBlocked(ip: string): boolean;
  recordFailure(ip: string): void;
  prune(): void;
}

export function createPasscodeLimiter(nowFn: () => number): PasscodeLimiter {
  const buckets = new Map<string, { count: number; windowStart: number }>();

  return {
    isBlocked(ip: string): boolean {
      const entry = buckets.get(ip);
      if (!entry) return false;
      if (nowFn() - entry.windowStart >= PASSCODE_WINDOW_MS) {
        buckets.delete(ip);
        return false;
      }
      return entry.count >= PASSCODE_MAX_FAILURES;
    },
    recordFailure(ip: string): void {
      const now = nowFn();
      const entry = buckets.get(ip);
      if (!entry || now - entry.windowStart >= PASSCODE_WINDOW_MS) {
        buckets.set(ip, { count: 1, windowStart: now });
        return;
      }
      entry.count += 1;
    },
    prune(): void {
      const now = nowFn();
      for (const [ip, entry] of buckets.entries()) {
        if (now - entry.windowStart >= PASSCODE_WINDOW_MS) {
          buckets.delete(ip);
        }
      }
    },
  };
}

export interface HttpAppDeps {
  quizService: QuizService;
  roomEngine: RoomEngine;
  hostPasscode?: string;
  publicUrl?: string;
  corsOrigin?: string;
  trustProxy?: boolean | number | string;
  staticDir?: string;
  clock?: Clock;
  passcodeLimiter?: PasscodeLimiter;
  /** Accounts mode: hosts log in with Supabase Auth and each sees only their own quizzes. */
  auth?: {
    verifier: AuthVerifier;
    /** Public values the browser needs to talk to Supabase Auth (never a secret key). */
    client: { url: string; publishableKey: string };
  };
}

/** Bearer token from `Authorization: Bearer <jwt>`, or '' when absent. */
function bearerToken(req: Request): string {
  const header = req.header('authorization') ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

/** The authenticated owner for this request, set by the host middleware. */
function ownerOf(res: Response): string {
  return (res.locals.ownerId as string | undefined) ?? LOCAL_OWNER_ID;
}

function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: Array<{ path: Array<string | number>; message: string }>,
): void {
  res.status(status).json({
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  });
}

export function createHttpApp(deps: HttpAppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');

  if (deps.trustProxy !== undefined && deps.trustProxy !== '') {
    app.set('trust proxy', deps.trustProxy);
  }

  app.use(express.json({ limit: '256kb' }));

  if (deps.corsOrigin) {
    const origin = deps.corsOrigin;
    app.use((req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-host-passcode');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    });
  }

  const passcode = deps.hostPasscode ?? '';
  const passcodeRequired = passcode.length > 0;
  const publicBaseUrl = deps.publicUrl ? deps.publicUrl.replace(/\/+$/, '') : null;
  const limiter = deps.passcodeLimiter ?? createPasscodeLimiter(() => deps.clock?.nowMono() ?? performance.now());

  const clientIp = (req: Request): string => req.ip || 'unknown';

  // Public routes
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/host/status', async (req, res) => {
    if (deps.auth) {
      const token = bearerToken(req);
      const user = token ? await deps.auth.verifier.verify(token) : null;
      res.json({
        passcodeRequired: false,
        authorized: user !== null,
        publicBaseUrl,
        auth: deps.auth.client,
        account: user ? { email: user.email } : null,
      });
      return;
    }
    if (!passcodeRequired) {
      res.json({ passcodeRequired: false, authorized: true, publicBaseUrl });
      return;
    }

    const provided = req.header('x-host-passcode') ?? '';
    const ip = clientIp(req);
    if (provided.length > 0 && limiter.isBlocked(ip)) {
      sendError(res, 429, 'RATE_LIMITED', ERROR_MESSAGES.RATE_LIMITED);
      return;
    }

    if (provided.length === 0) {
      res.json({ passcodeRequired: true, authorized: false, publicBaseUrl });
      return;
    }

    const authorized = safeEqualSecret(provided, passcode);
    if (!authorized) {
      limiter.recordFailure(ip);
    }
    res.json({ passcodeRequired: true, authorized, publicBaseUrl });
  });

  app.get('/api/rooms/:code', (req, res) => {
    res.json(deps.roomEngine.getPublicRoomInfo(req.params.code ?? ''));
  });

  // Host gate on authoring and room creation: a Supabase login in accounts mode, else the optional passcode.
  const requireHostPasscode = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (deps.auth) {
      const token = bearerToken(req);
      const user = token ? await deps.auth.verifier.verify(token) : null;
      if (!user) {
        sendError(res, 401, 'UNAUTHORIZED_HOST', 'Log in to manage quizzes.');
        return;
      }
      res.locals.ownerId = user.userId;
      next();
      return;
    }
    res.locals.ownerId = LOCAL_OWNER_ID;
    if (!passcodeRequired) {
      next();
      return;
    }
    const ip = clientIp(req);
    if (limiter.isBlocked(ip)) {
      sendError(res, 429, 'RATE_LIMITED', ERROR_MESSAGES.RATE_LIMITED);
      return;
    }
    const provided = req.header('x-host-passcode') ?? '';
    if (provided.length === 0 || !safeEqualSecret(provided, passcode)) {
      limiter.recordFailure(ip);
      sendError(res, 401, 'UNAUTHORIZED_HOST', 'Valid host passcode required');
      return;
    }
    next();
  };

  app.use('/api/quizzes', requireHostPasscode);
  app.use('/api/rooms', requireHostPasscode);

  app.get('/api/quizzes', async (_req, res) => {
    const owner = ownerOf(res);
    // New accounts start with the sample quiz (once per account; see QuizService.ensureStarterQuiz).
    if (deps.auth) await deps.quizService.ensureStarterQuiz(owner);
    res.json(await deps.quizService.listQuizzes(owner));
  });

  app.get('/api/quizzes/:id', async (req, res) => {
    const quiz = await deps.quizService.getQuiz(req.params.id ?? '', ownerOf(res));
    if (!quiz) {
      sendError(res, 404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      return;
    }
    res.json(quiz);
  });

  app.post('/api/quizzes', async (req, res) => {
    const result = await deps.quizService.createQuiz(ownerOf(res), req.body);
    if (!result.ok) {
      sendError(res, 400, result.error.code, result.error.message, result.error.details);
      return;
    }
    res.status(201).json(result.value);
  });

  app.put('/api/quizzes/:id', async (req, res) => {
    const result = await deps.quizService.updateQuiz(req.params.id ?? '', ownerOf(res), req.body);
    if (!result.ok) {
      const status = result.error.code === 'QUIZ_NOT_FOUND' ? 404 : 400;
      sendError(res, status, result.error.code, result.error.message, result.error.details);
      return;
    }
    res.json(result.value);
  });

  app.post('/api/quizzes/:id/duplicate', async (req, res) => {
    const result = await deps.quizService.duplicateQuiz(req.params.id ?? '', ownerOf(res));
    if (!result.ok) {
      sendError(res, 404, 'QUIZ_NOT_FOUND', result.error.message);
      return;
    }
    res.status(201).json(result.value);
  });

  app.delete('/api/quizzes/:id', async (req, res) => {
    const deleted = await deps.quizService.deleteQuiz(req.params.id ?? '', ownerOf(res));
    if (!deleted) {
      sendError(res, 404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      return;
    }
    res.status(204).end();
  });

  app.post('/api/rooms', async (req, res) => {
    const parsed = createRoomBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(
        res,
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid room request.',
      );
      return;
    }

    // Only the quiz's owner can open a room for it.
    const quiz = await deps.quizService.getQuiz(parsed.data.quizId, ownerOf(res));
    if (!quiz) {
      sendError(res, 404, 'QUIZ_NOT_FOUND', 'This quiz no longer exists.');
      return;
    }

    const created = deps.roomEngine.createRoom(quiz);
    if (!created.ok) {
      const status = created.error.code === 'ROOM_LIMIT_REACHED' ? 503 : 400;
      sendError(res, status, created.error.code, created.error.message);
      return;
    }

    console.log(JSON.stringify({ event: 'room_created', roomCode: created.value.roomCode, quizId: quiz.id }));
    res.status(201).json(created.value);
  });

  // JSON 404 for unknown API paths (before SPA fallback)
  app.use('/api', (_req, res) => {
    sendError(res, 404, 'NOT_FOUND', 'API route not found.');
  });

  if (deps.staticDir && existsSync(deps.staticDir)) {
    const staticRoot = deps.staticDir;
    // Pre-compressed assets (scripts/precompress.mjs): ~70% fewer bytes when a room of phones joins at once.
    app.use('/assets', (req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !/^\/[\w.-]+$/.test(req.path)) return next();
      const accept = String(req.headers['accept-encoding'] ?? '');
      const file = join(staticRoot, 'assets', req.path.slice(1));
      for (const [encoding, suffix] of [['br', '.br'], ['gzip', '.gz']] as const) {
        if (new RegExp(`\\b${encoding}\\b`).test(accept) && existsSync(file + suffix)) {
          res.setHeader('Content-Encoding', encoding);
          res.setHeader('Vary', 'Accept-Encoding');
          res.type(extname(file));
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.sendFile(file + suffix);
          return;
        }
      }
      next();
    });
    app.use('/assets', express.static(join(staticRoot, 'assets'), { maxAge: '365d', immutable: true }));
    app.use(express.static(staticRoot, { index: false }));
    app.get('/{*splat}', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(join(staticRoot, 'index.html'));
    });
  }

  // Express 5 error handler
  app.use((err: { type?: string; message?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed') {
      sendError(res, 400, 'VALIDATION_ERROR', 'Malformed JSON body.');
      return;
    }
    if (err?.type === 'entity.too.large') {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 256 KB limit.');
      return;
    }
    console.error(JSON.stringify({ event: 'internal_error', message: err?.message ?? 'unknown' }));
    sendError(res, 500, 'INTERNAL_ERROR', ERROR_MESSAGES.INTERNAL_ERROR);
  });

  return app;
}
