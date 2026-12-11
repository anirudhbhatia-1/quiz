import type { EngineErrorCode } from './constants.js';

export type RoomPhase = 'LOBBY' | 'QUESTION_ACTIVE' | 'QUESTION_REVEAL' | 'FINISHED';

export interface QuestionInput {
  prompt: string;
  options: string[];
  correctIndex: number;
  timeLimitSec: number;
}

export interface QuizInput {
  title: string;
  questions: QuestionInput[];
}

export interface QuestionRecord extends QuestionInput {
  id: string;
  position: number;
}

export interface QuizRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  questions: QuestionRecord[];
}

export interface QuizSummary {
  id: string;
  title: string;
  questionCount: number;
  totalTimeSec: number;
  createdAt: number;
  updatedAt: number;
}

export interface ValidationIssue {
  path: Array<string | number>;
  message: string;
}

export interface DomainError {
  code: EngineErrorCode;
  message: string;
  details?: ValidationIssue[];
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: DomainError };

export type Ack<T> = { ok: true; data: T } | { ok: false; error: { code: EngineErrorCode; message: string } };

export interface LeaderboardEntry {
  playerId: string;
  displayName: string;
  score: number;
  correctCount: number;
  totalCorrectResponseMs: number;
  lastRoundPoints: number;
  rank: number;
  connected: boolean;
}

export interface LobbyPlayerView {
  playerId: string;
  displayName: string;
  connected: boolean;
}

export interface PublicRoomInfo {
  exists: boolean;
  phase?: RoomPhase;
  quizTitle?: string;
  playerCount?: number;
  maxPlayers: number;
}

export interface LobbyUpdatePayload {
  phase: RoomPhase;
  quizTitle: string;
  players: LobbyPlayerView[];
  playerCount: number;
  connectedCount: number;
  maxPlayers: number;
}

export interface PlayerRoomStatusPayload {
  phase: RoomPhase;
  quizTitle: string;
  playerCount: number;
  maxPlayers: number;
  hostConnected: boolean;
}

export interface PlayerQuestionPayload {
  questionIndex: number;
  totalQuestions: number;
  prompt: string;
  options: string[];
  timeLimitMs: number;
  remainingMs: number;
}

export interface HostQuestionPayload extends PlayerQuestionPayload {
  answeredCount: number;
  connectedPlayerCount: number;
  registeredPlayerCount: number;
}

export interface QuestionProgressPayload {
  questionIndex: number;
  answeredCount: number;
  connectedPlayerCount: number;
  registeredPlayerCount: number;
}

export interface HostRevealPayload {
  questionIndex: number;
  totalQuestions: number;
  prompt: string;
  options: string[];
  correctIndex: number;
  optionCounts: number[];
  unansweredCount: number;
  leaderboardTop10: LeaderboardEntry[];
}

export interface PlayerRoundResultPayload {
  questionIndex: number;
  totalQuestions: number;
  prompt: string;
  options: string[];
  correctIndex: number;
  selectedOptionIndex: number | null;
  isCorrect: boolean;
  pointsAwarded: number;
  elapsedMs: number | null;
  totalScore: number;
  rank: number;
  totalPlayers: number;
  missedDueToLateJoin: boolean;
}

export interface HostFinishedPayload {
  quizId: string;
  quizTitle: string;
  podiumTop3: LeaderboardEntry[];
  standings: LeaderboardEntry[];
}

export interface PlayerFinishedPayload {
  rank: number;
  totalPlayers: number;
  totalScore: number;
  correctCount: number;
  totalQuestions: number;
  totalCorrectResponseMs: number;
  podiumTop3: LeaderboardEntry[];
}

export interface PlayerHydrationSnapshot {
  phase: RoomPhase;
  quizTitle: string;
  totalQuestions: number;
  playerCount: number;
  maxPlayers: number;
  hostConnected: boolean;
  totalScore: number;
  currentRank: number | null;
  activeQuestion?: PlayerQuestionPayload;
  hasAnsweredCurrent?: boolean;
  selectedOptionIndex?: number | null;
  lastRoundResult?: PlayerRoundResultPayload;
  finalResult?: PlayerFinishedPayload;
}

export interface HostHydrationSnapshot {
  roomCode: string;
  quizId: string;
  quizTitle: string;
  totalQuestions: number;
  phase: RoomPhase;
  players: LobbyPlayerView[];
  playerCount: number;
  maxPlayers: number;
  activeQuestion?: HostQuestionPayload;
  reveal?: HostRevealPayload;
  finished?: HostFinishedPayload;
}

export interface PlayerJoinAckData {
  playerId: string;
  sessionToken: string;
  displayName: string;
  hydration: PlayerHydrationSnapshot;
}

export interface AnswerAccepted {
  accepted: true;
  questionIndex: number;
  optionIndex: number;
}

export interface HostJoinPayload {
  roomCode: string;
  hostToken: string;
}

export interface HostKickPayload {
  roomCode: string;
  hostToken: string;
  playerId: string;
}

export interface PlayerJoinPayload {
  roomCode: string;
  displayName?: string;
  sessionToken?: string;
}

export interface AnswerSubmitPayload {
  roomCode: string;
  sessionToken: string;
  questionIndex: number;
  optionIndex: number;
}

export interface ClientToServerEvents {
  'host:join': (payload: HostJoinPayload, ack: (res: Ack<HostHydrationSnapshot>) => void) => void;
  'host:start': (payload: HostJoinPayload, ack: (res: Ack<{ started: true }>) => void) => void;
  'host:end_question': (payload: HostJoinPayload, ack: (res: Ack<{ closed: true }>) => void) => void;
  'host:next': (payload: HostJoinPayload, ack: (res: Ack<{ phase: 'QUESTION_ACTIVE' | 'FINISHED' }>) => void) => void;
  'host:kick': (payload: HostKickPayload, ack: (res: Ack<{ kicked: true }>) => void) => void;
  'host:close_room': (payload: HostJoinPayload, ack: (res: Ack<{ closed: true }>) => void) => void;
  'player:join': (payload: PlayerJoinPayload, ack: (res: Ack<PlayerJoinAckData>) => void) => void;
  'player:answer': (payload: AnswerSubmitPayload, ack: (res: Ack<AnswerAccepted>) => void) => void;
}

export interface ServerToClientEvents {
  'room:lobby_update': (payload: LobbyUpdatePayload) => void;
  'room:status': (payload: PlayerRoomStatusPayload) => void;
  'question:show': (payload: PlayerQuestionPayload) => void;
  'question:host_show': (payload: HostQuestionPayload) => void;
  'question:progress': (payload: QuestionProgressPayload) => void;
  'question:reveal': (payload: HostRevealPayload) => void;
  'player:round_result': (payload: PlayerRoundResultPayload) => void;
  'game:finished': (payload: HostFinishedPayload) => void;
  'player:game_finished': (payload: PlayerFinishedPayload) => void;
  'player:kicked': (payload: { reason: string }) => void;
  'room:closed': (payload: { reason: string }) => void;
  'session:replaced': (payload: { role: 'host' | 'player' }) => void;
}
