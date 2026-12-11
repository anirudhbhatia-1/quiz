import type { ValidationIssue } from '../../domain/types.js';
import { getAccessToken } from './account.js';
import { clearHostPasscode, getHostPasscode } from './session.js';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: ValidationIssue[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T>(
  path: string,
  init?: RequestInit & { passcodeOverride?: string },
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && init?.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }

  const passcode = init?.passcodeOverride ?? getHostPasscode();
  if (passcode) {
    headers.set('x-host-passcode', passcode);
  }
  // Accounts mode: the signed-in host's Supabase access token.
  if (path.startsWith('/api/') && !headers.has('Authorization')) {
    const token = await getAccessToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(path, { ...init, headers });
  if (response.status === 204) {
    return undefined as T;
  }

  const body = (await response.json().catch(() => null)) as
    | { error?: { code?: string; message?: string; details?: ValidationIssue[] } }
    | T
    | null;

  if (!response.ok) {
    const errObj = (body as { error?: { code?: string; message?: string; details?: ValidationIssue[] } } | null)?.error;
    const code = errObj?.code ?? 'INTERNAL_ERROR';
    const message = errObj?.message ?? `Request failed with status ${response.status}`;

    if (response.status === 401 && code === 'UNAUTHORIZED_HOST') {
      clearHostPasscode();
      window.dispatchEvent(new CustomEvent('livequiz:passcode-required'));
      window.dispatchEvent(new CustomEvent('livequiz:auth-required'));
    }

    throw new ApiError(response.status, code, message, errObj?.details);
  }

  return body as T;
}
