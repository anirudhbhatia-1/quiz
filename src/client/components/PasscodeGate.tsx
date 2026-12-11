import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, apiFetch } from '../lib/api.js';
import { clearHostPasscode, setHostPasscode } from '../lib/session.js';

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
          // A stored passcode that no longer works would count as a failed attempt on
          // every later request; drop it so only the user's next try is counted.
          clearHostPasscode();
          setShowOverlay(true);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 429) {
          // Rate limited (usually by a stale stored passcode). Retrying every 3 s would
          // keep this IP blocked, so show the gate with the cooldown instead.
          clearHostPasscode();
          setStatus({ passcodeRequired: true, authorized: false, publicBaseUrl: null });
          setNetworkError(false);
          setShowOverlay(true);
          setCooldownUntil(Date.now() + 60_000);
          setFormError('Too many attempts. Wait a minute and try again.');
          return;
        }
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
      if (left === 0) setCooldownUntil(0); // re-runs this effect, which stops the interval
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
        // Lets pages that failed with 401 (e.g. the quiz editor's load) retry.
        window.dispatchEvent(new CustomEvent('livequiz:passcode-unlocked'));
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
    <div className="w-full max-w-md rounded-2xl bg-card border-[3px] border-ink p-6 shadow-brutal">
      <h1 id="passcode-dialog-title" className="text-xl font-bold text-ink mb-2">
        Host passcode required
      </h1>
      <p className="text-sm text-muted mb-4">Enter the host passcode to manage quizzes and open rooms.</p>
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div>
          <label htmlFor="host-passcode-input" className="block text-sm font-medium text-ink mb-1">
            Host passcode
          </label>
          <input
            id="host-passcode-input"
            type="password"
            autoComplete="current-password"
            value={passcodeInput}
            onChange={(e) => setPasscodeInput(e.target.value)}
            className="w-full rounded-lg bg-white border-2 border-ink px-3 py-2 text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
            autoFocus
          />
        </div>
        {formError && (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        )}
        <button
          type="submit"
          disabled={!passcodeInput.trim() || checking || cooldownRemaining > 0}
          className="w-full min-h-[44px] rounded-lg bg-sun hover:bg-sun-soft disabled:opacity-50 px-4 py-2 font-semibold text-ink cursor-pointer border-2 border-ink shadow-brutal-sm font-bold"
        >
          {checking ? 'Checking...' : cooldownRemaining > 0 ? `Wait ${cooldownRemaining}s` : 'Unlock'}
        </button>
      </form>
    </div>
  );

  if (networkError && !status) {
    return (
      <main className="min-h-[60vh] flex items-center justify-center p-6">
        <div className="rounded-xl bg-card border-2 border-ink p-6 text-center">
          <h1 className="text-lg font-semibold text-ink mb-2">Connecting</h1>
          <p className="text-muted">Can&apos;t reach the server. Retrying...</p>
        </div>
      </main>
    );
  }

  if (!status && !hasUnlockedOnce) {
    return (
      <main className="min-h-[60vh] flex items-center justify-center p-6">
        <p className="text-muted">Loading...</p>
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
              ? 'fixed inset-0 z-50 flex items-center justify-center bg-ink/60 p-6'
              : 'min-h-[60vh] flex items-center justify-center p-6'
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
