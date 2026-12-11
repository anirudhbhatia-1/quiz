import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  DEFAULT_TIME_LIMIT_SEC,
  MAX_OPTION_LENGTH,
  MAX_OPTIONS_PER_QUESTION,
  MAX_PROMPT_LENGTH,
  MAX_QUESTIONS_PER_QUIZ,
  MAX_QUIZ_TITLE_LENGTH,
  MAX_TIME_LIMIT_SEC,
  MIN_OPTIONS_PER_QUESTION,
  MIN_TIME_LIMIT_SEC,
} from '../../domain/constants.js';
import type { QuizInput, QuizRecord } from '../../domain/types.js';
import { quizInputSchema } from '../../domain/validation.js';
import { ApiError, apiFetch } from '../lib/api.js';
import { Link, navigate } from '../lib/router.js';

const LETTERS = ['A', 'B', 'C', 'D'] as const;
const TIME_CHIPS = [10, 15, 20, 30, 45, 60] as const;

let fallbackClientKey = 1;
function nextClientKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `q-key-${fallbackClientKey++}`;
}

interface EditorQuestion {
  clientKey: string;
  prompt: string;
  options: string[];
  correctIndex: number;
  timeLimitSec: number;
}

function makeEmptyQuestion(): EditorQuestion {
  return {
    clientKey: nextClientKey(),
    prompt: '',
    options: ['', ''],
    correctIndex: 0,
    timeLimitSec: DEFAULT_TIME_LIMIT_SEC,
  };
}

function toEditorQuestions(initial?: QuizInput): EditorQuestion[] {
  if (!initial || initial.questions.length === 0) {
    return [makeEmptyQuestion()];
  }
  return initial.questions.map((q) => ({
    clientKey: nextClientKey(),
    prompt: q.prompt,
    options: [...q.options],
    correctIndex: q.correctIndex,
    timeLimitSec: q.timeLimitSec,
  }));
}

function pathKey(path: Array<string | number>): string {
  return path.join('.');
}

export interface QuizEditorProps {
  initialQuiz?: QuizInput;
  isEdit?: boolean;
  onSave: (input: QuizInput) => Promise<void>;
  onCancel: () => void;
  deletedConflict?: boolean;
  onSaveAsNew?: (input: QuizInput) => Promise<void>;
}

export function QuizEditor({
  initialQuiz,
  isEdit = false,
  onSave,
  onCancel,
  deletedConflict = false,
  onSaveAsNew,
}: QuizEditorProps) {
  const [title, setTitle] = useState(initialQuiz?.title ?? '');
  const [questions, setQuestions] = useState<EditorQuestion[]>(() => toEditorQuestions(initialQuiz));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const fieldRefs = useRef<Record<string, HTMLElement | null>>({});
  const setRef = (key: string) => (el: HTMLElement | null) => {
    fieldRefs.current[key] = el;
  };

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const markDirty = () => {
    if (!dirty) setDirty(true);
    setConfirmDiscard(false);
  };

  const toPayload = (): QuizInput => ({
    title,
    questions: questions.map((q) => ({
      prompt: q.prompt,
      options: [...q.options],
      correctIndex: q.correctIndex,
      timeLimitSec: q.timeLimitSec,
    })),
  });

  const validateAndFocus = (payload: QuizInput): QuizInput | null => {
    const parsed = quizInputSchema.safeParse(payload);
    if (parsed.success) {
      setFieldErrors({});
      setSummaryError(null);
      return parsed.data;
    }

    const nextErrors: Record<string, string> = {};
    let firstKey: string | null = null;
    for (const issue of parsed.error.issues) {
      const key = pathKey(issue.path);
      if (!nextErrors[key]) {
        nextErrors[key] = issue.message;
      }
      if (!firstKey) {
        firstKey = key;
      }
    }
    setFieldErrors(nextErrors);
    const count = parsed.error.issues.length;
    setSummaryError(`Fix ${count} ${count === 1 ? 'problem' : 'problems'} before saving.`);

    if (firstKey) {
      const target =
        fieldRefs.current[firstKey] ??
        fieldRefs.current[firstKey.replace(/\.options$/, '.options.0')];
      target?.focus();
    }
    return null;
  };

  const runSubmit = async (fn: (input: QuizInput) => Promise<void>) => {
    setSubmitError(null);
    const validated = validateAndFocus(toPayload());
    if (!validated) return;

    setSaving(true);
    try {
      await fn(validated);
      setDirty(false);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          return;
        }
        if (err.code === 'VALIDATION_ERROR' && err.details && err.details.length > 0) {
          const nextErrors: Record<string, string> = {};
          for (const d of err.details) {
            nextErrors[pathKey(d.path)] = d.message;
          }
          setFieldErrors(nextErrors);
          setSummaryError(`Fix ${err.details.length} ${err.details.length === 1 ? 'problem' : 'problems'} before saving.`);
        } else if (err.status >= 500) {
          setSubmitError("Couldn't save. Try again.");
        } else {
          setSubmitError(err.message);
        }
      } else {
        setSubmitError("Couldn't save. Try again.");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runSubmit(onSave);
  };

  const updateQuestion = (index: number, updater: (q: EditorQuestion) => EditorQuestion) => {
    markDirty();
    setQuestions((prev) => prev.map((item, i) => (i === index ? updater(item) : item)));
  };

  const moveQuestion = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= questions.length) return;
    markDirty();
    setQuestions((prev) => {
      const next = [...prev];
      const temp = next[index]!;
      next[index] = next[target]!;
      next[target] = temp;
      return next;
    });
  };

  const handleCancelClick = () => {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    onCancel();
  };

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 px-4 py-8">
      <div className="mx-auto max-w-3xl">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-3xl font-bold text-white">{isEdit ? 'Edit quiz' : 'Create quiz'}</h1>
        </div>

        {summaryError && (
          <div role="alert" className="mb-4 rounded-xl border border-rose-700 bg-rose-950/60 px-4 py-3 text-sm text-rose-200">
            {summaryError}
          </div>
        )}

        {submitError && (
          <div role="alert" className="mb-4 rounded-xl border border-rose-700 bg-rose-950/60 px-4 py-3 text-sm text-rose-200">
            {submitError}
          </div>
        )}

        {deletedConflict && onSaveAsNew && (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-700 bg-amber-950/60 px-4 py-3 text-sm text-amber-200">
            <span>This quiz was deleted. Save as a new quiz?</span>
            <button
              type="button"
              disabled={saving}
              onClick={() => void runSubmit(onSaveAsNew)}
              className="min-h-[44px] rounded-lg bg-amber-600 hover:bg-amber-500 px-4 py-2 font-semibold text-slate-950 cursor-pointer"
            >
              Save as new quiz
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-6">
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-5">
            <label htmlFor="quiz-title-input" className="block text-sm font-medium text-slate-200 mb-1.5">
              Quiz title
            </label>
            <input
              id="quiz-title-input"
              ref={setRef('title')}
              type="text"
              value={title}
              maxLength={MAX_QUIZ_TITLE_LENGTH}
              onChange={(e) => {
                markDirty();
                setTitle(e.target.value);
              }}
              aria-invalid={Boolean(fieldErrors.title)}
              aria-describedby={fieldErrors.title ? 'err-title' : undefined}
              className="w-full rounded-lg bg-slate-800 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
            />
            <div className="mt-1 flex justify-between text-xs">
              {fieldErrors.title ? (
                <span id="err-title" className="text-rose-400">
                  {fieldErrors.title}
                </span>
              ) : (
                <span />
              )}
              {title.length >= Math.floor(MAX_QUIZ_TITLE_LENGTH * 0.8) && (
                <span className="text-slate-400 tabular-nums">
                  {title.length}/{MAX_QUIZ_TITLE_LENGTH}
                </span>
              )}
            </div>
          </div>

          <div className="space-y-4">
            {questions.map((q, qIdx) => {
              const promptKey = `questions.${qIdx}.prompt`;
              const optionsListKey = `questions.${qIdx}.options`;
              const timerKey = `questions.${qIdx}.timeLimitSec`;

              return (
                <section
                  key={q.clientKey}
                  aria-label={`Question ${qIdx + 1}`}
                  className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-base font-semibold text-white">Question {qIdx + 1}</h2>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-label={`Move question ${qIdx + 1} up`}
                        disabled={qIdx === 0}
                        onClick={() => moveQuestion(qIdx, -1)}
                        className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
                      >
                        Move up
                      </button>
                      <button
                        type="button"
                        aria-label={`Move question ${qIdx + 1} down`}
                        disabled={qIdx === questions.length - 1}
                        onClick={() => moveQuestion(qIdx, 1)}
                        className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
                      >
                        Move down
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove question ${qIdx + 1}`}
                        disabled={questions.length <= 1}
                        onClick={() => {
                          markDirty();
                          setQuestions((prev) => prev.filter((_, i) => i !== qIdx));
                        }}
                        className="min-h-[44px] rounded-lg border border-rose-800/70 bg-rose-950/50 hover:bg-rose-900/60 disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-rose-200 cursor-pointer"
                      >
                        Remove
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor={`prompt-${q.clientKey}`}
                      className="block text-sm font-medium text-slate-200 mb-1"
                    >
                      Question {qIdx + 1} prompt
                    </label>
                    <textarea
                      id={`prompt-${q.clientKey}`}
                      ref={setRef(promptKey)}
                      rows={2}
                      value={q.prompt}
                      maxLength={MAX_PROMPT_LENGTH}
                      onChange={(e) => {
                        const value = e.target.value;
                        updateQuestion(qIdx, (curr) => ({ ...curr, prompt: value }));
                      }}
                      aria-invalid={Boolean(fieldErrors[promptKey])}
                      aria-describedby={fieldErrors[promptKey] ? `err-${promptKey}` : undefined}
                      className="w-full rounded-lg bg-slate-800 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
                    />
                    <div className="mt-1 flex justify-between text-xs">
                      {fieldErrors[promptKey] ? (
                        <span id={`err-${promptKey}`} className="text-rose-400">
                          {fieldErrors[promptKey]}
                        </span>
                      ) : (
                        <span />
                      )}
                      {q.prompt.length >= Math.floor(MAX_PROMPT_LENGTH * 0.8) && (
                        <span className="text-slate-400 tabular-nums">
                          {q.prompt.length}/{MAX_PROMPT_LENGTH}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-slate-200">Options (select one correct answer)</span>
                      {q.options.length < MAX_OPTIONS_PER_QUESTION && (
                        <button
                          type="button"
                          onClick={() =>
                            updateQuestion(qIdx, (curr) => ({
                              ...curr,
                              options: [...curr.options, ''],
                            }))
                          }
                          className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-1 text-xs font-medium text-indigo-300 cursor-pointer"
                        >
                          Add option
                        </button>
                      )}
                    </div>

                    {q.options.map((opt, optIdx) => {
                      const letter = LETTERS[optIdx]!;
                      const optKey = `questions.${qIdx}.options.${optIdx}`;
                      return (
                        <div key={optIdx} className="space-y-1">
                          <div className="flex items-center gap-2">
                            <input
                              type="radio"
                              name={`correct-${q.clientKey}`}
                              checked={q.correctIndex === optIdx}
                              aria-label={`Mark option ${letter} correct`}
                              onChange={() =>
                                updateQuestion(qIdx, (curr) => ({ ...curr, correctIndex: optIdx }))
                              }
                              className="h-5 w-5 accent-emerald-500 cursor-pointer"
                            />
                            <label htmlFor={`opt-${q.clientKey}-${optIdx}`} className="sr-only">
                              Question {qIdx + 1} option {letter}
                            </label>
                            <input
                              id={`opt-${q.clientKey}-${optIdx}`}
                              ref={setRef(optKey)}
                              type="text"
                              value={opt}
                              maxLength={MAX_OPTION_LENGTH}
                              placeholder={`Option ${letter}`}
                              onChange={(e) => {
                                const val = e.target.value;
                                updateQuestion(qIdx, (curr) => ({
                                  ...curr,
                                  options: curr.options.map((o, i) => (i === optIdx ? val : o)),
                                }));
                              }}
                              aria-invalid={Boolean(fieldErrors[optKey])}
                              aria-describedby={fieldErrors[optKey] ? `err-${optKey}` : undefined}
                              className="flex-1 rounded-lg bg-slate-800 border border-slate-700 px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
                            />
                            <button
                              type="button"
                              aria-label={`Remove option ${letter} from question ${qIdx + 1}`}
                              disabled={q.options.length <= MIN_OPTIONS_PER_QUESTION}
                              onClick={() =>
                                updateQuestion(qIdx, (curr) => {
                                  const nextOptions = curr.options.filter((_, i) => i !== optIdx);
                                  let nextCorrect = curr.correctIndex;
                                  if (optIdx === curr.correctIndex) {
                                    nextCorrect = 0;
                                  } else if (optIdx < curr.correctIndex) {
                                    nextCorrect = curr.correctIndex - 1;
                                  }
                                  return {
                                    ...curr,
                                    options: nextOptions,
                                    correctIndex: nextCorrect,
                                  };
                                })
                              }
                              className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 px-3 py-1.5 text-xs text-slate-300 cursor-pointer"
                            >
                              Remove
                            </button>
                          </div>
                          <div className="pl-7 flex justify-between text-xs">
                            {fieldErrors[optKey] ? (
                              <span id={`err-${optKey}`} className="text-rose-400">
                                {fieldErrors[optKey]}
                              </span>
                            ) : (
                              <span />
                            )}
                            {opt.length >= Math.floor(MAX_OPTION_LENGTH * 0.8) && (
                              <span className="text-slate-400 tabular-nums">
                                {opt.length}/{MAX_OPTION_LENGTH}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {fieldErrors[optionsListKey] && (
                      <p className="text-xs text-rose-400">{fieldErrors[optionsListKey]}</p>
                    )}
                  </div>

                  <div>
                    <span className="block text-sm font-medium text-slate-200 mb-2">Time limit (seconds)</span>
                    <div className="flex flex-wrap items-center gap-2">
                      {TIME_CHIPS.map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          aria-pressed={q.timeLimitSec === sec}
                          onClick={() => updateQuestion(qIdx, (curr) => ({ ...curr, timeLimitSec: sec }))}
                          className={`min-h-[44px] rounded-lg px-3 py-1.5 text-sm font-medium border cursor-pointer ${
                            q.timeLimitSec === sec
                              ? 'bg-indigo-600 border-indigo-500 text-white'
                              : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                          }`}
                        >
                          {sec}s
                        </button>
                      ))}
                      <label htmlFor={`timer-${q.clientKey}`} className="sr-only">
                        Question {qIdx + 1} custom time limit
                      </label>
                      <input
                        id={`timer-${q.clientKey}`}
                        ref={setRef(timerKey)}
                        type="number"
                        min={MIN_TIME_LIMIT_SEC}
                        max={MAX_TIME_LIMIT_SEC}
                        value={Number.isNaN(q.timeLimitSec) ? '' : q.timeLimitSec}
                        onChange={(e) => {
                          const raw = e.target.valueAsNumber;
                          const rounded = Number.isNaN(raw) ? 0 : Math.round(raw);
                          updateQuestion(qIdx, (curr) => ({ ...curr, timeLimitSec: rounded }));
                        }}
                        aria-invalid={Boolean(fieldErrors[timerKey])}
                        className="w-24 min-h-[44px] rounded-lg bg-slate-800 border border-slate-700 px-3 py-1.5 text-white tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-400"
                      />
                    </div>
                    {fieldErrors[timerKey] && (
                      <p className="mt-1 text-xs text-rose-400">{fieldErrors[timerKey]}</p>
                    )}
                  </div>
                </section>
              );
            })}
          </div>

          {questions.length < MAX_QUESTIONS_PER_QUIZ && (
            <button
              type="button"
              onClick={() => {
                markDirty();
                setQuestions((prev) => [...prev, makeEmptyQuestion()]);
              }}
              className="w-full min-h-[44px] rounded-xl border border-dashed border-slate-700 bg-slate-900/50 hover:bg-slate-900 py-3 text-sm font-medium text-indigo-300 cursor-pointer"
            >
              Add question
            </button>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            {confirmDiscard ? (
              <div className="flex items-center gap-2">
                <span className="text-sm text-amber-200">Discard changes?</span>
                <button
                  type="button"
                  onClick={onCancel}
                  className="min-h-[44px] rounded-lg bg-amber-600 hover:bg-amber-500 px-3 py-2 text-sm font-semibold text-slate-950 cursor-pointer"
                >
                  Discard
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-200 cursor-pointer"
                >
                  Keep editing
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleCancelClick}
                className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 cursor-pointer"
              >
                Cancel
              </button>
            )}

            <button
              type="submit"
              disabled={saving}
              className="min-h-[44px] rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-6 py-2 text-sm font-semibold text-white cursor-pointer"
            >
              {saving ? 'Saving...' : 'Save quiz'}
            </button>
          </div>
        </form>
      </div>
    </main>
  );
}

export function QuizEditorPage({ quizId }: { quizId?: string }) {
  const [loadedQuiz, setLoadedQuiz] = useState<QuizRecord | null>(null);
  const [loading, setLoading] = useState(Boolean(quizId));
  const [notFound, setNotFound] = useState(false);
  const [deletedConflict, setDeletedConflict] = useState(false);

  useEffect(() => {
    if (!quizId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setNotFound(false);

    void apiFetch<QuizRecord>(`/api/quizzes/${encodeURIComponent(quizId)}`)
      .then((quiz) => {
        if (!cancelled) {
          setLoadedQuiz(quiz);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setNotFound(true);
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [quizId]);

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6">
        <p className="text-slate-300">Loading quiz...</p>
      </main>
    );
  }

  if (quizId && notFound) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6">
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-8 text-center">
          <h1 className="text-xl font-bold text-white mb-2">Quiz not found</h1>
          <Link
            href="/"
            className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white mt-2"
          >
            Back to dashboard
          </Link>
        </div>
      </main>
    );
  }

  const handleSave = async (input: QuizInput) => {
    if (quizId) {
      try {
        await apiFetch<QuizRecord>(`/api/quizzes/${encodeURIComponent(quizId)}`, {
          method: 'PUT',
          body: JSON.stringify(input),
        });
        navigate('/');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setDeletedConflict(true);
          return;
        }
        throw err;
      }
    } else {
      await apiFetch<QuizRecord>('/api/quizzes', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      navigate('/');
    }
  };

  const handleSaveAsNew = async (input: QuizInput) => {
    await apiFetch<QuizRecord>('/api/quizzes', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    navigate('/');
  };

  return (
    <QuizEditor
      initialQuiz={loadedQuiz ?? undefined}
      isEdit={Boolean(quizId)}
      onSave={handleSave}
      onCancel={() => navigate('/')}
      deletedConflict={deletedConflict}
      onSaveAsNew={handleSaveAsNew}
    />
  );
}
