import { MAX_POINTS, MIN_CORRECT_POINTS } from './constants.js';

export interface RankableEntry {
  playerId: string;
  displayName: string;
  score: number;
  correctCount: number;
  totalCorrectResponseMs: number;
}

export function calculateQuestionScore(params: {
  isCorrect: boolean;
  elapsedMs: number;
  timeLimitMs: number;
}): number {
  if (!params.isCorrect) {
    return 0;
  }
  const timeLimitMs = Math.max(1, params.timeLimitMs);
  const clampedElapsed = Math.min(Math.max(params.elapsedMs, 0), timeLimitMs);
  const speedBonusSpan = MAX_POINTS - MIN_CORRECT_POINTS;
  return Math.round(MIN_CORRECT_POINTS + speedBonusSpan * (1 - clampedElapsed / timeLimitMs));
}

export function sortLeaderboard<T extends RankableEntry>(entries: readonly T[]): Array<T & { rank: number }> {
  return [...entries]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.totalCorrectResponseMs !== b.totalCorrectResponseMs) {
        return a.totalCorrectResponseMs - b.totalCorrectResponseMs;
      }
      if (b.correctCount !== a.correctCount) return b.correctCount - a.correctCount;
      const nameCmp = a.displayName.localeCompare(b.displayName, 'en', { sensitivity: 'base' });
      if (nameCmp !== 0) return nameCmp;
      return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
    })
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}
