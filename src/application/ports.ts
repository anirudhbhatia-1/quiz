import type {
  HostFinishedPayload,
  HostQuestionPayload,
  HostRevealPayload,
  LobbyUpdatePayload,
  PlayerFinishedPayload,
  PlayerQuestionPayload,
  PlayerRoomStatusPayload,
  PlayerRoundResultPayload,
  QuestionProgressPayload,
  QuizInput,
  QuizRecord,
  QuizSummary,
} from '../domain/types.js';

export interface Clock {
  nowMono(): number;
  nowEpoch(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

/**
 * Quiz storage. Every quiz belongs to one owner (a Supabase user id, or LOCAL_OWNER_ID in
 * passcode mode); reads and writes for another owner's quiz behave exactly like "not found".
 */
export interface QuizRepository {
  listSummaries(ownerId: string): Promise<QuizSummary[]>;
  findById(id: string, ownerId: string): Promise<QuizRecord | null>;
  create(ownerId: string, input: QuizInput): Promise<QuizRecord>;
  update(id: string, ownerId: string, input: QuizInput): Promise<QuizRecord | null>;
  delete(id: string, ownerId: string): Promise<boolean>;
  count(ownerId: string): Promise<number>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  close(): Promise<void>;
}

/** Owner of every quiz when accounts are off (no Supabase Auth configured). */
export const LOCAL_OWNER_ID = 'local';

/** Verifies a host's login token; null means "not logged in". */
export interface AuthVerifier {
  verify(accessToken: string): Promise<{ userId: string; email: string | null } | null>;
}

export interface RoomBroadcaster {
  toHostLobby(roomCode: string, payload: LobbyUpdatePayload): void;
  toPlayersStatus(roomCode: string, payload: PlayerRoomStatusPayload): void;
  toPlayersQuestion(roomCode: string, payload: PlayerQuestionPayload): void;
  toHostQuestion(roomCode: string, payload: HostQuestionPayload): void;
  toHostProgress(roomCode: string, payload: QuestionProgressPayload): void;
  toHostReveal(roomCode: string, payload: HostRevealPayload): void;
  toPlayerRoundResult(socketId: string, payload: PlayerRoundResultPayload): void;
  toHostFinished(roomCode: string, payload: HostFinishedPayload): void;
  toPlayerFinished(socketId: string, payload: PlayerFinishedPayload): void;
  toPlayerKicked(roomCode: string, socketId: string, payload: { reason: string }): void;
  toSessionReplaced(roomCode: string, socketId: string, role: 'host' | 'player'): void;
  toRoomClosed(roomCode: string, payload: { reason: string }): void;
}
