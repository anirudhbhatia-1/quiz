import { describe, expect, it } from 'vitest';
import { calculateQuestionScore, sortLeaderboard } from '../../src/domain/scoring.js';

describe('calculateQuestionScore', () => {
  it('returns 0 for incorrect answers regardless of speed', () => {
    expect(calculateQuestionScore({ isCorrect: false, elapsedMs: 10, timeLimitMs: 20_000 })).toBe(0);
  });

  it('awards 1000 at <=0ms, 950 at 2s/20s, 750 at midpoint, and 500 at or past timeLimitMs', () => {
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: -50, timeLimitMs: 20_000 })).toBe(1000);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 2_000, timeLimitMs: 20_000 })).toBe(950);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 10_000, timeLimitMs: 20_000 })).toBe(750);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 20_000, timeLimitMs: 20_000 })).toBe(500);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 20_400, timeLimitMs: 20_000 })).toBe(500);
  });
});

describe('sortLeaderboard', () => {
  it('breaks ties by totalCorrectResponseMs asc, then correctCount desc, then displayName asc', () => {
    const sorted = sortLeaderboard([
      { playerId: 'p1', displayName: 'zara', score: 1500, correctCount: 2, totalCorrectResponseMs: 3100, lastRoundPoints: 700, rank: 0 },
      { playerId: 'p2', displayName: 'Liam', score: 1500, correctCount: 2, totalCorrectResponseMs: 3100, lastRoundPoints: 800, rank: 0 },
      { playerId: 'p3', displayName: 'Maya', score: 1800, correctCount: 2, totalCorrectResponseMs: 4000, lastRoundPoints: 900, rank: 0 },
      { playerId: 'p4', displayName: 'Noah', score: 1500, correctCount: 1, totalCorrectResponseMs: 3100, lastRoundPoints: 750, rank: 0 },
      { playerId: 'p5', displayName: 'Ada', score: 1500, correctCount: 2, totalCorrectResponseMs: 2200, lastRoundPoints: 750, rank: 0 },
    ]);
    expect(sorted.map((e) => [e.playerId, e.rank])).toEqual([
      ['p3', 1],
      ['p5', 2],
      ['p2', 3],
      ['p1', 4],
      ['p4', 5],
    ]);
  });

  it('falls back to playerId when names compare equal, and never mutates its input', () => {
    const input = [
      { playerId: 'b', displayName: 'Zoë', score: 0, correctCount: 0, totalCorrectResponseMs: 0 },
      { playerId: 'a', displayName: 'Zoe', score: 0, correctCount: 0, totalCorrectResponseMs: 0 },
    ];
    const sorted = sortLeaderboard(input);
    expect(sorted.map((e) => e.playerId)).toEqual(['a', 'b']);
    expect(input[0]!.playerId).toBe('b');
  });
});
