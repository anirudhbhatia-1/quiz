import { useSyncExternalStore } from 'react';

/**
 * Tiny, dependency-free account store shared by the app shell and the API helper. The Supabase
 * client itself lives in a lazily loaded chunk (lib/authClient.ts), so players never download it.
 */

/** localStorage key the Supabase auth client persists its session under. */
export const AUTH_STORAGE_KEY = 'livequiz-auth';

export interface Account {
  email: string | null;
  signOut: () => Promise<void>;
}

let current: Account | null = null;
/** True once the server says hosts sign in with accounts (lets the header hide host-only links). */
let accountsMode = false;

export function setAccountsMode(on: boolean): void {
  accountsMode = on;
  listeners.forEach((listener) => listener());
}

export function useAccountsMode(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => accountsMode,
    () => false,
  );
}
const listeners = new Set<() => void>();
let tokenProvider: (() => Promise<string | null>) | null = null;

export function setAccount(account: Account | null): void {
  current = account;
  listeners.forEach((listener) => listener());
}

export function useAccount(): Account | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
}

/** Registered by the auth gate; returns a fresh (auto-refreshed) access token. */
export function setAccessTokenProvider(provider: (() => Promise<string | null>) | null): void {
  tokenProvider = provider;
}

/**
 * Access token for API calls. Pages outside the auth gate (the live stage) fall back to the
 * persisted session; if that token has expired the server answers 401 and the host is sent to
 * the dashboard, where the gate refreshes it.
 */
export async function getAccessToken(): Promise<string | null> {
  if (tokenProvider) return tokenProvider();
  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { access_token?: unknown };
    return typeof parsed.access_token === 'string' ? parsed.access_token : null;
  } catch {
    return null;
  }
}
