import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import type { AuthRoute } from './components/AuthShell.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { SiteLayout } from './components/SiteChrome.js';
import { Toaster } from './components/Toaster.js';
import { matchRoute, usePathname, type MatchedRoute } from './lib/router.js';

/** One retry for flaky Wi-Fi; a second failure reaches the ErrorBoundary's reload screen. */
function withRetry<T>(load: () => Promise<T>): () => Promise<T> {
  return () => load().catch(() => new Promise<T>((resolve, reject) => setTimeout(() => load().then(resolve, reject), 600)));
}

// Each screen is its own chunk: a player's phone never downloads the quiz editor,
// the QR code library or the host stage, and the host never downloads the arena.
const loadDashboard = withRetry(() => import('./pages/HostDashboard.js'));
const loadEditor = withRetry(() => import('./pages/QuizEditor.js'));
const loadHostStage = withRetry(() => import('./pages/HostLiveStage.js'));
const loadJoin = withRetry(() => import('./pages/PlayerJoin.js'));
const loadArena = withRetry(() => import('./pages/PlayerArena.js'));
const loadNotFound = withRetry(() => import('./pages/NotFound.js'));
// Login, sign-up and the Supabase client: host-only, so it is its own chunk too.
const loadAuthShell = withRetry(() => import('./components/AuthShell.js'));

const HostDashboard = lazy(() => loadDashboard().then((m) => ({ default: m.HostDashboard })));
const QuizEditorPage = lazy(() => loadEditor().then((m) => ({ default: m.QuizEditorPage })));
const HostLiveStage = lazy(() => loadHostStage().then((m) => ({ default: m.HostLiveStage })));
const PlayerJoin = lazy(() => loadJoin().then((m) => ({ default: m.PlayerJoin })));
const PlayerArena = lazy(() => loadArena().then((m) => ({ default: m.PlayerArena })));
const NotFound = lazy(() => loadNotFound().then((m) => ({ default: m.NotFound })));
const AuthShell = lazy(loadAuthShell);

/** The screen a user most likely opens next, warmed up while the browser is idle. */
const NEXT_SCREEN: Partial<Record<MatchedRoute['name'], Array<() => Promise<unknown>>>> = {
  player_join: [loadArena],
  host_dashboard: [loadHostStage, loadEditor],
  login: [loadDashboard],
  signup: [loadDashboard],
  quiz_new: [loadDashboard],
  quiz_edit: [loadDashboard],
  host_live: [loadDashboard],
};

function usePrefetchNext(routeName: MatchedRoute['name']) {
  useEffect(() => {
    const loaders = NEXT_SCREEN[routeName];
    if (!loaders) return;
    const run = () => loaders.forEach((load) => void load().catch(() => {}));
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run, { timeout: 3_000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(run, 1_500);
    return () => window.clearTimeout(id);
  }, [routeName]);
}

/** Keeps the header in place while an authoring page's code arrives. */
function PageSkeleton() {
  return (
    <div className="mx-auto max-w-5xl space-y-4 px-3 py-8 sm:px-6" aria-busy="true" aria-label="Loading">
      <div className="h-12 w-64 max-w-full bg-sunk motion-safe:animate-pulse" />
      <div className="h-28 border-[3px] border-ink bg-sunk motion-safe:animate-pulse" />
      <div className="h-28 border-[3px] border-ink bg-sunk motion-safe:animate-pulse" />
    </div>
  );
}

function ScreenFallback() {
  return <main className="min-h-[100dvh] bg-paper" aria-busy="true" />;
}

export function App() {
  const pathname = usePathname();
  const route = matchRoute(pathname);
  usePrefetchNext(route.name);

  return (
    <>
      <ErrorBoundary>
        <Suspense fallback={<ScreenFallback />}>{renderRoute(route)}</Suspense>
      </ErrorBoundary>
      <Toaster />
    </>
  );
}

/** Authoring pages get the site header/footer; the projector and phone screens stay full-bleed. */
function Authoring({ children, route }: { children?: ReactNode; route?: AuthRoute }) {
  return (
    <SiteLayout>
      <Suspense fallback={<PageSkeleton />}>
        <AuthShell route={route}>
          <Suspense fallback={<PageSkeleton />}>{children}</Suspense>
        </AuthShell>
      </Suspense>
    </SiteLayout>
  );
}

function renderRoute(route: MatchedRoute) {
  switch (route.name) {
    case 'host_dashboard':
      return (
        <Authoring>
          <HostDashboard />
        </Authoring>
      );
    case 'quiz_new':
      return (
        <Authoring>
          <QuizEditorPage />
        </Authoring>
      );
    case 'quiz_edit':
      return (
        <Authoring>
          <QuizEditorPage quizId={route.id} />
        </Authoring>
      );
    case 'host_live':
      // key: a new room code (e.g. after Host again) must mount a fresh stage, not reuse old state.
      return <HostLiveStage key={route.code} roomCode={route.code} />;
    case 'player_join':
      return <PlayerJoin initialCode={route.code} />;
    case 'player_arena':
      return <PlayerArena key={route.code} roomCode={route.code} />;
    case 'login':
      return <Authoring route="login" />;
    case 'signup':
      return <Authoring route="signup" />;
    case 'reset_password':
      return <Authoring route="reset" />;
    case 'not_found':
      return <NotFound />;
  }
}
