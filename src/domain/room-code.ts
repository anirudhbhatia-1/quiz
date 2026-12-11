import { randomInt } from 'node:crypto';
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from './constants.js';

const MAX_CODE_GENERATION_ATTEMPTS = 20;

export function generateRoomCode(existingCodes?: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < MAX_CODE_GENERATION_ATTEMPTS; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      const idx = randomInt(0, ROOM_CODE_ALPHABET.length);
      code += ROOM_CODE_ALPHABET[idx]!;
    }
    if (!existingCodes || !existingCodes.has(code)) {
      return code;
    }
  }
  throw new Error('Failed to generate a unique room code after 20 attempts.');
}
