import { Check, Users } from 'lucide-react';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type {
  HostFinishedPayload,
  HostHydrationSnapshot,
  HostQuestionPayload,
  HostRevealPayload,
  LobbyPlayerView,
  LobbyUpdatePayload,
  QuestionProgressPayload,
} from '../../domain/types.js';
import { CountdownTimer } from '../components/CountdownTimer.js';
import { LeaderboardTable } from '../components/LeaderboardTable.js';
import { OptionBadge } from '../components/OptionGrid.js';
import { QrShareCard } from '../components/QrShareCard.js';
import { ApiError, apiFetch } from '../lib/api.js';
import { getErrorMessage } from '../lib/errors.js';
import { Link, navigate } from '../lib/router.js';
import { clearHostSession, getHostSession, setHostSession } from '../lib/session.js';
import { emitWithTimeout, getSocket } from '../lib/socket.js';

type HostView =
  | 'noToken'
  | 'connecting'
  | 'lobby'
  | 'active'
  | 'reveal'
  | 'finished'
  | 'gone'
  | 'replaced';

interface HostStageState {
  view: HostView;
  quizId: string;
  quizTitle: string;
  totalQuestions: number;
  players: LobbyPlayerView[];
  playerCount: number;
  maxPlayers: number;
  activeQuestion: HostQuestionPayload | null;
  reveal: HostRevealPayload | null;
  finished: HostFinishedPayload | null;
  goneMessage: string;
}

type HostAction =
  | { type: 'no_token' }
  | { type: 'hydrate'; snapshot: HostHydrationSnapshot }
  | { type: 'lobby_update'; payload: LobbyUpdatePayload }
  | { type: 'question_show'; payload: HostQuestionPayload }
  | { type: 'progress'; payload: QuestionProgressPayload }
  | { type: 'reveal'; payload: HostRevealPayload }
  | { type: 'finished'; payload: HostFinishedPayload }
  | { type: 'gone'; message: string }
  | { type: 'replaced' };

const INITIAL_HOST_STATE: HostStageState = {
  view: 'connecting',
  quizId: '',
  quizTitle: '',
  totalQuestions: 0,
  players: [],
  playerCount: 0,
  maxPlayers: 50,
  activeQuestion: null,
  reveal: null,
  finished: null,
  goneMessage: '',
};

function hostReducer(state: HostStageState, action: HostAction): HostStageState {
  switch (action.type) {
    case 'no_token':
      return { ...state, view: 'noToken' };
    case 'hydrate': {
      const s = action.snapshot;
      const base = {
        ...state,
        quizId: s.quizId,
        quizTitle: s.quizTitle,
        totalQuestions: s.totalQuestions,
        players: s.players,
        playerCount: s.playerCount,
        maxPlayers: s.maxPlayers,
      };
      if (s.phase === 'LOBBY') return { ...base, view: 'lobby' };
      if (s.phase === 'QUESTION_ACTIVE' && s.activeQuestion) {
        return { ...base, view: 'active', activeQuestion: s.activeQuestion };
      }
      if (s.phase === 'QUESTION_REVEAL' && s.reveal) {
        return { ...base, view: 'reveal', reveal: s.reveal };
      }
      if (s.phase === 'FINISHED' && s.finished) {
        return { ...base, view: 'finished', finished: s.finished };
      }
      return base;
    }
    case 'lobby_update':
      return {
        ...state,
        quizTitle: action.payload.quizTitle,
        players: action.payload.players,
        playerCount: action.payload.playerCount,
        maxPlayers: action.payload.maxPlayers,
      };
    case 'question_show':
      return {
        ...state,
        view: 'active',
        activeQuestion: action.payload,
      };
    case 'progress':
      if (
        state.view !== 'active' ||
        !state.activeQuestion ||
        state.activeQuestion.questionIndex !== action.payload.questionIndex
      ) {
        return state;
      }
      return {
        ...state,
        activeQuestion: {
          ...state.activeQuestion,
          answeredCount: action.payload.answeredCount,
          connectedPlayerCount: action.payload.connectedPlayerCount,
          registeredPlayerCount: action.payload.registeredPlayerCount,
        },
      };
    case 'reveal':
      return {
        ...state,
        view: 'reveal',
        reveal: action.payload,
      };
    case 'finished':
      return {
        ...state,
        view: 'finished',
        finished: action.payload,
      };
    case 'gone':
      return { ...state, view: 'gone', goneMessage: action.message };
    case 'replaced':
      return { ...state, view: 'replaced' };
  }
}

export function HostLiveStage({ roomCode }: { roomCode: string }) {
  const code = roomCode.toUpperCase();
  const [state, dispatch] = useReducer(hostReducer, INITIAL_HOST_STATE);
  const [socketConnected, setSocketConnected] = useState<boolean>(() => getSocket().connected);
  const [publicBaseUrl, setPublicBaseUrl] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState(false);
  const [confirmKickId, setConfirmKickId] = useState<string | null>(null);
  const [confirmEndRoom, setConfirmEndRoom] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const replacedRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    void apiFetch<{ publicBaseUrl: string | null }>('/api/host/status')
      .then((s) => setPublicBaseUrl(s.publicBaseUrl))
      .catch(() => {});
  }, []);

  const rejoinHost = useCallback(async () => {
    const stored = getHostSession(code);
    if (!stored) {
      dispatch({ type: 'no_token' });
      return;
    }
    if (replacedRef.current) return;

    try {
      const ack = await emitWithTimeout(getSocket(), 'host:join', {
        roomCode: code,
        hostToken: stored.hostToken,
      });
      if (!ack.ok) {
        if (ack.error.code === 'ROOM_NOT_FOUND' || ack.error.code === 'UNAUTHORIZED_HOST') {
          clearHostSession(code);
          dispatch({ type: 'gone', message: `Room ${code} no longer exists.` });
          return;
        }
        setErrorBanner(getErrorMessage(ack.error.code, ack.error.message));
        return;
      }
      dispatch({ type: 'hydrate', snapshot: ack.data });
    } catch {
      // Wait for next socket connect
    }
  }, [code]);

  useEffect(() => {
    const stored = getHostSession(code);
    if (!stored) {
      dispatch({ type: 'no_token' });
      return;
    }

    const socket = getSocket();
    setSocketConnected(socket.connected);

    const onConnect = () => {
      setSocketConnected(true);
      if (!replacedRef.current) void rejoinHost();
    };
    const onDisconnect = () => setSocketConnected(false);
    const onLobbyUpdate = (p: LobbyUpdatePayload) => dispatch({ type: 'lobby_update', payload: p });
    const onHostShow = (p: HostQuestionPayload) => dispatch({ type: 'question_show', payload: p });
    const onProgress = (p: QuestionProgressPayload) => dispatch({ type: 'progress', payload: p });
    const onReveal = (p: HostRevealPayload) => dispatch({ type: 'reveal', payload: p });
    const onFinished = (p: HostFinishedPayload) => dispatch({ type: 'finished', payload: p });
    const onClosed = () => {
      clearHostSession(code);
      dispatch({ type: 'gone', message: `Room ${code} no longer exists.` });
    };
    const onReplaced = () => {
      replacedRef.current = true;
      dispatch({ type: 'replaced' });
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('room:lobby_update', onLobbyUpdate);
    socket.on('question:host_show', onHostShow);
    socket.on('question:progress', onProgress);
    socket.on('question:reveal', onReveal);
    socket.on('game:finished', onFinished);
    socket.on('room:closed', onClosed);
    socket.on('session:replaced', onReplaced);

    if (socket.connected) {
      void rejoinHost();
    }

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('room:lobby_update', onLobbyUpdate);
      socket.off('question:host_show', onHostShow);
      socket.off('question:progress', onProgress);
      socket.off('question:reveal', onReveal);
      socket.off('game:finished', onFinished);
      socket.off('room:closed', onClosed);
      socket.off('session:replaced', onReplaced);
    };
  }, [code, rejoinHost]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [state.view, state.activeQuestion?.questionIndex]);

  const runHostCommand = useCallback(
    async (event: 'host:start' | 'host:end_question' | 'host:next' | 'host:close_room') => {
      const stored = getHostSession(code);
      if (!stored || pendingAction || !socketConnected) return;
      setPendingAction(true);
      setErrorBanner(null);
      try {
        const ack = await emitWithTimeout(getSocket(), event, {
          roomCode: code,
          hostToken: stored.hostToken,
        });
        if (!ack.ok) {
          if (ack.error.code === 'INVALID_PHASE') {
            return; // Silent ignore per features §2.2
          }
          setErrorBanner(getErrorMessage(ack.error.code, ack.error.message));
          return;
        }
        if (event === 'host:close_room') {
          clearHostSession(code);
          navigate('/');
        }
      } catch {
        setErrorBanner("Can't reach the server. Try again.");
      } finally {
        setPendingAction(false);
      }
    },
    [code, pendingAction, socketConnected],
  );

  const handleKick = async (playerId: string) => {
    const stored = getHostSession(code);
    if (!stored || pendingAction || !socketConnected) return;
    setPendingAction(true);
    try {
      const ack = await emitWithTimeout(getSocket(), 'host:kick', {
        roomCode: code,
        hostToken: stored.hostToken,
        playerId,
      });
      setConfirmKickId(null);
      if (!ack.ok && ack.error.code !== 'PLAYER_NOT_FOUND') {
        setErrorBanner(getErrorMessage(ack.error.code, ack.error.message));
      }
    } finally {
      setPendingAction(false);
    }
  };

  const handleHostAgain = async () => {
    if (!state.quizId || pendingAction) return;
    setPendingAction(true);
    setErrorBanner(null);
    try {
      const res = await apiFetch<{ roomCode: string; hostToken: string }>('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ quizId: state.quizId }),
      });
      setHostSession(res.roomCode, res.hostToken);
      navigate(`/host/live/${res.roomCode}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'QUIZ_NOT_FOUND') {
        setErrorBanner('This quiz no longer exists.');
      } else if (err instanceof ApiError) {
        setErrorBanner(getErrorMessage(err.code, err.message));
      } else {
        setErrorBanner("Couldn't start new room.");
      }
    } finally {
      setPendingAction(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'p' && (state.view === 'active' || state.view === 'reveal')) {
        event.preventDefault();
        setDrawerOpen((open) => !open);
        return;
      }
      if (key === 'n') {
        if (state.view === 'lobby' && state.playerCount >= 1) {
          event.preventDefault();
          void runHostCommand('host:start');
        } else if (state.view === 'active') {
          event.preventDefault();
          void runHostCommand('host:end_question');
        } else if (state.view === 'reveal') {
          event.preventDefault();
          void runHostCommand('host:next');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [runHostCommand, state.playerCount, state.view]);

  const renderRosterChips = () => (
    <ul className="flex flex-wrap gap-2">
      {state.players.map((p) => (
        <li
          key={p.playerId}
          className={`group rounded-xl border px-3 py-2 flex items-center gap-2 text-sm ${
            p.connected ? 'border-slate-700 bg-slate-800 text-white' : 'border-slate-800 bg-slate-900 text-slate-400'
          }`}
        >
          <span
            className={`h-2.5 w-2.5 rounded-full ${p.connected ? 'bg-emerald-400' : 'bg-slate-600'}`}
            aria-hidden="true"
          />
          <span className="font-medium break-words [overflow-wrap:anywhere]">{p.displayName}</span>
          {!p.connected && <span className="text-xs text-slate-500">offline</span>}
          {state.view !== 'finished' && (
            confirmKickId === p.playerId ? (
              <span className="inline-flex items-center gap-1 ml-1">
                <span className="text-xs text-rose-200">Remove {p.displayName}?</span>
                <button
                  type="button"
                  disabled={pendingAction}
                  onClick={() => void handleKick(p.playerId)}
                  className="rounded bg-rose-600 hover:bg-rose-500 px-2 py-0.5 text-xs font-semibold text-white cursor-pointer"
                >
                  Remove
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmKickId(null)}
                  className="rounded bg-slate-700 px-2 py-0.5 text-xs text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                aria-label={`Remove ${p.displayName}`}
                onClick={() => setConfirmKickId(p.playerId)}
                className="ml-1 rounded px-1.5 py-0.5 text-xs text-rose-300 hover:bg-rose-950 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100 cursor-pointer"
              >
                ×
              </button>
            )
          )}
        </li>
      ))}
    </ul>
  );

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 px-4 py-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <span className="rounded-lg bg-slate-800 px-3 py-1 font-mono font-bold text-indigo-300">{code}</span>
            <span className="text-sm font-medium text-slate-300">{state.quizTitle}</span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                socketConnected ? 'bg-emerald-950 text-emerald-300' : 'bg-amber-950 text-amber-300'
              }`}
            >
              {socketConnected ? 'Connected' : 'Reconnecting...'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(state.view === 'active' || state.view === 'reveal') && (
              <button
                type="button"
                onClick={() => setDrawerOpen((o) => !o)}
                className="min-h-[44px] inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-2 text-sm text-slate-200 cursor-pointer"
              >
                <Users className="h-4 w-4" aria-hidden="true" />
                <span className="tabular-nums">
                  Players ({state.playerCount}/{state.maxPlayers})
                </span>
              </button>
            )}

            <span
              title="Shortcuts: N for primary action, P to toggle players drawer"
              className="hidden sm:inline-flex items-center justify-center h-9 w-9 rounded-lg border border-slate-800 text-xs text-slate-400"
            >
              ?
            </span>

            {state.view !== 'noToken' && state.view !== 'gone' && state.view !== 'replaced' && (
              confirmEndRoom ? (
                <div className="flex items-center gap-2 rounded-lg border border-rose-800 bg-rose-950/60 px-3 py-1.5 text-xs">
                  <span className="text-rose-200">End this room for everyone? Players will be disconnected.</span>
                  <button
                    type="button"
                    disabled={pendingAction}
                    onClick={() => void runHostCommand('host:close_room')}
                    className="rounded bg-rose-600 hover:bg-rose-500 px-2.5 py-1 font-semibold text-white cursor-pointer"
                  >
                    End room
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmEndRoom(false)}
                    className="rounded bg-slate-800 px-2.5 py-1 text-slate-200 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!socketConnected || pendingAction}
                  onClick={() => {
                    if (state.view === 'finished') {
                      void runHostCommand('host:close_room');
                    } else {
                      setConfirmEndRoom(true);
                    }
                  }}
                  className="min-h-[44px] rounded-lg border border-rose-800/70 bg-rose-950/40 hover:bg-rose-900/50 px-3 py-2 text-sm text-rose-200 cursor-pointer"
                >
                  End room
                </button>
              )
            )}
          </div>
        </header>

        {errorBanner && (
          <div role="alert" className="rounded-xl border border-rose-700 bg-rose-950/60 px-4 py-3 text-sm text-rose-200">
            {errorBanner}
          </div>
        )}

        {drawerOpen && (state.view === 'active' || state.view === 'reveal') && (
          <section aria-label="Players drawer" className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-200">
              Roster ({state.playerCount} / {state.maxPlayers})
            </h2>
            {state.players.length === 0 ? (
              <p className="text-sm text-slate-400">No players registered.</p>
            ) : (
              renderRosterChips()
            )}
          </section>
        )}

        {state.view === 'noToken' && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              Host token not found for room {code}
            </h1>
            <Link
              href="/"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white"
            >
              Back to dashboard
            </Link>
          </div>
        )}

        {state.view === 'connecting' && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-8 text-center">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              Connecting to room {code}...
            </h1>
          </div>
        )}

        {state.view === 'gone' && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              {state.goneMessage || `Room ${code} no longer exists.`}
            </h1>
            <Link
              href="/"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white"
            >
              Back to dashboard
            </Link>
          </div>
        )}

        {state.view === 'replaced' && (
          <div className="rounded-2xl border border-amber-700 bg-slate-900 p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              This room is now being hosted from another tab or window.
            </h1>
            <button
              type="button"
              onClick={() => {
                replacedRef.current = false;
                void rejoinHost();
              }}
              className="min-h-[44px] rounded-lg bg-indigo-600 hover:bg-indigo-500 px-5 py-2.5 text-sm font-semibold text-white cursor-pointer"
            >
              Host from this tab instead
            </button>
          </div>
        )}

        {state.view === 'lobby' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            <div className="space-y-4">
              <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 text-center space-y-2">
                <p className="text-sm uppercase tracking-wider text-slate-400">Room code</p>
                <h1
                  ref={headingRef}
                  tabIndex={-1}
                  className="text-6xl sm:text-[6rem] leading-none font-mono font-extrabold tracking-widest text-white outline-none"
                >
                  {code}
                </h1>
              </div>
              <QrShareCard roomCode={code} publicBaseUrl={publicBaseUrl} />
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-5">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-bold text-white tabular-nums">
                  {state.playerCount} / {state.maxPlayers} players
                </h2>
                <button
                  type="button"
                  disabled={state.playerCount < 1 || !socketConnected || pendingAction}
                  onClick={() => void runHostCommand('host:start')}
                  className="min-h-[48px] rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-6 py-2.5 text-base font-bold text-white cursor-pointer"
                >
                  {pendingAction ? 'Starting...' : 'Start quiz'}
                </button>
              </div>
              {state.playerCount < 1 && (
                <p className="text-sm text-slate-400">Need at least 1 player to start.</p>
              )}
              {state.players.length > 0 && renderRosterChips()}
            </div>
          </div>
        )}

        {state.view === 'active' && state.activeQuestion && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-sm font-semibold text-indigo-300 tabular-nums">
                  Question {state.activeQuestion.questionIndex + 1} of {state.activeQuestion.totalQuestions}
                </p>
                <p className="text-2xl font-bold text-white tabular-nums">
                  {state.activeQuestion.answeredCount} / {state.activeQuestion.registeredPlayerCount} answered
                </p>
                <p className="text-xs text-slate-400 tabular-nums">
                  {state.activeQuestion.connectedPlayerCount} online
                </p>
              </div>

              <button
                type="button"
                disabled={!socketConnected || pendingAction}
                onClick={() => void runHostCommand('host:end_question')}
                className="min-h-[44px] rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 px-5 py-2.5 text-sm font-bold text-slate-950 cursor-pointer"
              >
                End question
              </button>
            </div>

            <CountdownTimer
              timeLimitMs={state.activeQuestion.timeLimitMs}
              remainingMs={state.activeQuestion.remainingMs}
              resetKey={state.activeQuestion.questionIndex}
            />

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
              <h1 ref={headingRef} tabIndex={-1} className="text-3xl font-bold text-white break-words outline-none">
                {state.activeQuestion.prompt}
              </h1>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {state.activeQuestion.options.map((opt, idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-slate-700 bg-slate-900 p-4 flex items-center gap-3 text-lg font-semibold text-white"
                >
                  <OptionBadge index={idx} />
                  <span className="break-words [overflow-wrap:anywhere]">{opt}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {state.view === 'reveal' && state.reveal && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-white outline-none">
                Question {state.reveal.questionIndex + 1} of {state.reveal.totalQuestions}: Results
              </h1>
              <button
                type="button"
                disabled={!socketConnected || pendingAction}
                onClick={() => void runHostCommand('host:next')}
                className="min-h-[48px] rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-6 py-2.5 text-base font-bold text-white cursor-pointer"
              >
                {state.reveal.questionIndex + 1 >= state.reveal.totalQuestions
                  ? 'Show final results'
                  : 'Next question'}
              </button>
            </div>

            <p className="text-lg text-slate-200 break-words">{state.reveal.prompt}</p>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
              {(() => {
                const denom =
                  state.reveal.optionCounts.reduce((sum, n) => sum + n, 0) + state.reveal.unansweredCount;
                const letters = ['A', 'B', 'C', 'D'];
                return (
                  <>
                    {state.reveal.options.map((opt, idx) => {
                      const votes = state.reveal!.optionCounts[idx] ?? 0;
                      const pct = denom > 0 ? Math.round((votes / denom) * 100) : 0;
                      const isCorrect = idx === state.reveal!.correctIndex;
                      return (
                        <div
                          key={idx}
                          className={`rounded-xl border p-3 space-y-1.5 ${
                            isCorrect
                              ? 'border-emerald-500 bg-emerald-950/40'
                              : 'border-slate-800 bg-slate-950/40 opacity-75'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-sm">
                            <span className="inline-flex items-center gap-2 font-semibold text-white">
                              <OptionBadge index={idx} />
                              <span>
                                {letters[idx]} · {opt} · {votes} {votes === 1 ? 'vote' : 'votes'} ({pct}%)
                              </span>
                            </span>
                            {isCorrect && <Check className="h-5 w-5 text-emerald-400 shrink-0" aria-hidden="true" />}
                          </div>
                          <div className="h-2.5 w-full rounded-full bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full rounded-full motion-safe:transition-[width] ${
                                isCorrect ? 'bg-emerald-500' : 'bg-indigo-500'
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                    <p className="text-xs text-slate-400 tabular-nums">
                      Unanswered: {state.reveal.unansweredCount}
                    </p>
                  </>
                );
              })()}
            </div>

            <div className="space-y-2">
              <h2 className="text-lg font-bold text-white">Top 10 leaderboard</h2>
              <LeaderboardTable entries={state.reveal.leaderboardTop10} showRoundDelta />
            </div>
          </div>
        )}

        {state.view === 'finished' && state.finished && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h1 ref={headingRef} tabIndex={-1} className="text-3xl font-extrabold text-white outline-none">
                  Final results
                </h1>
                <p className="text-sm text-slate-400">{state.finished.quizTitle}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={pendingAction}
                  onClick={() => void handleHostAgain()}
                  className="min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-5 py-2 text-sm font-bold text-white cursor-pointer"
                >
                  Host again
                </button>
                <Link
                  href="/"
                  className="min-h-[44px] inline-flex items-center rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200"
                >
                  Back to dashboard
                </Link>
              </div>
            </div>

            <LeaderboardTable
              entries={state.finished.standings}
              podiumTop3={state.finished.podiumTop3}
              totalQuestions={state.totalQuestions}
              showAccuracy
            />
          </div>
        )}
      </div>
    </main>
  );
}
