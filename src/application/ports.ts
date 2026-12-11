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

export interface QuizRepository {
  listSummaries(): QuizSummary[];
  findById(id: string): QuizRecord | null;
  create(input: QuizInput): QuizRecord;
  update(id: string, input: QuizInput): QuizRecord | null;
  delete(id: string): boolean;
  count(): number;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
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
