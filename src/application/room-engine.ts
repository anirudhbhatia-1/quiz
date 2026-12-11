import { randomBytes, randomUUID } from 'node:crypto';
import type { Clock, RoomBroadcaster } from './ports.js';
import { safeEqualToken } from './safe-equal.js';
import {
  ERROR_MESSAGES,
  FINISHED_TTL_MS,
  LATE_GRACE_MS,
  LEADERBOARD_TOP_N,
  LOBBY_IDLE_TTL_MS,
  MAX_ACTIVE_ROOMS,
  MAX_PLAYERS_PER_ROOM,
  PODIUM_SIZE,
  type EngineErrorCode,
} from '../domain/constants.js';
import { generateRoomCode } from '../domain/room-code.js';
import { calculateQuestionScore, sortLeaderboard } from '../domain/scoring.js';
import type {
  AnswerAccepted,
  FastestAnswer,
  HostFinishedPayload,
  HostHydrationSnapshot,
  HostQuestionPayload,
  HostRevealPayload,
  LeaderboardEntry,
  LobbyPlayerView,
  PlayerFinishedPayload,
  PlayerHydrationSnapshot,
  PlayerJoinAckData,
  PlayerQuestionPayload,
  PlayerRoundResultPayload,
  PublicRoomInfo,
  QuestionRecord,
  QuizAwards,
  QuizRecord,
  Result,
  RoomPhase,
} from '../domain/types.js';
import { displayNameSchema, normalizeName } from '../domain/validation.js';

interface PlayerRecord {
  playerId: string;
  sessionToken: string;
  displayName: string;
  normalizedName: string;
  socketId: string | null;
  connected: boolean;
  kicked: boolean;
  score: number;
  correctCount: number;
  totalCorrectResponseMs: number;
  lastRoundPoints: number;
  firstEligibleQuestionIndex: number;
  joinedAtEpochMs: number;
  /** Engagement stats, committed at each close (presentation only; never affect score). */
  currentStreak: number;
  bestStreak: number;
  fastestCorrectMs: number | null;
  rankAfterLastReveal: number | null;
  lastRankChange: number | null;
}

/** Per-question summary kept for the end-of-game awards. */
interface QuestionStat {
  questionIndex: number;
  eligibleCount: number;
  correctCount: number;
  fastest: { playerId: string; elapsedMs: number } | null;
}

interface AnswerSubmission {
  questionIndex: number;
  playerId: string;
  optionIndex: number;
  elapsedMs: number;
  isCorrect: boolean;
  pointsAwarded: number;
  receivedMonoMs: number;
}

interface FrozenReveal {
  questionIndex: number;
  optionCounts: number[];
  unansweredCount: number;
}

interface LiveRoom {
  roomCode: string;
  hostToken: string;
  hostSocketId: string | null;
  quizSnapshot: QuizRecord;
  phase: RoomPhase;
  currentQuestionIndex: number;
  questionOpenedMonoMs: number;
  questionTimeLimitMs: number;
  roundTimer: ReturnType<typeof setTimeout> | null;
  players: Map<string, PlayerRecord>;
  playerIdByToken: Map<string, string>;
  submissions: Map<string, AnswerSubmission>;
  lastReveal: FrozenReveal | null;
  questionStats: QuestionStat[];
  createdAtEpochMs: number;
  lastActivityEpochMs: number;
  finishedAtEpochMs: number | null;
}

interface SocketEntry {
  roomCode: string;
  role: 'host' | 'player';
  playerId?: string;
}

export interface RoomDiagnosticState {
  phase: RoomPhase;
  currentQuestionIndex: number;
  hasRoundTimer: boolean;
  hostSocketId: string | null;
  players: Array<{
    playerId: string;
    normalizedName: string;
    socketId: string | null;
    connected: boolean;
    kicked: boolean;
    score: number;
  }>;
  submissionKeys: string[];
  submissions: Array<{
    questionIndex: number;
    playerId: string;
    pointsAwarded: number;
  }>;
  socketEntriesForRoom: Array<{
    socketId: string;
    role: 'host' | 'player';
    playerId?: string;
  }>;
}

function fail<T>(code: EngineErrorCode, message?: string): Result<T> {
  return {
    ok: false,
    error: {
      code,
      message: message ?? ERROR_MESSAGES[code],
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return value;
}

function submissionKey(questionIndex: number, playerId: string): string {
  return `${questionIndex}:${playerId}`;
}

export type QuestionCloseReason = 'timer' | 'all_answered' | 'host';

export interface QuestionClosedInfo {
  roomCode: string;
  questionIndex: number;
  reason: QuestionCloseReason;
  answeredCount: number;
}

export class RoomEngine {
  private readonly rooms = new Map<string, LiveRoom>();
  private readonly socketIndex = new Map<string, SocketEntry>();
  private readonly maxActiveRooms: number;

  constructor(
    private readonly broadcaster: RoomBroadcaster,
    private readonly clock: Clock,
    options?: {
      maxActiveRooms?: number;
      /** Observability hook, called once per closed question (architecture §10.4). */
      onQuestionClosed?: (info: QuestionClosedInfo) => void;
      /**
       * End the round (and reveal the answer) as soon as every connected player has answered.
       * When false, the round runs until its timer ends or the host ends it, so nobody sees
       * the right answer before time is up.
       */
      closeWhenAllAnswered?: boolean;
    },
  ) {
    this.maxActiveRooms = options?.maxActiveRooms ?? MAX_ACTIVE_ROOMS;
    this.onQuestionClosed = options?.onQuestionClosed;
    this.closeWhenAllAnswered = options?.closeWhenAllAnswered ?? true;
  }

  private readonly closeWhenAllAnswered: boolean;

  private readonly onQuestionClosed: ((info: QuestionClosedInfo) => void) | undefined;

  createRoom(quiz: QuizRecord): Result<{ roomCode: string; hostToken: string }> {
    if (this.rooms.size >= this.maxActiveRooms) {
      return fail('ROOM_LIMIT_REACHED');
    }
    const roomCode = generateRoomCode(new Set(this.rooms.keys()));
    const hostToken = randomBytes(24).toString('hex');
    const quizSnapshot = deepFreeze(structuredClone(quiz));
    const now = this.clock.nowEpoch();

    const room: LiveRoom = {
      roomCode,
      hostToken,
      hostSocketId: null,
      quizSnapshot,
      phase: 'LOBBY',
      currentQuestionIndex: -1,
      questionOpenedMonoMs: 0,
      questionTimeLimitMs: 0,
      roundTimer: null,
      players: new Map(),
      playerIdByToken: new Map(),
      submissions: new Map(),
      lastReveal: null,
      questionStats: [],
      createdAtEpochMs: now,
      lastActivityEpochMs: now,
      finishedAtEpochMs: null,
    };

    this.rooms.set(roomCode, room);
    return { ok: true, value: { roomCode, hostToken } };
  }

  getPublicRoomInfo(code: string): PublicRoomInfo {
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room) {
      return { exists: false, maxPlayers: MAX_PLAYERS_PER_ROOM };
    }
    return {
      exists: true,
      phase: room.phase,
      quizTitle: room.quizSnapshot.title,
      playerCount: this.nonKickedPlayers(room).length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
    };
  }

  joinHost(params: { roomCode: string; hostToken: string; socketId: string }): Result<HostHydrationSnapshot> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const authRes = this.authHost(room, params.hostToken);
    if (!authRes.ok) return authRes;

    this.releaseSocketIfBoundElsewhere(params.socketId, room.roomCode, 'host');

    const previousSocketId = room.hostSocketId;
    if (previousSocketId && previousSocketId !== params.socketId) {
      this.socketIndex.delete(previousSocketId);
      this.broadcaster.toSessionReplaced(room.roomCode, previousSocketId, 'host');
    }

    room.hostSocketId = params.socketId;
    this.socketIndex.set(params.socketId, { roomCode: room.roomCode, role: 'host' });
    room.lastActivityEpochMs = this.clock.nowEpoch();
    this.emitRoster(room);

    return { ok: true, value: this.buildHostHydration(room) };
  }

  joinPlayer(params: {
    roomCode: string;
    displayName?: string;
    sessionToken?: string;
    socketId: string;
  }): Result<PlayerJoinAckData> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    if (params.sessionToken !== undefined) {
      const playerId = room.playerIdByToken.get(params.sessionToken);
      if (!playerId) {
        return fail('INVALID_SESSION');
      }
      const player = room.players.get(playerId);
      if (!player || player.kicked) {
        return fail('PLAYER_KICKED');
      }

      this.releaseSocketIfBoundElsewhere(params.socketId, room.roomCode, 'player', player.playerId);

      const previousSocketId = player.socketId;
      if (previousSocketId && previousSocketId !== params.socketId) {
        this.socketIndex.delete(previousSocketId);
        this.broadcaster.toSessionReplaced(room.roomCode, previousSocketId, 'player');
      }

      player.socketId = params.socketId;
      player.connected = true;
      this.socketIndex.set(params.socketId, {
        roomCode: room.roomCode,
        role: 'player',
        playerId: player.playerId,
      });
      room.lastActivityEpochMs = this.clock.nowEpoch();

      this.emitRoster(room);
      if (room.phase === 'QUESTION_ACTIVE') {
        this.emitProgress(room);
        this.maybeAutoClose(room);
      }

      return {
        ok: true,
        value: {
          playerId: player.playerId,
          sessionToken: player.sessionToken,
          displayName: player.displayName,
          hydration: this.buildPlayerHydration(room, player),
        },
      };
    }

    // Fresh join path
    if (room.phase === 'FINISHED') {
      return fail('GAME_ALREADY_FINISHED');
    }

    const parsedName = displayNameSchema.safeParse(params.displayName ?? '');
    if (!parsedName.success) {
      return fail('VALIDATION_ERROR', parsedName.error.issues[0]?.message);
    }
    const cleanName = parsedName.data;

    const nonKicked = this.nonKickedPlayers(room);
    if (nonKicked.length >= MAX_PLAYERS_PER_ROOM) {
      return fail('ROOM_FULL');
    }

    const normalizedName = normalizeName(cleanName);
    if (nonKicked.some((existing) => existing.normalizedName === normalizedName)) {
      return fail('DUPLICATE_NAME');
    }

    this.releaseSocketIfBoundElsewhere(params.socketId, room.roomCode, 'player');

    const playerId = randomUUID();
    const sessionToken = randomBytes(24).toString('hex');
    const firstEligibleQuestionIndex =
      room.phase === 'LOBBY'
        ? 0
        : room.phase === 'QUESTION_ACTIVE'
          ? room.currentQuestionIndex
          : room.currentQuestionIndex + 1;

    const player: PlayerRecord = {
      playerId,
      sessionToken,
      displayName: cleanName,
      normalizedName,
      socketId: params.socketId,
      connected: true,
      kicked: false,
      score: 0,
      correctCount: 0,
      totalCorrectResponseMs: 0,
      lastRoundPoints: 0,
      firstEligibleQuestionIndex,
      joinedAtEpochMs: this.clock.nowEpoch(),
      currentStreak: 0,
      bestStreak: 0,
      fastestCorrectMs: null,
      rankAfterLastReveal: null,
      lastRankChange: null,
    };

    room.players.set(playerId, player);
    room.playerIdByToken.set(sessionToken, playerId);
    this.socketIndex.set(params.socketId, {
      roomCode: room.roomCode,
      role: 'player',
      playerId,
    });
    room.lastActivityEpochMs = this.clock.nowEpoch();

    this.emitRoster(room);
    if (room.phase === 'QUESTION_ACTIVE') {
      this.emitProgress(room);
    }

    return {
      ok: true,
      value: {
        playerId,
        sessionToken,
        displayName: player.displayName,
        hydration: this.buildPlayerHydration(room, player),
      },
    };
  }

  kickPlayer(params: { roomCode: string; hostToken: string; playerId: string }): Result<{ kicked: true }> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const authRes = this.authHost(room, params.hostToken);
    if (!authRes.ok) return authRes;

    if (room.phase === 'FINISHED') {
      return fail('INVALID_PHASE');
    }

    const player = room.players.get(params.playerId);
    if (!player) {
      return fail('PLAYER_NOT_FOUND');
    }
    if (player.kicked) {
      // Idempotent repeat: no state change, but a host click still proves the host is active.
      room.lastActivityEpochMs = this.clock.nowEpoch();
      return { ok: true, value: { kicked: true } };
    }

    if (player.socketId) {
      const targetSocketId = player.socketId;
      this.socketIndex.delete(targetSocketId);
      this.broadcaster.toPlayerKicked(room.roomCode, targetSocketId, {
        reason: ERROR_MESSAGES.PLAYER_KICKED,
      });
    }

    player.kicked = true;
    player.connected = false;
    player.socketId = null;
    room.lastActivityEpochMs = this.clock.nowEpoch();

    this.emitRoster(room);

    if (room.phase === 'QUESTION_ACTIVE') {
      this.emitProgress(room);
      this.maybeAutoClose(room);
    } else if (room.phase === 'QUESTION_REVEAL') {
      const reveal = this.buildHostReveal(room);
      if (reveal) {
        this.broadcaster.toHostReveal(room.roomCode, reveal);
      }
    }

    return { ok: true, value: { kicked: true } };
  }

  closeRoom(params: { roomCode: string; hostToken: string }): Result<{ closed: true }> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const authRes = this.authHost(room, params.hostToken);
    if (!authRes.ok) return authRes;

    this.destroyRoom(room, 'Session closed by host.');
    return { ok: true, value: { closed: true } };
  }

  handleDisconnect(socketId: string): void {
    const entry = this.socketIndex.get(socketId);
    if (!entry) return;
    this.socketIndex.delete(socketId);

    const room = this.rooms.get(entry.roomCode);
    if (!room) return;

    if (entry.role === 'host') {
      if (room.hostSocketId === socketId) {
        room.hostSocketId = null;
        room.lastActivityEpochMs = this.clock.nowEpoch();
        this.emitRoster(room);
      }
      return;
    }

    if (entry.playerId) {
      const player = room.players.get(entry.playerId);
      if (player && player.socketId === socketId) {
        player.socketId = null;
        player.connected = false;
        room.lastActivityEpochMs = this.clock.nowEpoch();
        this.emitRoster(room);
        if (room.phase === 'QUESTION_ACTIVE') {
          this.emitProgress(room);
          this.maybeAutoClose(room);
        }
      }
    }
  }

  cleanupExpiredRooms(): number {
    const now = this.clock.nowEpoch();
    const expired: LiveRoom[] = [];
    for (const room of this.rooms.values()) {
      const isExpired =
        room.phase === 'FINISHED'
          ? room.finishedAtEpochMs !== null && now - room.finishedAtEpochMs >= FINISHED_TTL_MS
          : now - room.lastActivityEpochMs >= LOBBY_IDLE_TTL_MS;
      if (isExpired) {
        expired.push(room);
      }
    }
    for (const room of expired) {
      this.destroyRoom(room, 'This room expired.');
    }
    return expired.length;
  }

  disposeAll(): void {
    for (const room of this.rooms.values()) {
      if (room.roundTimer) {
        this.clock.clearTimeout(room.roundTimer);
        room.roundTimer = null;
      }
    }
    this.rooms.clear();
    this.socketIndex.clear();
  }

  _inspectRoomForTests(roomCode: string): RoomDiagnosticState | null {
    const room = this.rooms.get(roomCode.trim().toUpperCase());
    if (!room) return null;
    const socketEntriesForRoom: RoomDiagnosticState['socketEntriesForRoom'] = [];
    for (const [socketId, entry] of this.socketIndex.entries()) {
      if (entry.roomCode === room.roomCode) {
        socketEntriesForRoom.push({
          socketId,
          role: entry.role,
          playerId: entry.playerId,
        });
      }
    }
    return {
      phase: room.phase,
      currentQuestionIndex: room.currentQuestionIndex,
      hasRoundTimer: room.roundTimer !== null,
      hostSocketId: room.hostSocketId,
      players: Array.from(room.players.values()).map((p) => ({
        playerId: p.playerId,
        normalizedName: p.normalizedName,
        socketId: p.socketId,
        connected: p.connected,
        kicked: p.kicked,
        score: p.score,
      })),
      submissionKeys: Array.from(room.submissions.keys()),
      submissions: Array.from(room.submissions.values()).map((s) => ({
        questionIndex: s.questionIndex,
        playerId: s.playerId,
        pointsAwarded: s.pointsAwarded,
      })),
      socketEntriesForRoom,
    };
  }

  startGame(params: { roomCode: string; hostToken: string }): Result<{ started: true }> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const authRes = this.authHost(room, params.hostToken);
    if (!authRes.ok) return authRes;

    if (room.phase !== 'LOBBY') {
      return fail('INVALID_PHASE');
    }
    if (this.nonKickedPlayers(room).length < 1) {
      return fail('NO_PLAYERS');
    }

    room.lastActivityEpochMs = this.clock.nowEpoch();
    this.openQuestion(room, 0);
    return { ok: true, value: { started: true } };
  }

  submitAnswer(params: {
    roomCode: string;
    sessionToken: string;
    questionIndex: number;
    optionIndex: number;
  }): Result<AnswerAccepted> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const playerId = room.playerIdByToken.get(params.sessionToken);
    if (!playerId) {
      return fail('INVALID_SESSION');
    }
    const player = room.players.get(playerId);
    if (!player || player.kicked) {
      return fail('PLAYER_KICKED');
    }

    if (room.phase === 'LOBBY' || room.phase === 'FINISHED') {
      return fail('INVALID_PHASE');
    }
    if (params.questionIndex !== room.currentQuestionIndex) {
      return fail('STALE_QUESTION');
    }
    if (room.phase === 'QUESTION_REVEAL') {
      return fail('ANSWER_WINDOW_CLOSED');
    }

    const q = this.currentQuestion(room);
    // Integer check too: the gateway's Zod schema already enforces it, but the engine is the
    // last line of defence (NaN or 1.5 would be stored yet vanish from the reveal histogram).
    if (
      !q ||
      !Number.isInteger(params.optionIndex) ||
      params.optionIndex < 0 ||
      params.optionIndex >= q.options.length
    ) {
      return fail('VALIDATION_ERROR', 'Invalid option index for this question.');
    }

    const key = submissionKey(params.questionIndex, player.playerId);
    if (room.submissions.has(key)) {
      return fail('ALREADY_ANSWERED');
    }

    const rawElapsed = this.clock.nowMono() - room.questionOpenedMonoMs;
    if (rawElapsed > room.questionTimeLimitMs + LATE_GRACE_MS) {
      return fail('ANSWER_WINDOW_CLOSED');
    }

    const elapsedMs = Math.min(Math.max(Math.round(rawElapsed), 0), room.questionTimeLimitMs);
    const isCorrect = params.optionIndex === q.correctIndex;
    const pointsAwarded = calculateQuestionScore({
      isCorrect,
      elapsedMs,
      timeLimitMs: room.questionTimeLimitMs,
    });

    room.submissions.set(key, {
      questionIndex: params.questionIndex,
      playerId: player.playerId,
      optionIndex: params.optionIndex,
      elapsedMs,
      isCorrect,
      pointsAwarded,
      receivedMonoMs: this.clock.nowMono(),
    });
    room.lastActivityEpochMs = this.clock.nowEpoch();

    this.emitProgress(room);
    this.maybeAutoClose(room);

    return {
      ok: true,
      value: {
        accepted: true,
        questionIndex: params.questionIndex,
        optionIndex: params.optionIndex,
      },
    };
  }

  endQuestion(params: { roomCode: string; hostToken: string }): Result<{ closed: true }> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const authRes = this.authHost(room, params.hostToken);
    if (!authRes.ok) return authRes;

    if (room.phase !== 'QUESTION_ACTIVE') {
      return fail('INVALID_PHASE');
    }

    room.lastActivityEpochMs = this.clock.nowEpoch();
    this.closeActiveQuestion(room, 'host');
    return { ok: true, value: { closed: true } };
  }

  nextQuestion(params: {
    roomCode: string;
    hostToken: string;
  }): Result<{ phase: 'QUESTION_ACTIVE' | 'FINISHED' }> {
    const roomRes = this.getRoom(params.roomCode);
    if (!roomRes.ok) return roomRes;
    const room = roomRes.value;

    const authRes = this.authHost(room, params.hostToken);
    if (!authRes.ok) return authRes;

    if (room.phase !== 'QUESTION_REVEAL') {
      return fail('INVALID_PHASE');
    }

    room.lastActivityEpochMs = this.clock.nowEpoch();

    if (room.currentQuestionIndex < room.quizSnapshot.questions.length - 1) {
      this.openQuestion(room, room.currentQuestionIndex + 1);
      return { ok: true, value: { phase: 'QUESTION_ACTIVE' } };
    }

    room.phase = 'FINISHED';
    room.finishedAtEpochMs = this.clock.nowEpoch();

    const ranked = this.standings(room);
    this.broadcaster.toHostFinished(room.roomCode, this.buildHostFinished(room, ranked));
    for (const player of this.nonKickedPlayers(room)) {
      if (player.connected && player.socketId) {
        this.broadcaster.toPlayerFinished(player.socketId, this.buildFinalResult(room, player, ranked));
      }
    }
    this.emitRoster(room);

    return { ok: true, value: { phase: 'FINISHED' } };
  }

  private releaseSocketIfBoundElsewhere(
    socketId: string,
    targetRoomCode: string,
    targetRole: 'host' | 'player',
    targetPlayerId?: string,
  ): void {
    const existing = this.socketIndex.get(socketId);
    if (!existing) return;
    if (
      existing.roomCode === targetRoomCode &&
      existing.role === targetRole &&
      existing.playerId === targetPlayerId
    ) {
      return;
    }
    this.handleDisconnect(socketId);
  }

  private getRoom(code: string): Result<LiveRoom> {
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room) {
      return fail('ROOM_NOT_FOUND');
    }
    return { ok: true, value: room };
  }

  private authHost(room: LiveRoom, hostToken: string): Result<true> {
    if (!safeEqualToken(room.hostToken, hostToken)) {
      return fail('UNAUTHORIZED_HOST');
    }
    return { ok: true, value: true };
  }

  private nonKickedPlayers(room: LiveRoom): PlayerRecord[] {
    const list: PlayerRecord[] = [];
    for (const player of room.players.values()) {
      if (!player.kicked) list.push(player);
    }
    return list;
  }

  private connectedNonKickedPlayers(room: LiveRoom): PlayerRecord[] {
    return this.nonKickedPlayers(room).filter((player) => player.connected);
  }

  private answeredCountFor(room: LiveRoom, questionIndex: number): number {
    let count = 0;
    for (const player of this.nonKickedPlayers(room)) {
      if (room.submissions.has(submissionKey(questionIndex, player.playerId))) {
        count += 1;
      }
    }
    return count;
  }

  private currentQuestion(room: LiveRoom): QuestionRecord | undefined {
    return room.quizSnapshot.questions[room.currentQuestionIndex];
  }

  private remainingMs(room: LiveRoom): number {
    return Math.max(
      0,
      room.questionTimeLimitMs - Math.round(this.clock.nowMono() - room.questionOpenedMonoMs),
    );
  }

  private standings(room: LiveRoom): LeaderboardEntry[] {
    const entries = this.nonKickedPlayers(room).map((player) => ({
      playerId: player.playerId,
      displayName: player.displayName,
      score: player.score,
      correctCount: player.correctCount,
      totalCorrectResponseMs: player.totalCorrectResponseMs,
      lastRoundPoints: player.lastRoundPoints,
      rank: 0,
      connected: player.connected,
      streak: player.currentStreak,
      rankChange: player.lastRankChange,
    }));
    return sortLeaderboard(entries);
  }

  private rankOf(room: LiveRoom, ranked: readonly LeaderboardEntry[], playerId: string): number | null {
    if (room.currentQuestionIndex === -1 && room.phase === 'LOBBY') {
      return null;
    }
    if (room.currentQuestionIndex === 0 && room.phase === 'QUESTION_ACTIVE') {
      return null;
    }
    const idx = ranked.findIndex((entry) => entry.playerId === playerId);
    return idx >= 0 ? idx + 1 : null;
  }

  private emitRoster(room: LiveRoom): void {
    const nonKicked = this.nonKickedPlayers(room);
    const roster: LobbyPlayerView[] = nonKicked.map((player) => ({
      playerId: player.playerId,
      displayName: player.displayName,
      connected: player.connected,
    }));
    const connectedCount = nonKicked.filter((player) => player.connected).length;

    this.broadcaster.toHostLobby(room.roomCode, {
      phase: room.phase,
      quizTitle: room.quizSnapshot.title,
      players: roster,
      playerCount: nonKicked.length,
      connectedCount,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
    });

    this.broadcaster.toPlayersStatus(room.roomCode, {
      phase: room.phase,
      quizTitle: room.quizSnapshot.title,
      playerCount: nonKicked.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      hostConnected: room.hostSocketId !== null,
    });
  }

  private emitProgress(room: LiveRoom): void {
    if (room.phase !== 'QUESTION_ACTIVE') return;
    const registeredPlayerCount = this.nonKickedPlayers(room).length;
    const connectedPlayerCount = this.connectedNonKickedPlayers(room).length;
    const answeredCount = this.answeredCountFor(room, room.currentQuestionIndex);
    this.broadcaster.toHostProgress(room.roomCode, {
      questionIndex: room.currentQuestionIndex,
      answeredCount,
      connectedPlayerCount,
      registeredPlayerCount,
    });
  }

  private openQuestion(room: LiveRoom, index: number): void {
    const q = room.quizSnapshot.questions[index];
    if (!q) {
      throw new Error(`Invalid question index ${index}`);
    }
    room.phase = 'QUESTION_ACTIVE';
    room.currentQuestionIndex = index;
    room.lastReveal = null;
    room.questionTimeLimitMs = q.timeLimitSec * 1000;
    room.questionOpenedMonoMs = this.clock.nowMono();
    room.roundTimer = this.clock.setTimeout(
      () => this.closeActiveQuestion(room, 'timer'),
      room.questionTimeLimitMs + LATE_GRACE_MS,
    );

    const playerPayload = this.buildPlayerQuestion(room);
    const hostPayload = this.buildHostQuestion(room);
    if (playerPayload) {
      this.broadcaster.toPlayersQuestion(room.roomCode, playerPayload);
    }
    if (hostPayload) {
      this.broadcaster.toHostQuestion(room.roomCode, hostPayload);
    }
  }

  private maybeAutoClose(room: LiveRoom): void {
    if (!this.closeWhenAllAnswered) return;
    if (room.phase !== 'QUESTION_ACTIVE') return;
    const connected = this.connectedNonKickedPlayers(room);
    if (
      connected.length >= 1 &&
      connected.every((player) =>
        room.submissions.has(submissionKey(room.currentQuestionIndex, player.playerId)),
      )
    ) {
      this.closeActiveQuestion(room, 'all_answered');
    }
  }

  private closeActiveQuestion(room: LiveRoom, reason: QuestionCloseReason): void {
    if (room.phase !== 'QUESTION_ACTIVE') return;

    if (room.roundTimer) {
      this.clock.clearTimeout(room.roundTimer);
      room.roundTimer = null;
    }
    room.phase = 'QUESTION_REVEAL';

    const q = this.currentQuestion(room)!;
    const optionCounts = Array.from({ length: q.options.length }, () => 0);
    const nonKicked = this.nonKickedPlayers(room);
    let answeredCount = 0;
    const stat: QuestionStat = {
      questionIndex: room.currentQuestionIndex,
      eligibleCount: 0,
      correctCount: 0,
      fastest: null,
    };

    for (const player of nonKicked) {
      const sub = room.submissions.get(submissionKey(room.currentQuestionIndex, player.playerId));
      const points = sub?.pointsAwarded ?? 0;
      player.score += points;
      player.lastRoundPoints = points;
      const eligible = room.currentQuestionIndex >= player.firstEligibleQuestionIndex;
      if (eligible) stat.eligibleCount += 1;
      if (sub) {
        answeredCount += 1;
        optionCounts[sub.optionIndex] = (optionCounts[sub.optionIndex] ?? 0) + 1;
        if (sub.isCorrect) {
          player.correctCount += 1;
          player.totalCorrectResponseMs += sub.elapsedMs;
          stat.correctCount += 1;
          if (!stat.fastest || sub.elapsedMs < stat.fastest.elapsedMs) {
            stat.fastest = { playerId: player.playerId, elapsedMs: sub.elapsedMs };
          }
          if (player.fastestCorrectMs === null || sub.elapsedMs < player.fastestCorrectMs) {
            player.fastestCorrectMs = sub.elapsedMs;
          }
        }
      }
      // A late joiner's missed questions don't break or extend a streak.
      if (sub?.isCorrect) {
        player.currentStreak += 1;
        player.bestStreak = Math.max(player.bestStreak, player.currentStreak);
      } else if (eligible) {
        player.currentStreak = 0;
      }
    }
    room.questionStats.push(stat);

    // Rank movement since the previous reveal (presentation only).
    sortLeaderboard(
      nonKicked.map((player) => ({
        playerId: player.playerId,
        displayName: player.displayName,
        score: player.score,
        correctCount: player.correctCount,
        totalCorrectResponseMs: player.totalCorrectResponseMs,
      })),
    ).forEach((entry) => {
      const player = room.players.get(entry.playerId)!;
      player.lastRankChange =
        player.rankAfterLastReveal === null ? null : player.rankAfterLastReveal - entry.rank;
      player.rankAfterLastReveal = entry.rank;
    });

    room.lastReveal = {
      questionIndex: room.currentQuestionIndex,
      optionCounts,
      unansweredCount: nonKicked.length - answeredCount,
    };

    const ranked = this.standings(room);
    const hostReveal = this.buildHostReveal(room);
    if (hostReveal) {
      this.broadcaster.toHostReveal(room.roomCode, hostReveal);
    }

    for (const player of nonKicked) {
      if (player.connected && player.socketId) {
        this.broadcaster.toPlayerRoundResult(
          player.socketId,
          this.buildRoundResult(room, player, ranked),
        );
      }
    }

    this.onQuestionClosed?.({
      roomCode: room.roomCode,
      questionIndex: room.currentQuestionIndex,
      reason,
      answeredCount,
    });
  }

  private destroyRoom(room: LiveRoom, reason: string): void {
    if (room.roundTimer) {
      this.clock.clearTimeout(room.roundTimer);
      room.roundTimer = null;
    }
    this.broadcaster.toRoomClosed(room.roomCode, { reason });
    for (const [socketId, entry] of this.socketIndex.entries()) {
      if (entry.roomCode === room.roomCode) {
        this.socketIndex.delete(socketId);
      }
    }
    this.rooms.delete(room.roomCode);
  }

  private buildPlayerQuestion(room: LiveRoom): PlayerQuestionPayload | undefined {
    const q = this.currentQuestion(room);
    if (!q) return undefined;
    return {
      questionIndex: room.currentQuestionIndex,
      totalQuestions: room.quizSnapshot.questions.length,
      prompt: q.prompt,
      options: [...q.options],
      timeLimitMs: room.questionTimeLimitMs,
      remainingMs: this.remainingMs(room),
    };
  }

  private buildHostQuestion(room: LiveRoom): HostQuestionPayload | undefined {
    const base = this.buildPlayerQuestion(room);
    if (!base) return undefined;
    return {
      ...base,
      answeredCount: this.answeredCountFor(room, room.currentQuestionIndex),
      connectedPlayerCount: this.connectedNonKickedPlayers(room).length,
      registeredPlayerCount: this.nonKickedPlayers(room).length,
    };
  }

  private buildHostReveal(room: LiveRoom): HostRevealPayload | undefined {
    const q = this.currentQuestion(room);
    if (!q || !room.lastReveal) return undefined;
    const ranked = this.standings(room);
    return {
      questionIndex: room.currentQuestionIndex,
      totalQuestions: room.quizSnapshot.questions.length,
      prompt: q.prompt,
      options: [...q.options],
      correctIndex: q.correctIndex,
      optionCounts: [...room.lastReveal.optionCounts],
      unansweredCount: room.lastReveal.unansweredCount,
      leaderboardTop10: ranked.slice(0, LEADERBOARD_TOP_N),
      correctCount: room.lastReveal.optionCounts[q.correctIndex] ?? 0,
      fastestCorrect: this.fastestForQuestion(room, room.currentQuestionIndex),
    };
  }

  private buildRoundResult(
    room: LiveRoom,
    player: PlayerRecord,
    ranked: readonly LeaderboardEntry[],
  ): PlayerRoundResultPayload {
    const q = this.currentQuestion(room)!;
    const sub = room.submissions.get(submissionKey(room.currentQuestionIndex, player.playerId));
    const rankEntry = ranked.findIndex((e) => e.playerId === player.playerId);
    return {
      questionIndex: room.currentQuestionIndex,
      totalQuestions: room.quizSnapshot.questions.length,
      prompt: q.prompt,
      options: [...q.options],
      correctIndex: q.correctIndex,
      selectedOptionIndex: sub?.optionIndex ?? null,
      isCorrect: sub?.isCorrect ?? false,
      pointsAwarded: sub?.pointsAwarded ?? 0,
      elapsedMs: sub?.elapsedMs ?? null,
      totalScore: player.score,
      rank: rankEntry >= 0 ? rankEntry + 1 : ranked.length,
      totalPlayers: ranked.length,
      missedDueToLateJoin: room.currentQuestionIndex < player.firstEligibleQuestionIndex,
      streak: player.currentStreak,
      rankChange: player.lastRankChange,
    };
  }

  private buildHostFinished(room: LiveRoom, ranked: readonly LeaderboardEntry[]): HostFinishedPayload {
    return {
      quizId: room.quizSnapshot.id,
      quizTitle: room.quizSnapshot.title,
      podiumTop3: ranked.slice(0, PODIUM_SIZE),
      standings: [...ranked],
      awards: this.buildAwards(room),
    };
  }

  private buildFinalResult(
    room: LiveRoom,
    player: PlayerRecord,
    ranked: readonly LeaderboardEntry[],
  ): PlayerFinishedPayload {
    const idx = ranked.findIndex((entry) => entry.playerId === player.playerId);
    return {
      rank: idx >= 0 ? idx + 1 : ranked.length,
      totalPlayers: ranked.length,
      totalScore: player.score,
      correctCount: player.correctCount,
      totalQuestions: room.quizSnapshot.questions.length,
      totalCorrectResponseMs: player.totalCorrectResponseMs,
      podiumTop3: ranked.slice(0, PODIUM_SIZE),
      bestStreak: player.bestStreak,
      fastestCorrectMs: player.fastestCorrectMs,
    };
  }

  /** Fastest correct answer of a question among players who are still in the room. */
  private fastestForQuestion(room: LiveRoom, questionIndex: number): FastestAnswer | null {
    let best: FastestAnswer | null = null;
    for (const sub of room.submissions.values()) {
      if (sub.questionIndex !== questionIndex || !sub.isCorrect) continue;
      const player = room.players.get(sub.playerId);
      if (!player || player.kicked) continue;
      if (!best || sub.elapsedMs < best.elapsedMs) {
        best = { displayName: player.displayName, elapsedMs: sub.elapsedMs };
      }
    }
    return best;
  }

  private buildAwards(room: LiveRoom): QuizAwards {
    let fastestAnswer: QuizAwards['fastestAnswer'] = null;
    for (const stat of room.questionStats) {
      const fastest = this.fastestForQuestion(room, stat.questionIndex);
      if (fastest && (!fastestAnswer || fastest.elapsedMs < fastestAnswer.elapsedMs)) {
        fastestAnswer = { ...fastest, questionIndex: stat.questionIndex };
      }
    }

    let longestStreak: QuizAwards['longestStreak'] = null;
    for (const player of this.nonKickedPlayers(room)) {
      // A streak of 1 isn't worth an award; ties go to the earlier joiner (stable map order).
      if (player.bestStreak >= 2 && (!longestStreak || player.bestStreak > longestStreak.streak)) {
        longestStreak = { displayName: player.displayName, streak: player.bestStreak };
      }
    }

    let toughestQuestion: QuizAwards['toughestQuestion'] = null;
    for (const stat of room.questionStats) {
      if (stat.eligibleCount === 0) continue;
      const correctPct = Math.round((stat.correctCount / stat.eligibleCount) * 100);
      if (!toughestQuestion || correctPct < toughestQuestion.correctPct) {
        const q = room.quizSnapshot.questions[stat.questionIndex];
        toughestQuestion = { questionIndex: stat.questionIndex, prompt: q?.prompt ?? '', correctPct };
      }
    }

    return { fastestAnswer, longestStreak, toughestQuestion };
  }

  private buildPlayerHydration(room: LiveRoom, player: PlayerRecord): PlayerHydrationSnapshot {
    const ranked = this.standings(room);
    const base: PlayerHydrationSnapshot = {
      phase: room.phase,
      quizTitle: room.quizSnapshot.title,
      totalQuestions: room.quizSnapshot.questions.length,
      playerCount: ranked.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      hostConnected: room.hostSocketId !== null,
      totalScore: player.score,
      currentRank: this.rankOf(room, ranked, player.playerId),
    };

    if (room.phase === 'QUESTION_ACTIVE') {
      const sub = room.submissions.get(submissionKey(room.currentQuestionIndex, player.playerId));
      return {
        ...base,
        activeQuestion: this.buildPlayerQuestion(room),
        hasAnsweredCurrent: sub !== undefined,
        selectedOptionIndex: sub?.optionIndex ?? null,
      };
    }

    if (room.phase === 'QUESTION_REVEAL') {
      return {
        ...base,
        lastRoundResult: this.buildRoundResult(room, player, ranked),
      };
    }

    if (room.phase === 'FINISHED') {
      return {
        ...base,
        finalResult: this.buildFinalResult(room, player, ranked),
      };
    }

    return base;
  }

  private buildHostHydration(room: LiveRoom): HostHydrationSnapshot {
    const nonKicked = this.nonKickedPlayers(room);
    const base: HostHydrationSnapshot = {
      roomCode: room.roomCode,
      quizId: room.quizSnapshot.id,
      quizTitle: room.quizSnapshot.title,
      totalQuestions: room.quizSnapshot.questions.length,
      phase: room.phase,
      players: nonKicked.map((p) => ({
        playerId: p.playerId,
        displayName: p.displayName,
        connected: p.connected,
      })),
      playerCount: nonKicked.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
    };

    if (room.phase === 'QUESTION_ACTIVE') {
      return {
        ...base,
        activeQuestion: this.buildHostQuestion(room),
      };
    }

    if (room.phase === 'QUESTION_REVEAL') {
      return {
        ...base,
        reveal: this.buildHostReveal(room),
      };
    }

    if (room.phase === 'FINISHED') {
      const ranked = this.standings(room);
      return {
        ...base,
        finished: this.buildHostFinished(room, ranked),
      };
    }

    return base;
  }
}
