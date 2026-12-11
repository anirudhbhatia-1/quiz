import { Check, Download, Flame, Maximize, Minimize, Target, Users, Zap } from 'lucide-react';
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
import { Avatar } from '../components/Avatar.js';
import { Confetti } from '../components/Confetti.js';
import { CountdownTimer } from '../components/CountdownTimer.js';
import { LeaderboardTable } from '../components/LeaderboardTable.js';
import { OptionBadge, OptionShapeTile, optionFill } from '../components/OptionGrid.js';
import { QrShareCard } from '../components/QrShareCard.js';
import { SoundToggle } from '../components/SoundToggle.js';
import { ApiError, apiFetch } from '../lib/api.js';
import { downloadText, finalResultsCsv, slugify } from '../lib/csv.js';
import { getErrorMessage } from '../lib/errors.js';
import { formatSeconds } from '../lib/format.js';
import { Link, navigate } from '../lib/router.js';
import { clearHostSession, getHostSession, hasStorageWarning, setHostSession } from '../lib/session.js';
import { playCue } from '../lib/sound.js';
import { toast } from '../lib/toast.js';
import { emitWithTimeout, getSocket } from '../lib/socket.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Delay before the podium starts revealing, then between places (3rd -> 2nd -> 1st). */
const PODIUM_STEP_MS = 1_500;

type PendingHostAction = 'start' | 'end_question' | 'next' | 'close_room' | 'kick' | 'host_again';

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

const PENDING_BY_EVENT = {
  'host:start': 'start',
  'host:end_question': 'end_question',
  'host:next': 'next',
  'host:close_room': 'close_room',
} as const satisfies Record<string, PendingHostAction>;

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
      if (state.activeQuestion && action.payload.questionIndex < state.activeQuestion.questionIndex) return state;
      if (state.reveal && action.payload.questionIndex <= state.reveal.questionIndex) return state;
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
      if (state.reveal && action.payload.questionIndex < state.reveal.questionIndex) return state;
      if (state.activeQuestion && action.payload.questionIndex < state.activeQuestion.questionIndex) return state;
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
  // undefined = status not loaded yet; avoids flashing a localhost QR before PUBLIC_URL is known.
  const [publicBaseUrl, setPublicBaseUrl] = useState<string | null | undefined>(undefined);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Which host action is in flight (null = none); drives per-button pending labels (features §2.2).
  const [pendingAction, setPendingAction] = useState<PendingHostAction | null>(null);
  const [joinFailed, setJoinFailed] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [liveStatus, setLiveStatus] = useState('');
  // Podium places shown (0-3). A game that finishes live is revealed 3rd -> 2nd -> 1st;
  // reloading the final screen shows everything at once.
  const [podiumStep, setPodiumStep] = useState(3);
  const finishedLiveRef = useRef(false);
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(document.fullscreenElement));
  const [confirmKickId, setConfirmKickId] = useState<string | null>(null);
  const [confirmEndRoom, setConfirmEndRoom] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const replacedRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    void apiFetch<{ publicBaseUrl: string | null }>('/api/host/status')
      .then((s) => setPublicBaseUrl(s.publicBaseUrl))
      .catch(() => setPublicBaseUrl(null));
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
        setJoinFailed(true);
        return;
      }
      setJoinFailed(false);
      setErrorBanner(null);
      dispatch({ type: 'hydrate', snapshot: ack.data });
    } catch {
      // Ack timeout. The next `connect` retries on its own; if the socket stayed
      // connected nothing will, so offer a manual retry (architecture §9.3).
      if (getSocket().connected) {
        setErrorBanner("Couldn't connect to the room. Check your connection and try again.");
        setJoinFailed(true);
      }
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
    const onFinished = (p: HostFinishedPayload) => {
      // Set the podium step before the view changes so the first final render is already staged.
      finishedLiveRef.current = !prefersReducedMotion();
      setPodiumStep(finishedLiveRef.current ? 0 : 3);
      dispatch({ type: 'finished', payload: p });
    };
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

  useDocumentTitle(
    state.view === 'lobby'
      ? `Lobby ${code}`
      : state.view === 'active' && state.activeQuestion
        ? `Q${state.activeQuestion.questionIndex + 1} · ${code}`
        : state.view === 'reveal'
          ? `Results · ${code}`
          : state.view === 'finished'
            ? `Final results · ${code}`
            : `Room ${code}`,
  );

  // Sound cues (host screen is on by default; it usually drives the room's speakers).
  const prevPlayerCountRef = useRef<number | null>(null);
  useEffect(() => {
    if (state.view === 'lobby' && prevPlayerCountRef.current !== null && state.playerCount > prevPlayerCountRef.current) {
      playCue('host', 'join');
    }
    prevPlayerCountRef.current = state.playerCount;
  }, [state.view, state.playerCount]);
  const cuedQuestionRef = useRef(-1);
  useEffect(() => {
    const q = state.activeQuestion;
    if (state.view !== 'active' || !q || cuedQuestionRef.current === q.questionIndex) return;
    cuedQuestionRef.current = q.questionIndex;
    playCue('host', 'start');
  }, [state.view, state.activeQuestion]);
  const cuedRevealRef = useRef(-1);
  useEffect(() => {
    if (state.view !== 'reveal' || !state.reveal || cuedRevealRef.current === state.reveal.questionIndex) return;
    cuedRevealRef.current = state.reveal.questionIndex;
    playCue('host', 'reveal');
  }, [state.view, state.reveal]);

  // Staged podium reveal for a game that just finished.
  useEffect(() => {
    if (state.view !== 'finished' || !finishedLiveRef.current) return;
    const timers = [1, 2, 3].map((step) =>
      window.setTimeout(() => setPodiumStep((cur) => Math.max(cur, step)), PODIUM_STEP_MS * step),
    );
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [state.view]);
  useEffect(() => {
    if (state.view !== 'finished') return;
    if (podiumStep === 3) playCue('host', 'fanfare');
    else if (podiumStep > 0) playCue('host', 'reveal');
  }, [state.view, podiumStep]);

  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const canFullscreen = typeof document.documentElement.requestFullscreen === 'function' && document.fullscreenEnabled;
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen().catch(() => {});
    }
  }, []);

  // One polite live region for status changes (features §10).
  useEffect(() => {
    if (!socketConnected && state.view !== 'connecting') setLiveStatus('Reconnecting...');
  }, [socketConnected, state.view]);
  useEffect(() => {
    if (state.view === 'lobby') setLiveStatus(`${state.playerCount} of ${state.maxPlayers} players joined`);
  }, [state.view, state.playerCount, state.maxPlayers]);
  useEffect(() => {
    if (state.view === 'active' && state.activeQuestion) {
      setLiveStatus(
        `${state.activeQuestion.answeredCount} of ${state.activeQuestion.registeredPlayerCount} answered`,
      );
    }
  }, [state.view, state.activeQuestion]);
  useEffect(() => {
    if (state.view === 'reveal' && state.reveal) {
      setLiveStatus(`Question ${state.reveal.questionIndex + 1} results`);
    } else if (state.view === 'finished') {
      setLiveStatus('Final results');
    }
  }, [state.view, state.reveal]);

  const runHostCommand = useCallback(
    async (event: 'host:start' | 'host:end_question' | 'host:next' | 'host:close_room') => {
      const stored = getHostSession(code);
      if (!stored || pendingAction || !socketConnected) return;
      setPendingAction(PENDING_BY_EVENT[event]);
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
        setPendingAction(null);
      }
    },
    [code, pendingAction, socketConnected],
  );

  const handleKick = async (playerId: string) => {
    const stored = getHostSession(code);
    if (!stored || pendingAction || !socketConnected) return;
    setPendingAction('kick');
    setErrorBanner(null);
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
    } catch {
      setConfirmKickId(null);
      setErrorBanner("Can't reach the server. Try again.");
    } finally {
      setPendingAction(null);
    }
  };

  const handleHostAgain = async () => {
    if (!state.quizId || pendingAction) return;
    setPendingAction('host_again');
    setErrorBanner(null);
    try {
      const res = await apiFetch<{ roomCode: string; hostToken: string }>('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ quizId: state.quizId }),
      });
      setHostSession(res.roomCode, res.hostToken);
      navigate(`/host/live/${res.roomCode}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // /host/live is not behind PasscodeGate (its hostToken authorizes it), so send the
        // host to the gated dashboard to re-enter the passcode (features §2.1).
        navigate('/');
        return;
      }
      if (err instanceof ApiError && err.code === 'QUIZ_NOT_FOUND') {
        setErrorBanner('This quiz no longer exists.');
      } else if (err instanceof ApiError) {
        setErrorBanner(getErrorMessage(err.code, err.message));
      } else {
        setErrorBanner("Couldn't start new room.");
      }
    } finally {
      setPendingAction(null);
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
      if (key === 'f' && canFullscreen) {
        event.preventDefault();
        toggleFullscreen();
        return;
      }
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
  }, [runHostCommand, state.playerCount, state.view, canFullscreen, toggleFullscreen]);

  const phaseKey =
    state.view === 'active'
      ? `active-${state.activeQuestion?.questionIndex ?? 0}`
      : state.view === 'reveal'
        ? `reveal-${state.reveal?.questionIndex ?? 0}`
        : state.view;

  const renderRosterChips = () => (
    <ul className="flex flex-wrap gap-2">
      {state.players.map((p) => (
        <li
          key={p.playerId}
          className={`group border-2 border-ink pl-2 pr-1 py-1 flex items-center gap-2 text-sm motion-safe:animate-pop-in ${
            p.connected ? 'bg-card text-ink shadow-brutal-sm' : 'bg-sunk text-muted border-dashed'
          }`}
        >
          <span className="relative">
            <Avatar name={p.displayName} size="sm" />
            <span
              className={`absolute -bottom-1 -right-1 h-3 w-3 rounded-full border-2 border-ink ${
                p.connected ? 'bg-success' : 'bg-card'
              }`}
              aria-hidden="true"
            />
          </span>
          <span className="font-semibold break-words [overflow-wrap:anywhere]">{p.displayName}</span>
          {!p.connected && <span className="text-xs text-subtle">offline</span>}
          {state.view !== 'finished' && (
            confirmKickId === p.playerId ? (
              <span className="inline-flex items-center gap-1 ml-1">
                <span className="text-xs text-danger">Remove {p.displayName}?</span>
                <button
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={() => void handleKick(p.playerId)}
                  className="min-h-[44px] rounded bg-tomato hover:bg-tomato-soft px-3 text-xs font-semibold text-ink cursor-pointer border-2 border-ink font-bold"
                >
                  {pendingAction === 'kick' ? 'Removing...' : 'Remove'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmKickId(null)}
                  className="min-h-[44px] border-2 border-ink bg-card px-3 text-xs font-semibold text-ink cursor-pointer"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                aria-label={`Remove ${p.displayName}`}
                onClick={() => setConfirmKickId(p.playerId)}
                className="min-h-[44px] min-w-[44px] text-xl font-bold text-danger hover:bg-blush [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus:opacity-100 cursor-pointer"
              >
                ×
              </button>
            )
          )}
        </li>
      ))}
    </ul>
  );

  const joinHost = (() => {
    try {
      return new URL(publicBaseUrl ?? window.location.origin).host;
    } catch {
      return window.location.host;
    }
  })();

  return (
    <main className="min-h-screen bg-paper text-ink px-3 py-4 sm:px-6 sm:py-6 lg:px-10">
      <div className="sr-only" aria-live="polite">
        {liveStatus}
      </div>
      <div className="mx-auto max-w-7xl space-y-5 sm:space-y-6">
        {hasStorageWarning() && (
          <p className="rounded-xl border-2 border-ink bg-sun-soft px-4 py-2 text-center text-xs text-ink">
            This browser blocked session storage. Don&apos;t refresh this page or you&apos;ll lose host control of this room.
          </p>
        )}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b-[3px] border-ink pb-4">
          <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
            <span className="border-[3px] border-ink bg-sun px-3 py-1 font-display text-lg tracking-[0.16em] text-ink">{code}</span>
            <span className="min-w-0 truncate text-sm font-bold text-ink sm:text-base">{state.quizTitle}</span>
            <span
              className={`inline-flex items-center gap-1.5 border-2 border-ink px-2.5 py-1 text-xs font-bold ${
                socketConnected ? 'bg-mint text-ink' : 'bg-sun-soft text-ink'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${socketConnected ? 'bg-ink' : 'bg-warn motion-safe:animate-pulse'}`}
                aria-hidden="true"
              />
              {socketConnected ? 'Connected' : 'Reconnecting...'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(state.view === 'active' || state.view === 'reveal') && (
              <button
                type="button"
                onClick={() => setDrawerOpen((o) => !o)}
                aria-expanded={drawerOpen}
                className="min-h-[44px] inline-flex items-center gap-2 rounded-lg border-2 border-ink bg-card hover:bg-sun px-3 py-2 text-sm text-ink cursor-pointer"
              >
                <Users className="h-4 w-4" aria-hidden="true" />
                <span className="tabular-nums">
                  Players ({state.playerCount}/{state.maxPlayers})
                </span>
              </button>
            )}

            <SoundToggle role="host" />
            {canFullscreen && (
              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
                title={isFullscreen ? 'Exit full screen (F)' : 'Full screen (F)'}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border-2 border-ink bg-card text-muted hover:bg-sun hover:text-ink cursor-pointer"
              >
                {isFullscreen ? (
                  <Minimize className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <Maximize className="h-5 w-5" aria-hidden="true" />
                )}
              </button>
            )}

            <div className="relative hidden sm:block">
              <button
                type="button"
                aria-label="Keyboard shortcuts"
                aria-expanded={shortcutsOpen}
                onClick={() => setShortcutsOpen((o) => !o)}
                className="min-h-[44px] min-w-[44px] border-2 border-ink bg-card font-display text-sm text-ink hover:bg-sun cursor-pointer"
              >
                ?
              </button>
              {shortcutsOpen && (
                <div className="absolute right-0 z-10 mt-2 w-60 rounded-lg border-[3px] border-ink bg-card p-3 text-xs text-muted shadow-brutal">
                  <p><kbd className="font-mono font-bold text-ink">N</kbd> Start / end question / next</p>
                  <p className="mt-1"><kbd className="font-mono font-bold text-ink">P</kbd> Show or hide players</p>
                  <p className="mt-1"><kbd className="font-mono font-bold text-ink">F</kbd> Full screen</p>
                </div>
              )}
            </div>

            {state.view !== 'noToken' && state.view !== 'gone' && state.view !== 'replaced' && (
              confirmEndRoom ? (
                <div className="flex flex-wrap items-center gap-2 border-2 border-ink bg-blush px-3 py-1.5 text-xs">
                  <span className="font-semibold text-danger">End this room for everyone? Players will be disconnected.</span>
                  <button
                    type="button"
                    disabled={pendingAction !== null}
                    onClick={() => void runHostCommand('host:close_room')}
                    className="min-h-[44px] rounded bg-tomato hover:bg-tomato-soft px-3 py-1 font-semibold text-ink cursor-pointer border-2 border-ink font-bold"
                  >
                    {pendingAction === 'close_room' ? 'Ending...' : 'End room'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmEndRoom(false)}
                    className="min-h-[44px] border-2 border-ink bg-card px-3 py-1 font-semibold text-ink cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!socketConnected || pendingAction !== null}
                  onClick={() => {
                    if (state.view === 'finished') {
                      void runHostCommand('host:close_room');
                    } else {
                      setConfirmEndRoom(true);
                    }
                  }}
                  className="min-h-[44px] border-2 border-ink bg-card hover:bg-blush px-3 py-2 text-sm font-bold text-danger cursor-pointer disabled:opacity-50"
                >
                  End room
                </button>
              )
            )}
          </div>
        </header>

        {errorBanner && (
          <div role="alert" className="rounded-xl border-2 border-ink bg-blush px-4 py-3 text-sm text-danger">
            {errorBanner}
          </div>
        )}

        {drawerOpen && (state.view === 'active' || state.view === 'reveal') && (
          <section aria-label="Players drawer" className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-4 space-y-3">
            <h2 className="text-base uppercase text-ink">
              Roster ({state.playerCount} / {state.maxPlayers})
            </h2>
            {state.players.length === 0 ? (
              <p className="text-sm text-muted">No players registered.</p>
            ) : (
              renderRosterChips()
            )}
          </section>
        )}

        {/* Keyed so each phase (and each new question) animates in; progress updates don't re-trigger it. */}
        <div key={phaseKey} className="motion-safe:animate-screen-in">
        {state.view === 'noToken' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              Host token not found for room {code}
            </h1>
            <Link
              href="/"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-sun px-4 py-2 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
            >
              Back to dashboard
            </Link>
          </div>
        )}

        {state.view === 'connecting' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              Connecting to room {code}...
            </h1>
            {joinFailed && (
              <button
                type="button"
                onClick={() => {
                  setJoinFailed(false);
                  setErrorBanner(null);
                  const socket = getSocket();
                  if (socket.connected) void rejoinHost();
                  else socket.connect();
                }}
                className="mt-4 min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-5 py-2.5 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
              >
                Try again
              </button>
            )}
          </div>
        )}

        {state.view === 'gone' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              {state.goneMessage || `Room ${code} no longer exists.`}
            </h1>
            <Link
              href="/"
              className="min-h-[44px] inline-flex items-center rounded-lg bg-sun px-4 py-2 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
            >
              Back to dashboard
            </Link>
          </div>
        )}

        {state.view === 'replaced' && (
          <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center space-y-4">
            <h1 ref={headingRef} tabIndex={-1} className="text-xl font-bold text-ink outline-none">
              This room is now being hosted from another tab or window.
            </h1>
            <button
              type="button"
              onClick={() => {
                replacedRef.current = false;
                void rejoinHost();
              }}
              className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-5 py-2.5 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
            >
              Host from this tab instead
            </button>
          </div>
        )}

        {state.view === 'lobby' && (
          <div className="grid grid-cols-1 gap-5 sm:gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="space-y-5 sm:space-y-6">
              {/* Container query: the code is sized to its card, not the window, so it never spills out. */}
              <div className="@container space-y-3 border-[3px] border-ink bg-sun p-5 text-center shadow-brutal sm:p-6">
                <p className="font-display text-xs uppercase tracking-[0.2em] text-ink sm:text-sm">
                  Go to <span className="normal-case tracking-normal">{joinHost}/join</span> and enter
                </p>
                <h1
                  ref={headingRef}
                  tabIndex={-1}
                  className="font-display text-[clamp(2rem,14.5cqi,7.5rem)] leading-none tracking-[0.12em] [margin-right:-0.12em] whitespace-nowrap text-ink outline-none"
                >
                  {code}
                </h1>
              </div>
              {publicBaseUrl === undefined ? (
                <div className="h-72 border-[3px] border-ink bg-card shadow-brutal motion-safe:animate-pulse" aria-hidden="true" />
              ) : (
                <QrShareCard roomCode={code} publicBaseUrl={publicBaseUrl} />
              )}
            </div>

            <div className="flex flex-col gap-5 border-[3px] border-ink bg-card p-5 shadow-brutal sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b-[3px] border-ink pb-4">
                <div>
                  <h2 className="font-display text-2xl uppercase text-ink tabular-nums">
                    {state.playerCount} / {state.maxPlayers} players
                  </h2>
                  <p className="mt-1 text-sm text-muted">
                    {state.playerCount < 1 ? 'Need at least 1 player to start.' : 'Start when everyone is in.'}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={state.playerCount < 1 || !socketConnected || pendingAction !== null}
                  onClick={() => void runHostCommand('host:start')}
                  className="min-h-[52px] border-[3px] border-ink bg-sea px-7 py-2.5 font-display text-lg uppercase text-ink shadow-brutal-sm cursor-pointer hover:bg-mint disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {pendingAction === 'start' ? 'Starting...' : 'Start quiz'}
                </button>
              </div>
              {state.players.length > 0 ? (
                renderRosterChips()
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 border-[3px] border-dashed border-ink/40 px-4 py-10 text-center">
                  <Users className="h-8 w-8 text-muted" aria-hidden="true" />
                  <p className="font-display text-lg uppercase text-ink">Waiting for players</p>
                  <p className="max-w-xs text-sm text-muted">
                    Players scan the QR code or enter the code on their phone. Their names show up here.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {state.view === 'active' && state.activeQuestion && (
          <div className="space-y-5 lg:space-y-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="bg-ink px-3 py-1.5 font-display text-sm uppercase tracking-wide text-card tabular-nums sm:text-base">
                Question {state.activeQuestion.questionIndex + 1} of {state.activeQuestion.totalQuestions}
              </p>
              <button
                type="button"
                disabled={!socketConnected || pendingAction !== null}
                onClick={() => void runHostCommand('host:end_question')}
                className="min-h-[48px] border-[3px] border-ink bg-tomato hover:bg-tomato-soft disabled:opacity-50 px-5 py-2.5 font-display text-base uppercase text-ink cursor-pointer shadow-brutal-sm"
              >
                {pendingAction === 'end_question' ? 'Ending...' : 'End question'}
              </button>
            </div>

            <h1
              ref={headingRef}
              tabIndex={-1}
              className="font-display text-3xl uppercase leading-[1.05] text-ink break-words outline-none sm:text-4xl lg:text-5xl 2xl:text-6xl"
            >
              {state.activeQuestion.prompt}
            </h1>

            <CountdownTimer
              timeLimitMs={state.activeQuestion.timeLimitMs}
              remainingMs={state.activeQuestion.remainingMs}
              resetKey={state.activeQuestion.questionIndex}
              onSecond={(sec) => {
                if (sec > 0 && sec <= 5) playCue('host', 'tick');
                else if (sec === 0) playCue('host', 'timeUp');
              }}
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 lg:gap-5">
              {state.activeQuestion.options.map((opt, idx) => (
                <div
                  key={idx}
                  className={`flex min-h-[76px] items-center gap-4 border-[3px] border-ink p-3 shadow-brutal sm:p-4 lg:min-h-[112px] lg:px-6 motion-safe:animate-enter ${optionFill(idx)}`}
                  style={{ animationDelay: `${120 + idx * 70}ms` }}
                >
                  <OptionShapeTile index={idx} size="lg" />
                  <span className="flex-1 font-display text-xl uppercase leading-tight text-ink break-words [overflow-wrap:anywhere] sm:text-2xl lg:text-3xl">
                    {opt}
                  </span>
                  <span className="font-display text-lg text-ink lg:text-2xl" aria-hidden="true">
                    {String.fromCharCode(65 + idx)}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t-[3px] border-ink pt-4">
              <p className="font-display text-3xl text-ink tabular-nums lg:text-4xl">
                {state.activeQuestion.answeredCount} / {state.activeQuestion.registeredPlayerCount}
                <span className="ml-2 font-sans text-base font-bold uppercase">answered</span>
              </p>
              <p className="border-2 border-ink bg-card px-2.5 py-1 text-sm font-bold text-ink tabular-nums">
                {state.activeQuestion.connectedPlayerCount} online
              </p>
              <div
                className="h-4 min-w-[160px] flex-1 border-2 border-ink bg-card"
                aria-hidden="true"
              >
                <div
                  className="h-full bg-success motion-safe:transition-[width] motion-safe:duration-300"
                  style={{
                    width: `${state.activeQuestion.registeredPlayerCount > 0 ? Math.round((state.activeQuestion.answeredCount / state.activeQuestion.registeredPlayerCount) * 100) : 0}%`,
                  }}
                />
              </div>
            </div>
          </div>
        )}

        {state.view === 'reveal' && state.reveal && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <h1 ref={headingRef} tabIndex={-1} className="text-2xl uppercase text-ink outline-none sm:text-3xl">
                Question {state.reveal.questionIndex + 1} of {state.reveal.totalQuestions}: Results
              </h1>
              <button
                type="button"
                disabled={!socketConnected || pendingAction !== null}
                onClick={() => void runHostCommand('host:next')}
                className="min-h-[48px] rounded-xl bg-sun hover:bg-sun-soft disabled:opacity-50 px-6 py-2.5 text-base font-bold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
              >
                {pendingAction === 'next'
                  ? 'Loading...'
                  : state.reveal.questionIndex + 1 >= state.reveal.totalQuestions
                    ? 'Show final results'
                    : 'Next question'}
              </button>
            </div>

            <p className="text-lg font-semibold text-ink break-words sm:text-xl">{state.reveal.prompt}</p>

            <div className="rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-5 space-y-3">
              {(() => {
                const denom =
                  state.reveal.optionCounts.reduce((sum, n) => sum + n, 0) + state.reveal.unansweredCount;
                return (
                  <>
                    {state.reveal.options.map((opt, idx) => {
                      const votes = state.reveal!.optionCounts[idx] ?? 0;
                      const pct = denom > 0 ? Math.round((votes / denom) * 100) : 0;
                      const isCorrect = idx === state.reveal!.correctIndex;
                      return (
                        <div
                          key={idx}
                          className={`border-ink p-3 space-y-2 ${
                            isCorrect ? 'border-[3px] bg-mint shadow-brutal-sm' : 'border-2 bg-card opacity-80'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-sm">
                            <span className="inline-flex items-center gap-2 font-semibold text-ink">
                              <OptionBadge index={idx} />
                              <span>
                                · {opt} · {votes} {votes === 1 ? 'vote' : 'votes'} ({pct}%)
                              </span>
                            </span>
                            {isCorrect && (
                              <span className="inline-flex shrink-0 items-center gap-1 bg-ink px-2 py-0.5 font-display text-xs uppercase text-card">
                                <Check className="h-4 w-4" aria-hidden="true" />
                                Correct
                              </span>
                            )}
                          </div>
                          <div className="h-5 w-full border-2 border-ink bg-card overflow-hidden">
                            <div
                              className={`h-full border-r-2 border-ink motion-safe:animate-grow-x ${optionFill(idx)}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                    <p className="text-xs text-muted tabular-nums">
                      Unanswered: {state.reveal.unansweredCount}
                    </p>
                  </>
                );
              })()}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex items-center gap-3 border-[3px] border-ink bg-mint px-5 py-4 shadow-brutal-sm">
                <Target className="h-7 w-7 text-ink shrink-0" aria-hidden="true" />
                <p className="text-lg font-bold text-ink tabular-nums">
                  {state.reveal.correctCount} of{' '}
                  {state.reveal.optionCounts.reduce((sum, n) => sum + n, 0) + state.reveal.unansweredCount} got it right
                </p>
              </div>
              <div className="flex items-center gap-3 border-[3px] border-ink bg-sun px-5 py-4 shadow-brutal-sm">
                <Zap className="h-7 w-7 text-ink shrink-0" aria-hidden="true" />
                {state.reveal.fastestCorrect ? (
                  <p className="min-w-0 text-lg font-bold text-ink">
                    Fastest:{' '}
                    <span className="break-words [overflow-wrap:anywhere]">{state.reveal.fastestCorrect.displayName}</span>{' '}
                    <span className="tabular-nums text-ink">{formatSeconds(state.reveal.fastestCorrect.elapsedMs)}</span>
                  </p>
                ) : (
                  <p className="text-lg font-bold text-muted">Nobody got this one</p>
                )}
              </div>
            </div>

            <div className="space-y-2">
              <h2 className="text-xl uppercase text-ink">Top 10 leaderboard</h2>
              <LeaderboardTable entries={state.reveal.leaderboardTop10} showRoundDelta />
            </div>
          </div>
        )}

        {state.view === 'finished' && state.finished && (
          <div className="space-y-6">
            {podiumStep === 3 && state.finished.podiumTop3.length > 0 && <Confetti burstKey={state.finished.quizId} />}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h1 ref={headingRef} tabIndex={-1} className="text-4xl uppercase text-ink outline-none sm:text-5xl">
                  Final results
                </h1>
                <p className="text-sm text-muted">{state.finished.quizTitle}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={() => void handleHostAgain()}
                  className="min-h-[44px] rounded-xl bg-sea hover:bg-mint disabled:opacity-50 px-5 py-2 text-sm font-bold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
                >
                  {pendingAction === 'host_again' ? 'Creating room...' : 'Host again'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const finished = state.finished!;
                    downloadText(
                      `${slugify(finished.quizTitle)}-results-${code}.csv`,
                      finalResultsCsv(finished, state.totalQuestions),
                      'text/csv;charset=utf-8',
                    );
                    toast('Results downloaded as CSV');
                  }}
                  className="min-h-[44px] inline-flex items-center gap-2 rounded-xl border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-medium text-ink cursor-pointer"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  Download results (CSV)
                </button>
                <Link
                  href="/"
                  className="min-h-[44px] inline-flex items-center rounded-xl border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-medium text-ink"
                >
                  Back to dashboard
                </Link>
              </div>
            </div>

            {podiumStep < 3 && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => setPodiumStep(3)}
                  className="min-h-[44px] rounded-lg border-2 border-ink px-4 py-2 text-sm text-muted hover:bg-sun cursor-pointer"
                >
                  Reveal all
                </button>
              </div>
            )}

            <LeaderboardTable
              entries={podiumStep === 3 ? state.finished.standings : []}
              podiumTop3={state.finished.podiumTop3}
              totalQuestions={state.totalQuestions}
              podiumRevealed={podiumStep}
              showAccuracy
            />

            {podiumStep === 3 && (
              <section aria-label="Awards" className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <AwardCard
                  icon={<Zap className="h-6 w-6 text-ink" aria-hidden="true" />}
                  title="Fastest finger"
                  body={
                    state.finished.awards.fastestAnswer
                      ? `${state.finished.awards.fastestAnswer.displayName} · ${formatSeconds(state.finished.awards.fastestAnswer.elapsedMs)} on Q${state.finished.awards.fastestAnswer.questionIndex + 1}`
                      : 'No correct answers this game'
                  }
                />
                <AwardCard
                  icon={<Flame className="h-6 w-6 text-ink" aria-hidden="true" />}
                  title="Longest streak"
                  body={
                    state.finished.awards.longestStreak
                      ? `${state.finished.awards.longestStreak.displayName} · ${state.finished.awards.longestStreak.streak} in a row`
                      : 'Nobody got 2 in a row'
                  }
                />
                <AwardCard
                  icon={<Target className="h-6 w-6 text-ink" aria-hidden="true" />}
                  title="Toughest question"
                  body={
                    state.finished.awards.toughestQuestion
                      ? `Q${state.finished.awards.toughestQuestion.questionIndex + 1} · ${state.finished.awards.toughestQuestion.correctPct}% correct: ${state.finished.awards.toughestQuestion.prompt}`
                      : 'No questions were played'
                  }
                />
              </section>
            )}
          </div>
        )}
        </div>
      </div>
    </main>
  );
}

function AwardCard({ icon, title, body }: { icon: React.ReactNode; title: string; body: string }) {
  return (
    <div className="shadow-brutal border-[3px] border-ink bg-card p-4 space-y-1 motion-safe:animate-enter">
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="font-display text-sm uppercase tracking-wide text-ink">{title}</h3>
      </div>
      <p className="text-base font-semibold text-ink break-words [overflow-wrap:anywhere]">{body}</p>
    </div>
  );
}
