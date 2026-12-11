import {
  DEFAULT_TIME_LIMIT_SEC,
  MAX_OPTIONS_PER_QUESTION,
  MAX_QUESTIONS_PER_QUIZ,
  MAX_QUIZ_TITLE_LENGTH,
} from '../../domain/constants.js';
import type { QuizInput } from '../../domain/types.js';

/**
 * Spreadsheet import: one row per question.
 *
 *   Question, Option A, Option B, Option C, Option D, Correct, Time
 *
 * The result is a *draft*: it is opened in the quiz editor, where the normal validation highlights
 * anything still wrong (empty prompt, duplicate options, time out of range...). This parser only
 * reports what the editor can't show on its own, such as an unreadable "Correct" cell that had to
 * be guessed, or rows that were dropped.
 */

export const MAX_QUIZ_CSV_BYTES = 512 * 1024;

export interface QuizCsvDraft {
  quiz: QuizInput;
  /** Human-readable notes, each naming the spreadsheet row they refer to. */
  notes: string[];
}

export type ParsedQuizCsv = { ok: true; draft: QuizCsvDraft } | { ok: false; message: string };

type Column = 'question' | 'option' | 'correct' | 'time' | 'ignore';

const LETTERS = ['A', 'B', 'C', 'D'];

/** RFC 4180 CSV: quoted fields, "" escapes, line breaks inside quotes, CRLF/LF. */
export function parseCsvRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Excel saves "CSV" with ; in many locales and tabs when copied; pick whichever splits the header best. */
function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const counts = [',', ';', '\t'].map((d) => ({ d, n: firstLine.split(d).length - 1 }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0]!.n > 0 ? counts[0]!.d : ',';
}

function classifyHeader(cell: string): Column | null {
  const h = cell.trim().toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!h) return null;
  if (/^(question|prompt|question text|q)$/.test(h)) return 'question';
  if (/^(correct|correct answer|correct option|answer|right answer|key)$/.test(h)) return 'correct';
  if (/^(time|time limit|seconds|time sec|time seconds|timer|time limit sec|time limit seconds)$/.test(h)) return 'time';
  if (/^(option|answer|choice|opt)( ?[a-d1-4])?$/.test(h) || /^[a-d]$/.test(h)) return 'option';
  return null;
}

/** "my-quiz_v2.csv" -> "my quiz v2" */
export function titleFromFileName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (base || 'Imported quiz').slice(0, MAX_QUIZ_TITLE_LENGTH);
}

function resolveCorrect(raw: string, options: string[]): { index: number; ok: boolean } {
  const value = raw.trim();
  if (!value) return { index: 0, ok: false };
  const letter = value.toUpperCase().replace(/^OPTION\s*/, '');
  if (/^[A-D]$/.test(letter)) return { index: LETTERS.indexOf(letter), ok: LETTERS.indexOf(letter) < options.length };
  if (/^[1-4]$/.test(value)) return { index: Number(value) - 1, ok: Number(value) <= options.length };
  const byText = options.findIndex((o) => o.trim().toLowerCase() === value.toLowerCase());
  if (byText >= 0) return { index: byText, ok: true };
  return { index: 0, ok: false };
}

/**
 * Turns spreadsheet text into a quiz draft. Fails only when nothing usable is found; every other
 * problem is either left for the editor to highlight or explained in `notes`.
 */
export function parseQuizCsv(text: string, fileName: string): ParsedQuizCsv {
  if (new Blob([text]).size > MAX_QUIZ_CSV_BYTES) {
    return { ok: false, message: 'That file is too large (over 512 KB).' };
  }
  const clean = text.replace(/^﻿/, '');
  const rows = parseCsvRows(clean, detectDelimiter(clean));
  const isBlank = (r: string[]) => r.every((c) => c.trim() === '');
  const firstIdx = rows.findIndex((r) => !isBlank(r));
  if (firstIdx < 0) return { ok: false, message: 'That file is empty.' };

  // Header row: recognised column names, else assume the template's column order.
  const header = rows[firstIdx]!;
  const named = header.map(classifyHeader);
  const hasHeader = named.includes('question') && named.filter((c) => c === 'option').length >= 1;
  const columns: Column[] = hasHeader
    ? named.map((c) => c ?? 'ignore')
    : header.map((_, i) => (i === 0 ? 'question' : i <= MAX_OPTIONS_PER_QUESTION ? 'option' : i === 5 ? 'correct' : i === 6 ? 'time' : 'ignore'));
  if (!columns.includes('question')) {
    return { ok: false, message: "Couldn't find a Question column. Use the template's columns." };
  }

  const notes: string[] = [];
  const questions: QuizInput['questions'] = [];
  const dataStart = hasHeader ? firstIdx + 1 : firstIdx;

  for (let r = dataStart; r < rows.length; r++) {
    const cells = rows[r]!;
    if (isBlank(cells)) continue;
    const rowNo = r + 1; // spreadsheet row number, as the host sees it
    if (questions.length === MAX_QUESTIONS_PER_QUIZ) {
      notes.push(`Only the first ${MAX_QUESTIONS_PER_QUIZ} questions were imported (a quiz holds at most ${MAX_QUESTIONS_PER_QUIZ}).`);
      break;
    }

    let prompt = '';
    let correctRaw = '';
    let timeRaw = '';
    const allOptions: string[] = [];
    columns.forEach((col, i) => {
      const value = (cells[i] ?? '').trim();
      if (col === 'question') prompt = value;
      else if (col === 'option' && value) allOptions.push(value);
      else if (col === 'correct') correctRaw = value;
      else if (col === 'time') timeRaw = value;
    });

    const options = allOptions.slice(0, MAX_OPTIONS_PER_QUESTION);
    if (allOptions.length > MAX_OPTIONS_PER_QUESTION) {
      notes.push(`Row ${rowNo}: only the first ${MAX_OPTIONS_PER_QUESTION} options were kept.`);
    }
    // The editor needs at least 2 option boxes to show; empty ones are flagged there.
    while (options.length < 2) options.push('');

    const correct = resolveCorrect(correctRaw, options);
    if (!correct.ok) {
      notes.push(
        correctRaw
          ? `Row ${rowNo}: correct answer "${correctRaw}" doesn't match an option, so A is selected. Check it.`
          : `Row ${rowNo}: no correct answer given, so A is selected. Check it.`,
      );
    }

    let timeLimitSec = DEFAULT_TIME_LIMIT_SEC;
    if (timeRaw) {
      const n = Number(timeRaw.replace(/s(ec(onds?)?)?$/i, '').trim());
      // Out-of-range or non-numeric values are kept so the editor flags them instead of hiding a typo.
      timeLimitSec = Number.isFinite(n) ? Math.round(n) : Number.NaN;
    }

    questions.push({
      prompt,
      options,
      // Unreadable or out-of-range answers fall back to A, matching the note shown to the host.
      correctIndex: correct.ok ? correct.index : 0,
      timeLimitSec,
    });
  }

  if (questions.length === 0) {
    return { ok: false, message: 'No questions found. Put one question per row under the header.' };
  }
  return { ok: true, draft: { quiz: { title: titleFromFileName(fileName), questions }, notes } };
}

function csvCell(value: string | number): string {
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Starter spreadsheet: the expected columns plus examples of 2-, 3- and 4-option questions. */
export function quizCsvTemplate(): string {
  const rows: Array<Array<string | number>> = [
    ['Question', 'Option A', 'Option B', 'Option C', 'Option D', 'Correct', 'Time'],
    ['Which planet is known as the Red Planet?', 'Venus', 'Mars', 'Jupiter', 'Mercury', 'B', 20],
    ['Is the Pacific the largest ocean?', 'Yes', 'No', '', '', 'A', 10],
    ['What is the chemical symbol for gold?', 'Ag', 'Au', 'Gd', '', 'B', 15],
  ];
  // Excel needs the BOM to read UTF-8 (accents, emoji) correctly.
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const DRAFT_KEY = 'livequiz:importDraft';

export interface StoredImportDraft extends QuizCsvDraft {
  fileName: string;
}

/** Hands a draft from the dashboard to the editor; sessionStorage so a refresh doesn't lose it. */
export function stashImportDraft(draft: StoredImportDraft): void {
  try {
    window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    memoryDraft = draft;
  }
}

let memoryDraft: StoredImportDraft | null = null;

export function peekImportDraft(): StoredImportDraft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_KEY);
    if (raw) return JSON.parse(raw) as StoredImportDraft;
  } catch {
    // fall through to the in-memory copy
  }
  return memoryDraft;
}

export function clearImportDraft(): void {
  memoryDraft = null;
  try {
    window.sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // ignore
  }
}
