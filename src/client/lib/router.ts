import { createElement, useEffect, useState, type AnchorHTMLAttributes, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';

const NAVIGATE_EVENT = 'livequiz:navigate';

export type MatchedRoute =
  | { name: 'host_dashboard' }
  | { name: 'quiz_new' }
  | { name: 'quiz_edit'; id: string }
  | { name: 'host_live'; code: string }
  | { name: 'player_join'; code: string }
  | { name: 'player_arena'; code: string }
  | { name: 'login' }
  | { name: 'signup' }
  | { name: 'reset_password' }
  | { name: 'not_found' };

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => unknown };

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function navigate(path: string, options?: { replace?: boolean }): void {
  const commit = () => {
    if (options?.replace) {
      window.history.replaceState(null, '', path);
    } else {
      window.history.pushState(null, '', path);
    }
    window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT));
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
  };

  // Animated page change where the browser supports View Transitions; instant otherwise.
  const doc = document as ViewTransitionDocument;
  if (typeof doc.startViewTransition === 'function' && !prefersReducedMotion()) {
    doc.startViewTransition(() => flushSync(commit));
  } else {
    commit();
  }
}

export function usePathname(): string {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const sync = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', sync);
    window.addEventListener(NAVIGATE_EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(NAVIGATE_EVENT, sync);
    };
  }, []);

  return pathname;
}

export function matchRoute(pathname: string): MatchedRoute {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (clean === '/') return { name: 'host_dashboard' };
  if (clean === '/host/quizzes/new') return { name: 'quiz_new' };
  if (clean === '/login') return { name: 'login' };
  if (clean === '/signup') return { name: 'signup' };
  if (clean === '/reset-password') return { name: 'reset_password' };

  const editMatch = /^\/host\/quizzes\/([^/]+)$/.exec(clean);
  if (editMatch?.[1]) {
    return { name: 'quiz_edit', id: decodeURIComponent(editMatch[1]) };
  }

  const hostLiveMatch = /^\/host\/live\/([^/]+)$/.exec(clean);
  if (hostLiveMatch?.[1]) {
    return { name: 'host_live', code: decodeURIComponent(hostLiveMatch[1]).toUpperCase() };
  }

  if (clean === '/join') {
    return { name: 'player_join', code: '' };
  }

  const joinCodeMatch = /^\/join\/([^/]+)$/.exec(clean);
  if (joinCodeMatch?.[1]) {
    return { name: 'player_join', code: decodeURIComponent(joinCodeMatch[1]).toUpperCase() };
  }

  const playMatch = /^\/play\/([^/]+)$/.exec(clean);
  if (playMatch?.[1]) {
    return { name: 'player_arena', code: decodeURIComponent(playMatch[1]).toUpperCase() };
  }

  return { name: 'not_found' };
}

export function Link({
  href,
  onClick,
  children,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    navigate(href);
  };

  return createElement('a', { href, onClick: handleClick, ...rest }, children);
}
