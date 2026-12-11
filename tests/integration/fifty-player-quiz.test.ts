import request from 'supertest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  Ack,
  AnswerAccepted,
  ClientToServerEvents,
  HostFinishedPayload,
  HostHydrationSnapshot,
  HostRevealPayload,
  PlayerJoinAckData,
  PlayerQuestionPayload,
  PlayerRoundResultPayload,
  ServerToClientEvents,
} from '../../src/domain/types.js';
import { createQuizServer, type QuizServerInstance } from '../../src/infrastructure/server.js';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

function emitAck<T>(socket: ClientSocket, event: keyof ClientToServerEvents, payload: unknown): Promise<T> {
  return new Promise((resolve) => {
    (socket.emit as (ev: string, p: unknown, ack: (res: T) => void) => void)(event, payload, resolve);
  });
}

describe('50-player concurrent Socket.IO integration', () => {
  let server: QuizServerInstance | undefined;
  const openSockets: ClientSocket[] = [];

  afterAll(async () => {
    for (const s of openSockets) {
      s.close();
    }
    if (server) {
      await server.shutdown();
    }
  });

  it('supports 50 concurrent racing joins, staggered speed scoring, reconnect, kick auto-close, and zero leaks', async () => {
    server = createQuizServer({ dbPath: ':memory:', closeWhenAllAnswered: true });
    await new Promise<void>((resolve) => server!.httpServer.listen(0, '127.0.0.1', resolve));
    const address = server.httpServer.address();
    if (!address || typeof address === 'string') throw new Error('bad server address');
    const url = `http://127.0.0.1:${address.port}`;

    const quizRes = await request(server.app)
      .post('/api/quizzes')
      .send({
        title: 'Load Integration Quiz',
        questions: [
          { prompt: 'Q1?', options: ['Right', 'Wrong A', 'Wrong B'], correctIndex: 0, timeLimitSec: 15 },
          { prompt: 'Q2?', options: ['Wrong', 'Right'], correctIndex: 1, timeLimitSec: 15 },
        ],
      })
      .expect(201);
    const quizId = quizRes.body.id as string;

    const roomRes = await request(server.app).post('/api/rooms').send({ quizId }).expect(201);
    const { roomCode, hostToken } = roomRes.body as { roomCode: string; hostToken: string };

    const connectClient = async (): Promise<ClientSocket> => {
      const sock = ioClient(url, { transports: ['websocket'], forceNew: true }) as ClientSocket;
      openSockets.push(sock);
      await new Promise<void>((resolve) => sock.on('connect', resolve));
      return sock;
    };

    const hostSocket = await connectClient();
    const playerSockets = await Promise.all(Array.from({ length: 50 }, () => connectClient()));
    const extraSocket = await connectClient();

    // Track every player frame for anti-leak checks
    let activePhase = false;
    const leakedActivePayloads: string[] = [];
    const lobbyUpdateReceivedByPlayers: number[] = [];
    const playerChannelFrames: Array<{ idx: number; event: string; json: string }> = [];

    playerSockets.forEach((sock, idx) => {
      sock.onAny((eventName: string, payload: unknown) => {
        const json = JSON.stringify(payload);
        if (eventName === 'room:lobby_update') {
          lobbyUpdateReceivedByPlayers.push(idx);
        }
        if (eventName === 'question:show' || eventName === 'room:status') {
          playerChannelFrames.push({ idx, event: eventName, json });
        }
        if (activePhase && (eventName === 'question:show' || eventName === 'room:status')) {
          if (
            json.includes('correctIndex') ||
            json.includes('isCorrect') ||
            json.includes('pointsAwarded')
          ) {
            leakedActivePayloads.push(`${eventName}:${json}`);
          }
        }
      });
    });

    const hostJoin = await emitAck<Ack<HostHydrationSnapshot>>(hostSocket, 'host:join', {
      roomCode,
      hostToken,
    });
    expect(hostJoin.ok).toBe(true);

    // Race all 50 player:join emits concurrently
    const joinResults = await Promise.all(
      playerSockets.map((sock, idx) =>
        emitAck<Ack<PlayerJoinAckData>>(sock, 'player:join', {
          roomCode,
          displayName: `Player ${idx}`,
        }),
      ),
    );

    const playerIds = new Set<string>();
    const sessions: Array<{ playerId: string; sessionToken: string; socket: ClientSocket }> = [];
    for (let i = 0; i < 50; i += 1) {
      const res = joinResults[i]!;
      expect(res.ok).toBe(true);
      if (res.ok) {
        playerIds.add(res.data.playerId);
        sessions.push({
          playerId: res.data.playerId,
          sessionToken: res.data.sessionToken,
          socket: playerSockets[i]!,
        });
      }
    }
    expect(playerIds.size).toBe(50);

    // Ensure no player-channel frame exposes another player's playerId
    for (const frame of playerChannelFrames) {
      for (const pid of playerIds) {
        expect(frame.json).not.toContain(pid);
      }
    }

    // 51st player rejected with ROOM_FULL
    const overflow = await emitAck<Ack<PlayerJoinAckData>>(extraSocket, 'player:join', {
      roomCode,
      displayName: 'Player 51',
    });
    expect(overflow).toMatchObject({ ok: false, error: { code: 'ROOM_FULL' } });

    // Unauthorized host:start from a player socket rejected
    const forgedStart = await emitAck<Ack<{ started: true }>>(playerSockets[0]!, 'host:start', {
      roomCode,
      hostToken: 'forged-token',
    });
    expect(forgedStart).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED_HOST' } });

    // Start Q1
    const q1ShowPromises = playerSockets.map(
      (sock) => new Promise<PlayerQuestionPayload>((resolve) => sock.once('question:show', resolve)),
    );
    const startAck = await emitAck<Ack<{ started: true }>>(hostSocket, 'host:start', {
      roomCode,
      hostToken,
    });
    expect(startAck).toEqual({ ok: true, data: { started: true } });
    activePhase = true;

    const q1Payloads = await Promise.all(q1ShowPromises);
    for (const payload of q1Payloads) {
      expect(JSON.stringify(payload)).not.toContain('correctIndex');
    }

    // Player 12 answers fast right, disconnects, reconnects, checks no score leak + duplicate rejected
    const p12 = sessions[12]!;
    const p12Ans = await emitAck<Ack<AnswerAccepted>>(p12.socket, 'player:answer', {
      roomCode,
      sessionToken: p12.sessionToken,
      questionIndex: 0,
      optionIndex: 0,
    });
    expect(p12Ans.ok).toBe(true);

    p12.socket.close();
    const p12Re = await connectClient();
    const reconAck = await emitAck<Ack<PlayerJoinAckData>>(p12Re, 'player:join', {
      roomCode,
      sessionToken: p12.sessionToken,
    });
    expect(reconAck.ok).toBe(true);
    if (reconAck.ok) {
      expect(reconAck.data.hydration.totalScore).toBe(0);
      expect(reconAck.data.hydration.currentRank).toBeNull();
      expect(reconAck.data.hydration.hasAnsweredCurrent).toBe(true);
      expect(reconAck.data.hydration.selectedOptionIndex).toBe(0);
    }
    p12.socket = p12Re;

    const dupAck = await emitAck<Ack<AnswerAccepted>>(p12Re, 'player:answer', {
      roomCode,
      sessionToken: p12.sessionToken,
      questionIndex: 0,
      optionIndex: 1,
    });
    expect(dupAck).toMatchObject({ ok: false, error: { code: 'ALREADY_ANSWERED' } });

    // Remaining 49 players submit staggered answers (0..39 right, 40..49 wrong)
    const q1RevealPromise = new Promise<HostRevealPayload>((resolve) => hostSocket.once('question:reveal', resolve));
    const q1RoundResultPromises = sessions.map(
      (s) => new Promise<PlayerRoundResultPayload>((resolve) => s.socket.once('player:round_result', resolve)),
    );

    // Fast group (indices 0..19 except 12) answer right immediately; slower group (20..39) answer right after 60ms; wrong group (40..49)
    await Promise.all(
      sessions.slice(0, 20).map((s, idx) =>
        idx === 12
          ? Promise.resolve(null)
          : emitAck<Ack<AnswerAccepted>>(s.socket, 'player:answer', {
              roomCode,
              sessionToken: s.sessionToken,
              questionIndex: 0,
              optionIndex: 0,
            }),
      ),
    );
    await new Promise((r) => setTimeout(r, 60));
    await Promise.all(
      sessions.slice(20, 40).map((s) =>
        emitAck<Ack<AnswerAccepted>>(s.socket, 'player:answer', {
          roomCode,
          sessionToken: s.sessionToken,
          questionIndex: 0,
          optionIndex: 0,
        }),
      ),
    );
    await Promise.all(
      sessions.slice(40, 50).map((s) =>
        emitAck<Ack<AnswerAccepted>>(s.socket, 'player:answer', {
          roomCode,
          sessionToken: s.sessionToken,
          questionIndex: 0,
          optionIndex: 1,
        }),
      ),
    );

    const q1Reveal = await q1RevealPromise;
    activePhase = false;
    const q1Results = await Promise.all(q1RoundResultPromises);
    expect(q1Reveal.optionCounts).toEqual([40, 10, 0]);
    expect(q1Reveal.unansweredCount).toBe(0);

    // Verify fast player beats slow player, and wrong player gets 0
    const fastScore = q1Results[0]!.pointsAwarded;
    const slowScore = q1Results[39]!.pointsAwarded;
    const wrongScore = q1Results[45]!.pointsAwarded;
    expect(fastScore).toBeGreaterThan(slowScore);
    expect(slowScore).toBeGreaterThanOrEqual(500);
    expect(wrongScore).toBe(0);

    // Advance to Q2
    const q2ShowPromises = sessions.map(
      (s) => new Promise<PlayerQuestionPayload>((resolve) => s.socket.once('question:show', resolve)),
    );
    const nextQ2 = await emitAck<Ack<{ phase: string }>>(hostSocket, 'host:next', {
      roomCode,
      hostToken,
    });
    expect(nextQ2).toEqual({ ok: true, data: { phase: 'QUESTION_ACTIVE' } });
    activePhase = true;
    await Promise.all(q2ShowPromises);

    // 49 players answer Q2, leaving Player 49 unanswered -> host kicks Player 49 -> auto-close!
    const q2RevealPromise = new Promise<HostRevealPayload>((resolve) => hostSocket.once('question:reveal', resolve));
    const kicked49Promise = new Promise<{ reason: string }>((resolve) =>
      sessions[49]!.socket.once('player:kicked', resolve),
    );
    await Promise.all(
      sessions.slice(0, 49).map((s) =>
        emitAck<Ack<AnswerAccepted>>(s.socket, 'player:answer', {
          roomCode,
          sessionToken: s.sessionToken,
          questionIndex: 1,
          optionIndex: 1,
        }),
      ),
    );
    const kickRes = await emitAck<Ack<{ kicked: true }>>(hostSocket, 'host:kick', {
      roomCode,
      hostToken,
      playerId: sessions[49]!.playerId,
    });
    expect(kickRes).toEqual({ ok: true, data: { kicked: true } });
    await kicked49Promise;
    const q2Reveal = await q2RevealPromise;
    activePhase = false;
    expect(q2Reveal.optionCounts).toEqual([0, 49]);

    // Kicked player cannot rejoin
    const kickedRejoin = await emitAck<Ack<PlayerJoinAckData>>(sessions[49]!.socket, 'player:join', {
      roomCode,
      sessionToken: sessions[49]!.sessionToken,
    });
    expect(kickedRejoin).toMatchObject({ ok: false, error: { code: 'PLAYER_KICKED' } });

    // Finalize game
    const finishedPromise = new Promise<HostFinishedPayload>((resolve) => hostSocket.once('game:finished', resolve));
    const nextFin = await emitAck<Ack<{ phase: string }>>(hostSocket, 'host:next', {
      roomCode,
      hostToken,
    });
    expect(nextFin).toEqual({ ok: true, data: { phase: 'FINISHED' } });
    const finished = await finishedPromise;
    expect(finished.quizId).toBe(quizId);
    expect(finished.standings).toHaveLength(49);
    expect(finished.podiumTop3).toHaveLength(3);
    expect(finished.standings[0]!.score).toBeGreaterThanOrEqual(finished.standings[48]!.score);

    expect(leakedActivePayloads).toEqual([]);
    expect(lobbyUpdateReceivedByPlayers).toEqual([]);
  });
});
