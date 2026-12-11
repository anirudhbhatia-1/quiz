import type { Server, Socket } from 'socket.io';
import type { z } from 'zod';
import type { Clock, RoomBroadcaster } from '../application/ports.js';
import type { RoomEngine } from '../application/room-engine.js';
import {
  ERROR_MESSAGES,
  RATE_LIMIT_ANSWER,
  RATE_LIMIT_HOST,
  RATE_LIMIT_JOIN,
  RATE_WINDOW_MS,
} from '../domain/constants.js';
import type {
  Ack,
  ClientToServerEvents,
  Result,
  ServerToClientEvents,
} from '../domain/types.js';
import {
  answerSubmitSchema,
  hostActionSchema,
  hostKickSchema,
  playerJoinPayloadSchema,
} from '../domain/validation.js';

export interface SocketData {
  roomCode?: string;
  role?: 'host' | 'player';
  playerId?: string;
}

type TypedServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type LimiterKey = 'join' | 'answer' | 'host';

const LIMITS: Record<LimiterKey, number> = {
  join: RATE_LIMIT_JOIN,
  answer: RATE_LIMIT_ANSWER,
  host: RATE_LIMIT_HOST,
};

function hostChannel(roomCode: string): string {
  return `room:${roomCode}:host`;
}

function playersChannel(roomCode: string): string {
  return `room:${roomCode}:players`;
}

class SocketRateLimiter {
  private readonly windows = new Map<string, Map<LimiterKey, number[]>>();

  constructor(private readonly nowFn: () => number) {}

  hit(socketId: string, key: LimiterKey): boolean {
    const now = this.nowFn();
    let perSocket = this.windows.get(socketId);
    if (!perSocket) {
      perSocket = new Map();
      this.windows.set(socketId, perSocket);
    }
    const timestamps = perSocket.get(key) ?? [];
    const cutoff = now - RATE_WINDOW_MS;
    const active = timestamps.filter((t) => t > cutoff);
    if (active.length >= LIMITS[key]) {
      perSocket.set(key, active);
      return false;
    }
    active.push(now);
    perSocket.set(key, active);
    return true;
  }

  forget(socketId: string): void {
    this.windows.delete(socketId);
  }
}

export function createSocketBroadcaster(io: TypedServer): RoomBroadcaster {
  const detachSocket = (roomCode: string, socketId: string): void => {
    const target = io.sockets.sockets.get(socketId);
    if (target) {
      target.leave(hostChannel(roomCode));
      target.leave(playersChannel(roomCode));
      target.data = {};
    } else {
      io.in(socketId).socketsLeave([hostChannel(roomCode), playersChannel(roomCode)]);
    }
  };

  return {
    toHostLobby(roomCode, payload) {
      io.to(hostChannel(roomCode)).emit('room:lobby_update', payload);
    },
    toPlayersStatus(roomCode, payload) {
      io.to(playersChannel(roomCode)).emit('room:status', payload);
    },
    toPlayersQuestion(roomCode, payload) {
      io.to(playersChannel(roomCode)).emit('question:show', payload);
    },
    toHostQuestion(roomCode, payload) {
      io.to(hostChannel(roomCode)).emit('question:host_show', payload);
    },
    toHostProgress(roomCode, payload) {
      io.to(hostChannel(roomCode)).emit('question:progress', payload);
    },
    toHostReveal(roomCode, payload) {
      io.to(hostChannel(roomCode)).emit('question:reveal', payload);
      const answeredCount = payload.optionCounts.reduce((sum, n) => sum + n, 0);
      console.log(
        JSON.stringify({
          event: 'question_closed',
          roomCode,
          questionIndex: payload.questionIndex,
          answeredCount,
        }),
      );
    },
    toPlayerRoundResult(socketId, payload) {
      io.to(socketId).emit('player:round_result', payload);
    },
    toHostFinished(roomCode, payload) {
      io.to(hostChannel(roomCode)).emit('game:finished', payload);
    },
    toPlayerFinished(socketId, payload) {
      io.to(socketId).emit('player:game_finished', payload);
    },
    toPlayerKicked(roomCode, socketId, payload) {
      io.to(socketId).emit('player:kicked', payload);
      detachSocket(roomCode, socketId);
      console.log(JSON.stringify({ event: 'player_kicked', roomCode }));
    },
    toSessionReplaced(roomCode, socketId, role) {
      io.to(socketId).emit('session:replaced', { role });
      detachSocket(roomCode, socketId);
    },
    toRoomClosed(roomCode, payload) {
      const channels = [hostChannel(roomCode), playersChannel(roomCode)];
      io.to(channels).emit('room:closed', payload);
      io.in(channels).socketsLeave(channels);
      console.log(JSON.stringify({ event: 'room_closed', roomCode, reason: payload.reason }));
    },
  };
}

export function attachSocketGateway(io: TypedServer, engine: RoomEngine, clock?: Clock): void {
  const limiter = new SocketRateLimiter(() => clock?.nowMono() ?? performance.now());

  const bindChannel = (socket: TypedSocket, roomCode: string, role: 'host' | 'player', playerId?: string): void => {
    const prevRoom = socket.data.roomCode;
    const prevRole = socket.data.role;
    if (prevRoom && (prevRoom !== roomCode || prevRole !== role)) {
      socket.leave(hostChannel(prevRoom));
      socket.leave(playersChannel(prevRoom));
    }
    socket.join(role === 'host' ? hostChannel(roomCode) : playersChannel(roomCode));
    socket.data = { roomCode, role, playerId };
  };

  const register = <P, R>(
    socket: TypedSocket,
    event: keyof ClientToServerEvents,
    schema: z.ZodType<P>,
    limiterKey: LimiterKey,
    fn: (parsed: P, socket: TypedSocket) => Result<R>,
    onSuccess?: (parsed: P, value: R, socket: TypedSocket) => void,
  ): void => {
    (socket.on as (ev: string, listener: (payload: unknown, ack?: unknown) => void) => void)(
      event,
      (payload: unknown, ack?: unknown) => {
        if (typeof ack !== 'function') {
          return;
        }
        const reply = ack as (res: Ack<R>) => void;

        if (!limiter.hit(socket.id, limiterKey)) {
          console.log(JSON.stringify({ event: 'rate_limited', socketEvent: event }));
          reply({
            ok: false,
            error: { code: 'RATE_LIMITED', message: ERROR_MESSAGES.RATE_LIMITED },
          });
          return;
        }

        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
          reply({
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: parsed.error.issues[0]?.message ?? ERROR_MESSAGES.VALIDATION_ERROR,
            },
          });
          return;
        }

        try {
          const result = fn(parsed.data, socket);
          if (!result.ok) {
            reply({
              ok: false,
              error: { code: result.error.code, message: result.error.message },
            });
            return;
          }
          onSuccess?.(parsed.data, result.value, socket);
          reply({ ok: true, data: result.value });
        } catch (err) {
          const roomCode =
            typeof (parsed.data as { roomCode?: unknown }).roomCode === 'string'
              ? (parsed.data as { roomCode: string }).roomCode
              : undefined;
          console.error(
            JSON.stringify({
              event: 'internal_error',
              socketEvent: event,
              roomCode,
              message: err instanceof Error ? err.message : 'Unknown error',
            }),
          );
          reply({
            ok: false,
            error: { code: 'INTERNAL_ERROR', message: ERROR_MESSAGES.INTERNAL_ERROR },
          });
        }
      },
    );
  };

  io.on('connection', (socket) => {
    register(
      socket,
      'host:join',
      hostActionSchema,
      'host',
      (data, s) => engine.joinHost({ roomCode: data.roomCode, hostToken: data.hostToken, socketId: s.id }),
      (data, _value, s) => bindChannel(s, data.roomCode, 'host'),
    );

    register(
      socket,
      'host:start',
      hostActionSchema,
      'host',
      (data) => engine.startGame({ roomCode: data.roomCode, hostToken: data.hostToken }),
      (data) => console.log(JSON.stringify({ event: 'game_started', roomCode: data.roomCode })),
    );

    register(socket, 'host:end_question', hostActionSchema, 'host', (data) =>
      engine.endQuestion({ roomCode: data.roomCode, hostToken: data.hostToken }),
    );

    register(
      socket,
      'host:next',
      hostActionSchema,
      'host',
      (data) => engine.nextQuestion({ roomCode: data.roomCode, hostToken: data.hostToken }),
      (data, val) => {
        if (val.phase === 'FINISHED') {
          console.log(JSON.stringify({ event: 'game_finished', roomCode: data.roomCode }));
        }
      },
    );

    register(socket, 'host:kick', hostKickSchema, 'host', (data) =>
      engine.kickPlayer({ roomCode: data.roomCode, hostToken: data.hostToken, playerId: data.playerId }),
    );

    register(socket, 'host:close_room', hostActionSchema, 'host', (data) =>
      engine.closeRoom({ roomCode: data.roomCode, hostToken: data.hostToken }),
    );

    register(
      socket,
      'player:join',
      playerJoinPayloadSchema,
      'join',
      (data, s) =>
        engine.joinPlayer({
          roomCode: data.roomCode,
          displayName: data.displayName,
          sessionToken: data.sessionToken,
          socketId: s.id,
        }),
      (data, value, s) => bindChannel(s, data.roomCode, 'player', value.playerId),
    );

    register(socket, 'player:answer', answerSubmitSchema, 'answer', (data) =>
      engine.submitAnswer({
        roomCode: data.roomCode,
        sessionToken: data.sessionToken,
        questionIndex: data.questionIndex,
        optionIndex: data.optionIndex,
      }),
    );

    socket.on('disconnect', () => {
      engine.handleDisconnect(socket.id);
      limiter.forget(socket.id);
    });
  });
}
