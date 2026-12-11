import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { QuizRepository } from '../application/ports.js';
import type { QuestionRecord, QuizInput, QuizRecord, QuizSummary } from '../domain/types.js';

/**
 * Tables live in their own `livequiz` schema, which Supabase does not expose through its
 * public REST/GraphQL APIs, and row-level security is on with no policies: only this server's
 * direct (owner) connection can read or write them, never a browser holding the public key.
 */
const MIGRATIONS: string[] = [
  `CREATE SCHEMA IF NOT EXISTS livequiz`,
  `CREATE TABLE IF NOT EXISTS livequiz.quizzes (
     id uuid PRIMARY KEY,
     owner_id text NOT NULL,
     title text NOT NULL,
     created_at bigint NOT NULL,
     updated_at bigint NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS quizzes_owner_updated_idx ON livequiz.quizzes (owner_id, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS livequiz.questions (
     id uuid PRIMARY KEY,
     quiz_id uuid NOT NULL REFERENCES livequiz.quizzes(id) ON DELETE CASCADE,
     position integer NOT NULL,
     prompt text NOT NULL,
     options jsonb NOT NULL,
     correct_index integer NOT NULL,
     time_limit_sec integer NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS questions_quiz_position_idx ON livequiz.questions (quiz_id, position)`,
  `CREATE TABLE IF NOT EXISTS livequiz.app_meta (
     key text PRIMARY KEY,
     value text NOT NULL
   )`,
  `ALTER TABLE livequiz.quizzes ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE livequiz.questions ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE livequiz.app_meta ENABLE ROW LEVEL SECURITY`,
  `REVOKE ALL ON SCHEMA livequiz FROM anon, authenticated`,
  `REVOKE ALL ON ALL TABLES IN SCHEMA livequiz FROM anon, authenticated`,
];

interface QuestionRow {
  id: string;
  position: number;
  prompt: string;
  options: string[];
  correct_index: number;
  time_limit_sec: number;
}

export interface PostgresRepoOptions {
  connectionString: string;
  /** Pool size; Supabase's session pooler gives each client a dedicated connection. */
  max?: number;
}

export class PostgresQuizRepository implements QuizRepository {
  private readonly pool: pg.Pool;
  private readonly ready: Promise<void>;

  constructor(options: PostgresRepoOptions) {
    this.pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.max ?? 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      // Supabase requires TLS; its pooler certificate chain isn't in Node's default store.
      ssl: { rejectUnauthorized: false },
    });
    this.pool.on('error', (err) => {
      console.error(JSON.stringify({ event: 'db_pool_error', message: err.message }));
    });
    this.ready = this.migrate();
    // Surface a bad URL/password at startup instead of on the first request.
    this.ready.catch(() => {});
  }

  /** Resolves once the schema exists; rejects with the connection error if the DB is unreachable. */
  whenReady(): Promise<void> {
    return this.ready;
  }

  private async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      for (const sql of MIGRATIONS) await client.query(sql);
    } finally {
      client.release();
    }
  }

  async listSummaries(ownerId: string): Promise<QuizSummary[]> {
    await this.ready;
    const { rows } = await this.pool.query<{
      id: string;
      title: string;
      created_at: string;
      updated_at: string;
      question_count: string;
      total_time_sec: string;
    }>(
      `SELECT q.id, q.title, q.created_at, q.updated_at,
              COUNT(qs.id) AS question_count,
              COALESCE(SUM(qs.time_limit_sec), 0) AS total_time_sec
         FROM livequiz.quizzes q
         LEFT JOIN livequiz.questions qs ON qs.quiz_id = q.id
        WHERE q.owner_id = $1
        GROUP BY q.id
        ORDER BY q.updated_at DESC, q.id ASC`,
      [ownerId],
    );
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
    await this.ready;
    if (!isUuid(id)) return null;
    return this.findWith(this.pool, id, ownerId);
  }

  async create(ownerId: string, input: QuizInput): Promise<QuizRecord> {
    await this.ready;
    const id = randomUUID();
    const now = Date.now();
    return this.transaction(async (client) => {
      await client.query(
        'INSERT INTO livequiz.quizzes (id, owner_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)',
        [id, ownerId, input.title, now],
      );
      await this.insertQuestions(client, id, input.questions);
      return (await this.findWith(client, id, ownerId))!;
    });
  }

  async update(id: string, ownerId: string, input: QuizInput): Promise<QuizRecord | null> {
    await this.ready;
    if (!isUuid(id)) return null;
    return this.transaction(async (client) => {
      const res = await client.query(
        'UPDATE livequiz.quizzes SET title = $1, updated_at = $2 WHERE id = $3 AND owner_id = $4',
        [input.title, Date.now(), id, ownerId],
      );
      if (res.rowCount === 0) return null;
      await client.query('DELETE FROM livequiz.questions WHERE quiz_id = $1', [id]);
      await this.insertQuestions(client, id, input.questions);
      return this.findWith(client, id, ownerId);
    });
  }

  async delete(id: string, ownerId: string): Promise<boolean> {
    await this.ready;
    if (!isUuid(id)) return false;
    const res = await this.pool.query('DELETE FROM livequiz.quizzes WHERE id = $1 AND owner_id = $2', [id, ownerId]);
    return (res.rowCount ?? 0) > 0;
  }

  async count(ownerId: string): Promise<number> {
    await this.ready;
    const { rows } = await this.pool.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM livequiz.quizzes WHERE owner_id = $1',
      [ownerId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async getMeta(key: string): Promise<string | null> {
    await this.ready;
    const { rows } = await this.pool.query<{ value: string }>('SELECT value FROM livequiz.app_meta WHERE key = $1', [
      key,
    ]);
    return rows[0]?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.ready;
    await this.pool.query(
      'INSERT INTO livequiz.app_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value],
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async findWith(db: pg.Pool | pg.PoolClient, id: string, ownerId: string): Promise<QuizRecord | null> {
    const quiz = await db.query<{ id: string; title: string; created_at: string; updated_at: string }>(
      'SELECT id, title, created_at, updated_at FROM livequiz.quizzes WHERE id = $1 AND owner_id = $2',
      [id, ownerId],
    );
    const row = quiz.rows[0];
    if (!row) return null;
    const questions = await db.query<QuestionRow>(
      `SELECT id, position, prompt, options, correct_index, time_limit_sec
         FROM livequiz.questions WHERE quiz_id = $1 ORDER BY position`,
      [id],
    );
    return {
      id: row.id,
      title: row.title,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      questions: questions.rows.map(
        (q): QuestionRecord => ({
          id: q.id,
          position: Number(q.position),
          prompt: q.prompt,
          options: q.options,
          correctIndex: Number(q.correct_index),
          timeLimitSec: Number(q.time_limit_sec),
        }),
      ),
    };
  }

  private async insertQuestions(client: pg.PoolClient, quizId: string, questions: QuizInput['questions']) {
    for (const [position, q] of questions.entries()) {
      await client.query(
        `INSERT INTO livequiz.questions (id, quiz_id, position, prompt, options, correct_index, time_limit_sec)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [randomUUID(), quizId, position, q.prompt, JSON.stringify(q.options), q.correctIndex, q.timeLimitSec],
      );
    }
  }

  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

/** Quiz ids are UUIDs; anything else can't match and would make Postgres throw a cast error. */
function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
