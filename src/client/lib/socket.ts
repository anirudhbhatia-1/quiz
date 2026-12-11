import { io, type Socket } from 'socket.io-client';
import type { Ack, ClientToServerEvents, ServerToClientEvents } from '../../domain/types.js';

export type QuizClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

let sharedSocket: QuizClientSocket | null = null;

export function getSocket(): QuizClientSocket {
  if (!sharedSocket) {
    sharedSocket = io({ autoConnect: true }) as QuizClientSocket;
  }
  return sharedSocket;
}

export function setSocketForTests(mockSocket: QuizClientSocket | null): void {
  sharedSocket = mockSocket;
}

export async function emitWithTimeout<E extends keyof ClientToServerEvents>(
  socket: QuizClientSocket,
  event: E,
  payload: Parameters<ClientToServerEvents[E]>[0],
  timeoutMs = 5_000,
): Promise<Parameters<Parameters<ClientToServerEvents[E]>[1]>[0]> {
  const timed = socket.timeout(timeoutMs) as unknown as {
    emitWithAck: (ev: string, data: unknown) => Promise<Ack<unknown>>;
  };
  return (await timed.emitWithAck(event, payload)) as Parameters<Parameters<ClientToServerEvents[E]>[1]>[0];
}
