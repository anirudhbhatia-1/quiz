import { Flame } from 'lucide-react';
import type { LeaderboardEntry } from '../../domain/types.js';
import { formatPoints, formatTotalSeconds } from '../lib/format.js';
import { Avatar } from './Avatar.js';

export interface LeaderboardTableProps {
  entries: LeaderboardEntry[];
  podiumTop3?: LeaderboardEntry[];
  totalQuestions?: number;
  showAccuracy?: boolean;
  showRoundDelta?: boolean;
  maxHeightClass?: string;
  /**
   * Staged podium reveal: how many podium places are visible, counted from 3rd place up
   * (0 = all hidden, 3 = all shown). Defaults to showing everything.
   */
  podiumRevealed?: number;
}

// Visual order 2nd, 1st, 3rd; heights give the classic podium shape.
const PODIUM_LAYOUT: Array<{ rank: number; height: string; tone: string }> = [
  { rank: 2, height: 'sm:min-h-[200px]', tone: 'bg-sky' },
  { rank: 1, height: 'sm:min-h-[250px]', tone: 'bg-sun' },
  { rank: 3, height: 'sm:min-h-[170px]', tone: 'bg-peach' },
];

function RankChange({ change }: { change: number | null }) {
  if (change === null || change === 0) return null;
  const up = change > 0;
  return (
    <span className={`ml-1.5 text-xs font-bold ${up ? 'text-success' : 'text-danger'}`}>
      <span aria-hidden="true">
        {up ? '▲' : '▼'}
        {Math.abs(change)}
      </span>
      <span className="sr-only">{up ? `, up ${change}` : `, down ${-change}`}</span>
    </span>
  );
}

function Streak({ streak }: { streak: number }) {
  if (streak < 2) return null;
  return (
    <span className="ml-2 inline-flex items-center gap-0.5 border-2 border-ink bg-peach px-1.5 py-0.5 text-[11px] font-bold text-ink">
      <Flame className="h-3 w-3" aria-hidden="true" />
      {streak}
      <span className="sr-only"> correct in a row</span>
    </span>
  );
}

export function LeaderboardTable({
  entries,
  podiumTop3,
  totalQuestions,
  showAccuracy = false,
  showRoundDelta = false,
  maxHeightClass = 'max-h-[420px]',
  podiumRevealed = 3,
}: LeaderboardTableProps) {
  const byRank = new Map((podiumTop3 ?? []).map((entry) => [entry.rank, entry]));

  return (
    <div className="space-y-6">
      {podiumTop3 && podiumTop3.length > 0 && (
        <section aria-label="Top 3 podium" className="grid grid-cols-1 sm:grid-cols-3 sm:items-end gap-3">
          {PODIUM_LAYOUT.map(({ rank, height, tone }) => {
            const entry = byRank.get(rank);
            if (!entry) return <div key={rank} className="hidden sm:block" aria-hidden="true" />;
            // 3rd place is revealed first, then 2nd, then 1st.
            const visible = podiumRevealed >= 4 - rank;
            return (
              <div
                key={rank}
                className={`flex flex-col items-center justify-end border-[3px] border-ink shadow-brutal p-4 text-center gap-1 ${height} ${tone} ${
                  rank === 1 ? 'order-first sm:order-none' : ''
                }`}
              >
                {visible ? (
                  <div className="flex flex-col items-center gap-1 motion-safe:animate-rise">
                    <span
                      className="mb-1 inline-flex h-10 w-10 items-center justify-center bg-ink font-display text-xl text-card"
                      aria-hidden="true"
                    >
                      {rank}
                    </span>
                    <Avatar name={entry.displayName} size="lg" />
                    <p className="font-display text-lg uppercase text-ink break-words [overflow-wrap:anywhere]">
                      <span className="sr-only">Place {rank}: </span>
                      {entry.displayName}
                    </p>
                    <p className="font-display text-2xl text-ink tabular-nums">{formatPoints(entry.score)} pts</p>
                    {totalQuestions !== undefined && (
                      <p className="text-xs font-semibold text-ink tabular-nums">
                        {entry.correctCount} / {totalQuestions} correct
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-2 py-6 text-ink">
                    <span className="font-display text-5xl" aria-hidden="true">
                      ?
                    </span>
                    <span className="text-sm font-semibold">#{rank}</span>
                    <span className="sr-only">Place {rank} not revealed yet</span>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {entries.length > 0 && (
        <div className={`overflow-auto border-[3px] border-ink bg-card shadow-brutal ${maxHeightClass}`}>
          <table className="w-full min-w-[420px] text-left text-sm">
            <thead className="sticky top-0 bg-ink font-display text-xs uppercase tracking-wide text-card">
              <tr>
                <th className="px-3 sm:px-4 py-3">Rank</th>
                <th className="px-3 sm:px-4 py-3">Player</th>
                {showAccuracy && <th className="px-3 sm:px-4 py-3 text-right">Accuracy</th>}
                {showAccuracy && <th className="px-3 sm:px-4 py-3 text-right">Time</th>}
                {showRoundDelta && <th className="px-3 sm:px-4 py-3 text-right">Round pts</th>}
                <th className="px-3 sm:px-4 py-3 text-right">Total score</th>
              </tr>
            </thead>
            <tbody className="divide-y-2 divide-ink/15">
              {entries.map((entry) => (
                <tr key={entry.playerId} className="hover:bg-sunk">
                  <td className="px-3 sm:px-4 py-2.5 font-bold text-ink tabular-nums whitespace-nowrap">
                    #{entry.rank}
                    {showRoundDelta && <RankChange change={entry.rankChange} />}
                  </td>
                  <td className="px-3 sm:px-4 py-2.5 text-ink">
                    <span className="flex items-center gap-2 min-w-0">
                      <Avatar name={entry.displayName} size="sm" />
                      <span className="break-words [overflow-wrap:anywhere]">{entry.displayName}</span>
                      <Streak streak={entry.streak} />
                      {!entry.connected && (
                        <span className="border border-ink bg-sunk px-1.5 py-0.5 text-[11px] font-semibold text-muted">offline</span>
                      )}
                    </span>
                  </td>
                  {showAccuracy && (
                    <td className="px-3 sm:px-4 py-2.5 text-right text-muted tabular-nums">
                      {entry.correctCount}
                      {totalQuestions !== undefined ? ` / ${totalQuestions}` : ''}
                    </td>
                  )}
                  {showAccuracy && (
                    <td className="px-3 sm:px-4 py-2.5 text-right text-muted tabular-nums">
                      {formatTotalSeconds(entry.totalCorrectResponseMs)}
                    </td>
                  )}
                  {showRoundDelta && (
                    <td className="px-3 sm:px-4 py-2.5 text-right font-medium text-success tabular-nums">
                      {entry.lastRoundPoints > 0 ? `+${formatPoints(entry.lastRoundPoints)}` : '0'}
                    </td>
                  )}
                  <td className="px-3 sm:px-4 py-2.5 text-right font-bold text-ink tabular-nums">
                    {formatPoints(entry.score)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
