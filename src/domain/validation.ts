import { z } from 'zod';
import {
  DEFAULT_TIME_LIMIT_SEC,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_OPTION_LENGTH,
  MAX_OPTIONS_PER_QUESTION,
  MAX_PROMPT_LENGTH,
  MAX_QUESTIONS_PER_QUIZ,
  MAX_QUIZ_TITLE_LENGTH,
  MAX_TIME_LIMIT_SEC,
  MIN_DISPLAY_NAME_LENGTH,
  MIN_OPTIONS_PER_QUESTION,
  MIN_TIME_LIMIT_SEC,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
} from './constants.js';

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;
const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/;
const DISPLAY_NAME_ERROR = `Enter a display name between ${MIN_DISPLAY_NAME_LENGTH} and ${MAX_DISPLAY_NAME_LENGTH} characters.`;

const tokenSchema = z.string().min(1).max(128);

export const roomCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`), {
    message: 'Enter a valid 6-character room code.',
  });

export const displayNameSchema = z
  .string()
  .refine((value) => !CONTROL_CHARS_RE.test(value), { message: DISPLAY_NAME_ERROR })
  .refine((value) => !INVISIBLE_CHARS_RE.test(value), { message: DISPLAY_NAME_ERROR })
  .transform((value) => value.normalize('NFC').trim().replace(/\s+/g, ' '))
  .refine(
    (value) => {
      const length = Array.from(value).length;
      return length >= MIN_DISPLAY_NAME_LENGTH && length <= MAX_DISPLAY_NAME_LENGTH;
    },
    { message: DISPLAY_NAME_ERROR },
  );

export function normalizeName(displayName: string): string {
  return displayName.normalize('NFKC').toLowerCase();
}

const questionSchema = z
  .object({
    prompt: z.string().trim().min(1, 'Question prompt is required.').max(MAX_PROMPT_LENGTH),
    options: z
      .array(z.string().trim().min(1, 'Option text cannot be empty.').max(MAX_OPTION_LENGTH))
      .min(MIN_OPTIONS_PER_QUESTION)
      .max(MAX_OPTIONS_PER_QUESTION),
    correctIndex: z.number().int().min(0),
    timeLimitSec: z
      .number()
      .int()
      .min(MIN_TIME_LIMIT_SEC)
      .max(MAX_TIME_LIMIT_SEC)
      .default(DEFAULT_TIME_LIMIT_SEC),
  })
  .refine((q) => q.correctIndex < q.options.length, {
    path: ['correctIndex'],
    message: 'Pick one of the listed options as correct',
  })
  .refine((q) => new Set(q.options.map((option) => option.toLowerCase())).size === q.options.length, {
    path: ['options'],
    message: 'Options must be unique',
  });

export const quizInputSchema = z.object({
  title: z.string().trim().min(1, 'Quiz title is required.').max(MAX_QUIZ_TITLE_LENGTH),
  questions: z.array(questionSchema).min(1, 'Quiz must have at least 1 question.').max(MAX_QUESTIONS_PER_QUIZ),
});

export const hostActionSchema = z.object({
  roomCode: roomCodeSchema,
  hostToken: tokenSchema,
});

export const hostKickSchema = hostActionSchema.extend({
  playerId: z.string().uuid(),
});

export const playerJoinPayloadSchema = z
  .object({
    roomCode: roomCodeSchema,
    displayName: z.string().max(200).optional(),
    sessionToken: tokenSchema.optional(),
  })
  .refine((payload) => payload.sessionToken !== undefined || payload.displayName !== undefined, {
    message: 'displayName or sessionToken required',
  });

export const answerSubmitSchema = z.object({
  roomCode: roomCodeSchema,
  sessionToken: tokenSchema,
  questionIndex: z.number().int().min(0).max(MAX_QUESTIONS_PER_QUIZ - 1),
  optionIndex: z.number().int().min(0).max(MAX_OPTIONS_PER_QUESTION - 1),
});
