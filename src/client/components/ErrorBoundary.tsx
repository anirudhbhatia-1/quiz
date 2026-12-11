import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

function isChunkLoadError(error: Error): boolean {
  return /dynamically imported module|Importing a module script failed|Loading chunk|error loading dynamically/i.test(
    error.message,
  );
}

/** Last-resort screen: a page that fails to load (e.g. after a redeploy) offers a reload, never a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('LiveQuiz UI error', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const stale = isChunkLoadError(error);
    return (
      <main className="min-h-[100dvh] bg-paper text-ink flex items-center justify-center p-4">
        <div role="alert" className="w-full max-w-md border-[3px] border-ink bg-card p-6 shadow-brutal space-y-4 text-center">
          <h1 className="text-2xl uppercase">{stale ? 'LiveQuiz was updated' : 'Something went wrong'}</h1>
          <p className="text-sm text-muted">
            {stale
              ? 'A newer version is available. Reload to continue; your room and answers are kept.'
              : 'This screen hit an unexpected error. Reloading usually fixes it; your room and answers are kept.'}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="min-h-[48px] w-full border-[3px] border-ink bg-sun hover:bg-sun-soft px-5 font-display uppercase shadow-brutal-sm cursor-pointer"
          >
            Reload page
          </button>
        </div>
      </main>
    );
  }
}
