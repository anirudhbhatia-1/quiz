/**
 * Model-based fuzz test for RoomEngine.
 *
 * Every seed builds a fresh engine (fake clock + recording broadcaster) and a small
 * reference model written from docs/architecture.md §4 (state machine, §4.5 invariants,
 * §4.6 algorithms, §4.7 broadcast matrix) and §7.3/§7.4 (payloads, hydration). A seeded
 * PRNG then drives random operations, valid and invalid, against both. After every step:
 *
 *   - the engine's Result must match the model's prediction (ok, or the exact error code),
 *     failed Results must use a known EngineErrorCode with a non-empty message;
 *   - the exact ordered list of broadcaster calls (method, target, key payload fields)
 *     must match what the model expected, so a failed command must emit nothing;
 *   - onQuestionClosed observations must match (reason, answeredCount);
 *   - the engine's diagnostic state must equal the model (phase, index, timer, players,
 *     scores, submissions, socket index), destroyed rooms must be gone;
 *   - the fake clock must hold exactly one pending timer per QUESTION_ACTIVE room;
 *   - phases only move LOBBY -> QUESTION_ACTIVE -> QUESTION_REVEAL -> (QUESTION_ACTIVE | FINISHED);
 *     committed scores never decrease; the 50-player cap holds;
 *   - every emitted leaderboard has ranks 1..n without gaps, in sortLeaderboard order;
 *   - no player-channel / open-question payload or ACTIVE hydration leaks correctIndex,
 *     isCorrect or pointsAwarded; room:status never carries playerIds;
 *   - kicked players' sockets never receive round results or final results;
 *   - tests/application/helpers.ts assertInvariants holds for every live room.
 *
 * Reproduce a failure: FUZZ_SEED=<seed> npx vitest run tests/application/room-engine-fuzz.test.ts
 * Scale up:           FUZZ_SEEDS=2000 FUZZ_STEPS=300 npx vitest run tests/application/room-engine-fuzz.test.ts
 */
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { RoomBroadcaster } from '../../src/application/ports.js';
import { RoomEngine, type QuestionClosedInfo, type QuestionCloseReason } from '../../src/application/room-engine.js';
import {
  ERROR_MESSAGES,
  FINISHED_TTL_MS,
  LATE_GRACE_MS,
  LEADERBOARD_TOP_N,
  LOBBY_IDLE_TTL_MS,
  MAX_PLAYERS_PER_ROOM,
  PODIUM_SIZE,
  ROOM_CODE_ALPHABET,
  type EngineErrorCode,
} from '../../src/domain/constants.js';
import { sortLeaderboard } from '../../src/domain/scoring.js';
import type { QuizRecord, Result, RoomPhase } from '../../src/domain/types.js';
import {
  assertInvariants,
  createFakeBroadcaster,
  createFakeClock,
  type FakeBroadcaster,
  type FakeClock,
  makeSampleQuiz,
} from './helpers.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const SEEDS = Number(process.env.FUZZ_SEEDS ?? 300);
const STEPS = Number(process.env.FUZZ_STEPS ?? 150);
const SEED_BASE = Number(process.env.FUZZ_SEED_BASE ?? 1);
const ONLY_SEED = process.env.FUZZ_SEED !== undefined ? Number(process.env.FUZZ_SEED) : undefined;
const MAX_ROOMS = 3;

const KICK_REASON = 'You were removed from this room by the host.';
const CLOSED_BY_HOST = 'Session closed by host.';
const EXPIRED = 'This room expired.';
const NAME_ERROR = 'Enter a display name between 1 and 24 characters.';
const KNOWN_CODES = new Set(Object.keys(ERROR_MESSAGES));
const LEAK_KEYS = ['correctIndex', 'isCorrect', 'pointsAwarded'] as const;

/** Fast deep equality; falls back to vitest's toEqual (same semantics, readable diff) on mismatch. */
function same(actual: unknown, expected: unknown, message?: string): void {
  if (!isDeepStrictEqual(actual, expected)) expect(actual, message).toEqual(expected);
}

// ---------------------------------------------------------------------------
// Seeded PRNG (mulberry32)
// ---------------------------------------------------------------------------

class Rng {
  private a: number;
  constructor(seed: number) {
    this.a = seed >>> 0;
  }
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('pick from empty list');
    return items[Math.floor(this.next() * items.length)]!;
  }
  weighted<T>(entries: ReadonlyArray<readonly [T, number]>): T {
    const total = entries.reduce((sum, [, w]) => sum + w, 0);
    let roll = this.next() * total;
    for (const [value, w] of entries) {
      roll -= w;
      if (roll < 0) return value;
    }
    return entries[entries.length - 1]![0];
  }
}

// ---------------------------------------------------------------------------
// Spec helpers written from the docs (independent of src/)
// ---------------------------------------------------------------------------

const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const INVISIBLE_RE = /[\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/;

/** §4.8 displayNameSchema. Returns the cleaned name, or null if invalid. */
function specCleanName(raw: string): string | null {
  if (CONTROL_RE.test(raw) || INVISIBLE_RE.test(raw)) return null;
  const clean = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  const len = Array.from(clean).length;
  return len >= 1 && len <= 24 ? clean : null;
}

/** §4.8 normalizeName. */
function specNormalize(name: string): string {
  return name.normalize('NFKC').toLowerCase();
}

/** plan.md Task 3 / §4.6 calculateQuestionScore. */
function specPoints(isCorrect: boolean, elapsedMs: number, limitMs: number): number {
  if (!isCorrect) return 0;
  const clamped = Math.min(Math.max(elapsedMs, 0), limitMs);
  return Math.round(500 + 500 * (1 - clamped / limitMs));
}

interface RankRow {
  playerId: string;
  displayName: string;
  score: number;
  correctCount: number;
  totalCorrectResponseMs: number;
}

const NAME_COLLATOR = new Intl.Collator('en', { sensitivity: 'base' });

/** features.md §7 / plan.md Task 3 tie-break order. */
function specCompare(a: RankRow, b: RankRow): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.totalCorrectResponseMs !== b.totalCorrectResponseMs) {
    return a.totalCorrectResponseMs - b.totalCorrectResponseMs;
  }
  if (b.correctCount !== a.correctCount) return b.correctCount - a.correctCount;
  // Same semantics as a.displayName.localeCompare(b.displayName, 'en', { sensitivity: 'base' }), cached.
  const n = NAME_COLLATOR.compare(a.displayName, b.displayName);
  if (n !== 0) return n;
  return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
}

const fullWidth = (s: string): string =>
  s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));

const BASE_NAMES = ['Alex', 'Sam', 'Priya', 'Zo\u00EB', 'Fish', 'Li'];

function genName(rng: Rng, counter: number): string {
  if (rng.chance(0.35)) return `P${counter}`;
  const base = rng.pick(BASE_NAMES);
  return rng.pick([
    base,
    base,
    base.toUpperCase(),
    base.toLowerCase(),
    `  ${base} `,
    `${base}\u3000`,
    fullWidth(base),
    `${base.slice(0, 1)}\u200B${base.slice(1)}`,
    `${base}\nX`,
    `${base}\tX`,
    `\u202E${base}`,
    'Zoe\u0301',
    '\uFB01sh',
    'Al  ex',
    'Al ex',
    'A'.repeat(24),
    'B'.repeat(25),
    '',
    '   ',
    '\u3000',
    '\u{1F98A}'.repeat(24),
    '\u{1F98A}'.repeat(25),
    '\u0130stanbul',
    'istanbul',
  ]);
}

function genQuiz(rng: Rng, n: number): QuizRecord {
  const count = rng.int(1, 4);
  return {
    id: `quiz-${n}`,
    title: `Fuzz quiz ${n}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    questions: Array.from({ length: count }, (_, i) => {
      const optionCount = rng.int(2, 4);
      return {
        id: `q-${n}-${i}`,
        position: i,
        prompt: `Quiz ${n} question ${i + 1}?`,
        options: ['Red', 'Green', 'Blue', 'Gold'].slice(0, optionCount),
        correctIndex: rng.int(0, optionCount - 1),
        timeLimitSec: rng.int(5, 8),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Payload projection (only the documented fields; extra fields are ignored so
// that new additive payload fields don't break this test)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type Method = keyof RoomBroadcaster;

const pickKeys = (o: unknown, keys: readonly string[]): Obj => {
  const src = (o ?? {}) as Obj;
  return Object.fromEntries(keys.map((k) => [k, src[k]]));
};
const LB_KEYS = [
  'playerId',
  'displayName',
  'score',
  'correctCount',
  'totalCorrectResponseMs',
  'lastRoundPoints',
  'rank',
  'connected',
];
const projLb = (list: unknown): Obj[] => ((list ?? []) as unknown[]).map((e) => pickKeys(e, LB_KEYS));
const Q_KEYS = ['questionIndex', 'totalQuestions', 'prompt', 'options', 'timeLimitMs', 'remainingMs'];
const HOSTQ_KEYS = [...Q_KEYS, 'answeredCount', 'connectedPlayerCount', 'registeredPlayerCount'];
const PROGRESS_KEYS = ['questionIndex', 'answeredCount', 'connectedPlayerCount', 'registeredPlayerCount'];
const REVEAL_KEYS = [
  'questionIndex',
  'totalQuestions',
  'prompt',
  'options',
  'correctIndex',
  'optionCounts',
  'unansweredCount',
];
const RR_KEYS = [
  'questionIndex',
  'totalQuestions',
  'prompt',
  'options',
  'correctIndex',
  'selectedOptionIndex',
  'isCorrect',
  'pointsAwarded',
  'elapsedMs',
  'totalScore',
  'rank',
  'totalPlayers',
  'missedDueToLateJoin',
];
const FINAL_KEYS = ['rank', 'totalPlayers', 'totalScore', 'correctCount', 'totalQuestions', 'totalCorrectResponseMs'];
const LOBBY_KEYS = ['phase', 'quizTitle', 'playerCount', 'connectedCount', 'maxPlayers'];
const STATUS_KEYS = ['phase', 'quizTitle', 'playerCount', 'maxPlayers', 'hostConnected'];

function project(method: Method, payload: unknown): unknown {
  const p = (payload ?? {}) as Obj;
  switch (method) {
    case 'toHostLobby':
      return {
        ...pickKeys(p, LOBBY_KEYS),
        players: ((p.players ?? []) as unknown[]).map((x) => pickKeys(x, ['playerId', 'displayName', 'connected'])),
      };
    case 'toPlayersStatus':
      return pickKeys(p, STATUS_KEYS);
    case 'toPlayersQuestion':
      return pickKeys(p, Q_KEYS);
    case 'toHostQuestion':
      return pickKeys(p, HOSTQ_KEYS);
    case 'toHostProgress':
      return pickKeys(p, PROGRESS_KEYS);
    case 'toHostReveal':
      return { ...pickKeys(p, REVEAL_KEYS), leaderboardTop10: projLb(p.leaderboardTop10) };
    case 'toPlayerRoundResult':
      return pickKeys(p, RR_KEYS);
    case 'toHostFinished':
      return { ...pickKeys(p, ['quizId', 'quizTitle']), podiumTop3: projLb(p.podiumTop3), standings: projLb(p.standings) };
    case 'toPlayerFinished':
      return { ...pickKeys(p, FINAL_KEYS), podiumTop3: projLb(p.podiumTop3) };
    case 'toPlayerKicked':
    case 'toRoomClosed':
      return pickKeys(p, ['reason']);
    case 'toSessionReplaced':
      return null;
  }
}

interface ExpEvent {
  method: Method;
  head: unknown[];
  proj: unknown;
}

function splitActual(method: Method, args: unknown[]): ExpEvent {
  if (method === 'toSessionReplaced') return { method, head: [...args], proj: null };
  return { method, head: args.slice(0, -1), proj: project(method, args[args.length - 1]) };
}

/** Any object describing the open question must not carry answer data. */
function assertNoLeak(value: unknown, openQuestionIndex: number, where: string): void {
  const walk = (v: unknown, path: string): void => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
      return;
    }
    const o = v as Obj;
    if (o.questionIndex === openQuestionIndex) {
      for (const key of LEAK_KEYS) {
        if (key in o) throw new Error(`LEAK: ${where} ${path} has '${key}' for open question ${openQuestionIndex}`);
      }
    }
    for (const [k, x] of Object.entries(o)) walk(x, `${path}.${k}`);
  };
  walk(value, '$');
}

function assertLeaderboard(list: unknown, where: string, againstSortLeaderboard = false): void {
  const entries = (list ?? []) as Array<Obj & RankRow & { rank: number }>;
  entries.forEach((e, i) => {
    if (e.rank !== i + 1) throw new Error(`RANKS: ${where} entry ${i} has rank ${e.rank}, expected ${i + 1}`);
  });
  const ids = entries.map((e) => e.playerId);
  if (new Set(ids).size !== ids.length) throw new Error(`RANKS: ${where} has duplicate playerIds`);
  if (againstSortLeaderboard) {
    // sortLeaderboard uses an uncached localeCompare, so only re-sort the (rare) final standings.
    same(sortLeaderboard(entries).map((e) => e.playerId), ids, `${where} not in sortLeaderboard order`);
  }
  for (let i = 1; i < entries.length; i += 1) {
    if (specCompare(entries[i - 1]!, entries[i]!) > 0) {
      throw new Error(`RANKS: ${where} entries ${i - 1}/${i} violate the documented tie-break order`);
    }
  }
}

// ---------------------------------------------------------------------------
// Reference model
// ---------------------------------------------------------------------------

interface MPlayer {
  label: string;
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
  firstEligible: number;
}

interface MSub {
  optionIndex: number;
  elapsedMs: number;
  isCorrect: boolean;
  points: number;
}

interface MRoom {
  label: string;
  code: string;
  hostToken: string;
  quiz: QuizRecord;
  phase: RoomPhase;
  qIndex: number;
  openedMono: number;
  limitMs: number;
  openSeq: number;
  players: MPlayer[];
  subs: Map<string, MSub>;
  hostSocketId: string | null;
  lastReveal: { questionIndex: number; optionCounts: number[]; unansweredCount: number } | null;
  lastActivity: number;
  finishedAt: number | null;
}

interface SockEntry {
  room: MRoom;
  role: 'host' | 'player';
  playerId?: string;
}

interface Stats {
  ops: Record<string, number>;
  codes: Record<string, number>;
  closeReasons: Record<string, number>;
  finishedGames: number;
  expiredRooms: number;
  maxPlayersInRoom: number;
  steps: number;
  helperInvariantChecks: number;
}

const subKey = (q: number, playerId: string): string => `${q}:${playerId}`;

class FuzzRun {
  readonly clock: FakeClock = createFakeClock();
  readonly bc: FakeBroadcaster = createFakeBroadcaster();
  readonly gotClosed: QuestionClosedInfo[] = [];
  readonly engine: RoomEngine;
  readonly log: string[] = [];

  private rooms: MRoom[] = [];
  private deadCodes: string[] = [];
  private sockets = new Map<string, SockEntry>();
  private everSockets: string[] = [];
  private kickedSockets = new Set<string>();
  private exp: ExpEvent[] = [];
  private expClosed: QuestionClosedInfo[] = [];
  private prevScores = new Map<string, number>();
  private prevPhase = new Map<string, { phase: RoomPhase; qIndex: number }>();
  private counters = { room: 0, quiz: 0, socket: 0, name: 0, open: 0 };

  constructor(
    private readonly rng: Rng,
    private readonly stats: Stats,
    /** Large-room profile (fills rooms toward the 50-player cap); costly, so only some seeds use it. */
    private readonly bulky: boolean,
  ) {
    this.engine = new RoomEngine(this.bc, this.clock, {
      maxActiveRooms: MAX_ROOMS,
      onQuestionClosed: (info) => this.gotClosed.push(info),
    });
  }

  // ----- small helpers -----------------------------------------------------

  private now(): number {
    return this.clock.nowEpoch();
  }
  private mono(): number {
    return this.clock.nowMono();
  }
  private nonKicked(room: MRoom): MPlayer[] {
    return room.players.filter((p) => !p.kicked);
  }
  private connected(room: MRoom): MPlayer[] {
    return this.nonKicked(room).filter((p) => p.connected);
  }
  private answeredCount(room: MRoom): number {
    return this.nonKicked(room).filter((p) => room.subs.has(subKey(room.qIndex, p.playerId))).length;
  }
  private findPlayer(room: MRoom, playerId: string): MPlayer | undefined {
    return room.players.find((p) => p.playerId === playerId);
  }
  private emit(method: Method, head: unknown[], proj: unknown): void {
    this.exp.push({ method, head, proj });
  }
  private freshSocket(): string {
    const id = `s${++this.counters.socket}`;
    this.everSockets.push(id);
    return id;
  }
  private note(line: string): void {
    this.log.push(`${String(this.log.length).padStart(3, ' ')} ${line}`);
  }

  private standings(room: MRoom) {
    return this.nonKicked(room)
      .map((p) => ({
        playerId: p.playerId,
        displayName: p.displayName,
        score: p.score,
        correctCount: p.correctCount,
        totalCorrectResponseMs: p.totalCorrectResponseMs,
        lastRoundPoints: p.lastRoundPoints,
        connected: p.connected,
      }))
      .sort(specCompare)
      .map((e, i) => ({ ...e, rank: i + 1 }));
  }

  private questionPayload(room: MRoom): Obj {
    const q = room.quiz.questions[room.qIndex]!;
    return {
      questionIndex: room.qIndex,
      totalQuestions: room.quiz.questions.length,
      prompt: q.prompt,
      options: [...q.options],
      timeLimitMs: room.limitMs,
      remainingMs: Math.max(0, room.limitMs - Math.round(this.mono() - room.openedMono)),
    };
  }

  private hostQuestionPayload(room: MRoom): Obj {
    return {
      ...this.questionPayload(room),
      answeredCount: this.answeredCount(room),
      connectedPlayerCount: this.connected(room).length,
      registeredPlayerCount: this.nonKicked(room).length,
    };
  }

  private hostReveal(room: MRoom): Obj {
    const q = room.quiz.questions[room.qIndex]!;
    return {
      questionIndex: room.qIndex,
      totalQuestions: room.quiz.questions.length,
      prompt: q.prompt,
      options: [...q.options],
      correctIndex: q.correctIndex,
      optionCounts: [...room.lastReveal!.optionCounts],
      unansweredCount: room.lastReveal!.unansweredCount,
      leaderboardTop10: this.standings(room).slice(0, LEADERBOARD_TOP_N),
    };
  }

  private roundResult(room: MRoom, p: MPlayer, ranked: ReturnType<FuzzRun['standings']>): Obj {
    const q = room.quiz.questions[room.qIndex]!;
    const sub = room.subs.get(subKey(room.qIndex, p.playerId));
    const idx = ranked.findIndex((e) => e.playerId === p.playerId);
    return {
      questionIndex: room.qIndex,
      totalQuestions: room.quiz.questions.length,
      prompt: q.prompt,
      options: [...q.options],
      correctIndex: q.correctIndex,
      selectedOptionIndex: sub?.optionIndex ?? null,
      isCorrect: sub?.isCorrect ?? false,
      pointsAwarded: sub?.points ?? 0,
      elapsedMs: sub?.elapsedMs ?? null,
      totalScore: p.score,
      rank: idx + 1,
      totalPlayers: ranked.length,
      missedDueToLateJoin: room.qIndex < p.firstEligible,
    };
  }

  private finalResult(room: MRoom, p: MPlayer, ranked: ReturnType<FuzzRun['standings']>): Obj {
    const idx = ranked.findIndex((e) => e.playerId === p.playerId);
    return {
      rank: idx + 1,
      totalPlayers: ranked.length,
      totalScore: p.score,
      correctCount: p.correctCount,
      totalQuestions: room.quiz.questions.length,
      totalCorrectResponseMs: p.totalCorrectResponseMs,
      podiumTop3: ranked.slice(0, PODIUM_SIZE),
    };
  }

  // ----- model transitions (§4.6) -----------------------------------------

  private mEmitRoster(room: MRoom): void {
    const nk = this.nonKicked(room);
    this.emit('toHostLobby', [room.code], {
      phase: room.phase,
      quizTitle: room.quiz.title,
      playerCount: nk.length,
      connectedCount: nk.filter((p) => p.connected).length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      players: nk.map((p) => ({ playerId: p.playerId, displayName: p.displayName, connected: p.connected })),
    });
    this.emit('toPlayersStatus', [room.code], {
      phase: room.phase,
      quizTitle: room.quiz.title,
      playerCount: nk.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      hostConnected: room.hostSocketId !== null,
    });
  }

  private mEmitProgress(room: MRoom): void {
    if (room.phase !== 'QUESTION_ACTIVE') return;
    this.emit('toHostProgress', [room.code], {
      questionIndex: room.qIndex,
      answeredCount: this.answeredCount(room),
      connectedPlayerCount: this.connected(room).length,
      registeredPlayerCount: this.nonKicked(room).length,
    });
  }

  private mOpen(room: MRoom, index: number): void {
    const q = room.quiz.questions[index]!;
    room.phase = 'QUESTION_ACTIVE';
    room.qIndex = index;
    room.lastReveal = null;
    room.limitMs = q.timeLimitSec * 1000;
    room.openedMono = this.mono();
    room.openSeq = ++this.counters.open;
    this.emit('toPlayersQuestion', [room.code], this.questionPayload(room));
    this.emit('toHostQuestion', [room.code], this.hostQuestionPayload(room));
  }

  private mMaybeAutoClose(room: MRoom): void {
    if (room.phase !== 'QUESTION_ACTIVE') return;
    const connected = this.connected(room);
    if (connected.length >= 1 && connected.every((p) => room.subs.has(subKey(room.qIndex, p.playerId)))) {
      this.mClose(room, 'all_answered');
    }
  }

  private mClose(room: MRoom, reason: QuestionCloseReason): void {
    if (room.phase !== 'QUESTION_ACTIVE') return;
    room.phase = 'QUESTION_REVEAL';
    const q = room.quiz.questions[room.qIndex]!;
    const optionCounts = q.options.map(() => 0);
    const nk = this.nonKicked(room);
    let answered = 0;
    for (const p of nk) {
      const sub = room.subs.get(subKey(room.qIndex, p.playerId));
      const pts = sub?.points ?? 0;
      p.score += pts;
      p.lastRoundPoints = pts;
      if (sub) {
        answered += 1;
        optionCounts[sub.optionIndex] = (optionCounts[sub.optionIndex] ?? 0) + 1;
        if (sub.isCorrect) {
          p.correctCount += 1;
          p.totalCorrectResponseMs += sub.elapsedMs;
        }
      }
    }
    room.lastReveal = { questionIndex: room.qIndex, optionCounts, unansweredCount: nk.length - answered };
    const ranked = this.standings(room);
    this.emit('toHostReveal', [room.code], this.hostReveal(room));
    for (const p of nk) {
      if (p.connected && p.socketId) {
        this.emit('toPlayerRoundResult', [p.socketId], this.roundResult(room, p, ranked));
      }
    }
    this.expClosed.push({ roomCode: room.code, questionIndex: room.qIndex, reason, answeredCount: answered });
    this.stats.closeReasons[reason] = (this.stats.closeReasons[reason] ?? 0) + 1;
  }

  private mDestroy(room: MRoom, reason: string): void {
    this.emit('toRoomClosed', [room.code], { reason });
    for (const [sid, entry] of [...this.sockets.entries()]) {
      if (entry.room === room) this.sockets.delete(sid);
    }
    this.rooms = this.rooms.filter((r) => r !== room);
    this.deadCodes.push(room.code);
  }

  private mDisconnect(socketId: string): void {
    const entry = this.sockets.get(socketId);
    if (!entry) return;
    this.sockets.delete(socketId);
    const room = entry.room;
    if (!this.rooms.includes(room)) return;
    if (entry.role === 'host') {
      if (room.hostSocketId === socketId) {
        room.hostSocketId = null;
        room.lastActivity = this.now();
        this.mEmitRoster(room);
      }
      return;
    }
    const p = entry.playerId ? this.findPlayer(room, entry.playerId) : undefined;
    if (p && p.socketId === socketId) {
      p.socketId = null;
      p.connected = false;
      room.lastActivity = this.now();
      this.mEmitRoster(room);
      if (room.phase === 'QUESTION_ACTIVE') {
        this.mEmitProgress(room);
        this.mMaybeAutoClose(room);
      }
    }
  }

  /** §7.1: a socket belongs to at most one room and role; a rebind releases the old binding first. */
  private mRelease(socketId: string, room: MRoom, role: 'host' | 'player', playerId?: string): void {
    const existing = this.sockets.get(socketId);
    if (!existing) return;
    if (existing.room === room && existing.role === role && existing.playerId === playerId) return;
    this.mDisconnect(socketId);
  }

  private bindSocket(socketId: string, entry: SockEntry): void {
    this.sockets.set(socketId, entry);
    this.kickedSockets.delete(socketId);
  }

  // ----- argument pickers -----------------------------------------------------

  private pickRoom(): { room: MRoom | null; code: string; desc: string } {
    if (this.rooms.length === 0 || this.rng.chance(0.05)) {
      const candidates = [...this.deadCodes, 'ZZZZZZ', '222222', '', 'not-a-code'];
      const code = this.rng.pick(candidates);
      const live = this.rooms.find((r) => r.code === code.trim().toUpperCase());
      if (live) return { room: live, code, desc: live.label };
      return { room: null, code, desc: `garbage(${JSON.stringify(code)})` };
    }
    const room = this.rng.pick(this.rooms);
    return { room, code: room.code, desc: room.label };
  }

  private pickHostToken(room: MRoom | null): { token: string; desc: string } {
    const roll = this.rng.next();
    if (room && roll < 0.8) return { token: room.hostToken, desc: 'hostToken' };
    const other = this.rooms.find((r) => r !== room);
    if (other && roll < 0.86) return { token: other.hostToken, desc: `${other.label}.hostToken` };
    if (room && roll < 0.92) return { token: room.hostToken.toUpperCase(), desc: 'hostToken.upper' };
    return this.rng.pick([
      { token: 'f'.repeat(48), desc: 'ffff..(48)' },
      { token: '', desc: '""' },
      { token: 'nope', desc: '"nope"' },
    ]);
  }

  private pickSessionToken(room: MRoom | null): { token: string; desc: string; player?: MPlayer } {
    const roll = this.rng.next();
    if (room && room.players.length > 0 && roll < 0.82) {
      const p = this.rng.pick(room.players);
      return { token: p.sessionToken, desc: p.label, player: p };
    }
    const others = this.rooms.filter((r) => r !== room && r.players.length > 0);
    if (others.length > 0 && roll < 0.88) {
      const p = this.rng.pick(this.rng.pick(others).players);
      return { token: p.sessionToken, desc: `${p.label}(other room)` };
    }
    return this.rng.pick([
      { token: 'bogus-token', desc: '"bogus-token"' },
      { token: '', desc: '""' },
      { token: 'a'.repeat(48), desc: 'aaaa..(48)' },
    ]);
  }

  private pickSocket(): string {
    const roll = this.rng.next();
    if (roll < 0.55 || this.everSockets.length === 0) return this.freshSocket();
    if (roll < 0.85 && this.sockets.size > 0) return this.rng.pick([...this.sockets.keys()]);
    return this.rng.pick(this.everSockets);
  }

  // ----- result checking ------------------------------------------------------

  private checkResult<T>(res: Result<T>, predicted: EngineErrorCode | null, what: string): res is { ok: true; value: T } {
    if (!res.ok) {
      this.stats.codes[res.error.code] = (this.stats.codes[res.error.code] ?? 0) + 1;
      if (!KNOWN_CODES.has(res.error.code)) throw new Error(`${what}: unknown error code ${res.error.code}`);
      if (typeof res.error.message !== 'string' || res.error.message.length === 0) {
        throw new Error(`${what}: empty error message for ${res.error.code}`);
      }
    }
    if (predicted === null) {
      if (!res.ok) throw new Error(`${what}: expected success, got ${res.error.code} (${res.error.message})`);
      return true;
    }
    if (res.ok) throw new Error(`${what}: expected ${predicted}, got success ${JSON.stringify(res.value).slice(0, 200)}`);
    if (res.error.code !== predicted) {
      throw new Error(`${what}: expected ${predicted}, got ${res.error.code} (${res.error.message})`);
    }
    return false;
  }

  private checkPlayerHydration(room: MRoom, p: MPlayer, h: unknown, what: string): void {
    const ranked = this.standings(room);
    const noneClosed = room.phase === 'LOBBY' || (room.phase === 'QUESTION_ACTIVE' && room.qIndex === 0);
    const idx = ranked.findIndex((e) => e.playerId === p.playerId);
    const hydration = h as Obj;
    same(pickKeys(hydration, [...STATUS_KEYS, 'totalQuestions', 'totalScore', 'currentRank']), {
      phase: room.phase,
      quizTitle: room.quiz.title,
      playerCount: ranked.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      hostConnected: room.hostSocketId !== null,
      totalQuestions: room.quiz.questions.length,
      totalScore: p.score,
      currentRank: noneClosed ? null : idx + 1,
    }, `${what}: hydration base`);
    if (room.phase === 'QUESTION_ACTIVE') {
      const sub = room.subs.get(subKey(room.qIndex, p.playerId));
      same(pickKeys(hydration.activeQuestion, Q_KEYS), this.questionPayload(room), `${what}: hydration.activeQuestion`);
      expect(hydration.hasAnsweredCurrent, `${what}: hasAnsweredCurrent`).toBe(sub !== undefined);
      expect(hydration.selectedOptionIndex, `${what}: selectedOptionIndex`).toBe(sub?.optionIndex ?? null);
      assertNoLeak(hydration, room.qIndex, `${what} player hydration`);
      for (const key of LEAK_KEYS) {
        if (JSON.stringify(hydration.activeQuestion).includes(`"${key}"`)) {
          throw new Error(`LEAK: ${what} hydration.activeQuestion contains ${key}`);
        }
      }
    } else if (room.phase === 'QUESTION_REVEAL') {
      same(pickKeys(hydration.lastRoundResult, RR_KEYS), this.roundResult(room, p, ranked), `${what}: hydration.lastRoundResult`);
    } else if (room.phase === 'FINISHED') {
      const fr = hydration.finalResult as Obj | undefined;
      same({ ...pickKeys(fr, FINAL_KEYS), podiumTop3: projLb(fr?.podiumTop3) }, this.finalResult(room, p, ranked), `${what}: hydration.finalResult`);
    }
  }

  private checkHostHydration(room: MRoom, h: unknown, what: string): void {
    const hydration = h as Obj;
    const nk = this.nonKicked(room);
    same({
        ...pickKeys(hydration, ['roomCode', 'quizId', 'quizTitle', 'totalQuestions', 'phase', 'playerCount', 'maxPlayers']),
        players: ((hydration.players ?? []) as unknown[]).map((x) => pickKeys(x, ['playerId', 'displayName', 'connected'])),
      }, {
      roomCode: room.code,
      quizId: room.quiz.id,
      quizTitle: room.quiz.title,
      totalQuestions: room.quiz.questions.length,
      phase: room.phase,
      playerCount: nk.length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      players: nk.map((p) => ({ playerId: p.playerId, displayName: p.displayName, connected: p.connected })),
    }, `${what}: host hydration base`);
    if (room.phase === 'QUESTION_ACTIVE') {
      same(pickKeys(hydration.activeQuestion, HOSTQ_KEYS), this.hostQuestionPayload(room), `${what}: host activeQuestion`);
      assertNoLeak(hydration, room.qIndex, `${what} host hydration`);
    } else if (room.phase === 'QUESTION_REVEAL') {
      same(project('toHostReveal', hydration.reveal), this.hostReveal(room), `${what}: host reveal`);
    } else if (room.phase === 'FINISHED') {
      const ranked = this.standings(room);
      same(project('toHostFinished', hydration.finished), {
        quizId: room.quiz.id,
        quizTitle: room.quiz.title,
        podiumTop3: ranked.slice(0, PODIUM_SIZE),
        standings: ranked,
      }, `${what}: host finished`);
    }
  }

  // ----- operations -------------------------------------------------------------

  opCreateRoom(): void {
    const quiz = genQuiz(this.rng, ++this.counters.quiz);
    const modelQuiz = structuredClone(quiz);
    const predicted: EngineErrorCode | null = this.rooms.length >= MAX_ROOMS ? 'ROOM_LIMIT_REACHED' : null;
    const shape = quiz.questions.map((q) => `${q.options.length}o/c${q.correctIndex}/${q.timeLimitSec}s`).join(',');
    this.note(`createRoom(quiz-${this.counters.quiz} [${shape}])`);
    const res = this.engine.createRoom(quiz);
    if (!this.checkResult(res, predicted, 'createRoom')) return;
    const { roomCode, hostToken } = res.value;
    expect(roomCode).toMatch(new RegExp(`^[${ROOM_CODE_ALPHABET}]{6}$`));
    expect(hostToken).toMatch(/^[0-9a-f]{48}$/);
    expect(this.rooms.some((r) => r.code === roomCode)).toBe(false);
    // The engine must work from a frozen snapshot: mutating the caller's object changes nothing.
    quiz.title = 'MUTATED';
    for (const q of quiz.questions) {
      q.correctIndex = (q.correctIndex + 1) % q.options.length;
      q.prompt = 'MUTATED';
      q.timeLimitSec = 120;
    }
    const label = `R${++this.counters.room}`;
    this.note(`  -> ${label}`);
    this.rooms.push({
      label,
      code: roomCode,
      hostToken,
      quiz: modelQuiz,
      phase: 'LOBBY',
      qIndex: -1,
      openedMono: 0,
      limitMs: 0,
      openSeq: 0,
      players: [],
      subs: new Map(),
      hostSocketId: null,
      lastReveal: null,
      lastActivity: this.now(),
      finishedAt: null,
    });
  }

  opJoinFresh(forced?: { room: MRoom; name: string }): void {
    const target = forced ? { room: forced.room, code: forced.room.code, desc: forced.room.label } : this.pickRoom();
    const name = forced ? forced.name : genName(this.rng, ++this.counters.name);
    const socketId = forced ? this.freshSocket() : this.pickSocket();
    const { room } = target;
    let predicted: EngineErrorCode | null = null;
    const clean = specCleanName(name);
    if (!room) predicted = 'ROOM_NOT_FOUND';
    else if (room.phase === 'FINISHED') predicted = 'GAME_ALREADY_FINISHED';
    else if (clean === null) predicted = 'VALIDATION_ERROR';
    else if (this.nonKicked(room).length >= MAX_PLAYERS_PER_ROOM) predicted = 'ROOM_FULL';
    else if (this.nonKicked(room).some((p) => p.normalizedName === specNormalize(clean))) predicted = 'DUPLICATE_NAME';
    if (!forced) this.note(`joinPlayer(${target.desc}, name=${JSON.stringify(name)}, ${socketId})`);

    const res = this.engine.joinPlayer({ roomCode: target.code, displayName: name, socketId });
    const what = `joinPlayer(${target.desc}, ${JSON.stringify(name)}, ${socketId})`;
    if (!this.checkResult(res, predicted, what)) {
      if (predicted === 'VALIDATION_ERROR' && !res.ok) expect(res.error.message).toBe(NAME_ERROR);
      return;
    }
    const r = room!;
    this.mRelease(socketId, r, 'player', undefined);
    const firstEligible = r.phase === 'LOBBY' ? 0 : r.phase === 'QUESTION_ACTIVE' ? r.qIndex : r.qIndex + 1;
    const allIds = this.rooms.flatMap((x) => x.players.map((p) => p.playerId));
    const allTokens = this.rooms.flatMap((x) => x.players.map((p) => p.sessionToken));
    expect(allIds).not.toContain(res.value.playerId);
    expect(allTokens).not.toContain(res.value.sessionToken);
    expect(res.value.displayName, `${what}: cleaned name`).toBe(clean);
    const p: MPlayer = {
      label: `${r.label}.p${r.players.length}`,
      playerId: res.value.playerId,
      sessionToken: res.value.sessionToken,
      displayName: clean!,
      normalizedName: specNormalize(clean!),
      socketId,
      connected: true,
      kicked: false,
      score: 0,
      correctCount: 0,
      totalCorrectResponseMs: 0,
      lastRoundPoints: 0,
      firstEligible,
    };
    if (!forced) this.note(`  -> ${p.label}`);
    r.players.push(p);
    this.bindSocket(socketId, { room: r, role: 'player', playerId: p.playerId });
    r.lastActivity = this.now();
    this.mEmitRoster(r);
    if (r.phase === 'QUESTION_ACTIVE') this.mEmitProgress(r);
    this.checkPlayerHydration(r, p, res.value.hydration, what);
    this.stats.maxPlayersInRoom = Math.max(this.stats.maxPlayersInRoom, this.nonKicked(r).length);
  }

  opJoinBulk(): void {
    const live = this.rooms.filter((r) => r.phase !== 'FINISHED');
    if (live.length === 0) return this.opJoinFresh();
    const room = this.rng.pick(live);
    const n = this.bulky ? this.rng.int(5, 45) : this.rng.int(2, 8);
    this.note(`bulk: ${n} x joinPlayer(${room.label}, name="Bulk<k>", <fresh socket>)`);
    for (let i = 0; i < n; i += 1) {
      this.opJoinFresh({ room, name: `Bulk${++this.counters.name}` });
    }
  }

  opRejoin(): void {
    const target = this.pickRoom();
    const { room } = target;
    const tok = this.pickSessionToken(room);
    const player = tok.player;
    let socketId: string;
    if (player?.socketId && this.rng.chance(0.2)) socketId = player.socketId;
    else socketId = this.pickSocket();
    const displayName = this.rng.chance(0.3) ? 'RenameAttempt' : undefined;
    let predicted: EngineErrorCode | null = null;
    if (!room) predicted = 'ROOM_NOT_FOUND';
    else if (!player) predicted = 'INVALID_SESSION';
    else if (player.kicked) predicted = 'PLAYER_KICKED';
    const what = `rejoin(${target.desc}, token=${tok.desc}, ${socketId}${displayName ? ', name="RenameAttempt"' : ''})`;
    this.note(what);
    const res = this.engine.joinPlayer({
      roomCode: target.code,
      sessionToken: tok.token,
      socketId,
      ...(displayName ? { displayName } : {}),
    });
    if (!this.checkResult(res, predicted, what)) return;
    const r = room!;
    const p = player!;
    this.mRelease(socketId, r, 'player', p.playerId);
    const prev = p.socketId;
    if (prev && prev !== socketId) {
      this.sockets.delete(prev);
      this.emit('toSessionReplaced', [r.code, prev, 'player'], null);
    }
    p.socketId = socketId;
    p.connected = true;
    this.bindSocket(socketId, { room: r, role: 'player', playerId: p.playerId });
    r.lastActivity = this.now();
    this.mEmitRoster(r);
    if (r.phase === 'QUESTION_ACTIVE') {
      this.mEmitProgress(r);
      this.mMaybeAutoClose(r);
    }
    same(pickKeys(res.value, ['playerId', 'sessionToken', 'displayName']), {
      playerId: p.playerId,
      sessionToken: p.sessionToken,
      displayName: p.displayName,
    }, what);
    this.checkPlayerHydration(r, p, res.value.hydration, what);
  }

  opJoinHost(): void {
    const target = this.pickRoom();
    const { room } = target;
    const tok = this.pickHostToken(room);
    const socketId =
      room?.hostSocketId && this.rng.chance(0.2) ? room.hostSocketId : this.pickSocket();
    let predicted: EngineErrorCode | null = null;
    if (!room) predicted = 'ROOM_NOT_FOUND';
    else if (tok.token !== room.hostToken) predicted = 'UNAUTHORIZED_HOST';
    const what = `joinHost(${target.desc}, ${tok.desc}, ${socketId})`;
    this.note(what);
    const res = this.engine.joinHost({ roomCode: target.code, hostToken: tok.token, socketId });
    if (!this.checkResult(res, predicted, what)) return;
    const r = room!;
    this.mRelease(socketId, r, 'host');
    const prev = r.hostSocketId;
    if (prev && prev !== socketId) {
      this.sockets.delete(prev);
      this.emit('toSessionReplaced', [r.code, prev, 'host'], null);
    }
    r.hostSocketId = socketId;
    this.bindSocket(socketId, { room: r, role: 'host' });
    r.lastActivity = this.now();
    this.mEmitRoster(r);
    this.checkHostHydration(r, res.value, what);
  }

  private hostGuard(room: MRoom | null, token: string): EngineErrorCode | null {
    if (!room) return 'ROOM_NOT_FOUND';
    if (token !== room.hostToken) return 'UNAUTHORIZED_HOST';
    return null;
  }

  opStart(): void {
    const target = this.pickRoom();
    const tok = this.pickHostToken(target.room);
    const r = target.room;
    let predicted = this.hostGuard(r, tok.token);
    if (!predicted && r!.phase !== 'LOBBY') predicted = 'INVALID_PHASE';
    if (!predicted && this.nonKicked(r!).length < 1) predicted = 'NO_PLAYERS';
    const what = `startGame(${target.desc}, ${tok.desc})`;
    this.note(what);
    const res = this.engine.startGame({ roomCode: target.code, hostToken: tok.token });
    if (!this.checkResult(res, predicted, what)) return;
    same(res.value, { started: true });
    r!.lastActivity = this.now();
    this.mOpen(r!, 0);
  }

  opAnswer(): void {
    const target = this.pickRoom();
    const r = target.room;
    let tok = this.pickSessionToken(r);
    // Bias toward realistic answers by connected, unanswered players so rounds auto-close.
    if (r && r.phase === 'QUESTION_ACTIVE' && this.rng.chance(0.5)) {
      const pending = this.connected(r).filter((p) => !r.subs.has(subKey(r.qIndex, p.playerId)));
      if (pending.length > 0) {
        const p = this.rng.pick(pending);
        tok = { token: p.sessionToken, desc: p.label, player: p };
      }
    }
    const cur = r ? r.qIndex : 0;
    const questionIndex = this.rng.weighted<number>([
      [cur, 75],
      [cur - 1, 6],
      [cur + 1, 6],
      [0, 6],
      [49, 4],
      [-1, 3],
    ]);
    const q = r && r.qIndex >= 0 ? r.quiz.questions[r.qIndex] : undefined;
    const len = q ? q.options.length : 4;
    const optionIndex = this.rng.weighted<number>([
      [q ? q.correctIndex : 0, 40],
      [this.rng.int(0, len - 1), 40],
      [len, 8],
      [3, 5],
      [-1, 4],
      [4, 3],
    ]);
    const player = tok.player;
    let predicted: EngineErrorCode | null = null;
    let elapsedRaw = 0;
    if (!r) predicted = 'ROOM_NOT_FOUND';
    else if (!player) predicted = 'INVALID_SESSION';
    else if (player.kicked) predicted = 'PLAYER_KICKED';
    else if (r.phase === 'LOBBY' || r.phase === 'FINISHED') predicted = 'INVALID_PHASE';
    else if (questionIndex !== r.qIndex) predicted = 'STALE_QUESTION';
    else if (r.phase === 'QUESTION_REVEAL') predicted = 'ANSWER_WINDOW_CLOSED';
    else if (optionIndex < 0 || optionIndex >= len) predicted = 'VALIDATION_ERROR';
    else if (r.subs.has(subKey(r.qIndex, player.playerId))) predicted = 'ALREADY_ANSWERED';
    else {
      elapsedRaw = this.mono() - r.openedMono;
      if (elapsedRaw > r.limitMs + LATE_GRACE_MS) predicted = 'ANSWER_WINDOW_CLOSED';
    }
    const what = `submitAnswer(${target.desc}, token=${tok.desc}, q=${questionIndex}, opt=${optionIndex})`;
    this.note(`${what} @t+${r && r.qIndex >= 0 ? this.mono() - r.openedMono : '-'}ms`);
    const res = this.engine.submitAnswer({ roomCode: target.code, sessionToken: tok.token, questionIndex, optionIndex });
    if (!this.checkResult(res, predicted, what)) return;
    same(res.value, { accepted: true, questionIndex, optionIndex }, `${what}: ack`);
    const json = JSON.stringify(res.value);
    if (json.includes('isCorrect') || json.includes('pointsAwarded') || json.includes('correctIndex')) {
      throw new Error(`LEAK: ${what} ack leaks correctness: ${json}`);
    }
    const room = r!;
    const p = player!;
    const elapsedMs = Math.min(Math.max(Math.round(elapsedRaw), 0), room.limitMs);
    const isCorrect = optionIndex === q!.correctIndex;
    room.subs.set(subKey(room.qIndex, p.playerId), {
      optionIndex,
      elapsedMs,
      isCorrect,
      points: specPoints(isCorrect, elapsedMs, room.limitMs),
    });
    room.lastActivity = this.now();
    this.mEmitProgress(room);
    this.mMaybeAutoClose(room);
  }

  opEnd(): void {
    const target = this.pickRoom();
    const tok = this.pickHostToken(target.room);
    const r = target.room;
    let predicted = this.hostGuard(r, tok.token);
    if (!predicted && r!.phase !== 'QUESTION_ACTIVE') predicted = 'INVALID_PHASE';
    const what = `endQuestion(${target.desc}, ${tok.desc})`;
    this.note(what);
    const res = this.engine.endQuestion({ roomCode: target.code, hostToken: tok.token });
    if (!this.checkResult(res, predicted, what)) return;
    same(res.value, { closed: true });
    r!.lastActivity = this.now();
    this.mClose(r!, 'host');
  }

  opNext(): void {
    const target = this.pickRoom();
    const tok = this.pickHostToken(target.room);
    const r = target.room;
    let predicted = this.hostGuard(r, tok.token);
    if (!predicted && r!.phase !== 'QUESTION_REVEAL') predicted = 'INVALID_PHASE';
    const what = `nextQuestion(${target.desc}, ${tok.desc})`;
    this.note(what);
    const res = this.engine.nextQuestion({ roomCode: target.code, hostToken: tok.token });
    if (!this.checkResult(res, predicted, what)) return;
    const room = r!;
    room.lastActivity = this.now();
    if (room.qIndex < room.quiz.questions.length - 1) {
      same(res.value, { phase: 'QUESTION_ACTIVE' });
      this.mOpen(room, room.qIndex + 1);
      return;
    }
    same(res.value, { phase: 'FINISHED' });
    room.phase = 'FINISHED';
    room.finishedAt = this.now();
    const ranked = this.standings(room);
    this.emit('toHostFinished', [room.code], {
      quizId: room.quiz.id,
      quizTitle: room.quiz.title,
      podiumTop3: ranked.slice(0, PODIUM_SIZE),
      standings: ranked,
    });
    for (const p of this.nonKicked(room)) {
      if (p.connected && p.socketId) {
        this.emit('toPlayerFinished', [p.socketId], this.finalResult(room, p, ranked));
      }
    }
    this.mEmitRoster(room);
    this.stats.finishedGames += 1;
  }

  opKick(): void {
    const target = this.pickRoom();
    const tok = this.pickHostToken(target.room);
    const r = target.room;
    let playerId: string;
    let desc: string;
    const roll = this.rng.next();
    if (r && r.players.length > 0 && roll < 0.8) {
      const p = this.rng.pick(r.players);
      playerId = p.playerId;
      desc = p.label + (p.kicked ? '(kicked)' : '');
    } else if (roll < 0.9) {
      playerId = '00000000-0000-4000-8000-000000000000';
      desc = 'unknown-uuid';
    } else {
      const other = this.rooms.filter((x) => x !== r && x.players.length > 0);
      if (other.length > 0) {
        const p = this.rng.pick(this.rng.pick(other).players);
        playerId = p.playerId;
        desc = `${p.label}(other room)`;
      } else {
        playerId = 'not-a-uuid';
        desc = '"not-a-uuid"';
      }
    }
    let predicted = this.hostGuard(r, tok.token);
    const p = r ? this.findPlayer(r, playerId) : undefined;
    if (!predicted && r!.phase === 'FINISHED') predicted = 'INVALID_PHASE';
    if (!predicted && !p) predicted = 'PLAYER_NOT_FOUND';
    const what = `kickPlayer(${target.desc}, ${tok.desc}, ${desc})`;
    this.note(what);
    const res = this.engine.kickPlayer({ roomCode: target.code, hostToken: tok.token, playerId });
    if (!this.checkResult(res, predicted, what)) return;
    same(res.value, { kicked: true });
    const room = r!;
    const player = p!;
    if (player.kicked) {
      // Idempotent second kick: no state change, no broadcast (§4.6 kickPlayer step 2).
      if (SPEC.idempotentKickTouchesActivity) room.lastActivity = this.now();
      return;
    }
    if (player.socketId) {
      this.sockets.delete(player.socketId);
      this.kickedSockets.add(player.socketId);
      this.emit('toPlayerKicked', [room.code, player.socketId], { reason: KICK_REASON });
    }
    player.kicked = true;
    player.connected = false;
    player.socketId = null;
    room.lastActivity = this.now();
    this.mEmitRoster(room);
    if (room.phase === 'QUESTION_ACTIVE') {
      this.mEmitProgress(room);
      this.mMaybeAutoClose(room);
    } else if (room.phase === 'QUESTION_REVEAL') {
      this.emit('toHostReveal', [room.code], this.hostReveal(room));
    }
  }

  opClose(): void {
    const target = this.pickRoom();
    const tok = this.pickHostToken(target.room);
    const predicted = this.hostGuard(target.room, tok.token);
    const what = `closeRoom(${target.desc}, ${tok.desc})`;
    this.note(what);
    const res = this.engine.closeRoom({ roomCode: target.code, hostToken: tok.token });
    if (!this.checkResult(res, predicted, what)) return;
    same(res.value, { closed: true });
    this.mDestroy(target.room!, CLOSED_BY_HOST);
  }

  opDisconnect(): void {
    const roll = this.rng.next();
    let socketId: string;
    if (roll < 0.65 && this.sockets.size > 0) socketId = this.rng.pick([...this.sockets.keys()]);
    else if (roll < 0.9 && this.everSockets.length > 0) socketId = this.rng.pick(this.everSockets);
    else socketId = 'ghost-socket';
    this.note(`handleDisconnect(${socketId})`);
    this.mDisconnect(socketId);
    const ret = this.engine.handleDisconnect(socketId) as unknown;
    expect(ret).toBeUndefined();
  }

  opAdvance(ms: number, label = 'advance'): void {
    const target = this.mono() + ms;
    const due = this.rooms
      .filter((r) => r.phase === 'QUESTION_ACTIVE' && r.openedMono + r.limitMs + LATE_GRACE_MS <= target)
      .sort(
        (a, b) => a.openedMono + a.limitMs - (b.openedMono + b.limitMs) || a.openSeq - b.openSeq,
      );
    this.note(`clock.${label}(${ms})${due.length ? ` -> timer closes ${due.map((r) => r.label).join(',')}` : ''}`);
    for (const r of due) this.mClose(r, 'timer');
    this.clock.advance(ms);
  }

  /** Land exactly on (or one ms around) the time-limit and grace-window boundaries of an open round. */
  opAdvanceToBoundary(): void {
    const active = this.rooms.filter((r) => r.phase === 'QUESTION_ACTIVE');
    if (active.length === 0) return this.opAdvance(this.rng.int(0, 1000));
    const room = this.rng.pick(active);
    const offset = this.rng.pick([
      room.limitMs - 1,
      room.limitMs,
      room.limitMs + 1,
      room.limitMs + LATE_GRACE_MS - 1,
      room.limitMs + LATE_GRACE_MS,
      room.limitMs + LATE_GRACE_MS + 1,
    ]);
    const delta = room.openedMono + offset - this.mono();
    if (delta < 0) return this.opAdvance(0);
    if (this.rng.chance(0.5)) return this.opAdvanceMonoOnly(delta);
    return this.opAdvance(delta, `advance[to ${room.label} open+${offset}]`);
  }

  opAdvanceMonoOnly(ms: number): void {
    this.note(`clock.advanceMonoOnly(${ms})  (timer callback delayed)`);
    this.clock.advanceMonoOnly(ms);
  }

  opCleanup(): void {
    const now = this.now();
    const expired = this.rooms.filter((r) =>
      r.phase === 'FINISHED'
        ? r.finishedAt !== null && now - r.finishedAt >= FINISHED_TTL_MS
        : now - r.lastActivity >= LOBBY_IDLE_TTL_MS,
    );
    this.note(`cleanupExpiredRooms()${expired.length ? ` -> expect ${expired.map((r) => r.label).join(',')}` : ''}`);
    for (const r of expired) this.mDestroy(r, EXPIRED);
    const removed = this.engine.cleanupExpiredRooms();
    expect(removed, 'cleanupExpiredRooms count').toBe(expired.length);
    this.stats.expiredRooms += removed;
  }

  opPublicInfo(): void {
    const target = this.pickRoom();
    this.note(`getPublicRoomInfo(${target.desc})`);
    const info = this.engine.getPublicRoomInfo(target.code);
    if (!target.room) {
      same(info, { exists: false, maxPlayers: MAX_PLAYERS_PER_ROOM });
      return;
    }
    same(info, {
      exists: true,
      phase: target.room.phase,
      quizTitle: target.room.quiz.title,
      playerCount: this.nonKicked(target.room).length,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
    });
    const json = JSON.stringify(info);
    for (const p of target.room.players) {
      expect(json.includes(p.sessionToken) || json.includes(p.displayName)).toBe(false);
    }
  }

  // ----- step driver ------------------------------------------------------------

  step(): void {
    const noRooms = this.rooms.length === 0;
    const op = noRooms && this.rng.chance(0.8)
      ? 'createRoom'
      : this.rng.weighted<string>([
          ['createRoom', 2],
          ['joinFresh', 14],
          ['joinBulk', this.bulky ? 3 : 1],
          ['rejoin', 8],
          ['joinHost', 4],
          ['startGame', 6],
          ['submitAnswer', 24],
          ['endQuestion', 4],
          ['nextQuestion', 7],
          ['kickPlayer', 5],
          ['handleDisconnect', 8],
          ['closeRoom', 0.6],
          ['advanceSmall', 6],
          ['advancePastDeadline', 3],
          ['advanceMonoOnly', 2],
          ['advanceToBoundary', 2],
          ['advanceHuge', 0.8],
          ['cleanup', 3],
          ['publicInfo', 2],
        ]);
    this.stats.ops[op] = (this.stats.ops[op] ?? 0) + 1;
    switch (op) {
      case 'createRoom':
        return this.opCreateRoom();
      case 'joinFresh':
        return this.opJoinFresh();
      case 'joinBulk':
        return this.opJoinBulk();
      case 'rejoin':
        return this.opRejoin();
      case 'joinHost':
        return this.opJoinHost();
      case 'startGame':
        return this.opStart();
      case 'submitAnswer':
        return this.opAnswer();
      case 'endQuestion':
        return this.opEnd();
      case 'nextQuestion':
        return this.opNext();
      case 'kickPlayer':
        return this.opKick();
      case 'handleDisconnect':
        return this.opDisconnect();
      case 'closeRoom':
        return this.opClose();
      case 'advanceSmall':
        return this.opAdvance(this.rng.int(0, 3000));
      case 'advancePastDeadline':
        return this.opAdvance(this.rng.int(4500, 9000));
      case 'advanceToBoundary':
        return this.opAdvanceToBoundary();
      case 'advanceMonoOnly':
        return this.opAdvanceMonoOnly(this.rng.int(0, 2500));
      case 'advanceHuge':
        return this.opAdvance(
          this.rng.pick([
            LOBBY_IDLE_TTL_MS - 1,
            LOBBY_IDLE_TTL_MS,
            LOBBY_IDLE_TTL_MS + 60_000,
            30 * 60_000,
            FINISHED_TTL_MS,
          ]),
        );
      case 'cleanup':
        return this.opCleanup();
      case 'publicInfo':
        return this.opPublicInfo();
    }
  }

  /** Post-step verification of everything observable. */
  verify(): void {
    // 1. Broadcasts: exact ordered match with the model (method, targets, documented fields).
    const actual = this.bc.events.map((e) => splitActual(e.method, e.args));
    same(actual.map((e) => `${e.method}(${e.head.join(',')})`), this.exp.map((e) => `${e.method}(${e.head.join(',')})`), 'broadcast sequence (method + target)');
    actual.forEach((a, i) => {
      same(a, this.exp[i], `broadcast #${i} ${a.method} payload`);
    });

    // 2. Independent broadcast-level properties on the raw payloads.
    for (const e of this.bc.events) {
      const payload = e.args[e.args.length - 1];
      const json = JSON.stringify(payload);
      if (
        e.method === 'toPlayersQuestion' ||
        e.method === 'toHostQuestion' ||
        e.method === 'toHostProgress' ||
        e.method === 'toPlayersStatus' ||
        e.method === 'toHostLobby'
      ) {
        for (const key of LEAK_KEYS) {
          if (json.includes(`"${key}"`)) throw new Error(`LEAK: ${e.method} payload contains ${key}: ${json}`);
        }
      }
      if (e.method === 'toPlayersStatus' && json.includes('playerId')) {
        throw new Error(`LEAK: room:status carries playerIds: ${json}`);
      }
      if (e.method === 'toPlayerRoundResult' || e.method === 'toPlayerFinished') {
        const sid = e.args[0] as string;
        if (this.kickedSockets.has(sid)) throw new Error(`KICKED socket ${sid} received ${e.method}`);
      }
      const p = payload as Obj;
      if (e.method === 'toHostReveal') {
        assertLeaderboard(p.leaderboardTop10, 'question:reveal.leaderboardTop10');
        expect((p.leaderboardTop10 as unknown[]).length).toBeLessThanOrEqual(LEADERBOARD_TOP_N);
        const counts = p.optionCounts as number[];
        expect(counts.length).toBe((p.options as unknown[]).length);
      }
      if (e.method === 'toHostFinished') {
        assertLeaderboard(p.standings, 'game:finished.standings', true);
        assertLeaderboard(p.podiumTop3, 'game:finished.podiumTop3');
      }
      if (e.method === 'toPlayerFinished') assertLeaderboard(p.podiumTop3, 'player:game_finished.podiumTop3');
    }

    // 3. onQuestionClosed observability hook.
    same(this.gotClosed, this.expClosed, 'onQuestionClosed calls');

    // 4. Helper invariants (§4.5) — called before clearing so #8 sees this step's events.
    for (const room of this.rooms) {
      assertInvariants(this.engine, room.code, this.bc);
      this.stats.helperInvariantChecks += 1;
    }
    this.bc.clear();
    this.exp = [];
    this.expClosed = [];
    this.gotClosed.length = 0;

    // 5. Engine state equals the model.
    for (const room of this.rooms) {
      const d = this.engine._inspectRoomForTests(room.code);
      if (!d) throw new Error(`room ${room.label} vanished from the engine`);
      same({ phase: d.phase, currentQuestionIndex: d.currentQuestionIndex, hasRoundTimer: d.hasRoundTimer, host: d.hostSocketId }, {
        phase: room.phase,
        currentQuestionIndex: room.qIndex,
        hasRoundTimer: room.phase === 'QUESTION_ACTIVE',
        host: room.hostSocketId,
      }, `${room.label} core state`);
      same(d.players.map((p) => pickKeys(p, ['playerId', 'normalizedName', 'socketId', 'connected', 'kicked', 'score'])), room.players.map((p) => ({
          playerId: p.playerId,
          normalizedName: p.normalizedName,
          socketId: p.socketId,
          connected: p.connected,
          kicked: p.kicked,
          score: p.score,
        })), `${room.label} players`);
      same(d.submissions.map((s) => `${s.questionIndex}:${s.playerId}=${s.pointsAwarded}`).sort(), [...room.subs.entries()].map(([k, s]) => `${k}=${s.points}`).sort(), `${room.label} submissions`);
      same(d.socketEntriesForRoom.map((s) => `${s.socketId}:${s.role}:${s.playerId ?? ''}`).sort(), [...this.sockets.entries()]
          .filter(([, e]) => e.room === room)
          .map(([sid, e]) => `${sid}:${e.role}:${e.playerId ?? ''}`)
          .sort(), `${room.label} socket index`);
      // Cap, monotonic scores, at most one submission per (question, player).
      expect(this.nonKicked(room).length).toBeLessThanOrEqual(MAX_PLAYERS_PER_ROOM);
      expect(new Set(d.submissionKeys).size).toBe(d.submissionKeys.length);
      for (const p of d.players) {
        const prev = this.prevScores.get(p.playerId) ?? 0;
        if (p.score < prev) throw new Error(`score of ${p.playerId} decreased ${prev} -> ${p.score}`);
        this.prevScores.set(p.playerId, p.score);
      }
      // Phase transitions only along the documented edges.
      const before = this.prevPhase.get(room.code);
      if (before) {
        const ok =
          (before.phase === d.phase && before.qIndex === d.currentQuestionIndex) ||
          (before.phase === 'LOBBY' && d.phase === 'QUESTION_ACTIVE' && d.currentQuestionIndex === 0) ||
          (before.phase === 'QUESTION_ACTIVE' && d.phase === 'QUESTION_REVEAL' && d.currentQuestionIndex === before.qIndex) ||
          (before.phase === 'QUESTION_REVEAL' && d.phase === 'QUESTION_ACTIVE' && d.currentQuestionIndex === before.qIndex + 1) ||
          (before.phase === 'QUESTION_REVEAL' && d.phase === 'FINISHED' && d.currentQuestionIndex === before.qIndex);
        if (!ok) {
          throw new Error(
            `illegal transition in ${room.label}: ${before.phase}#${before.qIndex} -> ${d.phase}#${d.currentQuestionIndex}`,
          );
        }
      }
      this.prevPhase.set(room.code, { phase: d.phase, qIndex: d.currentQuestionIndex });
    }

    // 6. Destroyed rooms are really gone.
    for (const code of this.deadCodes) {
      if (this.rooms.some((r) => r.code === code)) continue;
      expect(this.engine._inspectRoomForTests(code), `dead room ${code}`).toBeNull();
      expect(this.engine.getPublicRoomInfo(code).exists).toBe(false);
    }

    // 7. Exactly one pending round timer per QUESTION_ACTIVE room, none otherwise.
    expect(this.clock.pendingCount(), 'pending timers').toBe(
      this.rooms.filter((r) => r.phase === 'QUESTION_ACTIVE').length,
    );
  }
}

/**
 * Documented-behaviour toggles for the model. If the fuzzer finds a new docs/engine deviation,
 * set its toggle to the engine's behaviour (so fuzzing can continue) and pin the documented
 * behaviour with an `it.fails` reproduction until it is resolved.
 */
const SPEC = {
  /** §4.6 preamble: even an idempotent repeat kick refreshes lastActivityEpochMs (fixed after fuzz seed 1601). */
  idempotentKickTouchesActivity: true,
};

interface Failure {
  seed: number;
  step: number;
  message: string;
  log: string[];
}

function newStats(): Stats {
  return {
    ops: {},
    codes: {},
    closeReasons: {},
    finishedGames: 0,
    expiredRooms: 0,
    maxPlayersInRoom: 0,
    steps: 0,
    helperInvariantChecks: 0,
  };
}

function runSeed(seed: number, steps: number, stats: Stats): Failure | null {
  const run = new FuzzRun(new Rng(seed), stats, seed % 6 === 0);
  for (let i = 0; i < steps; i += 1) {
    try {
      run.step();
      run.verify();
      stats.steps += 1;
    } catch (err) {
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return { seed, step: i, message, log: [...run.log] };
    }
  }
  run.engine.disposeAll();
  return null;
}

function formatFailure(f: Failure): string {
  return [
    `seed=${f.seed} failed at step ${f.step}`,
    `reproduce: FUZZ_SEED=${f.seed} npx vitest run tests/application/room-engine-fuzz.test.ts`,
    f.message,
    '--- operation log ---',
    ...f.log,
  ].join('\n');
}

describe('RoomEngine model-based fuzz', () => {
  it(`random operation sequences match the documented model (${ONLY_SEED ?? `${SEEDS} seeds`} x ${STEPS} steps)`, () => {
    const stats = newStats();
    const failures: Failure[] = [];
    const seeds =
      ONLY_SEED !== undefined ? [ONLY_SEED] : Array.from({ length: SEEDS }, (_, i) => SEED_BASE + i);
    for (const seed of seeds) {
      const failure = runSeed(seed, STEPS, stats);
      if (failure) failures.push(failure);
    }

    if (failures.length > 0) {
      const byMessage = new Map<string, Failure[]>();
      for (const f of failures) {
        const key = f.message.split('\n')[0]!.replace(/[0-9a-f-]{36}|s\d+|R\d+(\.p\d+)?|[A-Z0-9]{6}/g, '#').slice(0, 160);
        byMessage.set(key, [...(byMessage.get(key) ?? []), f]);
      }
      const shortest = [...failures].sort((a, b) => a.step - b.step)[0]!;
      const summary = [...byMessage.entries()]
        .map(([k, fs]) => `  ${fs.length} seed(s), e.g. seed=${fs[0]!.seed} step=${fs[0]!.step}: ${k}`)
        .join('\n');
      throw new Error(
        `${failures.length}/${seeds.length} seeds failed.\nDistinct failures:\n${summary}\n\nShortest failure:\n${formatFailure(shortest)}`,
      );
    }

    // Coverage guard: the fuzzer itself must keep exercising the interesting paths.
    if (ONLY_SEED === undefined && SEEDS >= 100) {
      const expectedCodes: EngineErrorCode[] = [
        'VALIDATION_ERROR',
        'ROOM_NOT_FOUND',
        'ROOM_FULL',
        'ROOM_LIMIT_REACHED',
        'GAME_ALREADY_FINISHED',
        'DUPLICATE_NAME',
        'INVALID_SESSION',
        'PLAYER_KICKED',
        'PLAYER_NOT_FOUND',
        'UNAUTHORIZED_HOST',
        'INVALID_PHASE',
        'NO_PLAYERS',
        'STALE_QUESTION',
        'ALREADY_ANSWERED',
        'ANSWER_WINDOW_CLOSED',
      ];
      for (const code of expectedCodes) {
        expect(stats.codes[code] ?? 0, `coverage: error code ${code} never produced`).toBeGreaterThan(0);
      }
      for (const reason of ['timer', 'all_answered', 'host']) {
        expect(stats.closeReasons[reason] ?? 0, `coverage: close reason ${reason}`).toBeGreaterThan(0);
      }
      expect(stats.finishedGames).toBeGreaterThan(0);
      expect(stats.expiredRooms).toBeGreaterThan(0);
      expect(stats.maxPlayersInRoom).toBe(MAX_PLAYERS_PER_ROOM);
      expect(stats.steps).toBe(SEEDS * STEPS);
    }
  }, 120_000);

  // -------------------------------------------------------------------------
  // Minimal reproductions of what the fuzzer found (shrunk by hand from fuzz logs).
  // -------------------------------------------------------------------------

  function setup(players: string[]) {
    const clock = createFakeClock();
    const bc = createFakeBroadcaster();
    const engine = new RoomEngine(bc, clock);
    const created = engine.createRoom(makeSampleQuiz({ questionCount: 2, timeLimitSec: 10 }));
    if (!created.ok) throw new Error('createRoom failed');
    const { roomCode, hostToken } = created.value;
    const joined = players.map((name, i) => {
      const res = engine.joinPlayer({ roomCode, displayName: name, socketId: `s${i}` });
      if (!res.ok) throw new Error(`join ${name} failed`);
      return res.value;
    });
    return { clock, bc, engine, roomCode, hostToken, joined };
  }

  // Found by seed 1601 (FUZZ_SEED_BASE=1000): a repeat kick used to return before refreshing
  // lastActivityEpochMs, so the room idle-expired 60 min after the *first* kick (§4.6 preamble).
  it('an idempotent (repeat) kick refreshes lastActivityEpochMs (§4.6 preamble; fixed after fuzz seed 1601)', () => {
    const { clock, engine, roomCode, hostToken, joined } = setup(['Alex', 'Sam']);
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: joined[0]!.playerId }).ok).toBe(true);
    clock.advance(30 * 60_000);
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: joined[0]!.playerId })).toEqual({
      ok: true,
      value: { kicked: true },
    });
    clock.advance(30 * 60_000); // 60 min after the first kick, 30 min after the successful repeat
    expect(engine.cleanupExpiredRooms()).toBe(0);
  });

  // Found by seed 37: a player who answers and is then kicked before the close keeps an
  // uncommitted submission (§4.6 commits non-kicked players only). §4.5 #7 and the helper now
  // apply to non-kicked players only.
  it('helpers.assertInvariants #7 accepts a kicked player with an uncommitted submission (§4.5 #7 clarified)', () => {
    const { clock, bc, engine, roomCode, hostToken, joined } = setup(['Alex', 'Sam']);
    expect(engine.startGame({ roomCode, hostToken }).ok).toBe(true);
    clock.advance(1_000);
    const [alex] = joined;
    expect(engine.submitAnswer({ roomCode, sessionToken: alex!.sessionToken, questionIndex: 0, optionIndex: 0 }).ok).toBe(true);
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: alex!.playerId }).ok).toBe(true);
    expect(engine.endQuestion({ roomCode, hostToken }).ok).toBe(true);
    assertInvariants(engine, roomCode, bc);
  });

  it('engine side of the ambiguity follows §4.6: a kicked player\'s pending answer is neither committed nor counted', () => {
    const { clock, bc, engine, roomCode, hostToken, joined } = setup(['Alex', 'Sam']);
    expect(engine.startGame({ roomCode, hostToken }).ok).toBe(true);
    clock.advance(1_000);
    const [alex] = joined;
    expect(engine.submitAnswer({ roomCode, sessionToken: alex!.sessionToken, questionIndex: 0, optionIndex: 0 }).ok).toBe(true);
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: alex!.playerId }).ok).toBe(true);
    expect(engine.endQuestion({ roomCode, hostToken }).ok).toBe(true);
    const reveal = bc.lastEvent('toHostReveal')![1];
    expect(reveal.optionCounts).toEqual([0, 0, 0, 0]);
    expect(reveal.unansweredCount).toBe(1);
    expect(reveal.leaderboardTop10.map((e) => e.displayName)).toEqual(['Sam']);
    const diag = engine._inspectRoomForTests(roomCode)!;
    expect(diag.players.find((p) => p.playerId === alex!.playerId)?.score).toBe(0);
  });

  // Hardening: unreachable through the gateway (its schema requires an integer 0..3), but the
  // engine used to store NaN/1.5, which then vanished from the reveal histogram (§7.3 sum rule).
  it('submitAnswer rejects a non-integer optionIndex with VALIDATION_ERROR (hardening)', () => {
    const { engine, roomCode, hostToken, joined } = setup(['Alex', 'Sam']);
    expect(engine.startGame({ roomCode, hostToken }).ok).toBe(true);
    const nan = engine.submitAnswer({ roomCode, sessionToken: joined[0]!.sessionToken, questionIndex: 0, optionIndex: Number.NaN });
    const frac = engine.submitAnswer({ roomCode, sessionToken: joined[1]!.sessionToken, questionIndex: 0, optionIndex: 1.5 });
    expect(nan.ok ? 'ok' : nan.error.code).toBe('VALIDATION_ERROR');
    expect(frac.ok ? 'ok' : frac.error.code).toBe('VALIDATION_ERROR');
  });
});
