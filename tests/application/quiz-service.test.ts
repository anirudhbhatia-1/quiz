import { describe, expect, it } from 'vitest';
import { QuizService } from '../../src/application/quiz-service.js';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';

describe('QuizService', () => {
  it('seeds a starter quiz only when empty and duplicates existing quizzes', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);

    svc.ensureStarterQuiz();
    expect(svc.listQuizzes()).toHaveLength(1);
    svc.ensureStarterQuiz();
    expect(svc.listQuizzes()).toHaveLength(1);

    const starter = svc.listQuizzes()[0]!;
    expect(starter).toMatchObject({
      title: 'General Trivia Starter',
      questionCount: 5,
      totalTimeSec: 85,
    });

    const dup = svc.duplicateQuiz(starter.id);
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.value.title).toContain('(Copy)');
    repo.close();
  });

  it('never re-seeds after every quiz is deleted', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    svc.ensureStarterQuiz();
    for (const q of svc.listQuizzes()) svc.deleteQuiz(q.id);
    svc.ensureStarterQuiz();
    expect(svc.listQuizzes()).toHaveLength(0);
    repo.close();
  });

  it('keeps duplicated titles within 100 characters', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    const created = svc.createQuiz({
      title: 'T'.repeat(100),
      questions: [{ prompt: 'Q', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
    });
    if (!created.ok) throw new Error('setup');
    const dup = svc.duplicateQuiz(created.value.id);
    expect(dup.ok && dup.value.title.length).toBe(100);
    expect(dup.ok && dup.value.title.endsWith(' (Copy)')).toBe(true);
    repo.close();
  });

  it('rejects invalid input with VALIDATION_ERROR details and persists nothing', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    const res = svc.createQuiz({ title: '', questions: [] });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('VALIDATION_ERROR');
      expect(res.error.details?.length).toBeGreaterThan(0);
    }
    expect(repo.count()).toBe(0);
    repo.close();
  });

  it('returns QUIZ_NOT_FOUND when duplicating or fetching an unknown id', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    expect(svc.getQuiz('unknown')).toBeNull();
    const dup = svc.duplicateQuiz('unknown');
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('QUIZ_NOT_FOUND');
    repo.close();
  });
});
