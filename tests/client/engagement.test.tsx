// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LeaderboardTable } from '../../src/client/components/LeaderboardTable.js';
import { csvCell, finalResultsCsv, slugify } from '../../src/client/lib/csv.js';
import { parseQuizFile, toQuizExportFile } from '../../src/client/lib/quizFile.js';
import type { HostFinishedPayload, LeaderboardEntry, QuizRecord } from '../../src/domain/types.js';

const entry = (rank: number, name: string, extra: Partial<LeaderboardEntry> = {}): LeaderboardEntry => ({
  playerId: `p${rank}`,
  displayName: name,
  score: 3000 - rank * 500,
  correctCount: 3,
  totalCorrectResponseMs: 4_210,
  lastRoundPoints: 900,
  rank,
  connected: true,
  streak: 0,
  rankChange: null,
  ...extra,
});

const quiz: QuizRecord = {
  id: 'q1',
  title: 'Friday Trivia: Space!',
  createdAt: 1,
  updatedAt: 2,
  questions: [
    { id: 'b', position: 1, prompt: 'Second?', options: ['x', 'y'], correctIndex: 1, timeLimitSec: 10 },
    { id: 'a', position: 0, prompt: 'First?', options: ['Mars', 'Venus', 'Earth'], correctIndex: 0, timeLimitSec: 20 },
  ],
};

describe('CSV export', () => {
  it('quotes separators and neutralises spreadsheet formulas in names', () => {
    expect(csvCell('Alex')).toBe('Alex');
    expect(csvCell('Smith, Jo')).toBe('"Smith, Jo"');
    expect(csvCell('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell(-5)).toBe('-5'); // numbers are data, not formulas
  });

  it('writes a BOM, CRLF rows and one row per standing', () => {
    const finished: HostFinishedPayload = {
      quizId: 'q1',
      quizTitle: 'T',
      podiumTop3: [],
      standings: [entry(1, 'Zoë'), entry(2, '=cmd')],
      awards: { fastestAnswer: null, longestStreak: null, toughestQuestion: null },
    };
    const csv = finalResultsCsv(finished, 5);
    expect(csv.startsWith('﻿Rank,Player,Score')).toBe(true);
    const lines = csv.trimEnd().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('1,Zoë,2500,3,5,4.21,0');
    expect(lines[2]).toContain("'=cmd");
    expect(slugify('Friday Trivia: Space!')).toBe('friday-trivia-space');
    expect(slugify('!!!')).toBe('quiz');
  });
});

describe('quiz import/export file', () => {
  it('round-trips an export with questions in position order and no ids', () => {
    const file = toQuizExportFile(quiz, new Date('2026-01-01T00:00:00Z'));
    expect(file.quiz.questions.map((q) => q.prompt)).toEqual(['First?', 'Second?']);
    expect(JSON.stringify(file)).not.toContain('"id"');
    const parsed = parseQuizFile(JSON.stringify(file));
    expect(parsed).toEqual({ ok: true, quiz: file.quiz });
  });

  it('accepts a bare { title, questions } object and drops unknown fields', () => {
    const parsed = parseQuizFile(
      JSON.stringify({
        title: 'Bare',
        extra: true,
        questions: [{ prompt: 'Q?', options: ['a', 'b'], correctIndex: 0, timeLimitSec: 15, id: 'zzz' }],
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      quiz: { title: 'Bare', questions: [{ prompt: 'Q?', options: ['a', 'b'], correctIndex: 0, timeLimitSec: 15 }] },
    });
  });

  it('rejects invalid JSON, non-quiz JSON and invalid content with a readable message', () => {
    expect(parseQuizFile('{nope')).toEqual({ ok: false, message: "That file isn't valid JSON." });
    expect(parseQuizFile('[1,2]')).toMatchObject({ ok: false, message: expect.stringContaining('no questions') });
    const bad = parseQuizFile(
      JSON.stringify({ title: 'X', questions: [{ prompt: 'Q?', options: ['a', 'a'], correctIndex: 0, timeLimitSec: 15 }] }),
    );
    expect(bad).toMatchObject({ ok: false, message: expect.stringContaining("can't be imported") });
    expect(parseQuizFile('x'.repeat(300 * 1024))).toMatchObject({ ok: false, message: expect.stringContaining('too large') });
  });
});

describe('LeaderboardTable podium and movement', () => {
  const podium = [entry(1, 'Gold'), entry(2, 'Silver'), entry(3, 'Bronze')];

  it('reveals the podium from 3rd place upward', () => {
    const { rerender } = render(<LeaderboardTable entries={[]} podiumTop3={podium} podiumRevealed={1} />);
    expect(screen.getByText('Bronze')).toBeInTheDocument();
    expect(screen.queryByText('Silver')).not.toBeInTheDocument();
    expect(screen.queryByText('Gold')).not.toBeInTheDocument();
    expect(screen.getByText('Place 1 not revealed yet')).toBeInTheDocument();

    rerender(<LeaderboardTable entries={[]} podiumTop3={podium} podiumRevealed={3} />);
    expect(screen.getByText('Gold')).toBeInTheDocument();
    expect(screen.getByText('Silver')).toBeInTheDocument();
  });

  it('shows rank movement and streaks with text for screen readers', () => {
    render(
      <LeaderboardTable
        entries={[entry(1, 'Climber', { rankChange: 2, streak: 3 }), entry(2, 'Faller', { rankChange: -1 })]}
        showRoundDelta
      />,
    );
    expect(screen.getByText(', up 2')).toBeInTheDocument();
    expect(screen.getByText(', down 1')).toBeInTheDocument();
    expect(screen.getByText('correct in a row')).toBeInTheDocument();
  });
});
