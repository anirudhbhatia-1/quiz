import { describe, expect, it } from 'vitest';
import { generateRoomCode } from '../../src/domain/room-code.js';

describe('generateRoomCode', () => {
  it('generates 6-char uppercase codes excluding 0, O, 1, I, L and avoiding collisions', () => {
    const seen = new Set<string>(['AAAAAA']);
    for (let i = 0; i < 200; i += 1) {
      const code = generateRoomCode(seen);
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
      expect(seen.has(code)).toBe(false);
      seen.add(code);
    }
  });
});
