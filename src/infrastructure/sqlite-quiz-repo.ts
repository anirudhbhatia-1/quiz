import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { LOCAL_OWNER_ID, type QuizRepository } from '../application/ports.js';
import type { QuestionRecord, QuizInput, QuizRecord, QuizSummary } from '../domain/types.js';

interface QuizRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
}

interface QuestionRow {
  id: string;
  quiz_id: string;
  position: number;
  prompt: string;
  options_json: string;
  correct_index: number;
  time_limit_sec: number;
}

interface QuizSummaryRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  question_count: number;
  total_time_sec: number;
}

export class SqliteQuizRepository implements QuizRepository {
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly stmtListSummaries: StatementSync;
  private readonly stmtFindQuiz: StatementSync;
  private readonly stmtFindQuestions: StatementSync;
  private readonly stmtInsertQuiz: StatementSync;
  private readonly stmtInsertQuestion: StatementSync;
  private readonly stmtQuizExists: StatementSync;
  private readonly stmtUpdateQuiz: StatementSync;
  private readonly stmtDeleteQuestions: StatementSync;
  private readonly stmtDeleteQuiz: StatementSync;
  private readonly stmtCountQuizzes: StatementSync;
  private readonly stmtGetMeta: StatementSync;
  private readonly stmtSetMeta: StatementSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL DEFAULT 'local',
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS questions (
        id TEXT PRIMARY KEY,
        quiz_id TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        options_json TEXT NOT NULL,
        correct_index INTEGER NOT NULL,
        time_limit_sec INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_questions_quiz_position
        ON questions(quiz_id, position);

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

    `);
    // v1 databases predate accounts: their quizzes belong to the local (passcode-mode) owner.
    const columns = this.db.prepare('PRAGMA table_info(quizzes)').all() as unknown as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'owner_id')) {
      this.db.exec(`ALTER TABLE quizzes ADD COLUMN owner_id TEXT NOT NULL DEFAULT '${LOCAL_OWNER_ID}'`);
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_quizzes_owner_updated ON quizzes(owner_id, updated_at DESC);
      PRAGMA user_version = 2;
    `);

    this.stmtListSummaries = this.db.prepare(`
      SELECT q.id, q.title, q.created_at, q.updated_at,
             COUNT(qs.id) AS question_count,
             COALESCE(SUM(qs.time_limit_sec), 0) AS total_time_sec
      FROM quizzes q LEFT JOIN questions qs ON qs.quiz_id = q.id
      WHERE q.owner_id = ?
      GROUP BY q.id
      ORDER BY q.updated_at DESC, q.id ASC
    `);
    this.stmtFindQuiz = this.db.prepare(
      'SELECT id, title, created_at, updated_at FROM quizzes WHERE id = ? AND owner_id = ?',
    );
    this.stmtFindQuestions = this.db.prepare(
      'SELECT id, quiz_id, position, prompt, options_json, correct_index, time_limit_sec FROM questions WHERE quiz_id = ? ORDER BY position',
    );
    this.stmtInsertQuiz = this.db.prepare(
      'INSERT INTO quizzes (id, owner_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    this.stmtInsertQuestion = this.db.prepare(
      'INSERT INTO questions (id, quiz_id, position, prompt, options_json, correct_index, time_limit_sec) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    this.stmtQuizExists = this.db.prepare('SELECT 1 AS ok FROM quizzes WHERE id = ? AND owner_id = ?');
    this.stmtUpdateQuiz = this.db.prepare('UPDATE quizzes SET title = ?, updated_at = ? WHERE id = ?');
    this.stmtDeleteQuestions = this.db.prepare('DELETE FROM questions WHERE quiz_id = ?');
    this.stmtDeleteQuiz = this.db.prepare('DELETE FROM quizzes WHERE id = ? AND owner_id = ?');
    this.stmtCountQuizzes = this.db.prepare('SELECT COUNT(*) AS n FROM quizzes WHERE owner_id = ?');
    this.stmtGetMeta = this.db.prepare('SELECT value FROM app_meta WHERE key = ?');
    this.stmtSetMeta = this.db.prepare(
      'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
  }

  async listSummaries(ownerId: string): Promise<QuizSummary[]> {
    const rows = this.stmtListSummaries.all(ownerId) as unknown as QuizSummaryRow[];
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      questionCount: Number(row.question_count),
      totalTimeSec: Number(row.total_time_sec),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  async findById(id: string, ownerId: string): Promise<QuizRecord | null> {
    return this.findOwned(id, ownerId);
  }

  private findOwned(id: string, ownerId: string): QuizRecord | null {
    const quizRow = this.stmtFindQuiz.get(id, ownerId) as unknown as QuizRow | undefined;
    if (!quizRow) return null;
    const questionRows = this.stmtFindQuestions.all(id) as unknown as QuestionRow[];
    const questions: QuestionRecord[] = questionRows.map((row) => ({
      id: row.id,
      position: Number(row.position),
      prompt: row.prompt,
      options: JSON.parse(row.options_json) as string[],
      correctIndex: Number(row.correct_index),
      timeLimitSec: Number(row.time_limit_sec),
    }));
    return {
      id: quizRow.id,
      title: quizRow.title,
      createdAt: Number(quizRow.created_at),
      updatedAt: Number(quizRow.updated_at),
      questions,
    };
  }

  async create(ownerId: string, input: QuizInput): Promise<QuizRecord> {
    const id = randomUUID();
    const now = Date.now();
    this.runInTransaction(() => {
      this.stmtInsertQuiz.run(id, ownerId, input.title, now, now);
      this.insertQuestions(id, input.questions);
    });
    return this.findOwned(id, ownerId)!;
  }

  async update(id: string, ownerId: string, input: QuizInput): Promise<QuizRecord | null> {
    let exists = false;
    this.runInTransaction(() => {
      const row = this.stmtQuizExists.get(id, ownerId) as { ok: number } | undefined;
      if (!row) {
        exists = false;
        return;
      }
      exists = true;
      const now = Date.now();
      this.stmtUpdateQuiz.run(input.title, now, id);
      this.stmtDeleteQuestions.run(id);
      this.insertQuestions(id, input.questions);
    });
    return exists ? this.findOwned(id, ownerId) : null;
  }

  async delete(id: string, ownerId: string): Promise<boolean> {
    const info = this.stmtDeleteQuiz.run(id, ownerId);
    return Number(info.changes) > 0;
  }

  async count(ownerId: string): Promise<number> {
    const row = this.stmtCountQuizzes.get(ownerId) as { n: number };
    return Number(row.n);
  }

  async getMeta(key: string): Promise<string | null> {
    const row = this.stmtGetMeta.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    this.stmtSetMeta.run(key, value);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private insertQuestions(quizId: string, questions: QuizInput['questions']): void {
    questions.forEach((question, position) => {
      this.stmtInsertQuestion.run(
        randomUUID(),
        quizId,
        position,
        question.prompt,
        JSON.stringify(question.options),
        question.correctIndex,
        question.timeLimitSec,
      );
    });
  }

  private runInTransaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
