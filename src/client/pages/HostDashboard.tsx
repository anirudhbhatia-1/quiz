import { useCallback, useEffect, useState } from 'react';
import type { QuizRecord, QuizSummary } from '../../domain/types.js';
import { ApiError, apiFetch } from '../lib/api.js';
import { getErrorMessage } from '../lib/errors.js';
import { formatDuration, formatQuestionCount, formatUpdatedAt } from '../lib/format.js';
import { Link, navigate } from '../lib/router.js';
import { listHostSessions, setHostSession, type StoredHostSession } from '../lib/session.js';

export function HostDashboard() {
  const [quizzes, setQuizzes] = useState<QuizSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyQuizId, setBusyQuizId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [liveSessions, setLiveSessions] = useState<StoredHostSession[]>([]);

  const loadQuizzes = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await apiFetch<QuizSummary[]>('/api/quizzes');
      setQuizzes(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        return;
      }
      setLoadError("Couldn't load quizzes.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLiveSessions(listHostSessions());
    void loadQuizzes();
  }, [loadQuizzes]);

  const handleHostLive = async (quizId: string) => {
    if (busyQuizId) return;
    setBusyQuizId(quizId);
    setActionError(null);
    try {
      const res = await apiFetch<{ roomCode: string; hostToken: string }>('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ quizId }),
      });
      setHostSession(res.roomCode, res.hostToken);
      navigate(`/host/live/${res.roomCode}`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) return;
        setActionError(getErrorMessage(err.code, err.message));
        if (err.code === 'QUIZ_NOT_FOUND') {
          void loadQuizzes();
        }
      } else {
        setActionError("Couldn't start live room. Try again.");
      }
    } finally {
      setBusyQuizId(null);
    }
  };

  const handleDuplicate = async (quizId: string) => {
    if (busyQuizId) return;
    setBusyQuizId(quizId);
    setActionError(null);
    try {
      const created = await apiFetch<QuizRecord>(`/api/quizzes/${encodeURIComponent(quizId)}/duplicate`, {
        method: 'POST',
      });
      const summary: QuizSummary = {
        id: created.id,
        title: created.title,
        questionCount: created.questions.length,
        totalTimeSec: created.questions.reduce((sum, q) => sum + q.timeLimitSec, 0),
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      };
      setQuizzes((prev) => [summary, ...prev]);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) return;
        setActionError(getErrorMessage(err.code, err.message));
        if (err.code === 'QUIZ_NOT_FOUND') void loadQuizzes();
      } else {
        setActionError("Couldn't duplicate quiz.");
      }
    } finally {
      setBusyQuizId(null);
    }
  };

  const handleDeleteConfirm = async (quizId: string) => {
    if (busyQuizId) return;
    setBusyQuizId(quizId);
    setActionError(null);
    try {
      await apiFetch<void>(`/api/quizzes/${encodeURIComponent(quizId)}`, { method: 'DELETE' });
      setQuizzes((prev) => prev.filter((q) => q.id !== quizId));
      setConfirmDeleteId(null);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) return;
        setActionError(getErrorMessage(err.code, err.message));
        if (err.code === 'QUIZ_NOT_FOUND') void loadQuizzes();
      } else {
        setActionError("Couldn't delete quiz.");
      }
    } finally {
      setBusyQuizId(null);
    }
  };

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 px-4 py-8">
      <div className="mx-auto max-w-4xl">
        <header className="flex flex-wrap items-center justify-between gap-4 mb-8">
          <div>
            <h1 className="text-3xl font-bold tracking-tight text-white">Your quizzes</h1>
            <p className="text-sm text-slate-400 mt-1">Host live 50-player synchronized quizzes</p>
          </div>
          <div className="flex items-center gap-3">
            <Link
              href="/join"
              className="min-h-[44px] inline-flex items-center rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200"
            >
              Player join page
            </Link>
            <Link
              href="/host/quizzes/new"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-semibold text-white"
            >
              New quiz
            </Link>
          </div>
        </header>

        {liveSessions.length > 0 && (
          <div className="mb-6 space-y-2">
            {liveSessions.map((session) => (
              <div
                key={session.roomCode}
                className="flex items-center justify-between rounded-xl border border-emerald-700/60 bg-emerald-950/50 px-4 py-3"
              >
                <span className="text-sm font-medium text-emerald-200">
                  Live room <span className="font-mono font-bold">{session.roomCode}</span>
                </span>
                <Link
                  href={`/host/live/${session.roomCode}`}
                  className="min-h-[44px] inline-flex items-center rounded-lg bg-emerald-600 hover:bg-emerald-500 px-4 py-1.5 text-sm font-semibold text-white"
                >
                  Resume
                </Link>
              </div>
            ))}
          </div>
        )}

        {actionError && (
          <div role="alert" className="mb-6 rounded-xl border border-rose-700 bg-rose-950/60 px-4 py-3 text-sm text-rose-200">
            {actionError}
          </div>
        )}

        {loading && (
          <div className="space-y-4" aria-label="Loading quizzes">
            {[1, 2].map((n) => (
              <div key={n} className="h-28 rounded-xl bg-slate-900/80 border border-slate-800 animate-pulse" />
            ))}
          </div>
        )}

        {!loading && loadError && (
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-8 text-center">
            <p className="text-slate-200 mb-4">{loadError}</p>
            <button
              type="button"
              onClick={() => void loadQuizzes()}
              className="min-h-[44px] rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-semibold text-white cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {!loading && !loadError && quizzes.length === 0 && (
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-10 text-center">
            <p className="text-slate-300 mb-4">You don&apos;t have any saved quizzes yet.</p>
            <Link
              href="/host/quizzes/new"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 hover:bg-indigo-500 px-5 py-2.5 text-sm font-semibold text-white"
            >
              Create your first quiz
            </Link>
          </div>
        )}

        {!loading && !loadError && quizzes.length > 0 && (
          <ul className="space-y-4">
            {quizzes.map((quiz) => {
              const isBusy = busyQuizId === quiz.id;
              const confirmingDelete = confirmDeleteId === quiz.id;
              return (
                <li
                  key={quiz.id}
                  className="rounded-xl border border-slate-800 bg-slate-900 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="min-w-0">
                    <h2 className="text-lg font-semibold text-white break-words">{quiz.title}</h2>
                    <p className="text-sm text-slate-400 mt-1">
                      {formatQuestionCount(quiz.questionCount)} · {formatDuration(quiz.totalTimeSec)} · Updated{' '}
                      {formatUpdatedAt(quiz.updatedAt)}
                    </p>
                  </div>

                  {confirmingDelete ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-sm text-rose-200 mr-1">Delete this quiz?</span>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDeleteConfirm(quiz.id)}
                        className="min-h-[44px] rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 px-3 py-2 text-sm font-semibold text-white cursor-pointer"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(null)}
                        className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-2 text-sm font-medium text-slate-200 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleHostLive(quiz.id)}
                        className="min-h-[44px] rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white cursor-pointer"
                      >
                        Host live
                      </button>
                      <Link
                        href={`/host/quizzes/${quiz.id}`}
                        className={`min-h-[44px] inline-flex items-center rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-2 text-sm font-medium text-slate-200 ${isBusy ? 'pointer-events-none opacity-50' : ''}`}
                      >
                        Edit
                      </Link>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDuplicate(quiz.id)}
                        className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 px-3 py-2 text-sm font-medium text-slate-200 cursor-pointer"
                      >
                        Duplicate
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(quiz.id)}
                        className="min-h-[44px] rounded-lg border border-rose-800/70 bg-rose-950/50 hover:bg-rose-900/60 disabled:opacity-50 px-3 py-2 text-sm font-medium text-rose-200 cursor-pointer"
                      >
                        Delete
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </main>
  );
}
