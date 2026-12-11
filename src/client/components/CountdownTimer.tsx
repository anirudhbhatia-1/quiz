import { useEffect, useRef, useState } from 'react';

export interface CountdownTimerProps {
  timeLimitMs: number;
  remainingMs: number;
  resetKey?: string | number;
  onExpire?: () => void;
  className?: string;
}

export function CountdownTimer({
  timeLimitMs,
  remainingMs,
  resetKey,
  onExpire,
  className = '',
}: CountdownTimerProps) {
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
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="sr-only" aria-live="polite">
          {srAnnouncement}
        </span>
        <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-slate-800">
          <div
            className={`h-full rounded-full motion-safe:transition-[width] motion-safe:duration-100 ${
              seconds === 0 ? 'bg-rose-600' : urgent ? 'bg-amber-400' : 'bg-indigo-500'
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
        <span
          className={`min-w-[3ch] text-right font-bold tabular-nums text-lg ${
            seconds === 0 ? 'text-rose-400' : urgent ? 'text-amber-300' : 'text-white'
          }`}
        >
          {seconds}s
        </span>
      </div>
    </div>
  );
}
