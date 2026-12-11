import { Check, CheckCircle2, XCircle } from 'lucide-react';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type {
  PlayerFinishedPayload,
  PlayerHydrationSnapshot,
  PlayerQuestionPayload,
  PlayerRoomStatusPayload,
  PlayerRoundResultPayload,
} from '../../domain/types.js';
import { CountdownTimer } from '../components/CountdownTimer.js';
import { LeaderboardTable } from '../components/LeaderboardTable.js';
import { OptionGrid } from '../components/OptionGrid.js';
import { formatPoints, formatSeconds } from '../lib/format.js';
import { Link, navigate } from '../lib/router.js';
import { clearPlayerSession, getPlayerSession } from '../lib/session.js';
import { emitWithTimeout, getSocket } from '../lib/socket.js';

type PlayerView =
  | 'connecting'
  | 'lobby'
  | 'question'
  | 'submitting'
  | 'locked'
  | 'timeUp'
  | 'reveal'
  | 'final'
  | 'exit'
  | 'replaced';

interface PlayerArenaState {
  view: PlayerView;
  quizTitle: string;
  totalQuestions: number;
  playerCount: number;
  maxPlayers: number;
  hostConnected: boolean;
  totalScore: number;
  previousScore: number;
  currentRank: number | null;
  currentQuestionIndex: number;
  revealedQuestionIndex: number;
  activeQuestion: PlayerQuestionPayload | null;
  selectedOptionIndex: number | null;
  lastRoundResult: PlayerRoundResultPayload | null;
  finalResult: PlayerFinishedPayload | null;
  roomClosedInFinal: boolean;
  exitHeading: string;
  rateLimitNote: string | null;
  lateBanner: boolean;
}

type Action =
  | { type: 'hydrate'; snapshot: PlayerHydrationSnapshot }
  | { type: 'status'; payload: PlayerRoomStatusPayload }
  | { type: 'question_show'; payload: PlayerQuestionPayload }
  | { type: 'submitting'; optionIndex: number }
  | { type: 'answer_locked'; optionIndex: number }
  | { type: 'time_up' }
  | { type: 'rate_limit_reopen' }
  | { type: 'round_result'; payload: PlayerRoundResultPayload }
  | { type: 'game_finished'; payload: PlayerFinishedPayload }
  | { type: 'kicked'; reason: string }
  | { type: 'room_closed'; reason: string }
  | { type: 'room_gone'; heading: string }
  | { type: 'replaced' }
  | { type: 'hide_late_banner' }
  | { type: 'clear_rate_note' };

const INITIAL_STATE: PlayerArenaState = {
  view: 'connecting',
  quizTitle: '',
  totalQuestions: 0,
  playerCount: 0,
  maxPlayers: 50,
  hostConnected: true,
  totalScore: 0,
  previousScore: 0,
  currentRank: null,
  currentQuestionIndex: -1,
  revealedQuestionIndex: -1,
  activeQuestion: null,
  selectedOptionIndex: null,
  lastRoundResult: null,
  finalResult: null,
  roomClosedInFinal: false,
  exitHeading: '',
  rateLimitNote: null,
  lateBanner: false,
};

function reducer(state: PlayerArenaState, action: Action): PlayerArenaState {
  switch (action.type) {
    case 'hydrate': {
      const s = action.snapshot;
      const base = {
        ...state,
        quizTitle: s.quizTitle,
        totalQuestions: s.totalQuestions,
        playerCount: s.playerCount,
        maxPlayers: s.maxPlayers,
        hostConnected: s.hostConnected,
        previousScore: state.totalScore,
        totalScore: s.totalScore,
        currentRank: s.currentRank,
        rateLimitNote: null,
      };
      if (s.phase === 'LOBBY') {
        return { ...base, view: 'lobby', currentQuestionIndex: -1 };
      }
      if (s.phase === 'QUESTION_ACTIVE' && s.activeQuestion) {
        const isLate =
          state.view === 'connecting' &&
          (s.activeQuestion.questionIndex > 0 ||
            s.activeQuestion.remainingMs < s.activeQuestion.timeLimitMs - 1000) &&
          !s.hasAnsweredCurrent;
        return {
          ...base,
          view: s.hasAnsweredCurrent ? 'locked' : s.activeQuestion.remainingMs <= 0 ? 'timeUp' : 'question',
          currentQuestionIndex: s.activeQuestion.questionIndex,
          activeQuestion: s.activeQuestion,
          selectedOptionIndex: s.selectedOptionIndex ?? null,
          lateBanner: isLate,
        };
      }
      if (s.phase === 'QUESTION_REVEAL' && s.lastRoundResult) {
        return {
          ...base,
          view: 'reveal',
          currentQuestionIndex: s.lastRoundResult.questionIndex,
          revealedQuestionIndex: s.lastRoundResult.questionIndex,
          lastRoundResult: s.lastRoundResult,
        };
      }
      if (s.phase === 'FINISHED' && s.finalResult) {
        return {
          ...base,
          view: 'final',
          finalResult: s.finalResult,
        };
      }
      return base;
    }
    case 'status': {
      return {
        ...state,
        quizTitle: action.payload.quizTitle,
        playerCount: action.payload.playerCount,
        maxPlayers: action.payload.maxPlayers,
        hostConnected: action.payload.hostConnected,
        view: state.view === 'connecting' && action.payload.phase === 'LOBBY' ? 'lobby' : state.view,
      };
    }
    case 'question_show': {
      const p = action.payload;
      if (p.questionIndex < state.currentQuestionIndex) return state;
      if (p.questionIndex === state.revealedQuestionIndex) return state;
      return {
        ...state,
        view: 'question',
        currentQuestionIndex: p.questionIndex,
        totalQuestions: p.totalQuestions,
        activeQuestion: p,
        selectedOptionIndex: null,
        rateLimitNote: null,
        lateBanner: false,
      };
    }
    case 'submitting':
      return {
        ...state,
        view: 'submitting',
        selectedOptionIndex: action.optionIndex,
        rateLimitNote: null,
      };
    case 'answer_locked':
      return {
        ...state,
        view: 'locked',
        selectedOptionIndex: action.optionIndex,
      };
    case 'time_up':
      if (state.view === 'reveal' || state.view === 'final' || state.view === 'locked') {
        return state;
      }
      return { ...state, view: 'timeUp' };
    case 'rate_limit_reopen':
      return {
        ...state,
        view: 'question',
        selectedOptionIndex: null,
        rateLimitNote: 'Slow down. Try again.',
      };
    case 'round_result': {
      const p = action.payload;
      if (p.questionIndex < state.currentQuestionIndex) return state;
      return {
        ...state,
        view: 'reveal',
        currentQuestionIndex: p.questionIndex,
        revealedQuestionIndex: p.questionIndex,
        previousScore: state.totalScore,
        totalScore: p.totalScore,
        currentRank: p.rank,
        playerCount: p.totalPlayers,
        lastRoundResult: p,
        rateLimitNote: null,
      };
    }
    case 'game_finished':
      return {
        ...state,
        view: 'final',
        finalResult: action.payload,
        totalScore: action.payload.totalScore,
        currentRank: action.payload.rank,
      };
    case 'kicked':
      return {
        ...state,
        view: 'exit',
        exitHeading: action.reason || 'You were removed from this room by the host.',
      };
    case 'room_closed':
      if (state.view === 'final') {
        return { ...state, roomClosedInFinal: true };
      }
      return {
        ...state,
        view: 'exit',
        exitHeading:
          action.reason === 'This room expired.'
            ? 'This room expired.'
            : 'The host ended this session.',
      };
    case 'room_gone':
      return { ...state, view: 'exit', exitHeading: action.heading };
    case 'replaced':
      return { ...state, view: 'replaced' };
    case 'hide_late_banner':
      return { ...state, lateBanner: false };
    case 'clear_rate_note':
      return { ...state, rateLimitNote: null };
  }
}

export function PlayerArena({ roomCode }: { roomCode: string }) {
  const code = roomCode.toUpperCase();
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [socketConnected, setSocketConnected] = useState<boolean>(() => getSocket().connected);
  const [displayScore, setDisplayScore] = useState(0);
  const [liveStatus, setLiveStatus] = useState('');
  const replacedRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const session = getPlayerSession(code);
  const hasSession = session !== null;
  const sessionDisplayName = session?.displayName ?? '';

  const rejoin = useCallback(async () => {
    const stored = getPlayerSession(code);
    if (!stored) {
      navigate(`/join/${code}`, { replace: true });
      return;
    }
    if (replacedRef.current) return;

    try {
      const ack = await emitWithTimeout(getSocket(), 'player:join', {
        roomCode: code,
        sessionToken: stored.sessionToken,
      });

      if (!ack.ok) {
        if (ack.error.code === 'INVALID_SESSION') {
          clearPlayerSession(code);
          try {
            window.sessionStorage.setItem('livequiz:joinNotice', 'Your previous session ended. Join again.');
          } catch {
            // ignore storage errors
          }
          navigate(`/join/${code}`, { replace: true });
          return;
        }
        if (ack.error.code === 'PLAYER_KICKED') {
          clearPlayerSession(code);
          dispatch({ type: 'kicked', reason: 'You were removed from this room by the host.' });
          return;
        }
        if (ack.error.code === 'ROOM_NOT_FOUND') {
          clearPlayerSession(code);
          dispatch({
            type: 'room_gone',
            heading: 'This room no longer exists. It may have ended or the server restarted.',
          });
          return;
        }
        return;
      }

      dispatch({ type: 'hydrate', snapshot: ack.data.hydration });
    } catch {
      // Wait for next socket connect event
    }
  }, [code]);

  useEffect(() => {
    if (!getPlayerSession(code)) {
      navigate(`/join/${code}`, { replace: true });
      return;
    }

    const socket = getSocket();
    setSocketConnected(socket.connected);

    const onConnect = () => {
      setSocketConnected(true);
      if (!replacedRef.current) {
        void rejoin();
      }
    };
    const onDisconnect = () => {
      setSocketConnected(false);
      setLiveStatus('Reconnecting...');
    };
    const onStatus = (p: PlayerRoomStatusPayload) => dispatch({ type: 'status', payload: p });
    const onQuestionShow = (p: PlayerQuestionPayload) => dispatch({ type: 'question_show', payload: p });
    const onRoundResult = (p: PlayerRoundResultPayload) => dispatch({ type: 'round_result', payload: p });
    const onFinished = (p: PlayerFinishedPayload) => dispatch({ type: 'game_finished', payload: p });
    const onKicked = (p: { reason: string }) => {
      clearPlayerSession(code);
      dispatch({ type: 'kicked', reason: p.reason });
    };
    const onClosed = (p: { reason: string }) => {
      clearPlayerSession(code);
      dispatch({ type: 'room_closed', reason: p.reason });
    };
    const onReplaced = () => {
      replacedRef.current = true;
      dispatch({ type: 'replaced' });
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('room:status', onStatus);
    socket.on('question:show', onQuestionShow);
    socket.on('player:round_result', onRoundResult);
    socket.on('player:game_finished', onFinished);
    socket.on('player:kicked', onKicked);
    socket.on('room:closed', onClosed);
    socket.on('session:replaced', onReplaced);

    if (socket.connected) {
      void rejoin();
    }

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('room:status', onStatus);
      socket.off('question:show', onQuestionShow);
      socket.off('player:round_result', onRoundResult);
      socket.off('player:game_finished', onFinished);
      socket.off('player:kicked', onKicked);
      socket.off('room:closed', onClosed);
      socket.off('session:replaced', onReplaced);
    };
  }, [code, rejoin]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [state.view, state.currentQuestionIndex]);

  useEffect(() => {
    if (!state.lateBanner) return;
    const id = window.setTimeout(() => dispatch({ type: 'hide_late_banner' }), 3_000);
    return () => window.clearTimeout(id);
  }, [state.lateBanner]);

  useEffect(() => {
    const start = state.previousScore;
    const end = state.totalScore;
    if (
      start === end ||
      typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setDisplayScore(end);
      return;
    }

    let rafId = 0;
    const startMono = performance.now();
    const duration = 450;
    const step = (now: number) => {
      const progress = Math.min(1, (now - startMono) / duration);
      setDisplayScore(Math.round(start + (end - start) * progress));
      if (progress < 1) {
        rafId = window.requestAnimationFrame(step);
      }
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [state.previousScore, state.totalScore]);

  useEffect(() => {
    if (state.view === 'locked') {
      setLiveStatus('Answer locked in');
    } else if (state.view === 'reveal' && state.lastRoundResult) {
      const r = state.lastRoundResult;
      if (r.isCorrect) {
        setLiveStatus(`Correct! Plus ${r.pointsAwarded} points. Rank ${r.rank} of ${r.totalPlayers}.`);
      } else if (r.selectedOptionIndex === null) {
        setLiveStatus(`Time is up. Zero points. Rank ${r.rank} of ${r.totalPlayers}.`);
      } else {
        setLiveStatus(`Incorrect. Zero points. Rank ${r.rank} of ${r.totalPlayers}.`);
      }
    }
  }, [state.view, state.lastRoundResult]);

  const handleSelectOption = useCallback(
    async (optionIndex: number) => {
      const stored = getPlayerSession(code);
      if (!stored || !state.activeQuestion || !socketConnected || state.view !== 'question') return;

      dispatch({ type: 'submitting', optionIndex });
      try {
        const ack = await emitWithTimeout(getSocket(), 'player:answer', {
          roomCode: code,
          sessionToken: stored.sessionToken,
          questionIndex: state.activeQuestion.questionIndex,
          optionIndex,
        });

        if (ack.ok) {
          dispatch({ type: 'answer_locked', optionIndex: ack.data.optionIndex });
          return;
        }

        switch (ack.error.code) {
          case 'ALREADY_ANSWERED':
            dispatch({ type: 'answer_locked', optionIndex });
            void rejoin();
            break;
          case 'ANSWER_WINDOW_CLOSED':
            dispatch({ type: 'time_up' });
            break;
          case 'STALE_QUESTION':
          case 'INVALID_PHASE':
            void rejoin();
            break;
          case 'RATE_LIMITED':
            window.setTimeout(() => dispatch({ type: 'rate_limit_reopen' }), 1_000);
            break;
          case 'PLAYER_KICKED':
            clearPlayerSession(code);
            dispatch({ type: 'kicked', reason: ack.error.message });
            break;
          case 'INVALID_SESSION':
            clearPlayerSession(code);
            try {
              window.sessionStorage.setItem('livequiz:joinNotice', 'Your previous session ended. Join again.');
            } catch {
              // ignore
            }
            navigate(`/join/${code}`, { replace: true });
            break;
          case 'ROOM_NOT_FOUND':
            clearPlayerSession(code);
            dispatch({ type: 'room_gone', heading: 'This room no longer exists.' });
            break;
        }
      } catch {
        // Ack timeout (5s): keep submitting until reconnect hydration resolves it
      }
    },
    [code, rejoin, socketConnected, state.activeQuestion, state.view],
  );

  if (!hasSession && state.view === 'connecting') {
    return null;
  }

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 px-4 py-6">
      <div className="sr-only" aria-live="polite">
        {liveStatus}
      </div>

      {!socketConnected && state.view !== 'exit' && state.view !== 'replaced' && (
        <div
          role="status"
          className="mx-auto max-w-2xl mb-4 rounded-xl border border-amber-700 bg-amber-950/70 px-4 py-2 text-center text-sm font-medium text-amber-200"
        >
          Reconnecting...
        </div>
      )}

      <div className="mx-auto max-w-2xl">
        {state.view === 'connecting' && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-8 text-center">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              Connecting...
            </h1>
          </div>
        )}

        {state.view === 'lobby' && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-5 text-center">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="font-mono font-bold text-slate-200">Room {code}</span>
              <span>{socketConnected ? 'Connected' : 'Reconnecting...'}</span>
            </div>
            <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-white outline-none">
              {state.quizTitle || 'Quiz Lobby'}
            </h1>
            <div className="rounded-xl bg-slate-800/80 p-4">
              <p className="text-lg font-semibold text-emerald-300">
                You&apos;re in as <span className="break-words [overflow-wrap:anywhere]">{sessionDisplayName}</span>
              </p>
              <p className="text-sm text-slate-300 mt-1 tabular-nums">
                {state.playerCount} / {state.maxPlayers} joined
              </p>
            </div>
            <p className="text-slate-300">Waiting for the host to start...</p>
            {!state.hostConnected && <p className="text-xs text-amber-300">Host is reconnecting...</p>}
            <div className="pt-2 border-t border-slate-800 space-y-2">
              <Link
                href="/join"
                onClick={() => clearPlayerSession(code)}
                className="min-h-[44px] inline-flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-4 py-2 text-sm text-slate-200"
              >
                Leave
              </Link>
              <p className="text-xs text-slate-400">Your spot stays reserved until the host removes it.</p>
            </div>
          </div>
        )}

        {(state.view === 'question' ||
          state.view === 'submitting' ||
          state.view === 'locked' ||
          state.view === 'timeUp') &&
          state.activeQuestion && (
            <div className="space-y-5">
              <h1 className="sr-only">
                Question {state.activeQuestion.questionIndex + 1} of {state.activeQuestion.totalQuestions}
              </h1>

              <div className="flex items-center justify-between text-sm">
                <span className="font-semibold text-slate-300 tabular-nums">
                  Q {state.activeQuestion.questionIndex + 1}/{state.activeQuestion.totalQuestions}
                </span>
                <span className="font-bold text-white tabular-nums">{formatPoints(displayScore)} pts</span>
              </div>

              <CountdownTimer
                timeLimitMs={state.activeQuestion.timeLimitMs}
                remainingMs={state.activeQuestion.remainingMs}
                resetKey={state.activeQuestion.questionIndex}
                onExpire={() => dispatch({ type: 'time_up' })}
              />

              {state.lateBanner && (
                <div className="rounded-xl border border-indigo-700 bg-indigo-950/70 px-4 py-2 text-sm text-indigo-200 text-center">
                  You joined mid-question. Answer quickly!
                </div>
              )}

              {state.rateLimitNote && (
                <div role="alert" className="rounded-xl border border-amber-700 bg-amber-950/70 px-4 py-2 text-sm text-amber-200 text-center">
                  {state.rateLimitNote}
                </div>
              )}

              <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
                <h2
                  ref={headingRef}
                  tabIndex={-1}
                  className="text-xl sm:text-2xl font-bold text-white leading-snug break-words outline-none"
                >
                  {state.activeQuestion.prompt}
                </h2>
              </div>

              <OptionGrid
                options={state.activeQuestion.options}
                disabled={state.view !== 'question' || !socketConnected}
                selectedIndex={state.selectedOptionIndex}
                onSelect={(idx) => void handleSelectOption(idx)}
              />

              {state.view === 'submitting' && (
                <p className="text-center text-sm font-semibold text-indigo-300">Submitting...</p>
              )}
              {state.view === 'locked' && (
                <div className="rounded-xl border border-emerald-700 bg-emerald-950/60 px-4 py-3 text-center text-sm font-semibold text-emerald-200">
                  Answer locked in
                </div>
              )}
              {state.view === 'timeUp' && (
                <div className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-center text-sm font-semibold text-slate-300">
                  Time&apos;s up, waiting for results...
                </div>
              )}
            </div>
          )}

        {state.view === 'reveal' && state.lastRoundResult && (
          <div className="space-y-5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-semibold text-slate-300 tabular-nums">
                Q {state.lastRoundResult.questionIndex + 1}/{state.lastRoundResult.totalQuestions}
              </span>
              <span className="font-bold text-white tabular-nums">{formatPoints(displayScore)} pts</span>
            </div>

            <div
              className={`rounded-2xl border p-6 text-center space-y-2 ${
                state.lastRoundResult.isCorrect
                  ? 'border-emerald-600 bg-emerald-950/60'
                  : 'border-rose-700 bg-rose-950/50'
              }`}
            >
              <div className="inline-flex items-center gap-2">
                {state.lastRoundResult.isCorrect ? (
                  <CheckCircle2 className="h-7 w-7 text-emerald-400" aria-hidden="true" />
                ) : (
                  <XCircle className="h-7 w-7 text-rose-400" aria-hidden="true" />
                )}
                <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-extrabold text-white outline-none">
                  {state.lastRoundResult.isCorrect
                    ? `Correct! +${formatPoints(state.lastRoundResult.pointsAwarded)} pts`
                    : state.lastRoundResult.missedDueToLateJoin
                      ? 'Joined during reveal: 0 pts'
                      : state.lastRoundResult.selectedOptionIndex === null
                        ? "Time's up: 0 pts"
                        : 'Incorrect: 0 pts'}
                </h1>
              </div>

              {state.lastRoundResult.isCorrect && state.lastRoundResult.elapsedMs !== null && (
                <p className="text-sm text-emerald-200 tabular-nums">
                  Answered in {formatSeconds(state.lastRoundResult.elapsedMs)}
                </p>
              )}

              <p className="text-base font-semibold text-slate-100 tabular-nums">
                Rank {state.lastRoundResult.rank} of {state.lastRoundResult.totalPlayers} · Total{' '}
                {formatPoints(state.lastRoundResult.totalScore)} pts
              </p>
            </div>

            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
              <p className="text-sm text-slate-400">{state.lastRoundResult.prompt}</p>
              <ul className="space-y-2">
                {state.lastRoundResult.options.map((opt, idx) => {
                  const isRight = idx === state.lastRoundResult!.correctIndex;
                  const isPicked = idx === state.lastRoundResult!.selectedOptionIndex;
                  return (
                    <li
                      key={idx}
                      className={`rounded-xl border px-4 py-2.5 flex items-center justify-between gap-2 text-sm ${
                        isRight
                          ? 'border-emerald-500 bg-emerald-950/50 text-emerald-100 font-semibold'
                          : isPicked
                            ? 'border-rose-600 bg-rose-950/40 text-rose-200'
                            : 'border-slate-800 bg-slate-950/40 text-slate-400'
                      }`}
                    >
                      <span className="break-words [overflow-wrap:anywhere]">{opt}</span>
                      <span className="shrink-0 inline-flex items-center gap-1">
                        {isPicked && <span className="text-xs">(Your pick)</span>}
                        {isRight && <Check className="h-4 w-4 text-emerald-400" aria-hidden="true" />}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            <p className="text-center text-sm text-slate-400">
              {state.hostConnected ? 'Waiting for host to advance...' : 'Host is reconnecting...'}
            </p>
          </div>
        )}

        {state.view === 'final' && state.finalResult && (
          <div className="space-y-6">
            <div className="rounded-2xl border border-indigo-700 bg-slate-900 p-6 text-center space-y-2">
              <p className="text-xs uppercase tracking-wider text-indigo-300 font-semibold">{state.quizTitle}</p>
              <h1 ref={headingRef} tabIndex={-1} className="text-3xl font-extrabold text-white tabular-nums outline-none">
                Rank {state.finalResult.rank} of {state.finalResult.totalPlayers}
              </h1>
              <p className="text-2xl font-bold text-emerald-300 tabular-nums">
                {formatPoints(state.finalResult.totalScore)} pts
              </p>
              <p className="text-sm text-slate-300 tabular-nums">
                {state.finalResult.correctCount} / {state.finalResult.totalQuestions} correct ·{' '}
                {formatSeconds(state.finalResult.totalCorrectResponseMs)} total response time
              </p>
              {state.roomClosedInFinal && (
                <p className="pt-2 text-xs text-amber-300">The host closed this room.</p>
              )}
            </div>

            <LeaderboardTable entries={[]} podiumTop3={state.finalResult.podiumTop3} totalQuestions={state.finalResult.totalQuestions} />
          </div>
        )}

        {state.view === 'replaced' && (
          <div className="rounded-2xl border border-amber-700 bg-slate-900 p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              You opened this game in another tab.
            </h1>
            <button
              type="button"
              onClick={() => {
                replacedRef.current = false;
                void rejoin();
              }}
              className="min-h-[44px] rounded-lg bg-indigo-600 hover:bg-indigo-500 px-5 py-2.5 text-sm font-semibold text-white cursor-pointer"
            >
              Play here instead
            </button>
          </div>
        )}

        {state.view === 'exit' && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-white outline-none">
              {state.exitHeading}
            </h1>
            <Link
              href="/join"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 hover:bg-indigo-500 px-5 py-2.5 text-sm font-semibold text-white"
            >
              Join another room
            </Link>
          </div>
        )}
      </div>
    </main>
  );
}
