import type { QuizRepository } from './ports.js';
import type { QuizInput, QuizRecord, QuizSummary, ValidationIssue } from '../domain/types.js';
import { quizInputSchema } from '../domain/validation.js';

export type QuizServiceErrorCode = 'VALIDATION_ERROR' | 'QUIZ_NOT_FOUND';

export type QuizServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: QuizServiceErrorCode; message: string; details?: ValidationIssue[] } };

const STARTER_QUIZ: QuizInput = {
  title: 'General Trivia Starter',
  questions: [
    {
      prompt: 'Which planet is known as the Red Planet?',
      options: ['Venus', 'Mars', 'Jupiter', 'Mercury'],
      correctIndex: 1,
      timeLimitSec: 15,
    },
    {
      prompt: 'How many continents are there on Earth?',
      options: ['5', '6', '7', '8'],
      correctIndex: 2,
      timeLimitSec: 15,
    },
    {
      prompt: 'What is the chemical symbol for gold?',
      options: ['Ag', 'Au', 'Gd', 'Go'],
      correctIndex: 1,
      timeLimitSec: 20,
    },
    {
      prompt: 'Which is the largest ocean on Earth?',
      options: ['Atlantic', 'Indian', 'Arctic', 'Pacific'],
      correctIndex: 3,
      timeLimitSec: 15,
    },
    {
      prompt: 'Who painted the Mona Lisa?',
      options: ['Vincent van Gogh', 'Leonardo da Vinci', 'Pablo Picasso', 'Claude Monet'],
      correctIndex: 1,
      timeLimitSec: 20,
    },
  ],
};

function formatIssues(issues: ReadonlyArray<{ path: Array<string | number>; message: string }>): ValidationIssue[] {
  return issues.map((issue) => ({ path: issue.path, message: issue.message }));
}

export class QuizService {
  constructor(private readonly repo: QuizRepository) {}

  listQuizzes(): QuizSummary[] {
    return this.repo.listSummaries();
  }

  getQuiz(id: string): QuizRecord | null {
    return this.repo.findById(id);
  }

  createQuiz(rawInput: unknown): QuizServiceResult<QuizRecord> {
    const parsed = quizInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Invalid quiz input.',
          details: formatIssues(parsed.error.issues),
        },
      };
    }
    return { ok: true, value: this.repo.create(parsed.data) };
  }

  updateQuiz(id: string, rawInput: unknown): QuizServiceResult<QuizRecord> {
    const parsed = quizInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'Invalid quiz input.',
          details: formatIssues(parsed.error.issues),
        },
      };
    }
    const updated = this.repo.update(id, parsed.data);
    if (!updated) {
      return {
        ok: false,
        error: { code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' },
      };
    }
    return { ok: true, value: updated };
  }

  duplicateQuiz(id: string): QuizServiceResult<QuizRecord> {
    const existing = this.repo.findById(id);
    if (!existing) {
      return {
        ok: false,
        error: { code: 'QUIZ_NOT_FOUND', message: 'Quiz not found.' },
      };
    }
    const base =
      existing.title.length <= 93
        ? existing.title
        : existing.title.slice(0, 93).trimEnd();
    const copyTitle = `${base} (Copy)`;
    const created = this.repo.create({
      title: copyTitle,
      questions: existing.questions.map((q) => ({
        prompt: q.prompt,
        options: [...q.options],
        correctIndex: q.correctIndex,
        timeLimitSec: q.timeLimitSec,
      })),
    });
    return { ok: true, value: created };
  }

  deleteQuiz(id: string): boolean {
    return this.repo.delete(id);
  }

  ensureStarterQuiz(): void {
    if (this.repo.getMeta('starter_seeded') !== null) {
      return;
    }
    if (this.repo.count() === 0) {
      this.repo.create(STARTER_QUIZ);
    }
    this.repo.setMeta('starter_seeded', '1');
  }
}
