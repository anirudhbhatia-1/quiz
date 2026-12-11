import { describe, expect, it } from 'vitest';
import { RoomEngine } from '../../src/application/room-engine.js';
import type { HostFinishedPayload, HostRevealPayload, PlayerRoundResultPayload } from '../../src/domain/types.js';
import { assertInvariants, createFakeBroadcaster, createFakeClock, makeSampleQuiz } from './helpers.js';

/**
 * Streaks, rank movement, fastest answers and end-of-game awards are presentation-only:
 * they are derived from committed results and never change scoring.
 */
describe('RoomEngine highlights (streaks, rank movement, awards)', () => {
  it('tracks streaks, rank changes, fastest answers and awards across late joins and kicks', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ questionCount: 4, timeLimitSec: 20 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const join = (name: string, socketId: string) => {
      const res = engine.joinPlayer({ roomCode, displayName: name, socketId });
      if (!res.ok) throw new Error(`join ${name} failed`);
      return res.value;
    };
    const A = join('Alex', 'sA');
    const B = join('Bea', 'sB');
    const C = join('Cy', 'sC');

    // Correct option in the sample quiz is index 0.
    const answer = (p: { sessionToken: string }, q: number, correct: boolean) =>
      expect(
        engine.submitAnswer({ roomCode, sessionToken: p.sessionToken, questionIndex: q, optionIndex: correct ? 0 : 1 }).ok,
      ).toBe(true);
    const lastReveal = () => broadcaster.lastEvent('toHostReveal')![1] as HostRevealPayload;
    const lastResultFor = (socketId: string) =>
      broadcaster
        .eventsOf('toPlayerRoundResult')
        .filter(([sid]) => sid === socketId)
        .map(([, payload]) => payload as PlayerRoundResultPayload)
        .at(-1)!;

    // Q0: Alex right at 1.0 s, Bea right at 3.0 s, Cy wrong.
    engine.startGame({ roomCode, hostToken });
    clock.advance(1_000);
    answer(A, 0, true);
    clock.advance(2_000);
    answer(B, 0, true);
    answer(C, 0, false);
    expect(lastReveal()).toMatchObject({ correctCount: 2, fastestCorrect: { displayName: 'Alex', elapsedMs: 1_000 } });
    expect(lastReveal().leaderboardTop10.map((e) => [e.displayName, e.rankChange, e.streak])).toEqual([
      ['Alex', null, 1],
      ['Bea', null, 1],
      ['Cy', null, 0],
    ]);
    assertInvariants(engine, roomCode, broadcaster);

    // Q1: Bea right at 0.5 s (overtakes Alex), Alex and Cy wrong.
    engine.nextQuestion({ roomCode, hostToken });
    clock.advance(500);
    answer(B, 1, true);
    answer(A, 1, false);
    answer(C, 1, false);
    expect(lastResultFor('sB')).toMatchObject({ streak: 2, rankChange: 1, rank: 1 });
    expect(lastResultFor('sA')).toMatchObject({ streak: 0, rankChange: -1, rank: 2 });
    expect(lastResultFor('sC')).toMatchObject({ streak: 0, rankChange: 0, rank: 3 });

    // Dee joins during the reveal: first eligible question is Q2, so no rank change yet.
    const D = join('Dee', 'sD');

    // Q2: Alex, Cy right at 1.0 s, Dee right at 1.5 s, Bea wrong (streak resets).
    engine.nextQuestion({ roomCode, hostToken });
    clock.advance(1_000);
    answer(A, 2, true);
    answer(C, 2, true);
    clock.advance(500);
    answer(D, 2, true);
    answer(B, 2, false);
    expect(lastResultFor('sB')).toMatchObject({ streak: 0 });
    expect(lastResultFor('sD')).toMatchObject({ streak: 1, rankChange: null });

    // Bea (fastest overall at 0.5 s) is removed: she must not appear in any award.
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: B.playerId }).ok).toBe(true);
    expect(lastReveal().fastestCorrect).toEqual({ displayName: 'Alex', elapsedMs: 1_000 });

    // Q3: everyone left answers right at 2.0 s.
    engine.nextQuestion({ roomCode, hostToken });
    clock.advance(2_000);
    answer(A, 3, true);
    answer(C, 3, true);
    answer(D, 3, true);
    engine.nextQuestion({ roomCode, hostToken });

    const finished = broadcaster.lastEvent('toHostFinished')![1] as HostFinishedPayload;
    expect(finished.awards).toEqual({
      fastestAnswer: { displayName: 'Alex', elapsedMs: 1_000, questionIndex: 0 },
      // Alex, Cy and Dee all reach 2; ties go to the earliest joiner.
      longestStreak: { displayName: 'Alex', streak: 2 },
      // Q1: 1 of 3 eligible players right (Dee was not eligible yet).
      toughestQuestion: { questionIndex: 1, prompt: 'Question 2?', correctPct: 33 },
    });
    expect(finished.standings.some((e) => e.displayName === 'Bea')).toBe(false);

    const deeFinal = broadcaster
      .eventsOf('toPlayerFinished')
      .find(([sid]) => sid === 'sD')![1];
    expect(deeFinal).toMatchObject({ bestStreak: 2, fastestCorrectMs: 1_500 });
    assertInvariants(engine, roomCode, broadcaster);
  });

  it('reports no awards when nobody answers correctly', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ questionCount: 1, timeLimitSec: 5 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;
    const p = engine.joinPlayer({ roomCode, displayName: 'Solo', socketId: 's1' });
    if (!p.ok) throw new Error('join failed');

    engine.startGame({ roomCode, hostToken });
    engine.submitAnswer({ roomCode, sessionToken: p.value.sessionToken, questionIndex: 0, optionIndex: 2 });
    expect(broadcaster.lastEvent('toHostReveal')![1]).toMatchObject({ correctCount: 0, fastestCorrect: null });
    engine.nextQuestion({ roomCode, hostToken });

    const finished = broadcaster.lastEvent('toHostFinished')![1] as HostFinishedPayload;
    expect(finished.awards).toEqual({
      fastestAnswer: null,
      longestStreak: null,
      toughestQuestion: { questionIndex: 0, prompt: 'Question 1?', correctPct: 0 },
    });
    expect(broadcaster.lastEvent('toPlayerFinished')![1]).toMatchObject({ bestStreak: 0, fastestCorrectMs: null });
  });
});
