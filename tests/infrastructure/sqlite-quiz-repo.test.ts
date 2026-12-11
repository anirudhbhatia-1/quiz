import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';

const O = 'owner-a';

describe('SqliteQuizRepository', () => {
  const repos: SqliteQuizRepository[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (repos.length) repos.pop()?.close();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('creates, reads, updates, lists, counts, and cascade-deletes quizzes', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);
    expect((await repo.count(O))).toBe(0);

    const created = await repo.create(O, {
      title: 'JS Basics',
      questions: [{ prompt: 'typeof null?', options: ['object', 'null'], correctIndex: 0, timeLimitSec: 20 }],
    });
    expect((await repo.count(O))).toBe(1);
    expect((await repo.listSummaries(O))[0]).toMatchObject({
      id: created.id,
      title: 'JS Basics',
      questionCount: 1,
      totalTimeSec: 20,
    });
    expect((await repo.findById(created.id, O))?.questions[0]?.prompt).toBe('typeof null?');

    const updated = await repo.update(created.id, O, {
      title: 'JS Core',
      questions: [
        { prompt: 'Q1', options: ['A', 'B'], correctIndex: 1, timeLimitSec: 15 },
        { prompt: 'Q2', options: ['C', 'D'], correctIndex: 0, timeLimitSec: 30 },
      ],
    });
    expect(updated?.questions).toHaveLength(2);
    expect(await repo.delete(created.id, O)).toBe(true);
    expect((await repo.findById(created.id, O))).toBeNull();
    expect((await repo.count(O))).toBe(0);
  });

  it('returns null when updating an unknown id, preserves createdAt, and bumps updatedAt', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);

    expect(
      await repo.update('missing-id', O, {
        title: 'Nope',
        questions: [{ prompt: 'Q', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
      }),
    ).toBeNull();

    const created = await repo.create(O, {
      title: 'Initial',
      questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }],
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const updated = await repo.update(created.id, O, {
      title: 'Updated',
      questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 1, timeLimitSec: 25 }],
    });

    expect(updated).not.toBeNull();
    expect(updated!.createdAt).toBe(created.createdAt);
    expect(updated!.updatedAt).toBeGreaterThan(created.updatedAt);
  });

  it('enables WAL mode for file-backed databases and stores app_meta keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'livequiz-sqlite-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nested', 'quiz.sqlite');

    const repo = new SqliteQuizRepository(dbPath);
    repos.push(repo);
    expect(await repo.getMeta('starter_seeded')).toBeNull();
    await repo.setMeta('starter_seeded', '1');
    expect(await repo.getMeta('starter_seeded')).toBe('1');
    await repo.close();

    const raw = new DatabaseSync(dbPath);
    const row = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(row.journal_mode.toLowerCase()).toBe('wal');
    raw.close();
  });

  it('scopes every read and write to the owner', async () => {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);
    const input = { title: 'Mine', questions: [{ prompt: 'Q', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }] };
    const a = await repo.create('owner-a', input);

    expect(await repo.listSummaries('owner-b')).toEqual([]);
    expect(await repo.findById(a.id, 'owner-b')).toBeNull();
    expect(await repo.update(a.id, 'owner-b', { ...input, title: 'Stolen' })).toBeNull();
    expect(await repo.delete(a.id, 'owner-b')).toBe(false);
    expect(await repo.count('owner-b')).toBe(0);

    expect((await repo.findById(a.id, 'owner-a'))?.title).toBe('Mine');
    expect(await repo.count('owner-a')).toBe(1);
  });

  it('migrates a pre-accounts database: existing quizzes belong to the local owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'livequiz-sqlite-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'v1.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE quizzes (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE questions (id TEXT PRIMARY KEY, quiz_id TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, prompt TEXT NOT NULL, options_json TEXT NOT NULL, correct_index INTEGER NOT NULL,
        time_limit_sec INTEGER NOT NULL);
      CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO quizzes VALUES ('old-1', 'Legacy', 1, 1);
    `);
    raw.close();

    const repo = new SqliteQuizRepository(dbPath);
    repos.push(repo);
    expect((await repo.listSummaries('local')).map((q) => q.title)).toEqual(['Legacy']);
    expect(await repo.listSummaries('someone-else')).toEqual([]);
  });
});
