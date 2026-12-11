import { describe, expect, it } from 'vitest';
import { QuizService } from '../../src/application/quiz-service.js';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';

const O = 'local';

describe('QuizService', () => {
  it('seeds a starter quiz only when empty and duplicates existing quizzes', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);

    await svc.ensureStarterQuiz();
    expect((await svc.listQuizzes(O))).toHaveLength(1);
    await svc.ensureStarterQuiz();
    expect((await svc.listQuizzes(O))).toHaveLength(1);

    const starter = (await svc.listQuizzes(O))[0]!;
    expect(starter).toMatchObject({
      title: 'General Trivia Starter',
      questionCount: 5,
      totalTimeSec: 85,
    });

    const dup = await svc.duplicateQuiz(starter.id, O);
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.value.title).toContain('(Copy)');
    await repo.close();
  });

  it('never re-seeds after every quiz is deleted', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    await svc.ensureStarterQuiz();
    for (const q of (await svc.listQuizzes(O))) await svc.deleteQuiz(q.id, O);
    await svc.ensureStarterQuiz();
    expect((await svc.listQuizzes(O))).toHaveLength(0);
    await repo.close();
  });

  it('keeps duplicated titles within 100 characters', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    const created = await svc.createQuiz(O, {
      title: 'T'.repeat(100),
      questions: [{ prompt: 'Q', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
    });
    if (!created.ok) throw new Error('setup');
    const dup = await svc.duplicateQuiz(created.value.id, O);
    expect(dup.ok && dup.value.title.length).toBe(100);
    expect(dup.ok && dup.value.title.endsWith(' (Copy)')).toBe(true);
    await repo.close();
  });

  it('rejects invalid input with VALIDATION_ERROR details and persists nothing', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    const res = await svc.createQuiz(O, { title: '', questions: [] });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('VALIDATION_ERROR');
      expect(res.error.details?.length).toBeGreaterThan(0);
    }
    expect((await repo.count(O))).toBe(0);
    await repo.close();
  });

  it('returns QUIZ_NOT_FOUND when duplicating or fetching an unknown id', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    expect(await svc.getQuiz('unknown', O)).toBeNull();
    const dup = await svc.duplicateQuiz('unknown', O);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('QUIZ_NOT_FOUND');
    await repo.close();
  });

  it('seeds the starter quiz once per account, independently of other accounts', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    await svc.ensureStarterQuiz('user-a');
    await svc.ensureStarterQuiz('user-a');
    expect(await svc.listQuizzes('user-a')).toHaveLength(1);
    expect(await svc.listQuizzes('user-b')).toHaveLength(0);

    for (const q of await svc.listQuizzes('user-a')) await svc.deleteQuiz(q.id, 'user-a');
    await svc.ensureStarterQuiz('user-a');
    expect(await svc.listQuizzes('user-a')).toHaveLength(0);

    await svc.ensureStarterQuiz('user-b');
    expect(await svc.listQuizzes('user-b')).toHaveLength(1);
    await repo.close();
  });
});
