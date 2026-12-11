import { QRCodeSVG } from 'qrcode.react';
import { useEffect, useRef, useState } from 'react';

export interface QrShareCardProps {
  roomCode: string;
  publicBaseUrl?: string | null;
}

export function QrShareCard({ roomCode, publicBaseUrl }: QrShareCardProps) {
  const base = (publicBaseUrl ?? window.location.origin).replace(/\/+$/, '');
  const joinUrl = `${base}/join/${roomCode}`;

  let isLocalhost = false;
  try {
    const host = new URL(base).hostname;
    isLocalhost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    isLocalhost = false;
  }

  const [copied, setCopied] = useState(false);
  const [manualHint, setManualHint] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 2_000);
    return () => window.clearTimeout(id);
  }, [copied]);

  const handleCopy = async () => {
    setManualHint(false);
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(joinUrl);
        setCopied(true);
        return;
      } catch {
        // Fall through to execCommand fallback
      }
    }
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
      try {
        if (document.execCommand('copy')) {
          setCopied(true);
          return;
        }
      } catch {
        // Show manual hint
      }
      setManualHint(true);
    }
  };

  return (
    <div className="rounded-2xl shadow-brutal border-2 border-ink bg-card p-6 flex flex-col items-center gap-4 text-center">
      <div className="border-[3px] border-ink bg-white p-2">
        <QRCodeSVG
          value={joinUrl}
          size={240}
          level="M"
          marginSize={2}
          role="img"
          aria-label={`QR code to join room ${roomCode}`}
        />
      </div>

      <div className="w-full max-w-md flex flex-col sm:flex-row gap-2">
        <label htmlFor="share-join-url" className="sr-only">
          Join URL
        </label>
        <input
          id="share-join-url"
          ref={inputRef}
          type="text"
          readOnly
          value={joinUrl}
          onClick={(e) => e.currentTarget.select()}
          className="flex-1 min-h-[44px] rounded-lg border-2 border-ink bg-white px-3 py-2 text-sm text-ink font-sans font-semibold"
        />
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft px-4 py-2 text-sm font-semibold text-ink cursor-pointer shrink-0 border-2 border-ink shadow-brutal-sm font-bold"
        >
          {copied ? 'Copied!' : 'Copy link'}
        </button>
      </div>

      {manualHint && <p className="text-xs text-muted">Press Ctrl/Cmd+C to copy</p>}

      {isLocalhost && (
        <div
          role="note"
          className="w-full max-w-md rounded-xl border-2 border-ink bg-sun-soft px-4 py-2.5 text-xs text-ink text-left"
        >
          Phones can&apos;t open localhost. Set <code>PUBLIC_URL</code> or open this page using your computer&apos;s
          network address.
        </div>
      )}
    </div>
  );
}
