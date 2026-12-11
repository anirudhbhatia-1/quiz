import { Check, Info, TriangleAlert, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { subscribeToasts, type ToastMessage } from '../lib/toast.js';

const TOAST_MS = 3_500;
const MAX_VISIBLE = 3;

const TONE: Record<ToastMessage['tone'], { bg: string; Icon: typeof Check }> = {
  success: { bg: 'bg-mint', Icon: Check },
  info: { bg: 'bg-sun', Icon: Info },
  error: { bg: 'bg-blush', Icon: TriangleAlert },
};

/** Bottom-centre stack of short confirmations, announced politely to screen readers. */
export function Toaster() {
  const [items, setItems] = useState<ToastMessage[]>([]);

  useEffect(
    () =>
      subscribeToasts((item) => {
        setItems((prev) => [...prev, item].slice(-MAX_VISIBLE));
        window.setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== item.id)), TOAST_MS);
      }),
    [],
  );

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2 px-3 pb-[max(1rem,env(safe-area-inset-bottom))]"
    >
      {items.map((item) => {
        const { bg, Icon } = TONE[item.tone];
        return (
          <div
            key={item.id}
            className={`pointer-events-auto flex w-full max-w-sm items-center gap-3 border-[3px] border-ink px-3 py-2.5 text-sm font-bold text-ink shadow-brutal motion-safe:animate-toast-in ${bg}`}
          >
            <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{item.message}</span>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => setItems((prev) => prev.filter((t) => t.id !== item.id))}
              className="inline-flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center hover:bg-ink/10 cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
