import { LogOut } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAccount, useAccountsMode } from '../lib/account.js';
import { Link, usePathname } from '../lib/router.js';

function BrandMark() {
  return (
    <Link
      href="/"
      className="group inline-flex items-center gap-2 font-display text-lg uppercase tracking-tight text-ink"
      aria-label="LiveQuiz home"
    >
      <span
        aria-hidden="true"
        className="inline-flex h-9 w-9 items-center justify-center border-[3px] border-ink bg-sun shadow-brutal-sm motion-safe:transition-transform group-hover:-rotate-6"
      >
        LQ
      </span>
      <span>LiveQuiz</span>
    </Link>
  );
}

const NAV = [
  { href: '/', label: 'Quizzes' },
  { href: '/host/quizzes/new', label: 'New quiz' },
  { href: '/join', label: 'Join a game' },
];

/** Header, skip link and footer for the host's authoring pages (not the projector or player screens). */
function AccountMenu() {
  const account = useAccount();
  const [busy, setBusy] = useState(false);
  if (!account) return null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="hidden max-w-[14rem] truncate text-sm font-semibold text-muted sm:inline" title={account.email ?? undefined}>
        {account.email}
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void account.signOut().finally(() => setBusy(false));
        }}
        className="inline-flex min-h-[40px] items-center gap-1.5 border-2 border-ink bg-card px-3 text-sm font-bold hover:bg-sun disabled:opacity-50 cursor-pointer"
      >
        <LogOut className="h-4 w-4" aria-hidden="true" />
        Log out
      </button>
    </div>
  );
}

export function SiteLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const account = useAccount();
  const accountsMode = useAccountsMode();
  // Logged out in accounts mode, Quizzes/New quiz would only lead back to the login screen.
  const nav = accountsMode && !account ? NAV.filter((item) => item.href === '/join') : NAV;
  return (
    <div className="flex min-h-[100dvh] flex-col bg-paper">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:border-[3px] focus:border-ink focus:bg-sun focus:px-4 focus:py-2 focus:font-bold"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b-[3px] border-ink bg-paper/95 backdrop-blur-sm">
        <nav
          aria-label="Main"
          className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5 sm:px-6"
        >
          <BrandMark />
          <ul className="flex flex-wrap items-center gap-1 sm:gap-2">
            {nav.map((item) => {
              const active = item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={active ? 'page' : undefined}
                    className={`inline-flex min-h-[40px] items-center border-2 px-3 text-sm font-bold motion-safe:transition-colors ${
                      active ? 'border-ink bg-ink text-card' : 'border-transparent text-ink hover:border-ink hover:bg-card'
                    }`}
                  >
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
          <AccountMenu />
        </nav>
      </header>
      <div id="main-content" tabIndex={-1} className="flex-1 outline-none">
        {children}
      </div>
      <footer className="border-t-[3px] border-ink bg-card">
        <div className="mx-auto flex max-w-5xl flex-col gap-2 px-3 py-5 text-sm sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p className="font-semibold">
            <span className="font-display uppercase">LiveQuiz</span> · live quizzes for up to 50 players. No app or sign-up
            for players.
          </p>
          <p className="text-muted">
            On the live stage: <kbd className="font-display text-ink">N</kbd> next ·{' '}
            <kbd className="font-display text-ink">P</kbd> players · <kbd className="font-display text-ink">F</kbd> full
            screen
          </p>
        </div>
      </footer>
    </div>
  );
}
