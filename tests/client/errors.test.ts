// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { getErrorMessage } from '../../src/client/lib/errors.js';
import { ERROR_MESSAGES, type EngineErrorCode } from '../../src/domain/constants.js';

describe('client error map', () => {
  it('provides a user-facing message for every EngineErrorCode', () => {
    const codes = Object.keys(ERROR_MESSAGES) as EngineErrorCode[];
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) {
      const msg = getErrorMessage(code);
      expect(typeof msg).toBe('string');
      expect(msg.trim().length).toBeGreaterThan(0);
    }
    expect(getErrorMessage('UNKNOWN_CODE', 'Fallback text')).toBe('Fallback text');
  });
});
