// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  formatDuration,
  formatPoints,
  formatQuestionCount,
  formatSeconds,
} from '../../src/client/lib/format.js';

describe('format helpers', () => {
  it('formats durations as 45s, 3m 20s, and 3m', () => {
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(200)).toBe('3m 20s');
    expect(formatDuration(180)).toBe('3m');
  });

  it('formats question counts, reaction seconds, and points', () => {
    expect(formatQuestionCount(1)).toBe('1 question');
    expect(formatQuestionCount(5)).toBe('5 questions');
    expect(formatSeconds(2720)).toBe('2.72s');
    expect(formatPoints(1750)).toBe('1,750');
  });
});
