import { GoTrueClient, type AuthError, type Session } from '@supabase/auth-js';
import { Eye, EyeOff, ListChecks, Lock, Trophy, Users } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { AUTH_STORAGE_KEY, setAccessTokenProvider, setAccount, setAccountsMode } from '../lib/account.js';
import { apiFetch } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import { toast } from '../lib/toast.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';
import { PasscodeGate } from './PasscodeGate.js';

/** Which auth page the route asked for; undefined = a protected page (dashboard, editor). */
export type AuthRoute = 'login' | 'signup' | 'reset' | undefined;

interface AuthConfig {
  url: string;
  publishableKey: string;
}

interface HostStatus {
  auth?: AuthConfig;
}

const clients = new Map<string, GoTrueClient>();

function getClient(config: AuthConfig): GoTrueClient {
  const key = `${config.url}|${config.publishableKey}`;
  let client = clients.get(key);
  if (!client) {
    client = new GoTrueClient({
      url: `${config.url}/auth/v1`,
      headers: { apikey: config.publishableKey },
      storageKey: AUTH_STORAGE_KEY,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: true,
      // Implicit flow: a confirmation or reset link works even when opened on another device.
      flowType: 'implicit',
    });
    clients.set(key, client);
  }
  return client;
}

/**
 * Host-side gate. Asks the server how hosts sign in: Supabase accounts when configured
 * (each host owns their quizzes), otherwise the original optional passcode.
 */
export default function AuthShell({ children, route }: { children?: ReactNode; route?: AuthRoute }) {
  const [config, setConfig] = useState<AuthConfig | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      apiFetch<HostStatus>('/api/host/status')
        .then((status) => {
          if (cancelled) return;
          setAccountsMode(Boolean(status.auth));
          setConfig(status.auth ?? null);
        })
        .catch(() => {
          if (!cancelled) timer = setTimeout(load, 3_000);
        });
    };
    load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    // Accounts are off on this server: login pages have nothing to do.
    if (config === null && route) navigate('/', { replace: true });
  }, [config, route]);

  if (config === undefined) return <AuthSkeleton />;
  if (config === null) return <PasscodeGate>{children}</PasscodeGate>;
  return (
    <SupabaseGate config={config} route={route}>
      {children}
    </SupabaseGate>
  );
}

function AuthSkeleton() {
  return (
    <div className="mx-auto max-w-5xl space-y-4 px-3 py-8 sm:px-6" aria-busy="true" aria-label="Loading">
      <div className="h-12 w-64 max-w-full bg-sunk motion-safe:animate-pulse" />
      <div className="h-40 border-[3px] border-ink bg-sunk motion-safe:animate-pulse" />
    </div>
  );
}

function SupabaseGate({ config, route, children }: { config: AuthConfig; route: AuthRoute; children?: ReactNode }) {
  const client = useMemo(() => getClient(config), [config]);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [recovering, setRecovering] = useState(route === 'reset');

  useEffect(() => {
    setAccessTokenProvider(async () => (await client.getSession()).data.session?.access_token ?? null);
    const { data } = client.onAuthStateChange((event, next) => {
      // Only set state here: calling other client methods inside this callback can deadlock.
      setSession(next);
      if (event === 'PASSWORD_RECOVERY') setRecovering(true);
    });
    void client.getSession().then(({ data: d }) => setSession(d.session));
    return () => {
      data.subscription.unsubscribe();
      setAccessTokenProvider(null);
      setAccount(null);
    };
  }, [client]);

  useEffect(() => {
    setAccount(
      session
        ? {
            email: session.user.email ?? null,
            signOut: async () => {
              await client.signOut({ scope: 'local' });
              toast('Logged out', 'info');
              navigate('/login');
            },
          }
        : null,
    );
  }, [session, client]);

  const signedIn = Boolean(session);
  useEffect(() => {
    if (signedIn && !recovering && (route === 'login' || route === 'signup')) navigate('/', { replace: true });
  }, [signedIn, recovering, route]);

  if (session === undefined) return <AuthSkeleton />;
  if (recovering || route === 'reset') {
    return session ? (
      <SetNewPassword
        client={client}
        onDone={() => {
          setRecovering(false);
          navigate('/', { replace: true });
        }}
      />
    ) : (
      <AuthScreen client={client} initialMode="forgot" notice="That reset link is invalid or has expired. Request a new one." />
    );
  }
  if (!session) return <AuthScreen client={client} initialMode={route === 'signup' ? 'signup' : 'login'} />;
  if (route === 'login' || route === 'signup') return <AuthSkeleton />;
  return <>{children}</>;
}

type Mode = 'login' | 'signup' | 'forgot';

function friendlyError(error: AuthError, mode: Mode): string {
  switch (error.code) {
    case 'invalid_credentials':
      return 'Email or password is incorrect.';
    case 'email_not_confirmed':
      return 'Confirm your email first: open the link we sent you, then log in.';
    case 'user_already_exists':
    case 'email_exists':
      return 'An account with this email already exists. Log in instead.';
    case 'weak_password':
      return error.message || 'Choose a stronger password.';
    case 'email_address_invalid':
      return 'Enter a valid email address.';
    case 'over_email_send_rate_limit':
      // Supabase's built-in mailer allows only a few emails per hour per project.
      return "We couldn't send the email: the hourly email limit was reached. Try again later.";
    case 'email_address_not_authorized':
      return "This LiveQuiz can't email that address yet. Ask the host admin to set up email sending.";
    case 'over_request_rate_limit':
      return 'Too many attempts. Wait a minute and try again.';
    case 'signup_disabled':
      return 'New sign-ups are turned off for this LiveQuiz.';
    default:
      if (error.name === 'AuthRetryableFetchError') return "Can't reach the login service. Check your connection.";
      return error.message || (mode === 'signup' ? "Couldn't create your account." : "Couldn't log you in.");
  }
}

function AuthScreen({ client, initialMode, notice }: { client: GoTrueClient; initialMode: Mode; notice?: string }) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(notice ?? null);
  const [unconfirmedEmail, setUnconfirmedEmail] = useState<string | null>(null);

  useDocumentTitle(mode === 'signup' ? 'Create account' : mode === 'forgot' ? 'Reset password' : 'Log in');

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
    setInfo(null);
    setUnconfirmedEmail(null);
    // Keep the address bar honest so the page can be bookmarked or shared.
    const path = next === 'signup' ? '/signup' : '/login';
    if (window.location.pathname !== path) window.history.replaceState(null, '', path);
  };

  const origin = window.location.origin;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setError('Enter your email address.');
      return;
    }
    if (mode !== 'forgot' && password.length < 6) {
      setError('Passwords are at least 6 characters.');
      return;
    }
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      if (mode === 'login') {
        const { error: err } = await client.signInWithPassword({ email: cleanEmail, password });
        if (err) {
          setError(friendlyError(err, mode));
          if (err.code === 'email_not_confirmed') setUnconfirmedEmail(cleanEmail);
          return;
        }
        toast('Logged in');
      } else if (mode === 'signup') {
        const { data, error: err } = await client.signUp({
          email: cleanEmail,
          password,
          options: { emailRedirectTo: `${origin}/login` },
        });
        if (err) {
          setError(friendlyError(err, mode));
          return;
        }
        // With email confirmation on, Supabase hides existing accounts behind a fake success.
        if (data.user && data.user.identities?.length === 0) {
          setError('An account with this email already exists. Log in instead.');
          return;
        }
        if (data.session) {
          toast('Account created. Welcome to LiveQuiz!');
        } else {
          setPassword('');
          setMode('login');
          window.history.replaceState(null, '', '/login');
          setUnconfirmedEmail(cleanEmail);
          setInfo(`Almost there: we sent a confirmation link to ${cleanEmail}. Open it, then log in here.`);
        }
      } else {
        const { error: err } = await client.resetPasswordForEmail(cleanEmail, { redirectTo: `${origin}/reset-password` });
        if (err) {
          setError(friendlyError(err, mode));
          return;
        }
        setInfo(`If an account exists for ${cleanEmail}, a reset link is on its way. Check your inbox.`);
      }
    } finally {
      setBusy(false);
    }
  };

  const resendConfirmation = async () => {
    if (!unconfirmedEmail || busy) return;
    setBusy(true);
    const { error: err } = await client.resend({
      type: 'signup',
      email: unconfirmedEmail,
      options: { emailRedirectTo: `${origin}/login` },
    });
    setBusy(false);
    if (err) setError(friendlyError(err, 'signup'));
    else setInfo(`Sent a new confirmation link to ${unconfirmedEmail}.`);
  };

  const title = mode === 'signup' ? 'Create your account' : mode === 'forgot' ? 'Reset password' : 'Welcome back';

  return (
    <main className="mx-auto grid max-w-5xl gap-6 px-3 py-6 sm:px-6 sm:py-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,28rem)] lg:items-start lg:gap-10">
      <section aria-labelledby="auth-hero" className="space-y-5 motion-safe:animate-screen-in">
        <h2 id="auth-hero" className="text-4xl uppercase leading-[0.95] sm:text-5xl">
          Host live quizzes <span className="inline-block bg-sun px-2 shadow-brutal-sm border-[3px] border-ink">your way</span>
        </h2>
        <ul className="hidden space-y-3 sm:block">
          {[
            { Icon: Lock, text: 'Your quizzes are private to your account.' },
            { Icon: Users, text: 'Up to 50 players per room. Players join with a code: no app, no sign-up.' },
            { Icon: Trophy, text: 'Live leaderboard, podium and downloadable results.' },
            { Icon: ListChecks, text: 'A sample quiz is ready the moment you sign up.' },
          ].map(({ Icon, text }, i) => (
            <li
              key={text}
              className="flex items-start gap-3 font-semibold motion-safe:animate-enter"
              style={{ animationDelay: `${120 + i * 70}ms` }}
            >
              <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center border-2 border-ink bg-card">
                <Icon className="h-5 w-5" aria-hidden="true" />
              </span>
              <span className="pt-1.5">{text}</span>
            </li>
          ))}
        </ul>
      </section>

      <div className="border-[3px] border-ink bg-card p-5 shadow-brutal motion-safe:animate-screen-in sm:p-6">
        {mode !== 'forgot' && (
          <div role="tablist" aria-label="Account" className="mb-5 grid grid-cols-2 border-[3px] border-ink">
            {(['login', 'signup'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                onClick={() => switchMode(m)}
                className={`min-h-[44px] font-display text-sm uppercase cursor-pointer motion-safe:transition-colors ${
                  mode === m ? 'bg-ink text-card' : 'bg-card text-ink hover:bg-sun-soft'
                }`}
              >
                {m === 'login' ? 'Log in' : 'Sign up'}
              </button>
            ))}
          </div>
        )}

        <h1 className="mb-1 text-2xl uppercase">{title}</h1>
        <p className="mb-5 text-sm text-muted">
          {mode === 'signup'
            ? 'Free. Your quizzes stay private to you.'
            : mode === 'forgot'
              ? "Enter your account email and we'll send a reset link."
              : 'Log in to manage and host your quizzes.'}
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
          <div>
            <label htmlFor="auth-email" className="mb-1 block text-sm font-bold">
              Email
            </label>
            <input
              id="auth-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={error && !email.trim() ? 'true' : undefined}
              aria-describedby="auth-feedback"
              className="w-full min-h-[48px] border-[3px] border-ink bg-white px-3 text-base text-ink focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
              autoFocus
            />
          </div>

          {mode !== 'forgot' && (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor="auth-password" className="block text-sm font-bold">
                  Password
                </label>
                {mode === 'login' && (
                  <button
                    type="button"
                    onClick={() => switchMode('forgot')}
                    className="text-sm font-semibold underline underline-offset-2 hover:bg-sun-soft cursor-pointer"
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <div className="flex">
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-describedby="auth-password-hint auth-feedback"
                  className="min-h-[48px] min-w-0 flex-1 border-[3px] border-r-0 border-ink bg-white px-3 text-base text-ink focus:outline-none focus:bg-sun-soft"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-pressed={showPassword}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="inline-flex min-h-[48px] min-w-[48px] items-center justify-center border-[3px] border-ink bg-card hover:bg-sun cursor-pointer"
                >
                  {showPassword ? <EyeOff className="h-5 w-5" aria-hidden="true" /> : <Eye className="h-5 w-5" aria-hidden="true" />}
                </button>
              </div>
              <p id="auth-password-hint" className="mt-1 text-xs text-muted">
                At least 6 characters.
              </p>
            </div>
          )}

          <div id="auth-feedback" aria-live="assertive" className="space-y-2">
            {error && <p className="border-2 border-ink bg-blush px-3 py-2 text-sm font-semibold text-danger">{error}</p>}
            {info && <p className="border-2 border-ink bg-mint px-3 py-2 text-sm font-semibold text-ink">{info}</p>}
            {unconfirmedEmail && (
              <button
                type="button"
                onClick={() => void resendConfirmation()}
                disabled={busy}
                className="text-sm font-semibold underline underline-offset-2 hover:bg-sun-soft disabled:opacity-50 cursor-pointer"
              >
                Resend confirmation email
              </button>
            )}
          </div>

          <button
            type="submit"
            disabled={busy}
            className="w-full min-h-[52px] border-[3px] border-ink bg-sun hover:bg-sun-soft disabled:opacity-60 font-display text-lg uppercase text-ink shadow-brutal-sm cursor-pointer"
          >
            {busy
              ? 'Please wait...'
              : mode === 'signup'
                ? 'Create account'
                : mode === 'forgot'
                  ? 'Send reset link'
                  : 'Log in'}
          </button>
        </form>

        {mode === 'forgot' && (
          <button
            type="button"
            onClick={() => switchMode('login')}
            className="mt-4 text-sm font-semibold underline underline-offset-2 hover:bg-sun-soft cursor-pointer"
          >
            Back to log in
          </button>
        )}
      </div>
    </main>
  );
}

function SetNewPassword({ client, onDone }: { client: GoTrueClient; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useDocumentTitle('Set a new password');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (password.length < 6) return setError('Passwords are at least 6 characters.');
    if (password !== confirm) return setError("Passwords don't match.");
    setBusy(true);
    setError(null);
    const { error: err } = await client.updateUser({ password });
    setBusy(false);
    if (err) return setError(friendlyError(err, 'login'));
    toast('Password updated');
    onDone();
  };

  return (
    <main className="mx-auto max-w-md px-3 py-10">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-4 border-[3px] border-ink bg-card p-6 shadow-brutal motion-safe:animate-screen-in"
      >
        <h1 className="text-2xl uppercase">Set a new password</h1>
        {(['new', 'confirm'] as const).map((field) => (
          <div key={field}>
            <label htmlFor={`pw-${field}`} className="mb-1 block text-sm font-bold">
              {field === 'new' ? 'New password' : 'Confirm new password'}
            </label>
            <input
              id={`pw-${field}`}
              type="password"
              autoComplete="new-password"
              value={field === 'new' ? password : confirm}
              onChange={(e) => (field === 'new' ? setPassword(e.target.value) : setConfirm(e.target.value))}
              className="w-full min-h-[48px] border-[3px] border-ink bg-white px-3 text-base focus:outline-none focus:bg-sun-soft focus:shadow-brutal-sm"
            />
          </div>
        ))}
        <p aria-live="assertive" className="min-h-[1.25rem] text-sm font-semibold text-danger">
          {error}
        </p>
        <button
          type="submit"
          disabled={busy}
          className="w-full min-h-[52px] border-[3px] border-ink bg-sun hover:bg-sun-soft disabled:opacity-60 font-display text-lg uppercase shadow-brutal-sm cursor-pointer"
        >
          {busy ? 'Saving...' : 'Save password'}
        </button>
      </form>
    </main>
  );
}
