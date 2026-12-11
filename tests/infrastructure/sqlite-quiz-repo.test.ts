import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';

describe('SqliteQuizRepository', () => {
  const repos: SqliteQuizRepository[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (repos.length) repos.pop()?.close();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('creates, reads, updates, lists, counts, and cascade-deletes quizzes', () => {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);
    expect(repo.count()).toBe(0);

    const created = repo.create({
      title: 'JS Basics',
      questions: [{ prompt: 'typeof null?', options: ['object', 'null'], correctIndex: 0, timeLimitSec: 20 }],
    });
    expect(repo.count()).toBe(1);
    expect(repo.listSummaries()[0]).toMatchObject({
      id: created.id,
      title: 'JS Basics',
      questionCount: 1,
      totalTimeSec: 20,
    });
    expect(repo.findById(created.id)?.questions[0]?.prompt).toBe('typeof null?');

    const updated = repo.update(created.id, {
      title: 'JS Core',
      questions: [
        { prompt: 'Q1', options: ['A', 'B'], correctIndex: 1, timeLimitSec: 15 },
        { prompt: 'Q2', options: ['C', 'D'], correctIndex: 0, timeLimitSec: 30 },
      ],
    });
    expect(updated?.questions).toHaveLength(2);
    expect(repo.delete(created.id)).toBe(true);
    expect(repo.findById(created.id)).toBeNull();
    expect(repo.count()).toBe(0);
  });

  it('returns null when updating an unknown id, preserves createdAt, and bumps updatedAt', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);

    expect(
      repo.update('missing-id', {
        title: 'Nope',
        questions: [{ prompt: 'Q', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
      }),
    ).toBeNull();

    const created = repo.create({
      title: 'Initial',
      questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const updated = repo.update(created.id, {
      title: 'Updated',
      questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 1, timeLimitSec: 25 }],
    });

    expect(updated).not.toBeNull();
    expect(updated!.createdAt).toBe(created.createdAt);
    expect(updated!.updatedAt).toBeGreaterThan(created.updatedAt);
  });

  it('enables WAL mode for file-backed databases and stores app_meta keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'livequiz-sqlite-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nested', 'quiz.sqlite');

    const repo = new SqliteQuizRepository(dbPath);
    repos.push(repo);
    expect(repo.getMeta('starter_seeded')).toBeNull();
    repo.setMeta('starter_seeded', '1');
    expect(repo.getMeta('starter_seeded')).toBe('1');
    repo.close();

    const raw = new DatabaseSync(dbPath);
    const row = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(row.journal_mode.toLowerCase()).toBe('wal');
    raw.close();
  });
});
