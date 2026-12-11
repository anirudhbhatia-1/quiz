import { ERROR_MESSAGES, type EngineErrorCode } from '../../domain/constants.js';

const EXTRA_ERROR_MESSAGES: Record<string, string> = {
  QUIZ_NOT_FOUND: 'This quiz no longer exists.',
  NOT_FOUND: 'Not found.',
  PAYLOAD_TOO_LARGE: 'Request is too large.',
};

export function getErrorMessage(code: string, fallback?: string): string {
  if (code in ERROR_MESSAGES) {
    return ERROR_MESSAGES[code as EngineErrorCode];
  }
  if (code in EXTRA_ERROR_MESSAGES) {
    return EXTRA_ERROR_MESSAGES[code]!;
  }
  return fallback ?? ERROR_MESSAGES.INTERNAL_ERROR;
}
