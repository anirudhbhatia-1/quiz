import { expect } from 'vitest';
import type { Clock, RoomBroadcaster } from '../../src/application/ports.js';
import type { RoomEngine } from '../../src/application/room-engine.js';
import { MAX_PLAYERS_PER_ROOM } from '../../src/domain/constants.js';
import type { QuizRecord } from '../../src/domain/types.js';

interface ScheduledTimer {
  id: number;
  runAtMono: number;
  fn: () => void;
  cancelled: boolean;
}

export interface FakeClock extends Clock {
  advance(ms: number): void;
  advanceMonoOnly(ms: number): void;
  pendingCount(): number;
}

export function createFakeClock(initialEpoch = 1_700_000_000_000): FakeClock {
  let mono = 0;
  let epoch = initialEpoch;
  let nextId = 1;
  const timers: ScheduledTimer[] = [];

  return {
    nowMono: () => mono,
    nowEpoch: () => epoch,
    setTimeout(fn: () => void, ms: number) {
      const entry: ScheduledTimer = {
        id: nextId++,
        runAtMono: mono + ms,
        fn,
        cancelled: false,
      };
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(handle: ReturnType<typeof setTimeout>) {
      const entry = handle as unknown as ScheduledTimer | null;
      if (entry) entry.cancelled = true;
    },
    advance(ms: number) {
      const targetMono = mono + ms;
      while (true) {
        let nextTimer: ScheduledTimer | undefined;
        for (const t of timers) {
          if (!t.cancelled && t.runAtMono <= targetMono) {
            if (!nextTimer || t.runAtMono < nextTimer.runAtMono || (t.runAtMono === nextTimer.runAtMono && t.id < nextTimer.id)) {
              nextTimer = t;
            }
          }
        }
        if (!nextTimer) break;
        nextTimer.cancelled = true;
        const delta = Math.max(0, nextTimer.runAtMono - mono);
        mono += delta;
        epoch += delta;
        nextTimer.fn();
      }
      const remaining = Math.max(0, targetMono - mono);
      mono = targetMono;
      epoch += remaining;
    },
    advanceMonoOnly(ms: number) {
      mono += ms;
      epoch += ms;
    },
    pendingCount() {
      return timers.filter((t) => !t.cancelled).length;
    },
  };
}

export interface RecordedBroadcast {
  method: keyof RoomBroadcaster;
  args: unknown[];
}

export interface FakeBroadcaster extends RoomBroadcaster {
  events: RecordedBroadcast[];
  eventsOf<K extends keyof RoomBroadcaster>(method: K): Array<Parameters<RoomBroadcaster[K]>>;
  lastEvent<K extends keyof RoomBroadcaster>(method: K): Parameters<RoomBroadcaster[K]> | undefined;
  clear(): void;
}

export function createFakeBroadcaster(): FakeBroadcaster {
  const events: RecordedBroadcast[] = [];
  const record =
    <K extends keyof RoomBroadcaster>(method: K) =>
    (...args: Parameters<RoomBroadcaster[K]>) => {
      events.push({ method, args });
    };

  return {
    events,
    toHostLobby: record('toHostLobby'),
    toPlayersStatus: record('toPlayersStatus'),
    toPlayersQuestion: record('toPlayersQuestion'),
    toHostQuestion: record('toHostQuestion'),
    toHostProgress: record('toHostProgress'),
    toHostReveal: record('toHostReveal'),
    toPlayerRoundResult: record('toPlayerRoundResult'),
    toHostFinished: record('toHostFinished'),
    toPlayerFinished: record('toPlayerFinished'),
    toPlayerKicked: record('toPlayerKicked'),
    toSessionReplaced: record('toSessionReplaced'),
    toRoomClosed: record('toRoomClosed'),
    eventsOf(method) {
      return events.filter((e) => e.method === method).map((e) => e.args) as Array<Parameters<RoomBroadcaster[typeof method]>>;
    },
    lastEvent(method) {
      const list = events.filter((e) => e.method === method);
      return list[list.length - 1]?.args as Parameters<RoomBroadcaster[typeof method]> | undefined;
    },
    clear() {
      events.length = 0;
    },
  };
}

export function makeSampleQuiz(overrides?: {
  id?: string;
  title?: string;
  timeLimitSec?: number;
  questionCount?: number;
}): QuizRecord {
  const count = overrides?.questionCount ?? 2;
  const timeLimitSec = overrides?.timeLimitSec ?? 20;
  return {
    id: overrides?.id ?? 'quiz-1',
    title: overrides?.title ?? 'Sample Quiz',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    questions: Array.from({ length: count }, (_, idx) => ({
      id: `q-${idx + 1}`,
      position: idx,
      prompt: `Question ${idx + 1}?`,
      options: ['Alpha', 'Beta', 'Gamma', 'Delta'],
      correctIndex: 0,
      timeLimitSec,
    })),
  };
}

export function assertInvariants(engine: RoomEngine, roomCode: string, broadcaster?: FakeBroadcaster): void {
  const diag = engine._inspectRoomForTests(roomCode);
  if (!diag) return;

  // 1. phase === 'QUESTION_ACTIVE' iff roundTimer !== null
  expect(diag.phase === 'QUESTION_ACTIVE').toBe(diag.hasRoundTimer);

  // 2. currentQuestionIndex === -1 iff phase === 'LOBBY'
  expect(diag.currentQuestionIndex === -1).toBe(diag.phase === 'LOBBY');

  // 3. registeredPlayerCount <= MAX_PLAYERS_PER_ROOM
  const nonKicked = diag.players.filter((p) => !p.kicked);
  expect(nonKicked.length).toBeLessThanOrEqual(MAX_PLAYERS_PER_ROOM);

  // 4. No two non-kicked players share a normalizedName
  const names = new Set(nonKicked.map((p) => p.normalizedName));
  expect(names.size).toBe(nonKicked.length);

  // 5. At most one submission per (questionIndex, playerId) (enforced by Map keys, verify key uniqueness)
  expect(new Set(diag.submissionKeys).size).toBe(diag.submissionKeys.length);

  // 6. Socket index 1:1 consistency
  for (const entry of diag.socketEntriesForRoom) {
    if (entry.role === 'host') {
      expect(diag.hostSocketId).toBe(entry.socketId);
    } else {
      const player = diag.players.find((p) => p.playerId === entry.playerId);
      expect(player?.socketId).toBe(entry.socketId);
    }
  }

  // 7. Committed player score matches closed questions only (non-kicked players: a kicked
  //    player's score is frozen at the kick, and an answer to the question open at that
  //    moment is never committed; see architecture §4.5 #7).
  const maxClosedQuestion =
    diag.phase === 'QUESTION_REVEAL' || diag.phase === 'FINISHED'
      ? diag.currentQuestionIndex
      : diag.currentQuestionIndex - 1;
  for (const player of diag.players.filter((p) => !p.kicked)) {
    const expectedScore = diag.submissions
      .filter((s) => s.playerId === player.playerId && s.questionIndex <= maxClosedQuestion)
      .reduce((sum, s) => sum + s.pointsAwarded, 0);
    expect(player.score).toBe(expectedScore);
  }

  // 8. No active-round payloads leak correctIndex/isCorrect/pointsAwarded
  if (broadcaster && diag.phase === 'QUESTION_ACTIVE') {
    const activeQuestionPayloads = [
      ...broadcaster.eventsOf('toPlayersQuestion'),
      ...broadcaster.eventsOf('toHostQuestion'),
    ];
    for (const [code, payload] of activeQuestionPayloads) {
      if (code !== roomCode) continue;
      const json = JSON.stringify(payload);
      expect(json).not.toContain('correctIndex');
      expect(json).not.toContain('isCorrect');
      expect(json).not.toContain('pointsAwarded');
    }
  }
}
