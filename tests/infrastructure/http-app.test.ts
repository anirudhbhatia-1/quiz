import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { QuizService } from '../../src/application/quiz-service.js';
import { RoomEngine } from '../../src/application/room-engine.js';
import { createHttpApp } from '../../src/infrastructure/http-app.js';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';
import { createFakeBroadcaster, createFakeClock } from '../application/helpers.js';

describe('HTTP REST API', () => {
  const repos: SqliteQuizRepository[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (repos.length) repos.pop()?.close();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function setupApp(options?: {
    hostPasscode?: string;
    publicUrl?: string;
    trustProxy?: boolean | number | string;
    maxActiveRooms?: number;
    staticDir?: string;
    auth?: boolean;
  }) {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);
    const quizService = new QuizService(repo);
    const clock = createFakeClock();
    const engine = new RoomEngine(createFakeBroadcaster(), clock, {
      maxActiveRooms: options?.maxActiveRooms,
    });
    const app = createHttpApp({
      quizService,
      roomEngine: engine,
      hostPasscode: options?.hostPasscode,
      publicUrl: options?.publicUrl,
      trustProxy: options?.trustProxy,
      staticDir: options?.staticDir,
      clock,
      auth: options?.auth
        ? {
            // Fake verifier: "token-<id>" logs in as user <id>; anything else is rejected.
            verifier: {
              verify: async (token: string) =>
                token.startsWith('token-') ? { userId: token.slice(6), email: `${token.slice(6)}@example.com` } : null,
            },
            client: { url: 'https://example.supabase.co', publishableKey: 'sb_publishable_test' },
          }
        : undefined,
    });
    return { app, quizService, engine, clock };
  }

  it('serves /api/health and /api/host/status with publicBaseUrl trailing slash stripped', async () => {
    const { app } = setupApp({ publicUrl: 'http://192.168.1.20:3001/' });

    const health = await request(app).get('/api/health').expect(200);
    expect(health.body).toEqual({ ok: true });

    const status = await request(app).get('/api/host/status').expect(200);
    expect(status.body).toEqual({
      passcodeRequired: false,
      authorized: true,
      publicBaseUrl: 'http://192.168.1.20:3001',
    });
  });

  it('enforces optional HOST_PASSCODE (including unequal lengths) while leaving public join check open', async () => {
    const { app } = setupApp({ hostPasscode: 'secret123' });

    const unauthStatus = await request(app).get('/api/host/status').expect(200);
    expect(unauthStatus.body).toEqual({
      passcodeRequired: true,
      authorized: false,
      publicBaseUrl: null,
    });

    // Different length passcode returns 401 cleanly, never 500
    await request(app).post('/api/quizzes').set('x-host-passcode', 'short').send({}).expect(401);
    await request(app).post('/api/quizzes').send({ title: 'Test', questions: [] }).expect(401);

    const authStatus = await request(app)
      .get('/api/host/status')
      .set('x-host-passcode', 'secret123')
      .expect(200);
    expect(authStatus.body.authorized).toBe(true);

    const created = await request(app)
      .post('/api/quizzes')
      .set('x-host-passcode', 'secret123')
      .send({
        title: 'Demo',
        questions: [{ prompt: '2+2?', options: ['3', '4'], correctIndex: 1, timeLimitSec: 20 }],
      })
      .expect(201);

    const roomRes = await request(app)
      .post('/api/rooms')
      .set('x-host-passcode', 'secret123')
      .send({ quizId: created.body.id })
      .expect(201);

    expect(roomRes.body.roomCode).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    expect(roomRes.body.hostToken).toBeTypeOf('string');

    const publicInfo = await request(app).get(`/api/rooms/${roomRes.body.roomCode}`).expect(200);
    expect(publicInfo.body).toMatchObject({ exists: true, maxPlayers: 50, playerCount: 0 });
  });

  it('rate-limits 11th failed passcode attempt per IP while another IP still succeeds', async () => {
    const { app } = setupApp({ hostPasscode: 'secret123', trustProxy: 1 });

    for (let i = 0; i < 10; i += 1) {
      await request(app)
        .get('/api/quizzes')
        .set('X-Forwarded-For', '203.0.113.10')
        .set('x-host-passcode', 'wrong')
        .expect(401);
    }

    const limited = await request(app)
      .get('/api/quizzes')
      .set('X-Forwarded-For', '203.0.113.10')
      .set('x-host-passcode', 'secret123')
      .expect(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    // Different IP still succeeds
    await request(app)
      .get('/api/quizzes')
      .set('X-Forwarded-For', '203.0.113.20')
      .set('x-host-passcode', 'secret123')
      .expect(200);
  });

  it('supports quiz CRUD, duplicate, malformed room check, room limits, and error envelopes', async () => {
    const { app } = setupApp({ maxActiveRooms: 1 });

    const created = await request(app)
      .post('/api/quizzes')
      .send({
        title: 'Science',
        questions: [{ prompt: 'H2O?', options: ['Water', 'Oxygen'], correctIndex: 0, timeLimitSec: 15 }],
      })
      .expect(201);

    const listRes = await request(app).get('/api/quizzes').expect(200);
    expect(listRes.body).toHaveLength(1);

    const dupRes = await request(app).post(`/api/quizzes/${created.body.id}/duplicate`).expect(201);
    expect(dupRes.body.title).toBe('Science (Copy)');

    await request(app)
      .put(`/api/quizzes/${created.body.id}`)
      .send({
        title: 'Science v2',
        questions: [{ prompt: 'H2O?', options: ['Water', 'Salt'], correctIndex: 0, timeLimitSec: 20 }],
      })
      .expect(200);

    const fetched = await request(app).get(`/api/quizzes/${created.body.id}`).expect(200);
    expect(fetched.body.title).toBe('Science v2');

    // Open room up to limit (1)
    await request(app).post('/api/rooms').send({ quizId: created.body.id }).expect(201);
    const limitRes = await request(app).post('/api/rooms').send({ quizId: created.body.id }).expect(503);
    expect(limitRes.body.error.code).toBe('ROOM_LIMIT_REACHED');

    // Delete quiz -> room creation for deleted quiz returns 404 QUIZ_NOT_FOUND
    await request(app).delete(`/api/quizzes/${created.body.id}`).expect(204);
    const missingQuizRoom = await request(app).post('/api/rooms').send({ quizId: created.body.id }).expect(404);
    expect(missingQuizRoom.body.error.code).toBe('QUIZ_NOT_FOUND');

    // Malformed room code returns 200 { exists: false, maxPlayers: 50 }
    const badCode = await request(app).get('/api/rooms/not-a-code').expect(200);
    expect(badCode.body).toEqual({ exists: false, maxPlayers: 50 });

    // Malformed JSON -> 400 VALIDATION_ERROR
    const badJson = await request(app)
      .post('/api/quizzes')
      .set('Content-Type', 'application/json')
      .send('{bad-json')
      .expect(400);
    expect(badJson.body.error.code).toBe('VALIDATION_ERROR');

    // >256kb payload -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({ title: 'x'.repeat(300 * 1024) });
    const tooLarge = await request(app)
      .post('/api/quizzes')
      .set('Content-Type', 'application/json')
      .send(hugeBody)
      .expect(413);
    expect(tooLarge.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('serves SPA fallback for non-API paths while returning JSON 404 for unknown /api routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'livequiz-static-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>SPA_INDEX</body></html>');

    const { app } = setupApp({ staticDir: dir });

    const apiMissing = await request(app).get('/api/nope').expect(404);
    expect(apiMissing.body.error.code).toBe('NOT_FOUND');

    const spaRes = await request(app).get('/host/live/ABCDEF').expect(200);
    expect(spaRes.text).toContain('SPA_INDEX');
  });

  it('serves pre-compressed assets when the browser accepts them, and plain files otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'livequiz-static-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>SPA_INDEX</body></html>');
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'app-abc.js'), 'console.log("plain");');
    writeFileSync(join(dir, 'assets', 'app-abc.js.br'), brotliCompressSync(Buffer.from('console.log("br");')));
    writeFileSync(join(dir, 'assets', 'app-abc.js.gz'), gzipSync(Buffer.from('console.log("gz");')));

    const { app } = setupApp({ staticDir: dir });

    const br = await request(app).get('/assets/app-abc.js').set('Accept-Encoding', 'gzip, deflate, br').expect(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toMatch(/javascript/);
    expect(br.headers['cache-control']).toContain('immutable');
    expect(br.headers['vary']).toContain('Accept-Encoding');

    const gz = await request(app).get('/assets/app-abc.js').set('Accept-Encoding', 'gzip').expect(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.text).toBe('console.log("gz");');

    const plain = await request(app).get('/assets/app-abc.js').set('Accept-Encoding', 'identity').expect(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.text).toBe('console.log("plain");');

    // Odd paths never reach the pre-compressed lookup (they fall through to the SPA shell).
    const traversal = await request(app).get('/assets/..%2Findex.html').set('Accept-Encoding', 'br');
    expect(traversal.headers['content-encoding']).toBeUndefined();
  });

  describe('accounts mode (Supabase Auth)', () => {
    const quiz = {
      title: 'Alice quiz',
      questions: [{ prompt: 'Q?', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
    };

    it('reports login settings and the signed-in account from /api/host/status', async () => {
      const { app } = setupApp({ auth: true });
      const anon = await request(app).get('/api/host/status').expect(200);
      expect(anon.body).toMatchObject({
        authorized: false,
        auth: { url: 'https://example.supabase.co', publishableKey: 'sb_publishable_test' },
        account: null,
      });
      const signedIn = await request(app).get('/api/host/status').set('Authorization', 'Bearer token-alice').expect(200);
      expect(signedIn.body).toMatchObject({ authorized: true, account: { email: 'alice@example.com' } });
    });

    it('requires a valid login for quizzes and rooms, but keeps the player room check public', async () => {
      const { app } = setupApp({ auth: true });
      await request(app).get('/api/quizzes').expect(401);
      await request(app).get('/api/quizzes').set('Authorization', 'Bearer forged').expect(401);
      await request(app).post('/api/rooms').send({ quizId: 'x' }).expect(401);
      await request(app).get('/api/rooms/ABCDEF').expect(200);
    });

    it('gives each account its own starter quiz and keeps quizzes private to their owner', async () => {
      const { app } = setupApp({ auth: true });
      const alice = (r: request.Test) => r.set('Authorization', 'Bearer token-alice');
      const bob = (r: request.Test) => r.set('Authorization', 'Bearer token-bob');

      const aliceList = await alice(request(app).get('/api/quizzes')).expect(200);
      expect(aliceList.body.map((q: { title: string }) => q.title)).toEqual(['General Trivia Starter']);

      const created = await alice(request(app).post('/api/quizzes')).send(quiz).expect(201);
      const id = created.body.id as string;

      const bobList = await bob(request(app).get('/api/quizzes')).expect(200);
      expect(bobList.body.map((q: { title: string }) => q.title)).toEqual(['General Trivia Starter']);

      await bob(request(app).get(`/api/quizzes/${id}`)).expect(404);
      await bob(request(app).put(`/api/quizzes/${id}`)).send({ ...quiz, title: 'Hijacked' }).expect(404);
      await bob(request(app).post(`/api/quizzes/${id}/duplicate`)).expect(404);
      await bob(request(app).delete(`/api/quizzes/${id}`)).expect(404);
      await bob(request(app).post('/api/rooms')).send({ quizId: id }).expect(404);

      const own = await alice(request(app).get(`/api/quizzes/${id}`)).expect(200);
      expect(own.body.title).toBe('Alice quiz');
      await alice(request(app).post('/api/rooms')).send({ quizId: id }).expect(201);
    });
  });
});
