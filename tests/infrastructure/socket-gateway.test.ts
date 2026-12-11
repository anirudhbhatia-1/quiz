import { createServer } from 'node:http';
import { io as ioClient, type Socket } from 'socket.io-client';
import { Server } from 'socket.io';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomEngine } from '../../src/application/room-engine.js';
import type { ClientToServerEvents, ServerToClientEvents } from '../../src/domain/types.js';
import { attachSocketGateway } from '../../src/infrastructure/socket-gateway.js';
import { createFakeBroadcaster, createFakeClock, makeSampleQuiz } from '../application/helpers.js';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

function emitWithAck<T>(socket: ClientSocket, event: keyof ClientToServerEvents, payload: unknown): Promise<T> {
  return new Promise((resolve) => {
    (socket.emit as (ev: string, p: unknown, ack: (res: T) => void) => void)(event, payload, resolve);
  });
}

describe('Socket.IO gateway', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  async function startGateway(engineOverride?: RoomEngine) {
    const httpServer = createServer();
    const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = engineOverride ?? new RoomEngine(broadcaster, clock);

    // Wire real SocketIO broadcaster if not overridden, via attachSocketGateway
    const gateway = attachSocketGateway(io, engine);
    // Notice attachSocketGateway returns the RoomBroadcaster or wires real engine
    void gateway;

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('bad address');
    const url = `http://127.0.0.1:${addr.port}`;

    const sockets: ClientSocket[] = [];
    const connect = async (): Promise<ClientSocket> => {
      const s = ioClient(url, { transports: ['websocket'], forceNew: true }) as ClientSocket;
      sockets.push(s);
      await new Promise<void>((resolve) => s.on('connect', resolve));
      return s;
    };

    cleanups.push(async () => {
      for (const s of sockets) s.close();
      engine.disposeAll();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      httpServer.close();
    });

    return { io, engine, url, connect };
  }

  it('rejects malformed payloads with VALIDATION_ERROR and ignores events without ack', async () => {
    const { engine, connect } = await startGateway();
    const s = await connect();

    // No ack callback -> server stays healthy
    (s.emit as (ev: string, p: unknown) => void)('player:join', { roomCode: 'BAD' });

    const res = await emitWithAck<{ ok: false; error: { code: string } }>(s, 'player:join', {
      roomCode: 'BAD',
      displayName: 'Alex',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('VALIDATION_ERROR');
    void engine;
  });

  it('rate limits player:join (>5/5s), player:answer (>10/5s), and host:* (>30/5s)', async () => {
    // Use real broadcaster wired via createSocketBroadcaster + RoomEngine
    const httpServer = createServer();
    const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);
    const clock = createFakeClock();
    const { createSocketBroadcaster } = await import('../../src/infrastructure/socket-gateway.js');
    const engine = new RoomEngine(createSocketBroadcaster(io), clock);
    attachSocketGateway(io, engine);

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const s1 = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] }) as ClientSocket;
    const s2 = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] }) as ClientSocket;
    const sHost = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] }) as ClientSocket;
    cleanups.push(async () => {
      s1.close();
      s2.close();
      sHost.close();
      engine.disposeAll();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      httpServer.close();
    });
    await Promise.all([
      new Promise<void>((r) => s1.on('connect', r)),
      new Promise<void>((r) => s2.on('connect', r)),
      new Promise<void>((r) => sHost.on('connect', r)),
    ]);

    const created = engine.createRoom(makeSampleQuiz());
    if (!created.ok) throw new Error('room fail');
    const { roomCode, hostToken } = created.value;

    // 5 joins ok, 6th rate-limited
    for (let i = 0; i < 5; i += 1) {
      await emitWithAck(s1, 'player:join', { roomCode: 'AAAAAA', displayName: `U${i}` });
    }
    const joinLimited = await emitWithAck<{ ok: false; error: { code: string } }>(s1, 'player:join', {
      roomCode,
      displayName: 'Sixth',
    });
    expect(joinLimited).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });

    // >10 answers on s2 rate-limited
    for (let i = 0; i < 10; i += 1) {
      await emitWithAck(s2, 'player:answer', {
        roomCode,
        sessionToken: 'tok',
        questionIndex: 0,
        optionIndex: 0,
      });
    }
    const ansLimited = await emitWithAck<{ ok: false; error: { code: string } }>(s2, 'player:answer', {
      roomCode,
      sessionToken: 'tok',
      questionIndex: 0,
      optionIndex: 0,
    });
    expect(ansLimited).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });

    // >30 host events on sHost rate-limited
    for (let i = 0; i < 30; i += 1) {
      await emitWithAck(sHost, 'host:join', { roomCode, hostToken });
    }
    const hostLimited = await emitWithAck<{ ok: false; error: { code: string } }>(sHost, 'host:join', {
      roomCode,
      hostToken,
    });
    expect(hostLimited).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
  });

  it('catches unexpected engine throws with INTERNAL_ERROR and preserves server availability', async () => {
    const { createSocketBroadcaster } = await import('../../src/infrastructure/socket-gateway.js');
    const httpServer = createServer();
    const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);
    const engine = new RoomEngine(createSocketBroadcaster(io), createFakeClock());
    attachSocketGateway(io, engine);
    const spy = vi.spyOn(engine, 'joinPlayer').mockImplementationOnce(() => {
      throw new Error('boom');
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] }) as ClientSocket;
    cleanups.push(async () => {
      spy.mockRestore();
      s.close();
      engine.disposeAll();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      httpServer.close();
    });
    await new Promise<void>((r) => s.on('connect', r));

    const errAck = await emitWithAck<{ ok: false; error: { code: string } }>(s, 'player:join', {
      roomCode: 'ABCDEF',
      displayName: 'Alex',
    });
    expect(errAck).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });

    // Server still responds normally on subsequent calls
    const normalAck = await emitWithAck<{ ok: false; error: { code: string } }>(s, 'player:join', {
      roomCode: 'ABCDEF',
      displayName: 'Alex',
    });
    expect(normalAck).toMatchObject({ ok: false, error: { code: 'ROOM_NOT_FOUND' } });
  });

  it('detaches old socket on session:replaced, detaches kicked socket, and scopes room switches', async () => {
    const { createSocketBroadcaster } = await import('../../src/infrastructure/socket-gateway.js');
    const httpServer = createServer();
    const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);
    const engine = new RoomEngine(createSocketBroadcaster(io), createFakeClock());
    attachSocketGateway(io, engine);

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const connect = async () => {
      const sock = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true }) as ClientSocket;
      await new Promise<void>((r) => sock.on('connect', r));
      return sock;
    };

    const sA = await connect();
    const sB = await connect();
    const sOther = await connect();
    const sHost = await connect();

    cleanups.push(async () => {
      sA.close();
      sB.close();
      sOther.close();
      sHost.close();
      engine.disposeAll();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      httpServer.close();
    });

    const rX = engine.createRoom(makeSampleQuiz({ title: 'Quiz X' }));
    const rY = engine.createRoom(makeSampleQuiz({ title: 'Quiz Y' }));
    if (!rX.ok || !rY.ok) throw new Error('room creation failed');

    const jA = await emitWithAck<{ ok: true; data: { playerId: string; sessionToken: string } }>(sA, 'player:join', {
      roomCode: rX.value.roomCode,
      displayName: 'Alice',
    });
    expect(jA.ok).toBe(true);

    const replacedPromise = new Promise<{ role: string }>((resolve) => sA.once('session:replaced', resolve));
    await emitWithAck(sB, 'player:join', {
      roomCode: rX.value.roomCode,
      sessionToken: jA.data.sessionToken,
    });
    expect(await replacedPromise).toEqual({ role: 'player' });

    const sAStatuses: unknown[] = [];
    sA.on('room:status', (p) => sAStatuses.push(p));

    // Another player joins room X -> sA must NOT get room:status
    await emitWithAck(sOther, 'player:join', { roomCode: rX.value.roomCode, displayName: 'Bob' });
    await new Promise((r) => setTimeout(r, 30));
    expect(sAStatuses).toHaveLength(0);

    // Kick Alice on sB -> sB gets player:kicked and no further room events
    const kickedPromise = new Promise<{ reason: string }>((resolve) => sB.once('player:kicked', resolve));
    await emitWithAck(sHost, 'host:kick', {
      roomCode: rX.value.roomCode,
      hostToken: rX.value.hostToken,
      playerId: jA.data.playerId,
    });
    await kickedPromise;

    const sBStatuses: unknown[] = [];
    sB.on('room:status', (p) => sBStatuses.push(p));
    // sOther switches from room X to room Y -> after switching, receives Y events, not X
    await emitWithAck(sOther, 'player:join', { roomCode: rY.value.roomCode, displayName: 'BobInY' });
    const sOtherRooms: string[] = [];
    const sOtherClosed: unknown[] = [];
    sOther.on('room:status', (p) => sOtherRooms.push(p.quizTitle));
    sOther.on('room:closed', (p) => sOtherClosed.push(p));
    await emitWithAck(sHost, 'host:close_room', {
      roomCode: rX.value.roomCode,
      hostToken: rX.value.hostToken,
    });
    await emitWithAck(sHost, 'host:join', {
      roomCode: rY.value.roomCode,
      hostToken: rY.value.hostToken,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(sBStatuses).toHaveLength(0);
    expect(sOtherClosed).toHaveLength(0);
    expect(sOtherRooms).toEqual(['Quiz Y']);
  });
});
