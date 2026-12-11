import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MAX_DISPLAY_NAME_LENGTH, ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '../../domain/constants.js';
import type { PublicRoomInfo } from '../../domain/types.js';
import { displayNameSchema, roomCodeSchema } from '../../domain/validation.js';
import { getErrorMessage } from '../lib/errors.js';
import { Link, navigate } from '../lib/router.js';
import {
  clearPlayerSession,
  getPlayerSession,
  setPlayerSession,
  type StoredPlayerSession,
} from '../lib/session.js';
import { emitWithTimeout, getSocket } from '../lib/socket.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';

const VALID_CODE_CHAR_RE = new RegExp(`^[${ROOM_CODE_ALPHABET}]$`);
const AMBIGUOUS_CHARS_RE = /[0O1IL]/i;
const JOIN_NOTICE_KEY = 'livequiz:joinNotice';

export function PlayerJoin({ initialCode = '' }: { initialCode?: string }) {
  const sanitizedInit = Array.from(initialCode.toUpperCase())
    .filter((ch) => VALID_CODE_CHAR_RE.test(ch))
    .slice(0, ROOM_CODE_LENGTH)
    .join('');

  useDocumentTitle('Join a quiz');
  const [roomCode, setRoomCode] = useState(sanitizedInit);
  const [ambiguousHint, setAmbiguousHint] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [roomInfo, setRoomInfo] = useState<PublicRoomInfo | null>(null);
  const [existingSession, setExistingSession] = useState<StoredPlayerSession | null>(() =>
    sanitizedInit.length === ROOM_CODE_LENGTH ? getPlayerSession(sanitizedInit) : null,
  );
  const [bannerNotice, setBannerNotice] = useState<string | null>(() => {
    try {
      const msg = window.sessionStorage.getItem(JOIN_NOTICE_KEY);
      if (msg) window.sessionStorage.removeItem(JOIN_NOTICE_KEY);
      return msg;
    } catch {
      return null;
    }
  });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorTarget, setErrorTarget] = useState<'code' | 'name' | null>(null);
  const [joining, setJoining] = useState(false);
  // Bumped after a failed join so the advisory room pre-check (count, phase) refreshes.
  const [precheckNonce, setPrecheckNonce] = useState(0);

  const codeInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (sanitizedInit.length === ROOM_CODE_LENGTH) {
      nameInputRef.current?.focus();
    }
  }, [sanitizedInit]);

  useEffect(() => {
    if (roomCode.length !== ROOM_CODE_LENGTH) {
      setRoomInfo(null);
      setExistingSession(null);
      return;
    }
    setExistingSession(getPlayerSession(roomCode));

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetch(`/api/rooms/${encodeURIComponent(roomCode)}`)
        .then((res) => (res.ok ? (res.json() as Promise<PublicRoomInfo>) : null))
        .then((info) => {
          if (!cancelled && info) {
            setRoomInfo(info);
          }
        })
        .catch(() => {
          if (!cancelled) setRoomInfo(null);
        });
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [roomCode, precheckNonce]);

  const precheckError = (() => {
    if (!roomInfo || roomCode.length !== ROOM_CODE_LENGTH) return null;
    if (!roomInfo.exists) return 'Room not found. Check the 6-character code.';
    if (roomInfo.phase === 'FINISHED') return 'This quiz has already ended.';
    if ((roomInfo.playerCount ?? 0) >= roomInfo.maxPlayers && !existingSession) {
      return 'Room is full (50/50 players).';
    }
    return null;
  })();

  const handleCodeChange = (raw: string) => {
    setBannerNotice(null);
    setErrorMsg(null);
    setErrorTarget(null);
    setAmbiguousHint(AMBIGUOUS_CHARS_RE.test(raw));
    // Drop the previous room's title/error until the new code's pre-check returns.
    setRoomInfo(null);
    const cleaned = Array.from(raw.toUpperCase())
      .filter((ch) => VALID_CODE_CHAR_RE.test(ch))
      .slice(0, ROOM_CODE_LENGTH)
      .join('');
    setRoomCode(cleaned);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBannerNotice(null);
    setErrorMsg(null);
    setErrorTarget(null);

    const parsedCode = roomCodeSchema.safeParse(roomCode);
    if (!parsedCode.success) {
      setErrorMsg('Enter a valid 6-character room code.');
      setErrorTarget('code');
      codeInputRef.current?.focus();
      return;
    }

    const parsedName = displayNameSchema.safeParse(displayName);
    if (!parsedName.success) {
      setErrorMsg('Enter a display name between 1 and 24 characters.');
      setErrorTarget('name');
      nameInputRef.current?.focus();
      return;
    }

    const socket = getSocket();
    if (!socket.connected) {
      socket.connect();
    }

    setJoining(true);
    try {
      const ack = await emitWithTimeout(socket, 'player:join', {
        roomCode: parsedCode.data,
        displayName: parsedName.data,
      });

      if (!ack.ok) {
        setPrecheckNonce((n) => n + 1);
        // Join-screen wording from features §3.1; everything else uses the shared map.
        const msg =
          ack.error.code === 'RATE_LIMITED'
            ? 'Too many attempts. Wait a moment.'
            : ack.error.code === 'VALIDATION_ERROR'
              ? 'Enter a display name between 1 and 24 characters.'
              : getErrorMessage(ack.error.code, ack.error.message);
        setErrorMsg(msg);
        if (ack.error.code === 'DUPLICATE_NAME' || ack.error.code === 'VALIDATION_ERROR') {
          setErrorTarget('name');
          nameInputRef.current?.focus();
        } else {
          setErrorTarget('code');
          codeInputRef.current?.focus();
        }
        return;
      }

      setPlayerSession({
        roomCode: parsedCode.data,
        playerId: ack.data.playerId,
        sessionToken: ack.data.sessionToken,
        displayName: ack.data.displayName,
      });
      navigate(`/play/${parsedCode.data}`);
    } catch {
      setErrorMsg("Can't reach the server. Check your connection and try again.");
      setErrorTarget('code');
    } finally {
      setJoining(false);
    }
  };

  return (
    <main className="min-h-[100dvh] bg-paper text-ink flex items-start justify-center px-3 py-6 sm:items-center sm:p-6">
      <div className="w-full max-w-md border-[3px] border-ink bg-card p-5 shadow-brutal space-y-5 sm:p-6">
        <div className="flex items-center justify-between">
          <h1 className="text-3xl uppercase leading-none text-ink">Join quiz</h1>
          <Link href="/" className="text-xs text-muted hover:text-ink underline">
            Host dashboard
          </Link>
        </div>

        {bannerNotice && (
          <div role="status" className="rounded-xl border-2 border-ink bg-sun-soft px-4 py-2.5 text-sm text-ink">
            {bannerNotice}
          </div>
        )}

        {existingSession && (
          <div className="rounded-xl border-2 border-ink bg-sky p-4 space-y-3">
            <p className="text-sm text-ink">
              You&apos;re already in room <span className="font-mono font-bold">{existingSession.roomCode}</span> as{' '}
              <span className="font-semibold">{existingSession.displayName}</span>.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => navigate(`/play/${existingSession.roomCode}`)}
                className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-4 py-2 text-sm font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
              >
                Continue
              </button>
              <button
                type="button"
                onClick={() => {
                  clearPlayerSession(existingSession.roomCode);
                  setExistingSession(null);
                  nameInputRef.current?.focus();
                }}
                className="min-h-[44px] rounded-lg border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm text-ink cursor-pointer"
              >
                Join as someone else
              </button>
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
          <div>
            <label htmlFor="join-room-code" className="block text-sm font-medium text-ink mb-1">
              Room code
            </label>
            <input
              id="join-room-code"
              ref={codeInputRef}
              type="text"
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              inputMode="text"
              value={roomCode}
              onChange={(e) => handleCodeChange(e.target.value)}
              placeholder="K7M9PQ"
              aria-invalid={errorTarget === 'code' || Boolean(precheckError)}
              aria-describedby={errorTarget === 'code' || precheckError ? 'join-error-live' : undefined}
              className="w-full min-h-[56px] border-[3px] border-ink bg-white px-4 py-2 text-2xl font-mono tracking-[0.3em] uppercase text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
            />
            {ambiguousHint && (
              <p className="mt-1 text-xs text-warn">Codes never use 0, O, 1, I or L</p>
            )}
          </div>

          {roomInfo?.exists && !precheckError && (
            <div className="border-2 border-ink bg-mint px-4 py-2.5 text-sm flex items-center justify-between gap-2">
              <span className="font-medium text-ink truncate">{roomInfo.quizTitle}</span>
              <span className="text-muted tabular-nums shrink-0">
                {roomInfo.playerCount ?? 0} / {roomInfo.maxPlayers} joined
              </span>
            </div>
          )}

          <div>
            <label htmlFor="join-display-name" className="block text-sm font-medium text-ink mb-1">
              Display name
            </label>
            <input
              id="join-display-name"
              ref={nameInputRef}
              type="text"
              autoComplete="nickname"
              enterKeyHint="go"
              maxLength={MAX_DISPLAY_NAME_LENGTH * 2}
              value={displayName}
              onChange={(e) => {
                setErrorMsg(null);
                setErrorTarget(null);
                setDisplayName(e.target.value);
              }}
              placeholder="Your name"
              aria-invalid={errorTarget === 'name'}
              aria-describedby={errorTarget === 'name' ? 'join-error-live' : undefined}
              className="w-full min-h-[52px] border-[3px] border-ink bg-white px-4 py-2 text-lg font-semibold text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
            />
          </div>

          <div id="join-error-live" aria-live="assertive" className="min-h-[1.25rem] text-sm text-danger">
            {errorMsg ?? precheckError}
          </div>

          <button
            type="submit"
            disabled={joining || Boolean(precheckError)}
            className="w-full min-h-[56px] bg-sun hover:bg-sun-soft disabled:opacity-50 px-5 py-3 font-display text-xl uppercase text-ink cursor-pointer border-[3px] border-ink shadow-brutal-sm"
          >
            {joining ? 'Joining...' : 'Join'}
          </button>
        </form>
      </div>
    </main>
  );
}
