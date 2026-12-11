export const MAX_PLAYERS_PER_ROOM = 50;
export const MAX_QUESTIONS_PER_QUIZ = 50;
export const MIN_OPTIONS_PER_QUESTION = 2;
export const MAX_OPTIONS_PER_QUESTION = 4;
export const MIN_TIME_LIMIT_SEC = 5;
export const MAX_TIME_LIMIT_SEC = 120;
export const DEFAULT_TIME_LIMIT_SEC = 20;

export const MAX_POINTS = 1000;
export const MIN_CORRECT_POINTS = 500;
export const LATE_GRACE_MS = 500;

export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export const LOBBY_IDLE_TTL_MS = 60 * 60 * 1000;
export const FINISHED_TTL_MS = 120 * 60 * 1000;
export const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
export const MAX_ACTIVE_ROOMS = 100;

export const MIN_DISPLAY_NAME_LENGTH = 1;
export const MAX_DISPLAY_NAME_LENGTH = 24;
export const MAX_QUIZ_TITLE_LENGTH = 100;
export const MAX_PROMPT_LENGTH = 300;
export const MAX_OPTION_LENGTH = 120;

export const RATE_WINDOW_MS = 5_000;
export const RATE_LIMIT_JOIN = 5;
export const RATE_LIMIT_ANSWER = 10;
export const RATE_LIMIT_HOST = 30;

export const LEADERBOARD_TOP_N = 10;
export const PODIUM_SIZE = 3;

export type EngineErrorCode =
  | 'VALIDATION_ERROR'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_FULL'
  | 'ROOM_LIMIT_REACHED'
  | 'GAME_ALREADY_FINISHED'
  | 'DUPLICATE_NAME'
  | 'INVALID_SESSION'
  | 'PLAYER_KICKED'
  | 'PLAYER_NOT_FOUND'
  | 'UNAUTHORIZED_HOST'
  | 'INVALID_PHASE'
  | 'NO_PLAYERS'
  | 'STALE_QUESTION'
  | 'ALREADY_ANSWERED'
  | 'ANSWER_WINDOW_CLOSED'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export const ERROR_MESSAGES: Record<EngineErrorCode, string> = {
  VALIDATION_ERROR: 'Invalid request data.',
  ROOM_NOT_FOUND: 'Room not found. Check the 6-character code.',
  ROOM_FULL: 'Room is full (50/50 players).',
  ROOM_LIMIT_REACHED: 'The server is hosting too many rooms. Try again later.',
  GAME_ALREADY_FINISHED: 'This quiz has already ended.',
  DUPLICATE_NAME: 'Display name is already taken in this room.',
  INVALID_SESSION: 'Your session for this room is no longer valid. Join again.',
  PLAYER_KICKED: 'You were removed from this room by the host.',
  PLAYER_NOT_FOUND: 'That player is not in this room.',
  UNAUTHORIZED_HOST: 'Host credentials are invalid for this room.',
  INVALID_PHASE: "That action isn't available right now.",
  NO_PLAYERS: 'Need at least 1 player to start.',
  STALE_QUESTION: 'That question is no longer active.',
  ALREADY_ANSWERED: 'Your answer is already locked in.',
  ANSWER_WINDOW_CLOSED: "Time's up for this question.",
  RATE_LIMITED: 'Too many requests. Wait a moment.',
  INTERNAL_ERROR: 'Something went wrong.',
};
