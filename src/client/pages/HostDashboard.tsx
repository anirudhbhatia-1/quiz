import { Download, FileSpreadsheet, Upload } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import type { QuizRecord, QuizSummary } from '../../domain/types.js';
import { ApiError, apiFetch } from '../lib/api.js';
import { getErrorMessage } from '../lib/errors.js';
import { downloadText, slugify } from '../lib/csv.js';
import { formatDuration, formatQuestionCount, formatUpdatedAt } from '../lib/format.js';
import { parseQuizCsv, quizCsvTemplate, stashImportDraft } from '../lib/quizCsv.js';
import { parseQuizFile, toQuizExportFile } from '../lib/quizFile.js';
import { toast } from '../lib/toast.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';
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
  const [notice, setNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  useDocumentTitle('Your quizzes');

  const toSummary = (created: QuizRecord): QuizSummary => ({
    id: created.id,
    title: created.title,
    questionCount: created.questions.length,
    totalTimeSec: created.questions.reduce((sum, q) => sum + q.timeLimitSec, 0),
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  });

  const handleExport = async (quizId: string) => {
    if (busyQuizId) return;
    setBusyQuizId(quizId);
    setActionError(null);
    setNotice(null);
    try {
      const quiz = await apiFetch<QuizRecord>(`/api/quizzes/${encodeURIComponent(quizId)}`);
      downloadText(
        `${slugify(quiz.title)}.livequiz.json`,
        JSON.stringify(toQuizExportFile(quiz), null, 2),
        'application/json',
      );
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) return;
        setActionError(getErrorMessage(err.code, err.message));
        if (err.code === 'QUIZ_NOT_FOUND') void loadQuizzes();
      } else {
        setActionError("Couldn't export quiz.");
      }
    } finally {
      setBusyQuizId(null);
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ''; // allow re-selecting the same file after fixing it
    if (!file) return;
    setActionError(null);
    setNotice(null);
    setImporting(true);
    try {
      // Spreadsheets open in the editor for review; nothing is saved until the host clicks Save.
      if (/\.(csv|tsv|txt)$/i.test(file.name) || /csv|tab-separated/.test(file.type)) {
        const csv = parseQuizCsv(await file.text(), file.name);
        if (!csv.ok) {
          setActionError(csv.message);
          return;
        }
        stashImportDraft({ ...csv.draft, fileName: file.name });
        navigate('/host/quizzes/new?import');
        return;
      }
      const parsed = parseQuizFile(await file.text());
      if (!parsed.ok) {
        setActionError(parsed.message);
        return;
      }
      const created = await apiFetch<QuizRecord>('/api/quizzes', {
        method: 'POST',
        body: JSON.stringify(parsed.quiz),
      });
      setQuizzes((prev) => [toSummary(created), ...prev]);
      setNotice(`Imported "${created.title}".`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) return;
        setActionError(getErrorMessage(err.code, err.message));
      } else {
        setActionError("Couldn't import quiz.");
      }
    } finally {
      setImporting(false);
    }
  };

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
      setQuizzes((prev) => [toSummary(created), ...prev]);
      toast(`Duplicated as "${created.title}"`);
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
      toast('Quiz deleted', 'info');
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
    <main className="bg-paper text-ink px-3 py-6 sm:px-6 sm:py-10">
      <div className="mx-auto max-w-5xl">
        <header className="flex flex-wrap items-end justify-between gap-4 mb-8 border-b-[3px] border-ink pb-6">
          <div>
            <h1 className="text-4xl uppercase leading-none text-ink sm:text-5xl">Your quizzes</h1>
            <p className="text-sm font-medium text-muted mt-2">Host live 50-player synchronized quizzes</p>
            <p className="text-xs text-muted mt-1">
              Import a spreadsheet (CSV, one question per row) or a LiveQuiz export (.json).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv,.tsv,.txt,application/json,.json"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => void handleImportFile(e)}
            />
            <button
              type="button"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[44px] inline-flex items-center gap-2 rounded-lg border-2 border-ink bg-card hover:bg-sun disabled:opacity-50 px-4 py-2 text-sm font-medium text-ink cursor-pointer"
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              {importing ? 'Importing...' : 'Import quiz'}
            </button>
            <button
              type="button"
              onClick={() => {
                downloadText('livequiz-template.csv', quizCsvTemplate(), 'text/csv;charset=utf-8');
                toast('Template downloaded: one question per row');
              }}
              className="min-h-[44px] inline-flex items-center gap-2 border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-medium text-ink cursor-pointer"
            >
              <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
              CSV template
            </button>
            <Link
              href="/join"
              className="min-h-[44px] inline-flex items-center rounded-lg border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-medium text-ink"
            >
              Player join page
            </Link>
            <Link
              href="/host/quizzes/new"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-sun hover:bg-sun-soft px-4 py-2 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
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
                className="flex flex-wrap items-center justify-between gap-2 border-[3px] border-ink bg-mint px-4 py-3 shadow-brutal-sm"
              >
                <span className="text-sm font-medium text-ink">
                  Live room <span className="font-mono font-bold">{session.roomCode}</span>
                </span>
                <Link
                  href={`/host/live/${session.roomCode}`}
                  className="min-h-[44px] inline-flex items-center rounded-lg bg-sea hover:bg-mint px-4 py-1.5 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
                >
                  Resume
                </Link>
              </div>
            ))}
          </div>
        )}

        {notice && (
          <div role="status" className="mb-6 rounded-xl border-2 border-ink bg-mint px-4 py-3 text-sm text-ink">
            {notice}
          </div>
        )}

        {actionError && (
          <div role="alert" className="mb-6 rounded-xl border-2 border-ink bg-blush px-4 py-3 text-sm text-danger">
            {actionError}
          </div>
        )}

        {loading && (
          <div className="space-y-4" aria-label="Loading quizzes">
            {[1, 2].map((n) => (
              <div key={n} className="h-28 bg-sunk border-[3px] border-ink motion-safe:animate-pulse" />
            ))}
          </div>
        )}

        {!loading && loadError && (
          <div className="rounded-xl border-2 border-ink bg-card p-8 text-center">
            <p className="text-ink mb-4">{loadError}</p>
            <button
              type="button"
              onClick={() => void loadQuizzes()}
              className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-4 py-2 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
            >
              Retry
            </button>
          </div>
        )}

        {!loading && !loadError && quizzes.length === 0 && (
          <div className="border-[3px] border-dashed border-ink bg-card p-10 text-center">
            <p className="text-muted mb-4">You don&apos;t have any saved quizzes yet.</p>
            <Link
              href="/host/quizzes/new"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-sun hover:bg-sun-soft px-5 py-2.5 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
            >
              Create your first quiz
            </Link>
          </div>
        )}

        {!loading && !loadError && quizzes.length > 0 && (
          <ul className="space-y-4">
            {quizzes.map((quiz, index) => {
              const isBusy = busyQuizId === quiz.id;
              const confirmingDelete = confirmDeleteId === quiz.id;
              return (
                <li
                  key={quiz.id}
                  className="border-[3px] border-ink bg-card p-4 shadow-brutal flex flex-col lg:flex-row lg:items-center justify-between gap-4 sm:p-5 motion-safe:animate-enter motion-safe:transition-[translate,box-shadow] hover:-translate-x-0.5 hover:-translate-y-0.5 hover:shadow-[8px_8px_0_0_#111]"
                  style={{ animationDelay: `${Math.min(index, 8) * 50}ms` }}
                >
                  <div className="min-w-0">
                    <h2 className="text-xl uppercase leading-tight text-ink break-words">{quiz.title}</h2>
                    <p className="text-sm text-muted mt-1">
                      {formatQuestionCount(quiz.questionCount)} · {formatDuration(quiz.totalTimeSec)} · Updated{' '}
                      {formatUpdatedAt(quiz.updatedAt)}
                    </p>
                  </div>

                  {confirmingDelete ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-sm text-danger mr-1">Delete this quiz?</span>
                      <button
                        type="button"
                        disabled={busyQuizId !== null}
                        onClick={() => void handleDeleteConfirm(quiz.id)}
                        className="min-h-[44px] rounded-lg bg-tomato hover:bg-tomato-soft disabled:opacity-50 px-3 py-2 text-sm font-semibold text-ink cursor-pointer border-2 border-ink font-bold"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        disabled={busyQuizId !== null}
                        onClick={() => setConfirmDeleteId(null)}
                        className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun px-3 py-2 text-sm font-medium text-ink cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={busyQuizId !== null}
                        onClick={() => void handleHostLive(quiz.id)}
                        className="min-h-[44px] bg-sea hover:bg-mint disabled:opacity-50 px-4 py-2 font-display text-sm uppercase text-ink cursor-pointer border-2 border-ink shadow-brutal-sm"
                      >
                        Host live
                      </button>
                      <Link
                        href={`/host/quizzes/${quiz.id}`}
                        className={`min-h-[44px] inline-flex items-center rounded-lg border-2 border-ink bg-card hover:bg-sun px-3 py-2 text-sm font-medium text-ink ${isBusy ? 'pointer-events-none opacity-50' : ''}`}
                      >
                        Edit
                      </Link>
                      <button
                        type="button"
                        disabled={busyQuizId !== null}
                        onClick={() => void handleDuplicate(quiz.id)}
                        className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun disabled:opacity-50 px-3 py-2 text-sm font-medium text-ink cursor-pointer"
                      >
                        Duplicate
                      </button>
                      <button
                        type="button"
                        disabled={busyQuizId !== null}
                        onClick={() => void handleExport(quiz.id)}
                        aria-label={`Export ${quiz.title}`}
                        className="min-h-[44px] inline-flex items-center gap-1.5 rounded-lg border-2 border-ink bg-card hover:bg-sun disabled:opacity-50 px-3 py-2 text-sm font-medium text-ink cursor-pointer"
                      >
                        <Download className="h-4 w-4" aria-hidden="true" />
                        Export
                      </button>
                      <button
                        type="button"
                        disabled={busyQuizId !== null}
                        onClick={() => setConfirmDeleteId(quiz.id)}
                        className="min-h-[44px] border-2 border-ink bg-card hover:bg-blush disabled:opacity-50 px-3 py-2 text-sm font-bold text-danger cursor-pointer"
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
