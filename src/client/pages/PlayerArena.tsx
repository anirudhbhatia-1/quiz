import { Check, CheckCircle2, Flame, TrendingDown, TrendingUp, X, XCircle } from 'lucide-react';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type {
  PlayerFinishedPayload,
  PlayerHydrationSnapshot,
  PlayerQuestionPayload,
  PlayerRoomStatusPayload,
  PlayerRoundResultPayload,
} from '../../domain/types.js';
import { Confetti } from '../components/Confetti.js';
import { CountdownTimer } from '../components/CountdownTimer.js';
import { LeaderboardTable } from '../components/LeaderboardTable.js';
import { OptionGrid } from '../components/OptionGrid.js';
import { SoundToggle } from '../components/SoundToggle.js';
import { playCue } from '../lib/sound.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';
import { getErrorMessage } from '../lib/errors.js';
import { formatPoints, formatSeconds, formatTotalSeconds } from '../lib/format.js';
import { Link, navigate } from '../lib/router.js';
import { clearPlayerSession, getPlayerSession, hasStorageWarning } from '../lib/session.js';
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
  /** Exit-screen button label (features §6): "Join a room" or "Join another room". */
  exitCta: string;
  rateLimitNote: string | null;
  lateBanner: boolean;
  /** Retryable error when the rejoin command fails or times out (architecture §9.3). */
  joinError: string | null;
}

type Action =
  | { type: 'hydrate'; snapshot: PlayerHydrationSnapshot }
  | { type: 'status'; payload: PlayerRoomStatusPayload }
  | { type: 'question_show'; payload: PlayerQuestionPayload }
  | { type: 'submitting'; optionIndex: number }
  | { type: 'answer_locked'; optionIndex: number; questionIndex: number }
  | { type: 'time_up' }
  | { type: 'rate_limit_reopen'; questionIndex: number }
  | { type: 'round_result'; payload: PlayerRoundResultPayload }
  | { type: 'game_finished'; payload: PlayerFinishedPayload }
  | { type: 'kicked'; reason: string }
  | { type: 'room_closed'; reason: string }
  | { type: 'room_gone'; heading: string }
  | { type: 'join_error'; message: string | null }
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
  exitCta: 'Join a room',
  rateLimitNote: null,
  lateBanner: false,
  joinError: null,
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
        // First hydration after a refresh shows the total directly instead of counting up from 0.
        previousScore: state.view === 'connecting' ? s.totalScore : state.totalScore,
        totalScore: s.totalScore,
        currentRank: s.currentRank,
        rateLimitNote: null,
        joinError: null,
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
      // The last answer auto-closes the round, and the server sends player:round_result
      // before it acks that answer. A late ack must not drag the reveal (or a newer
      // question) back to "Answer locked in".
      if (
        (state.view !== 'submitting' && state.view !== 'question' && state.view !== 'timeUp') ||
        state.currentQuestionIndex !== action.questionIndex
      ) {
        return state;
      }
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
      // Only reopen the same question if we are still waiting on that submit;
      // a countdown expiry, reveal or next question in the meantime wins.
      if (state.view !== 'submitting' || state.currentQuestionIndex !== action.questionIndex) {
        return state;
      }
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
        exitCta: 'Join a room',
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
        exitCta: 'Join a room',
      };
    case 'room_gone':
      return { ...state, view: 'exit', exitHeading: action.heading, exitCta: 'Join another room' };
    case 'join_error':
      return { ...state, joinError: action.message };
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
        dispatch({ type: 'join_error', message: getErrorMessage(ack.error.code, ack.error.message) });
        return;
      }

      dispatch({ type: 'hydrate', snapshot: ack.data.hydration });
    } catch {
      // Ack timeout: the next `connect` retries automatically; if the socket stayed
      // connected, nothing else will, so offer a manual retry.
      if (getSocket().connected) {
        dispatch({ type: 'join_error', message: "Couldn't rejoin the room. Check your connection and try again." });
      }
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
      setLiveStatus('Connected');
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

  // Move focus only when the screen really changes. The question, submitting, locked and
  // time-up states are one screen, so focus stays on the option the player just pressed.
  const focusScreen =
    state.view === 'question' || state.view === 'submitting' || state.view === 'locked' || state.view === 'timeUp'
      ? 'question'
      : state.view;
  useEffect(() => {
    headingRef.current?.focus();
  }, [focusScreen, state.currentQuestionIndex]);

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
    } else if (state.view === 'timeUp') {
      setLiveStatus("Time's up for this question");
    } else if (state.view === 'final' && state.finalResult) {
      setLiveStatus(
        `Game over. You finished rank ${state.finalResult.rank} of ${state.finalResult.totalPlayers} with ${state.finalResult.totalScore} points.`,
      );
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
  }, [state.view, state.lastRoundResult, state.finalResult]);

  useEffect(() => {
    if (state.rateLimitNote) setLiveStatus(state.rateLimitNote);
  }, [state.rateLimitNote]);

  useDocumentTitle(
    state.view === 'final'
      ? `Results · Room ${code}`
      : state.view === 'question' || state.view === 'submitting' || state.view === 'locked' || state.view === 'timeUp'
        ? `Question ${state.currentQuestionIndex + 1} · Room ${code}`
        : `Room ${code}`,
  );

  // Sound cues (players are muted by default). One cue per revealed question / final result.
  const cuedRevealRef = useRef(-1);
  useEffect(() => {
    const r = state.lastRoundResult;
    if (state.view !== 'reveal' || !r || cuedRevealRef.current === r.questionIndex) return;
    cuedRevealRef.current = r.questionIndex;
    playCue('player', r.isCorrect ? 'correct' : 'wrong');
  }, [state.view, state.lastRoundResult]);
  const cuedFinalRef = useRef(false);
  useEffect(() => {
    if (state.view !== 'final' || !state.finalResult || cuedFinalRef.current) return;
    cuedFinalRef.current = true;
    playCue('player', state.finalResult.rank <= 3 ? 'fanfare' : 'reveal');
  }, [state.view, state.finalResult]);

  const handleSelectOption = useCallback(
    async (optionIndex: number) => {
      const stored = getPlayerSession(code);
      if (!stored || !state.activeQuestion || !socketConnected || state.view !== 'question') return;

      const questionIndex = state.activeQuestion.questionIndex;
      dispatch({ type: 'submitting', optionIndex });
      try {
        const ack = await emitWithTimeout(getSocket(), 'player:answer', {
          roomCode: code,
          sessionToken: stored.sessionToken,
          questionIndex: state.activeQuestion.questionIndex,
          optionIndex,
        });

        if (ack.ok) {
          dispatch({ type: 'answer_locked', optionIndex: ack.data.optionIndex, questionIndex });
          return;
        }

        switch (ack.error.code) {
          case 'ALREADY_ANSWERED':
            dispatch({ type: 'answer_locked', optionIndex, questionIndex });
            void rejoin();
            break;
          case 'ANSWER_WINDOW_CLOSED':
            dispatch({ type: 'time_up' });
            break;
          case 'STALE_QUESTION':
          case 'INVALID_PHASE':
            void rejoin();
            break;
          case 'RATE_LIMITED': {
            window.setTimeout(() => dispatch({ type: 'rate_limit_reopen', questionIndex }), 1_000);
            break;
          }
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

  const phaseKey =
    state.view === 'question' || state.view === 'submitting' || state.view === 'locked' || state.view === 'timeUp'
      ? `question-${state.activeQuestion?.questionIndex ?? 0}`
      : state.view === 'reveal'
        ? `reveal-${state.lastRoundResult?.questionIndex ?? 0}`
        : state.view;

  return (
    <main className="min-h-[100dvh] bg-paper text-ink px-3 py-4 sm:px-6 sm:py-8">
      <div className="sr-only" aria-live="polite">
        {liveStatus}
      </div>

      {hasStorageWarning() && (
        <p className="mx-auto max-w-2xl mb-4 rounded-xl border-2 border-ink bg-sun-soft px-4 py-2 text-center text-xs text-ink">
          This browser blocked session storage. Don&apos;t refresh this page or you&apos;ll lose your spot.
        </p>
      )}
      {!socketConnected && state.view !== 'exit' && state.view !== 'replaced' && (
        <div
          aria-hidden="true"
          className="mx-auto max-w-2xl mb-4 rounded-xl border-2 border-ink bg-sun-soft px-4 py-2 text-center text-sm font-medium text-ink"
        >
          Reconnecting...
        </div>
      )}

      {/* Keyed so each phase (and each new question) animates in; locking an answer doesn't re-trigger it. */}
      <div key={phaseKey} className="mx-auto max-w-2xl motion-safe:animate-screen-in">
        {state.view === 'connecting' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              Connecting...
            </h1>
            {state.joinError && (
              <div className="mt-4 space-y-3">
                <p role="alert" className="text-sm text-danger">
                  {state.joinError}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    dispatch({ type: 'join_error', message: null });
                    const socket = getSocket();
                    if (socket.connected) void rejoin();
                    else socket.connect();
                  }}
                  className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-5 py-2.5 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
                >
                  Try again
                </button>
              </div>
            )}
          </div>
        )}

        {state.view === 'lobby' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-6 space-y-5 text-center">
            <div className="flex items-center justify-between text-xs text-muted">
              <span className="border-2 border-ink bg-sun px-2 py-0.5 font-display tracking-[0.12em] text-ink">Room {code}</span>
              <span className="inline-flex items-center gap-2">
                {socketConnected ? 'Connected' : 'Reconnecting...'}
                <SoundToggle role="player" />
              </span>
            </div>
            <h1 ref={headingRef} tabIndex={-1} className="text-3xl uppercase text-ink outline-none">
              {state.quizTitle || 'Quiz Lobby'}
            </h1>
            <div className="border-[3px] border-ink bg-mint p-4 shadow-brutal-sm">
              <p className="font-display text-lg uppercase text-ink">
                You&apos;re in as <span className="break-words [overflow-wrap:anywhere]">{sessionDisplayName}</span>
              </p>
              <p className="text-sm text-muted mt-1 tabular-nums">
                {state.playerCount} / {state.maxPlayers} joined
              </p>
            </div>
            <p className="text-muted">Waiting for the host to start...</p>
            {!state.hostConnected && <p className="text-xs text-warn">Host is reconnecting...</p>}
            <div className="pt-2 border-t-2 border-ink space-y-2">
              <Link
                href="/join"
                onClick={() => {
                  clearPlayerSession(code);
                  // Drop this socket's binding so the host sees the player as offline
                  // and the reserved spot doesn't block the all-answered auto-close.
                  getSocket().disconnect();
                }}
                className="min-h-[44px] inline-flex items-center justify-center border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-semibold text-ink shadow-brutal-sm"
              >
                Leave
              </Link>
              <p className="text-xs text-muted">Your spot stays reserved until the host removes it.</p>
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
                <span className="bg-ink px-2.5 py-1 font-display text-card tabular-nums">
                  Q{state.activeQuestion.questionIndex + 1}/{state.activeQuestion.totalQuestions}
                </span>
                <span className="font-display text-base text-ink tabular-nums">{formatPoints(displayScore)} pts</span>
              </div>

              <CountdownTimer
                timeLimitMs={state.activeQuestion.timeLimitMs}
                remainingMs={state.activeQuestion.remainingMs}
                resetKey={state.activeQuestion.questionIndex}
                onExpire={() => dispatch({ type: 'time_up' })}
              />

              {state.lateBanner && (
                <div className="rounded-xl border-2 border-ink bg-sky px-4 py-2 text-sm text-ink text-center">
                  You joined mid-question. Answer quickly!
                </div>
              )}

              {state.rateLimitNote && (
                <div className="rounded-xl border-2 border-ink bg-sun-soft px-4 py-2 text-sm text-ink text-center">
                  {state.rateLimitNote}
                </div>
              )}

              <div className="border-[3px] border-ink bg-card p-4 sm:p-5">
                <h2
                  ref={headingRef}
                  tabIndex={-1}
                  className="text-xl sm:text-2xl uppercase text-ink leading-tight break-words outline-none"
                >
                  {state.activeQuestion.prompt}
                </h2>
              </div>

              <OptionGrid
                options={state.activeQuestion.options}
                disabled={state.view !== 'question' || !socketConnected}
                selectedIndex={state.selectedOptionIndex}
                pending={state.view === 'submitting'}
                onSelect={(idx) => void handleSelectOption(idx)}
              />

              {state.view === 'submitting' && (
                <p className="text-center text-sm font-semibold text-ink">Submitting...</p>
              )}
              {state.view === 'locked' && (
                <div className="border-[3px] border-ink bg-mint px-4 py-3 text-center font-display text-base uppercase text-ink">
                  Answer locked in
                  <span className="mt-1 block font-sans text-xs normal-case">
                    The right answer shows once everyone has answered or time runs out.
                  </span>
                </div>
              )}
              {state.view === 'timeUp' && (
                <div className="rounded-xl border-2 border-ink bg-card px-4 py-3 text-center text-sm font-semibold text-muted">
                  Time&apos;s up for this question
                  <span className="block mt-1 text-xs font-normal text-muted">Waiting for results...</span>
                </div>
              )}
            </div>
          )}

        {state.view === 'reveal' && state.lastRoundResult && (
          <div className="space-y-5">
            <div className="flex items-center justify-between text-sm">
              <span className="bg-ink px-2.5 py-1 font-display text-card tabular-nums">
                Q{state.lastRoundResult.questionIndex + 1}/{state.lastRoundResult.totalQuestions}
              </span>
              <span className="inline-flex items-center gap-2">
                <span className="font-display text-base text-ink tabular-nums">{formatPoints(displayScore)} pts</span>
                <SoundToggle role="player" />
              </span>
            </div>

            <div
              className={`border-[3px] border-ink p-5 sm:p-6 text-center space-y-2 shadow-brutal motion-safe:animate-pop-in ${
                state.lastRoundResult.isCorrect ? 'bg-mint' : 'bg-blush'
              }`}
            >
              <div className="inline-flex items-center gap-2">
                {state.lastRoundResult.isCorrect ? (
                  <CheckCircle2 className="h-8 w-8 text-ink" aria-hidden="true" />
                ) : (
                  <XCircle className="h-8 w-8 text-ink" aria-hidden="true" />
                )}
                <h1 ref={headingRef} tabIndex={-1} className="text-2xl uppercase text-ink outline-none sm:text-3xl">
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
                <p className="text-sm text-ink tabular-nums">
                  Answered in {formatSeconds(state.lastRoundResult.elapsedMs)}
                </p>
              )}

              <p className="text-base font-semibold text-ink tabular-nums">
                Rank {state.lastRoundResult.rank} of {state.lastRoundResult.totalPlayers} · Total{' '}
                {formatPoints(state.lastRoundResult.totalScore)} pts
              </p>

              {(state.lastRoundResult.streak >= 2 ||
                (state.lastRoundResult.rankChange !== null && state.lastRoundResult.rankChange !== 0)) && (
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  {state.lastRoundResult.streak >= 2 && (
                    <span className="inline-flex items-center gap-1 border-2 border-ink bg-peach px-3 py-1 text-sm font-bold text-ink motion-safe:animate-bump">
                      <Flame className="h-4 w-4" aria-hidden="true" />
                      {state.lastRoundResult.streak} in a row
                    </span>
                  )}
                  {state.lastRoundResult.rankChange !== null && state.lastRoundResult.rankChange > 0 && (
                    <span className="inline-flex items-center gap-1 border-2 border-ink bg-mint px-3 py-1 text-sm font-bold text-ink">
                      <TrendingUp className="h-4 w-4" aria-hidden="true" />
                      Up {state.lastRoundResult.rankChange} {state.lastRoundResult.rankChange === 1 ? 'place' : 'places'}
                    </span>
                  )}
                  {state.lastRoundResult.rankChange !== null && state.lastRoundResult.rankChange < 0 && (
                    <span className="inline-flex items-center gap-1 border-2 border-ink bg-blush px-3 py-1 text-sm font-bold text-ink">
                      <TrendingDown className="h-4 w-4" aria-hidden="true" />
                      Down {-state.lastRoundResult.rankChange}{' '}
                      {state.lastRoundResult.rankChange === -1 ? 'place' : 'places'}
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-5 space-y-3">
              <p className="text-sm text-muted">{state.lastRoundResult.prompt}</p>
              <ul className="space-y-2">
                {state.lastRoundResult.options.map((opt, idx) => {
                  const isRight = idx === state.lastRoundResult!.correctIndex;
                  const isPicked = idx === state.lastRoundResult!.selectedOptionIndex;
                  return (
                    <li
                      key={idx}
                      className={`border-ink px-4 py-2.5 flex items-center justify-between gap-2 text-sm ${
                        isRight
                          ? 'border-[3px] bg-mint text-ink font-bold'
                          : isPicked
                            ? 'border-2 bg-blush text-ink font-semibold'
                            : 'border-2 bg-card text-muted'
                      }`}
                    >
                      <span className="break-words [overflow-wrap:anywhere]">{opt}</span>
                      <span className="shrink-0 inline-flex items-center gap-1">
                        {isPicked && <span className="text-xs">(Your pick)</span>}
                        {isRight && (
                          <>
                            <span className="text-xs">Correct</span>
                            <Check className="h-4 w-4 text-success" aria-hidden="true" />
                          </>
                        )}
                        {isPicked && !isRight && <X className="h-4 w-4 text-danger" aria-hidden="true" />}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            <p className="text-center text-sm text-muted">
              {state.hostConnected ? 'Waiting for host to advance...' : 'Host is reconnecting...'}
            </p>
          </div>
        )}

        {state.view === 'final' && state.finalResult && (
          <div className="space-y-6">
            {state.finalResult.rank <= 3 && <Confetti burstKey="final" />}
            <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-6 text-center space-y-2">
              <p className="text-xs uppercase tracking-wider text-ink font-bold">{state.quizTitle}</p>
              <h1 ref={headingRef} tabIndex={-1} className="text-4xl uppercase text-ink tabular-nums outline-none">
                Rank {state.finalResult.rank} of {state.finalResult.totalPlayers}
              </h1>
              <p className="inline-block border-[3px] border-ink bg-sun px-3 py-1 font-display text-2xl text-ink tabular-nums">
                {formatPoints(state.finalResult.totalScore)} pts
              </p>
              <p className="text-sm text-muted tabular-nums">
                {state.finalResult.correctCount} / {state.finalResult.totalQuestions} correct ·{' '}
                {formatTotalSeconds(state.finalResult.totalCorrectResponseMs)} total response time
              </p>
              {(state.finalResult.bestStreak >= 2 || state.finalResult.fastestCorrectMs !== null) && (
                <p className="text-sm text-muted tabular-nums">
                  {state.finalResult.bestStreak >= 2 && <>Best streak: {state.finalResult.bestStreak} in a row</>}
                  {state.finalResult.bestStreak >= 2 && state.finalResult.fastestCorrectMs !== null && ' · '}
                  {state.finalResult.fastestCorrectMs !== null && (
                    <>Fastest answer: {formatSeconds(state.finalResult.fastestCorrectMs)}</>
                  )}
                </p>
              )}
              {state.finalResult.rank <= 3 && (
                <p className="font-display text-lg uppercase text-ink">
                  {state.finalResult.rank === 1 ? 'Champion!' : 'You made the podium!'}
                </p>
              )}
              {state.roomClosedInFinal && (
                <p className="pt-2 text-xs text-warn">The host closed this room.</p>
              )}
            </div>

            <LeaderboardTable entries={[]} podiumTop3={state.finalResult.podiumTop3} totalQuestions={state.finalResult.totalQuestions} />
          </div>
        )}

        {state.view === 'replaced' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              You opened this game in another tab.
            </h1>
            <button
              type="button"
              onClick={() => {
                replacedRef.current = false;
                void rejoin();
              }}
              className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-5 py-2.5 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
            >
              Play here instead
            </button>
          </div>
        )}

        {state.view === 'exit' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              {state.exitHeading}
            </h1>
            <Link
              href="/join"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-sun hover:bg-sun-soft px-5 py-2.5 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
            >
              {state.exitCta}
            </Link>
          </div>
        )}
      </div>
    </main>
  );
}
