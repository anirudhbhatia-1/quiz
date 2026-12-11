import { useEffect, useRef, useState } from 'react';

export interface CountdownTimerProps {
  timeLimitMs: number;
  remainingMs: number;
  resetKey?: string | number;
  onExpire?: () => void;
  /** Called once per whole second as it is reached (e.g. 5, 4, 3...), for sound cues. */
  onSecond?: (secondsLeft: number) => void;
  className?: string;
}

export function CountdownTimer({
  timeLimitMs,
  remainingMs,
  resetKey,
  onExpire,
  onSecond,
  className = '',
}: CountdownTimerProps) {
  const onSecondRef = useRef(onSecond);
  onSecondRef.current = onSecond;
  const lastSecondRef = useRef<number | null>(null);
  const deadlineMonoRef = useRef<number>(performance.now() + remainingMs);
  const expiredRef = useRef<boolean>(remainingMs <= 0);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;

  const [msLeft, setMsLeft] = useState<number>(Math.max(0, remainingMs));
  const [srAnnouncement, setSrAnnouncement] = useState<string>('');
  const lastAnnouncedRef = useRef<number | null>(null);

  useEffect(() => {
    deadlineMonoRef.current = performance.now() + remainingMs;
    expiredRef.current = remainingMs <= 0;
    lastAnnouncedRef.current = null;
    lastSecondRef.current = null;
    setSrAnnouncement('');
    setMsLeft(Math.max(0, remainingMs));
    if (remainingMs <= 0) {
      expiredRef.current = true;
      onExpireRef.current?.();
    }
  }, [remainingMs, resetKey]);

  useEffect(() => {
    const tick = () => {
      const left = Math.max(0, deadlineMonoRef.current - performance.now());
      setMsLeft(left);
      const sec = Math.ceil(left / 1000);
      if (lastSecondRef.current !== sec) {
        // Skip the first reading after a (re)anchor so a refresh doesn't fire a stale cue.
        if (lastSecondRef.current !== null) onSecondRef.current?.(sec);
        lastSecondRef.current = sec;
      }
      if ((sec === 10 || sec === 5) && lastAnnouncedRef.current !== sec) {
        lastAnnouncedRef.current = sec;
        setSrAnnouncement(`${sec} seconds remaining`);
      }
      if (left <= 0 && !expiredRef.current) {
        expiredRef.current = true;
        onExpireRef.current?.();
      }
    };

    const id = window.setInterval(tick, 100);
    return () => window.clearInterval(id);
  }, [remainingMs, resetKey]);

  const seconds = Math.ceil(msLeft / 1000);
  const pct = Math.max(0, Math.min(100, (msLeft / Math.max(1, timeLimitMs)) * 100));
  const urgent = seconds > 0 && seconds < 5;

  return (
    <div className={className}>
      <div className="flex items-center justify-between gap-3">
        <span className="sr-only" aria-live="polite">
          {srAnnouncement}
        </span>
        <div className="h-4 sm:h-5 flex-1 overflow-hidden border-2 border-ink bg-card">
          <div
            className={`h-full border-r-2 border-ink motion-safe:transition-[width] motion-safe:duration-100 ${
              seconds === 0 ? 'bg-tomato' : urgent ? 'bg-tomato' : 'bg-sun'
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
        <span
          className={`min-w-[4ch] border-2 border-ink px-2 py-0.5 text-center font-display tabular-nums text-lg sm:text-xl ${
            seconds === 0 ? 'bg-ink text-card' : urgent ? 'bg-tomato text-ink motion-safe:animate-shake' : 'bg-sun text-ink'
          }`}
        >
          {seconds}s
        </span>
      </div>
    </div>
  );
}
