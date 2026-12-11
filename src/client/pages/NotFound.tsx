import { Link } from '../lib/router.js';

export function NotFound() {
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-2xl border border-slate-800 bg-slate-900 p-8 text-center space-y-4">
        <h1 className="text-2xl font-bold text-white">Page not found</h1>
        <p className="text-sm text-slate-400">Check the URL, join a quiz with a room code, or open the host dashboard.</p>
        <div className="flex justify-center gap-3 pt-2">
          <Link
            href="/join"
            className="min-h-[44px] inline-flex items-center rounded-lg bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-sm font-semibold text-white"
          >
            Join a quiz
          </Link>
          <Link
            href="/"
            className="min-h-[44px] inline-flex items-center rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-4 py-2 text-sm font-medium text-slate-200"
          >
            Host dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
