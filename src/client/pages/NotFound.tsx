import { Link } from '../lib/router.js';
import { useDocumentTitle } from '../lib/useDocumentTitle.js';

export function NotFound() {
  useDocumentTitle('Page not found');
  return (
    <main className="min-h-screen bg-paper text-ink flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-2xl shadow-brutal border-[3px] border-ink bg-card p-8 text-center space-y-4">
        <h1 className="text-2xl font-bold text-ink">Page not found</h1>
        <p className="text-sm text-muted">Check the URL, join a quiz with a room code, or open the host dashboard.</p>
        <div className="flex justify-center gap-3 pt-2">
          <Link
            href="/join"
            className="min-h-[44px] inline-flex items-center rounded-lg bg-sun hover:bg-sun-soft px-4 py-2 text-sm font-semibold text-ink border-2 border-ink shadow-brutal-sm font-bold"
          >
            Join a quiz
          </Link>
          <Link
            href="/"
            className="min-h-[44px] inline-flex items-center rounded-lg border-2 border-ink bg-card hover:bg-sun px-4 py-2 text-sm font-medium text-ink"
          >
            Host dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
