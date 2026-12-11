const PASSCODE_KEY = 'livequiz:hostPasscode';
const HOST_PREFIX = 'livequiz:host:';
const PLAYER_PREFIX = 'livequiz:player:';

export interface StoredHostSession {
  roomCode: string;
  hostToken: string;
}

export interface StoredPlayerSession {
  roomCode: string;
  playerId: string;
  sessionToken: string;
  displayName: string;
}

const memoryFallback = new Map<string, string>();
let storageFailed = false;

function readRaw(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key) ?? memoryFallback.get(key) ?? null;
  } catch {
    storageFailed = true;
    return memoryFallback.get(key) ?? null;
  }
}

function writeRaw(key: string, value: string): void {
  memoryFallback.set(key, value);
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    storageFailed = true;
  }
}

function deleteRaw(key: string): void {
  memoryFallback.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    storageFailed = true;
  }
}

export function hasStorageWarning(): boolean {
  return storageFailed;
}

export function getHostPasscode(): string | null {
  return readRaw(PASSCODE_KEY);
}

export function setHostPasscode(passcode: string): void {
  writeRaw(PASSCODE_KEY, passcode);
}

export function clearHostPasscode(): void {
  deleteRaw(PASSCODE_KEY);
}

export function getHostSession(roomCode: string): StoredHostSession | null {
  const raw = readRaw(`${HOST_PREFIX}${roomCode.toUpperCase()}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredHostSession>;
    if (typeof parsed.roomCode === 'string' && typeof parsed.hostToken === 'string') {
      return { roomCode: parsed.roomCode, hostToken: parsed.hostToken };
    }
    return null;
  } catch {
    return null;
  }
}

export function setHostSession(roomCode: string, hostToken: string): void {
  const code = roomCode.toUpperCase();
  writeRaw(`${HOST_PREFIX}${code}`, JSON.stringify({ roomCode: code, hostToken }));
}

export function clearHostSession(roomCode: string): void {
  deleteRaw(`${HOST_PREFIX}${roomCode.toUpperCase()}`);
}

export function listHostSessions(): StoredHostSession[] {
  const results: StoredHostSession[] = [];
  const seen = new Set<string>();
  try {
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key && key.startsWith(HOST_PREFIX)) {
        const code = key.slice(HOST_PREFIX.length);
        const session = getHostSession(code);
        if (session && !seen.has(session.roomCode)) {
          seen.add(session.roomCode);
          results.push(session);
        }
      }
    }
  } catch {
    storageFailed = true;
    for (const [key] of memoryFallback.entries()) {
      if (key.startsWith(HOST_PREFIX)) {
        const code = key.slice(HOST_PREFIX.length);
        const session = getHostSession(code);
        if (session && !seen.has(session.roomCode)) {
          seen.add(session.roomCode);
          results.push(session);
        }
      }
    }
  }
  return results;
}

export function getPlayerSession(roomCode: string): StoredPlayerSession | null {
  const raw = readRaw(`${PLAYER_PREFIX}${roomCode.toUpperCase()}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredPlayerSession>;
    if (
      typeof parsed.roomCode === 'string' &&
      typeof parsed.playerId === 'string' &&
      typeof parsed.sessionToken === 'string' &&
      typeof parsed.displayName === 'string'
    ) {
      return {
        roomCode: parsed.roomCode,
        playerId: parsed.playerId,
        sessionToken: parsed.sessionToken,
        displayName: parsed.displayName,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function setPlayerSession(session: StoredPlayerSession): void {
  const code = session.roomCode.toUpperCase();
  writeRaw(`${PLAYER_PREFIX}${code}`, JSON.stringify({ ...session, roomCode: code }));
}

export function clearPlayerSession(roomCode: string): void {
  deleteRaw(`${PLAYER_PREFIX}${roomCode.toUpperCase()}`);
}
