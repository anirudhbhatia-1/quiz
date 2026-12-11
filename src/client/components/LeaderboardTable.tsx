import { Award } from 'lucide-react';
import type { LeaderboardEntry } from '../../domain/types.js';
import { formatPoints, formatSeconds } from '../lib/format.js';

export interface LeaderboardTableProps {
  entries: LeaderboardEntry[];
  podiumTop3?: LeaderboardEntry[];
  totalQuestions?: number;
  showAccuracy?: boolean;
  showRoundDelta?: boolean;
  maxHeightClass?: string;
}

export function LeaderboardTable({
  entries,
  podiumTop3,
  totalQuestions,
  showAccuracy = false,
  showRoundDelta = false,
  maxHeightClass = 'max-h-[420px]',
}: LeaderboardTableProps) {
  return (
    <div className="space-y-6">
      {podiumTop3 && podiumTop3.length > 0 && (
        <section aria-label="Top 3 podium" className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {podiumTop3.map((entry) => (
            <div
              key={entry.playerId}
              className={`rounded-2xl border p-4 text-center space-y-1 motion-safe:transition ${
                entry.rank === 1
                  ? 'border-amber-400 bg-amber-950/40'
                  : entry.rank === 2
                    ? 'border-slate-400 bg-slate-800/70'
                    : 'border-amber-700 bg-slate-900'
              }`}
            >
              <div className="inline-flex items-center justify-center gap-1.5 text-sm font-bold text-amber-300">
                <Award className="h-4 w-4" aria-hidden="true" />
                <span>#{entry.rank}</span>
              </div>
              <p className="text-lg font-bold text-white break-words [overflow-wrap:anywhere]">
                {entry.displayName}
              </p>
              <p className="text-2xl font-extrabold text-white tabular-nums">
                {formatPoints(entry.score)} pts
              </p>
              {totalQuestions !== undefined && (
                <p className="text-xs text-slate-300 tabular-nums">
                  {entry.correctCount} / {totalQuestions} correct
                </p>
              )}
            </div>
          ))}
        </section>
      )}

      {entries.length > 0 && (
        <div className={`overflow-y-auto rounded-xl border border-slate-800 bg-slate-900 ${maxHeightClass}`}>
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-slate-900 border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="px-4 py-3">Rank</th>
                <th className="px-4 py-3">Player</th>
                {showAccuracy && <th className="px-4 py-3 text-right">Accuracy</th>}
                {showAccuracy && <th className="px-4 py-3 text-right">Time</th>}
                {showRoundDelta && <th className="px-4 py-3 text-right">Round</th>}
                <th className="px-4 py-3 text-right">Score</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {entries.map((entry) => (
                <tr key={entry.playerId} className="hover:bg-slate-800/40">
                  <td className="px-4 py-2.5 font-bold text-slate-200 tabular-nums">#{entry.rank}</td>
                  <td className="px-4 py-2.5 text-white break-words [overflow-wrap:anywhere]">
                    <span>{entry.displayName}</span>
                    {!entry.connected && (
                      <span className="ml-2 rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-400">
                        offline
                      </span>
                    )}
                  </td>
                  {showAccuracy && (
                    <td className="px-4 py-2.5 text-right text-slate-300 tabular-nums">
                      {entry.correctCount}
                      {totalQuestions !== undefined ? ` / ${totalQuestions}` : ''}
                    </td>
                  )}
                  {showAccuracy && (
                    <td className="px-4 py-2.5 text-right text-slate-300 tabular-nums">
                      {formatSeconds(entry.totalCorrectResponseMs)}
                    </td>
                  )}
                  {showRoundDelta && (
                    <td className="px-4 py-2.5 text-right font-medium text-emerald-400 tabular-nums">
                      {entry.lastRoundPoints > 0 ? `+${formatPoints(entry.lastRoundPoints)}` : '0'}
                    </td>
                  )}
                  <td className="px-4 py-2.5 text-right font-bold text-white tabular-nums">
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
