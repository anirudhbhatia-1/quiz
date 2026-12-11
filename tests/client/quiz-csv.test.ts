import { describe, expect, it } from 'vitest';
import { quizInputSchema } from '../../src/domain/validation.js';
import { parseCsvRows, parseQuizCsv, quizCsvTemplate, titleFromFileName } from '../../src/client/lib/quizCsv.js';

describe('parseCsvRows', () => {
  it('handles quotes, escaped quotes, embedded commas and line breaks, and CRLF', () => {
    const text = 'a,"b, c","say ""hi"""\r\n"multi\nline",x,\r\n';
    expect(parseCsvRows(text, ',')).toEqual([
      ['a', 'b, c', 'say "hi"'],
      ['multi\nline', 'x', ''],
    ]);
  });
});

describe('parseQuizCsv', () => {
  it('imports the template as a valid quiz titled from the file name', () => {
    const result = parseQuizCsv(quizCsvTemplate(), 'space-trivia_2026.csv');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { quiz, notes } = result.draft;
    expect(quiz.title).toBe('space trivia 2026');
    expect(quiz.questions).toHaveLength(3);
    expect(quiz.questions[0]).toEqual({
      prompt: 'Which planet is known as the Red Planet?',
      options: ['Venus', 'Mars', 'Jupiter', 'Mercury'],
      correctIndex: 1,
      timeLimitSec: 20,
    });
    expect(quiz.questions[1]!.options).toEqual(['Yes', 'No']);
    expect(notes).toEqual([]);
    expect(quizInputSchema.safeParse(quiz).success).toBe(true);
  });

  it('reads Excel semicolon files and flexible headers in any order, with answers by number or text', () => {
    const text = [
      'Time limit;Answer;Prompt;Choice 1;Choice 2;Choice 3',
      '30;2;Capital of France?;Berlin;Paris;Rome',
      ';rome;Capital of Italy?;Berlin;Paris;Rome',
    ].join('\n');
    const result = parseQuizCsv(text, 'capitals.csv');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.quiz.questions.map((q) => [q.prompt, q.correctIndex, q.timeLimitSec])).toEqual([
      ['Capital of France?', 1, 30],
      ['Capital of Italy?', 2, 20],
    ]);
  });

  it('works without a header row, in the template column order', () => {
    const result = parseQuizCsv('2+2?,3,4,,,B,15\n', 'math.csv');
    expect(result.ok && result.draft.quiz.questions[0]).toEqual({
      prompt: '2+2?',
      options: ['3', '4'],
      correctIndex: 1,
      timeLimitSec: 15,
    });
  });

  it('explains guessed answers and dropped data by spreadsheet row, and leaves bad values for the editor to flag', () => {
    const text = [
      'Question,A,B,C,D,Correct,Time',
      'No answer given,x,y,,,,',
      'Bad letter,x,y,,,E,abc',
      ',only,options,,,A,500',
      '',
      'Points at empty option,x,y,,,D,10',
    ].join('\n');
    const result = parseQuizCsv(text, 'q.csv');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { quiz, notes } = result.draft;
    expect(quiz.questions).toHaveLength(4); // blank row skipped
    expect(notes).toEqual([
      'Row 2: no correct answer given, so A is selected. Check it.',
      'Row 3: correct answer "E" doesn\'t match an option, so A is selected. Check it.',
      'Row 6: correct answer "D" doesn\'t match an option, so A is selected. Check it.',
    ]);
    expect(quiz.questions[1]!.timeLimitSec).toBeNaN(); // "abc" -> flagged in the editor
    expect(quiz.questions[2]!.timeLimitSec).toBe(500); // out of range -> flagged, not clamped
    expect(quiz.questions[2]!.prompt).toBe(''); // empty prompt -> flagged in the editor
    expect(quiz.questions[3]!.correctIndex).toBe(0);
  });

  it('caps a quiz at 50 questions and says so', () => {
    const rows = ['Question,A,B,Correct'];
    for (let i = 1; i <= 55; i++) rows.push(`Q${i},x,y,A`);
    const result = parseQuizCsv(rows.join('\n'), 'big.csv');
    expect(result.ok && result.draft.quiz.questions.length).toBe(50);
    expect(result.ok && result.draft.notes).toContain(
      'Only the first 50 questions were imported (a quiz holds at most 50).',
    );
  });

  it('fails clearly on empty files and files without questions', () => {
    expect(parseQuizCsv('﻿\n\n', 'e.csv')).toEqual({ ok: false, message: 'That file is empty.' });
    expect(parseQuizCsv('Question,A,B,Correct\n', 'h.csv')).toEqual({
      ok: false,
      message: 'No questions found. Put one question per row under the header.',
    });
  });
});

describe('titleFromFileName', () => {
  it('falls back for nameless files', () => {
    expect(titleFromFileName('.csv')).toBe('Imported quiz');
  });
});
