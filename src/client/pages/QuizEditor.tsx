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
import { clearImportDraft, peekImportDraft, type StoredImportDraft } from '../lib/quizCsv.js';
import { Link, navigate } from '../lib/router.js';
import { toast } from '../lib/toast.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';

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
  /** Resolves 'not_saved' when the save did not happen (e.g. quiz deleted elsewhere), so edits stay protected. */
  onSave: (input: QuizInput) => Promise<void | 'not_saved'>;
  onCancel: () => void;
  deletedConflict?: boolean;
  onSaveAsNew?: (input: QuizInput) => Promise<void | 'not_saved'>;
  /** Set when the quiz came from a spreadsheet import: shown as unsaved, with problems highlighted. */
  importInfo?: { fileName: string; notes: string[] };
}

export function QuizEditor({
  initialQuiz,
  isEdit = false,
  onSave,
  onCancel,
  deletedConflict = false,
  onSaveAsNew,
  importInfo,
}: QuizEditorProps) {
  const [title, setTitle] = useState(initialQuiz?.title ?? '');
  useDocumentTitle(isEdit ? `Edit: ${initialQuiz?.title ?? 'quiz'}` : 'New quiz');
  const [questions, setQuestions] = useState<EditorQuestion[]>(() => toEditorQuestions(initialQuiz));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // An imported draft isn't saved anywhere yet, so leaving must warn from the start.
  const [dirty, setDirty] = useState(Boolean(importInfo));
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

  const runSubmit = async (fn: (input: QuizInput) => Promise<void | 'not_saved'>) => {
    setSubmitError(null);
    const validated = validateAndFocus(toPayload());
    if (!validated) return;

    setSaving(true);
    try {
      const result = await fn(validated);
      if (result !== 'not_saved') setDirty(false);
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
          const firstKey = pathKey(err.details[0]!.path);
          const target =
            fieldRefs.current[firstKey] ?? fieldRefs.current[firstKey.replace(/\.options$/, '.options.0')];
          target?.focus();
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

  // Imported drafts: highlight anything that needs fixing right away instead of waiting for Save.
  useEffect(() => {
    if (importInfo) validateAndFocus(toPayload());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once for the initial draft
  }, []);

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
    <main className="bg-paper text-ink px-3 py-6 sm:px-6 sm:py-10">
      <div className="mx-auto max-w-3xl">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-3xl uppercase text-ink sm:text-4xl">
            {isEdit ? 'Edit quiz' : importInfo ? 'Review import' : 'Create quiz'}
          </h1>
        </div>

        {importInfo && (
          <section
            aria-label="Import summary"
            className="mb-5 border-[3px] border-ink bg-sky p-4 shadow-brutal-sm motion-safe:animate-enter"
          >
            <p className="font-bold">
              Imported {questions.length} {questions.length === 1 ? 'question' : 'questions'} from{' '}
              <span className="break-all">{importInfo.fileName}</span>. Nothing is saved yet: check everything, then
              click Save quiz.
            </p>
            {importInfo.notes.length > 0 && (
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm font-semibold">
                {importInfo.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
          </section>
        )}

        {summaryError && (
          <div role="alert" className="mb-4 rounded-xl border-2 border-ink bg-blush px-4 py-3 text-sm text-danger">
            {summaryError}
          </div>
        )}

        {submitError && (
          <div role="alert" className="mb-4 rounded-xl border-2 border-ink bg-blush px-4 py-3 text-sm text-danger">
            {submitError}
          </div>
        )}

        {deletedConflict && onSaveAsNew && (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-ink bg-sun-soft px-4 py-3 text-sm text-ink">
            <span>This quiz was deleted. Save as a new quiz?</span>
            <button
              type="button"
              disabled={saving}
              onClick={() => void runSubmit(onSaveAsNew)}
              className="min-h-[44px] border-2 border-ink bg-sun hover:bg-sun-soft px-4 py-2 font-bold text-ink cursor-pointer shadow-brutal-sm"
            >
              Save as new quiz
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-6">
          <div className="border-[3px] border-ink bg-card p-4 shadow-brutal sm:p-5">
            <label htmlFor="quiz-title-input" className="block text-sm font-medium text-ink mb-1.5">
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
              className="w-full rounded-lg bg-white border-2 border-ink px-3 py-2 text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
            />
            <div className="mt-1 flex justify-between text-xs">
              {fieldErrors.title ? (
                <span id="err-title" className="text-danger">
                  {fieldErrors.title}
                </span>
              ) : (
                <span />
              )}
              {title.length >= Math.floor(MAX_QUIZ_TITLE_LENGTH * 0.8) && (
                <span className="text-muted tabular-nums">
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
                  className="border-[3px] border-ink bg-card p-4 space-y-4 shadow-brutal sm:p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="bg-ink px-2.5 py-1 text-base uppercase text-card">Question {qIdx + 1}</h2>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-label={`Move question ${qIdx + 1} up`}
                        disabled={qIdx === 0}
                        onClick={() => moveQuestion(qIdx, -1)}
                        className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-ink cursor-pointer"
                      >
                        Move up
                      </button>
                      <button
                        type="button"
                        aria-label={`Move question ${qIdx + 1} down`}
                        disabled={qIdx === questions.length - 1}
                        onClick={() => moveQuestion(qIdx, 1)}
                        className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-ink cursor-pointer"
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
                        className="min-h-[44px] border-2 border-ink bg-card hover:bg-blush disabled:opacity-40 px-3 py-1.5 text-xs font-bold text-danger cursor-pointer"
                      >
                        Remove
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor={`prompt-${q.clientKey}`}
                      className="block text-sm font-medium text-ink mb-1"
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
                      className="w-full rounded-lg bg-white border-2 border-ink px-3 py-2 text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
                    />
                    <div className="mt-1 flex justify-between text-xs">
                      {fieldErrors[promptKey] ? (
                        <span id={`err-${promptKey}`} className="text-danger">
                          {fieldErrors[promptKey]}
                        </span>
                      ) : (
                        <span />
                      )}
                      {q.prompt.length >= Math.floor(MAX_PROMPT_LENGTH * 0.8) && (
                        <span className="text-muted tabular-nums">
                          {q.prompt.length}/{MAX_PROMPT_LENGTH}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-ink">Options (select one correct answer)</span>
                      {q.options.length < MAX_OPTIONS_PER_QUESTION && (
                        <button
                          type="button"
                          onClick={() =>
                            updateQuestion(qIdx, (curr) => ({
                              ...curr,
                              options: [...curr.options, ''],
                            }))
                          }
                          className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun px-3 py-1 text-xs font-medium text-ink cursor-pointer"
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
                              className="h-5 w-5 accent-ink cursor-pointer"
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
                              aria-describedby={
                                [
                                  fieldErrors[optKey] ? `err-${optKey}` : '',
                                  fieldErrors[optionsListKey] ? `err-${optionsListKey}` : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ') || undefined
                              }
                              className="flex-1 rounded-lg bg-white border-2 border-ink px-3 py-2 text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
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
                              className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun disabled:opacity-40 px-3 py-1.5 text-xs text-muted cursor-pointer"
                            >
                              Remove
                            </button>
                          </div>
                          <div className="pl-7 flex justify-between text-xs">
                            {fieldErrors[optKey] ? (
                              <span id={`err-${optKey}`} className="text-danger">
                                {fieldErrors[optKey]}
                              </span>
                            ) : (
                              <span />
                            )}
                            {opt.length >= Math.floor(MAX_OPTION_LENGTH * 0.8) && (
                              <span className="text-muted tabular-nums">
                                {opt.length}/{MAX_OPTION_LENGTH}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {fieldErrors[optionsListKey] && (
                      <p id={`err-${optionsListKey}`} className="text-xs text-danger">
                        {fieldErrors[optionsListKey]}
                      </p>
                    )}
                  </div>

                  <div>
                    <span className="block text-sm font-medium text-ink mb-2">Time limit (seconds)</span>
                    <div className="flex flex-wrap items-center gap-2">
                      {TIME_CHIPS.map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          aria-pressed={q.timeLimitSec === sec}
                          onClick={() => updateQuestion(qIdx, (curr) => ({ ...curr, timeLimitSec: sec }))}
                          className={`min-h-[44px] min-w-[52px] px-3 py-1.5 text-sm font-bold border-2 tabular-nums cursor-pointer ${
                            q.timeLimitSec === sec
                              ? 'bg-ink border-ink text-card'
                              : 'bg-card border-ink text-ink hover:bg-sun'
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
                          // Keep NaN while the field is empty so it can be cleared and retyped;
                          // validation reports it as a timer error on save.
                          const rounded = Number.isNaN(raw) ? Number.NaN : Math.round(raw);
                          updateQuestion(qIdx, (curr) => ({ ...curr, timeLimitSec: rounded }));
                        }}
                        aria-invalid={Boolean(fieldErrors[timerKey])}
                        aria-describedby={fieldErrors[timerKey] ? `err-${timerKey}` : undefined}
                        className="w-24 min-h-[44px] rounded-lg bg-white border-2 border-ink px-3 py-1.5 text-ink tabular-nums focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
                      />
                    </div>
                    {fieldErrors[timerKey] && (
                      <p id={`err-${timerKey}`} className="mt-1 text-xs text-danger">
                        {fieldErrors[timerKey]}
                      </p>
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
              className="w-full min-h-[44px] rounded-xl border-[3px] border-dashed border-ink bg-card hover:bg-sun-soft py-3 font-display text-sm uppercase text-ink cursor-pointer"
            >
              Add question
            </button>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            {confirmDiscard ? (
              <div className="flex items-center gap-2">
                <span className="text-sm text-ink">Discard changes?</span>
                <button
                  type="button"
                  onClick={onCancel}
                  className="min-h-[44px] border-2 border-ink bg-tomato hover:bg-tomato-soft px-3 py-2 text-sm font-bold text-ink cursor-pointer shadow-brutal-sm"
                >
                  Discard
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="min-h-[44px] border-2 border-ink bg-card hover:bg-sun px-3 py-2 text-sm font-semibold text-ink cursor-pointer"
                >
                  Keep editing
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleCancelClick}
                className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-medium text-ink cursor-pointer"
              >
                Cancel
              </button>
            )}

            <button
              type="submit"
              disabled={saving}
              className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft disabled:opacity-50 px-6 py-2 font-display text-base uppercase text-ink cursor-pointer border-[3px] border-ink shadow-brutal-sm"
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
  const [loadError, setLoadError] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  // A spreadsheet import hands its draft over via ?import; a stale draft without the flag is dropped.
  const [importDraft] = useState<StoredImportDraft | null>(() => {
    if (quizId) return null;
    if (!new URLSearchParams(window.location.search).has('import')) {
      clearImportDraft();
      return null;
    }
    const draft = peekImportDraft();
    if (!draft) return null;
    // JSON turns NaN into null; restore it so the editor flags the unreadable time.
    return {
      ...draft,
      quiz: {
        ...draft.quiz,
        questions: draft.quiz.questions.map((q) => ({
          ...q,
          timeLimitSec: typeof q.timeLimitSec === 'number' ? q.timeLimitSec : Number.NaN,
        })),
      },
    };
  });

  useEffect(() => {
    if (!quizId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setNotFound(false);
    setLoadError(false);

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
        } else {
          // Network, 5xx or 401: never fall through to an empty editor in edit mode,
          // or a save would PUT blank content over the real quiz.
          setLoadError(true);
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [quizId, reloadNonce]);

  // After the passcode overlay unlocks, retry a load that failed with 401.
  useEffect(() => {
    if (!quizId) return;
    const onUnlocked = () => setReloadNonce((n) => n + 1);
    window.addEventListener('livequiz:passcode-unlocked', onUnlocked);
    return () => window.removeEventListener('livequiz:passcode-unlocked', onUnlocked);
  }, [quizId]);

  if (loading) {
    return (
      <main className="min-h-[60vh] flex items-center justify-center p-6">
        <p className="text-muted">Loading quiz...</p>
      </main>
    );
  }

  if (quizId && notFound) {
    return (
      <main className="min-h-[60vh] flex items-center justify-center p-6">
        <div className="rounded-xl border-2 border-ink bg-card p-8 text-center">
          <h1 className="text-xl font-bold text-ink mb-2">Quiz not found</h1>
          <Link
            href="/"
            className="min-h-[44px] inline-flex items-center rounded-lg bg-sun px-4 py-2 text-sm font-semibold text-ink mt-2 border-2 border-ink shadow-brutal-sm font-bold"
          >
            Back to dashboard
          </Link>
        </div>
      </main>
    );
  }

  if (quizId && loadError) {
    return (
      <main className="min-h-[60vh] flex items-center justify-center p-6">
        <div className="rounded-xl border-2 border-ink bg-card p-8 text-center space-y-3">
          <h1 className="text-xl font-bold text-ink">Couldn&apos;t load this quiz.</h1>
          <div className="flex justify-center gap-2">
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-4 py-2 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
            >
              Retry
            </button>
            <Link
              href="/"
              className="min-h-[44px] inline-flex items-center rounded-lg border-2 border-ink px-4 py-2 text-sm text-ink"
            >
              Back to dashboard
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const handleSave = async (input: QuizInput): Promise<void | 'not_saved'> => {
    if (quizId) {
      try {
        await apiFetch<QuizRecord>(`/api/quizzes/${encodeURIComponent(quizId)}`, {
          method: 'PUT',
          body: JSON.stringify(input),
        });
        toast('Quiz saved');
        navigate('/');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setDeletedConflict(true);
          return 'not_saved';
        }
        throw err;
      }
    } else {
      await apiFetch<QuizRecord>('/api/quizzes', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      clearImportDraft();
      toast(importDraft ? 'Imported quiz saved' : 'Quiz created');
      navigate('/');
    }
  };

  const handleSaveAsNew = async (input: QuizInput) => {
    await apiFetch<QuizRecord>('/api/quizzes', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    toast('Saved as a new quiz');
    navigate('/');
  };

  return (
    <QuizEditor
      initialQuiz={loadedQuiz ?? importDraft?.quiz ?? undefined}
      isEdit={Boolean(quizId)}
      onSave={handleSave}
      onCancel={() => {
        clearImportDraft();
        navigate('/');
      }}
      importInfo={importDraft ? { fileName: importDraft.fileName, notes: importDraft.notes } : undefined}
      deletedConflict={deletedConflict}
      onSaveAsNew={handleSaveAsNew}
    />
  );
}
