import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { AuthVerifier } from '../application/ports.js';

/**
 * Verifies Supabase Auth access tokens locally against the project's published signing keys
 * (asymmetric JWT keys), so checking a host's login costs no network round trip per request.
 * The key set is fetched once and refreshed by `jose` when Supabase rotates keys.
 */
export function createSupabaseAuthVerifier(supabaseUrl: string): AuthVerifier {
  const base = supabaseUrl.replace(/\/+$/, '');
  const issuer = `${base}/auth/v1`;
  const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });

  return {
    async verify(accessToken) {
      try {
        const { payload } = await jwtVerify(accessToken, jwks, { issuer, audience: 'authenticated' });
        if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
        return { userId: payload.sub, email: typeof payload.email === 'string' ? payload.email : null };
      } catch {
        return null;
      }
    },
  };
}
