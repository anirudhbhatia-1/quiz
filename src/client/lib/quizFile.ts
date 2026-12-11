import type { QuizInput, QuizRecord } from '../../domain/types.js';
import { quizInputSchema } from '../../domain/validation.js';

/** Largest import accepted; the API rejects request bodies over 256 KB anyway. */
export const MAX_QUIZ_FILE_BYTES = 256 * 1024;

export interface QuizExportFile {
  format: 'livequiz.quiz';
  version: 1;
  exportedAt: string;
  quiz: QuizInput;
}

/** Portable export: only the authored content, no ids or timestamps. */
export function toQuizExportFile(quiz: QuizRecord, now = new Date()): QuizExportFile {
  return {
    format: 'livequiz.quiz',
    version: 1,
    exportedAt: now.toISOString(),
    quiz: {
      title: quiz.title,
      questions: [...quiz.questions]
        .sort((a, b) => a.position - b.position)
        .map((q) => ({
          prompt: q.prompt,
          options: [...q.options],
          correctIndex: q.correctIndex,
          timeLimitSec: q.timeLimitSec,
        })),
    },
  };
}

export type ParsedQuizFile = { ok: true; quiz: QuizInput } | { ok: false; message: string };

/**
 * Accepts a LiveQuiz export file, or a bare `{ title, questions }` object (e.g. hand-written or
 * a raw API record). Extra fields are dropped; content is validated with the same schema the
 * server uses, so a file that passes here will not be rejected for its content.
 */
export function parseQuizFile(text: string): ParsedQuizFile {
  if (new Blob([text]).size > MAX_QUIZ_FILE_BYTES) {
    return { ok: false, message: 'That file is too large (over 256 KB).' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: "That file isn't valid JSON." };
  }

  const candidate =
    raw && typeof raw === 'object' && 'quiz' in raw && (raw as { format?: unknown }).format === 'livequiz.quiz'
      ? (raw as { quiz: unknown }).quiz
      : raw;

  if (!candidate || typeof candidate !== 'object' || !Array.isArray((candidate as { questions?: unknown }).questions)) {
    return { ok: false, message: "That file doesn't look like a LiveQuiz quiz (no questions found)." };
  }

  const source = candidate as { title?: unknown; questions: unknown[] };
  const stripped = {
    title: source.title,
    questions: source.questions.map((q) => {
      const item = (q ?? {}) as Record<string, unknown>;
      return {
        prompt: item.prompt,
        options: item.options,
        correctIndex: item.correctIndex,
        timeLimitSec: item.timeLimitSec,
      };
    }),
  };

  const parsed = quizInputSchema.safeParse(stripped);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.map((p) => (typeof p === 'number' ? p + 1 : p)).join(' › ')})` : '';
    return { ok: false, message: `This quiz can't be imported: ${issue?.message ?? 'invalid content'}${where}.` };
  }
  return { ok: true, quiz: parsed.data };
}
