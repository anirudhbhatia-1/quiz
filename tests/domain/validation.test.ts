import { describe, expect, it } from 'vitest';
import {
  answerSubmitSchema,
  displayNameSchema,
  normalizeName,
  playerJoinPayloadSchema,
  quizInputSchema,
  roomCodeSchema,
} from '../../src/domain/validation.js';

describe('domain validation', () => {
  it('trims display names, rejects control chars, and enforces 1..24 chars', () => {
    expect(displayNameSchema.parse('  Alex Rivera  ')).toBe('Alex Rivera');
    expect(() => displayNameSchema.parse('   ')).toThrow();
    expect(() => displayNameSchema.parse('A'.repeat(25))).toThrow();
    expect(() => displayNameSchema.parse('Bad\nName')).toThrow();
  });

  it('collapses internal whitespace, rejects invisible characters, and counts code points', () => {
    expect(displayNameSchema.parse('Alex    Rivera')).toBe('Alex Rivera');
    expect(() => displayNameSchema.parse('Al\u200Bex')).toThrow();
    expect(() => displayNameSchema.parse('Tab\tName')).toThrow();
    expect(displayNameSchema.parse('😀'.repeat(24))).toHaveLength(48);
    expect(() => displayNameSchema.parse('😀'.repeat(25))).toThrow();
  });

  it('normalizeName makes case and full-width variants collide', () => {
    expect(normalizeName('ＡＬＥＸ')).toBe(normalizeName('alex'));
    expect(normalizeName('Alex')).toBe('alex');
  });

  it('normalizes room codes to uppercase 6-char format', () => {
    expect(roomCodeSchema.parse(' k7m9pq ')).toBe('K7M9PQ');
    expect(() => roomCodeSchema.parse('ABC')).toThrow();
    expect(() => roomCodeSchema.parse('0O1IL2')).toThrow();
  });

  it('enforces quiz bounds: 1..50 questions, 2..4 options, valid correctIndex, 5..120s timer', () => {
    expect(() =>
      quizInputSchema.parse({
        title: 'Trivia',
        questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 2, timeLimitSec: 20 }],
      }),
    ).toThrow();
    expect(() =>
      quizInputSchema.parse({
        title: 'Trivia',
        questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 4 }],
      }),
    ).toThrow();
    expect(() =>
      quizInputSchema.parse({
        title: 'Trivia',
        questions: [{ prompt: 'Q1', options: ['Only One'], correctIndex: 0, timeLimitSec: 20 }],
      }),
    ).toThrow();
  });

  it('rejects duplicate options within a question (case-insensitive)', () => {
    expect(() =>
      quizInputSchema.parse({
        title: 'T',
        questions: [{ prompt: 'Q', options: ['Yes', ' yes '], correctIndex: 0, timeLimitSec: 20 }],
      }),
    ).toThrow();
  });

  it('validates answer optionIndex within 0..3 and non-negative questionIndex', () => {
    expect(answerSubmitSchema.parse({ roomCode: 'k7m9pq', sessionToken: 'tok', questionIndex: 0, optionIndex: 3 })).toEqual({
      roomCode: 'K7M9PQ',
      sessionToken: 'tok',
      questionIndex: 0,
      optionIndex: 3,
    });
    expect(() => answerSubmitSchema.parse({ roomCode: 'K7M9PQ', sessionToken: 'tok', questionIndex: -1, optionIndex: 0 })).toThrow();
    expect(() => answerSubmitSchema.parse({ roomCode: 'K7M9PQ', sessionToken: 'tok', questionIndex: 0, optionIndex: 4 })).toThrow();
  });

  it('player join needs a displayName or a sessionToken', () => {
    expect(() => playerJoinPayloadSchema.parse({ roomCode: 'K7M9PQ' })).toThrow();
    expect(playerJoinPayloadSchema.parse({ roomCode: 'k7m9pq', sessionToken: 'tok' }).roomCode).toBe('K7M9PQ');
  });
});
