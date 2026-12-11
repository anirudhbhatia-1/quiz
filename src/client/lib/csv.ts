import type { HostFinishedPayload } from '../../domain/types.js';

/**
 * One CSV cell. Player names are user input, so a value that a spreadsheet would treat as a
 * formula (=, +, -, @, tab, CR) is prefixed with an apostrophe (CSV/formula injection).
 */
export function csvCell(value: string | number): string {
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function finalResultsCsv(finished: HostFinishedPayload, totalQuestions: number): string {
  const header = ['Rank', 'Player', 'Score', 'Correct', 'Questions', 'Correct response time (s)', 'Streak at finish'];
  const rows = finished.standings.map((e) => [
    e.rank,
    e.displayName,
    e.score,
    e.correctCount,
    totalQuestions,
    (e.totalCorrectResponseMs / 1000).toFixed(2),
    e.streak,
  ]);
  // Excel needs CRLF and a BOM to read UTF-8 names (accents, emoji) correctly.
  return '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Triggers a browser download of text content. */
export function downloadText(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** File-name-safe slug from a quiz title. */
export function slugify(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'quiz';
}
