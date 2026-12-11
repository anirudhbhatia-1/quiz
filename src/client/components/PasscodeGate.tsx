import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, apiFetch } from '../lib/api.js';
import { setHostPasscode } from '../lib/session.js';

interface HostStatus {
  passcodeRequired: boolean;
  authorized: boolean;
  publicBaseUrl: string | null;
}

const HostStatusContext = createContext<{ publicBaseUrl: string | null }>({ publicBaseUrl: null });

export function useHostStatus(): { publicBaseUrl: string | null } {
  return useContext(HostStatusContext);
}

export function PasscodeGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [networkError, setNetworkError] = useState(false);
  const [showOverlay, setShowOverlay] = useState(false);
  const [hasUnlockedOnce, setHasUnlockedOnce] = useState(false);

  const [passcodeInput, setPasscodeInput] = useState('');
  const [checking, setChecking] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number>(0);
  const [cooldownRemaining, setCooldownRemaining] = useState<number>(0);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const loadStatus = async () => {
      try {
        const res = await apiFetch<HostStatus>('/api/host/status');
        if (cancelled) return;
        setStatus(res);
        setNetworkError(false);
        if (!res.passcodeRequired || res.authorized) {
          setHasUnlockedOnce(true);
          setShowOverlay(false);
        } else {
          setShowOverlay(true);
        }
      } catch {
        if (cancelled) return;
        setNetworkError(true);
        retryTimer = setTimeout(() => {
          void loadStatus();
        }, 3_000);
      }
    };

    void loadStatus();

    const onPasscodeRequired = () => {
      setFormError(null);
      setShowOverlay(true);
    };
    window.addEventListener('livequiz:passcode-required', onPasscodeRequired);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('livequiz:passcode-required', onPasscodeRequired);
    };
  }, []);

  useEffect(() => {
    if (cooldownUntil <= Date.now()) {
      setCooldownRemaining(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
      setCooldownRemaining(left);
    };
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [cooldownUntil]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!passcodeInput.trim() || checking || cooldownRemaining > 0) {
      return;
    }
    setChecking(true);
    setFormError(null);
    try {
      const res = await apiFetch<HostStatus>('/api/host/status', {
        passcodeOverride: passcodeInput,
      });
      if (res.authorized) {
        setHostPasscode(passcodeInput);
        setStatus(res);
        setHasUnlockedOnce(true);
        setShowOverlay(false);
        setPasscodeInput('');
      } else {
        setFormError('Incorrect passcode. Try again.');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setCooldownUntil(Date.now() + 60_000);
        setFormError('Too many attempts. Wait a minute and try again.');
      } else {
        setFormError("Can't reach the server. Try again.");
      }
    } finally {
      setChecking(false);
    }
  };

  const gateForm = (
    <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-6 shadow-xl">
      <h2 id="passcode-dialog-title" className="text-xl font-bold text-white mb-2">
        Host passcode required
      </h2>
      <p className="text-sm text-slate-300 mb-4">Enter the host passcode to manage quizzes and open rooms.</p>
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div>
          <label htmlFor="host-passcode-input" className="block text-sm font-medium text-slate-200 mb-1">
            Host passcode
          </label>
          <input
            id="host-passcode-input"
            type="password"
            autoComplete="current-password"
            value={passcodeInput}
            onChange={(e) => setPasscodeInput(e.target.value)}
            className="w-full rounded-lg bg-slate-800 border border-slate-600 px-3 py-2 text-white focus:outline-none focus:ring-2 focus:ring-indigo-400"
            autoFocus
          />
        </div>
        {formError && (
          <p role="alert" className="text-sm text-rose-400">
            {formError}
          </p>
        )}
        <button
          type="submit"
          disabled={!passcodeInput.trim() || checking || cooldownRemaining > 0}
          className="w-full min-h-[44px] rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-4 py-2 font-semibold text-white cursor-pointer"
        >
          {checking ? 'Checking...' : cooldownRemaining > 0 ? `Wait ${cooldownRemaining}s` : 'Unlock'}
        </button>
      </form>
    </div>
  );

  if (networkError && !status) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6">
        <div className="rounded-xl bg-slate-900 border border-slate-700 p-6 text-center">
          <h1 className="text-lg font-semibold text-white mb-2">Connecting</h1>
          <p className="text-slate-300">Can&apos;t reach the server. Retrying...</p>
        </div>
      </main>
    );
  }

  if (!status && !hasUnlockedOnce) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6">
        <p className="text-slate-300">Loading...</p>
      </main>
    );
  }

  return (
    <HostStatusContext.Provider value={{ publicBaseUrl: status?.publicBaseUrl ?? null }}>
      {hasUnlockedOnce && children}
      {showOverlay && (
        <div
          className={
            hasUnlockedOnce
              ? 'fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-6'
              : 'min-h-screen flex items-center justify-center p-6'
          }
          role="dialog"
          aria-modal="true"
          aria-labelledby="passcode-dialog-title"
        >
          {gateForm}
        </div>
      )}
    </HostStatusContext.Provider>
  );
}
