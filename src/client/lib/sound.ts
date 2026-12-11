import { useCallback, useSyncExternalStore } from 'react';

/**
 * Tiny synthesized sound effects (WebAudio oscillators, no audio files).
 *
 * - Off by default for players (a room of phones beeping is noise); on by default for the
 *   host screen, which usually drives the room's speakers.
 * - The preference is per role and persists in localStorage.
 * - Browsers only allow audio after a user gesture; every call is a safe no-op until then.
 */

export type SoundRole = 'host' | 'player';
export type SoundCue = 'tick' | 'correct' | 'wrong' | 'reveal' | 'join' | 'start' | 'fanfare' | 'timeUp';

const STORAGE_KEY = (role: SoundRole) => `livequiz:sound:${role}`;
const listeners = new Set<() => void>();
let ctx: AudioContext | null = null;

function readEnabled(role: SoundRole): boolean {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY(role));
    if (raw === 'on') return true;
    if (raw === 'off') return false;
  } catch {
    // storage blocked: fall through to the default
  }
  return role === 'host';
}

export function isSoundEnabled(role: SoundRole): boolean {
  return readEnabled(role);
}

export function setSoundEnabled(role: SoundRole, enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY(role), enabled ? 'on' : 'off');
  } catch {
    // ignore: the toggle still works for this page load via the listeners below
    memoryOverride.set(role, enabled);
  }
  if (enabled) unlockAudio();
  for (const fn of listeners) fn();
}

const memoryOverride = new Map<SoundRole, boolean>();

function enabledFor(role: SoundRole): boolean {
  return memoryOverride.get(role) ?? readEnabled(role);
}

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!ctx) {
    try {
      ctx = new Ctor();
    } catch {
      return null;
    }
  }
  return ctx;
}

/** Call from a click/keypress handler so later cues can play. */
export function unlockAudio(): void {
  const c = getContext();
  if (c && c.state === 'suspended') void c.resume().catch(() => {});
}

function tone(c: AudioContext, freq: number, start: number, duration: number, type: OscillatorType, gain = 0.18) {
  const osc = c.createOscillator();
  const amp = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  amp.gain.setValueAtTime(0.0001, start);
  amp.gain.exponentialRampToValueAtTime(gain, start + 0.015);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(amp).connect(c.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

const CUES: Record<SoundCue, (c: AudioContext, t: number) => void> = {
  tick: (c, t) => tone(c, 880, t, 0.06, 'square', 0.06),
  join: (c, t) => {
    tone(c, 660, t, 0.08, 'sine', 0.12);
    tone(c, 990, t + 0.07, 0.1, 'sine', 0.12);
  },
  start: (c, t) => [523, 659, 784].forEach((f, i) => tone(c, f, t + i * 0.09, 0.14, 'triangle')),
  correct: (c, t) => {
    tone(c, 784, t, 0.12, 'triangle');
    tone(c, 1175, t + 0.1, 0.22, 'triangle');
  },
  wrong: (c, t) => {
    tone(c, 311, t, 0.16, 'sawtooth', 0.08);
    tone(c, 233, t + 0.14, 0.26, 'sawtooth', 0.08);
  },
  timeUp: (c, t) => tone(c, 220, t, 0.35, 'square', 0.07),
  reveal: (c, t) => [392, 523].forEach((f, i) => tone(c, f, t + i * 0.12, 0.18, 'triangle')),
  fanfare: (c, t) =>
    [523, 659, 784, 1047, 784, 1047].forEach((f, i) => tone(c, f, t + i * 0.13, i === 5 ? 0.5 : 0.16, 'triangle')),
};

export function playCue(role: SoundRole, cue: SoundCue): void {
  if (!enabledFor(role)) return;
  const c = getContext();
  if (!c || c.state !== 'running') return;
  try {
    CUES[cue](c, c.currentTime + 0.01);
  } catch {
    // audio is decoration; never let it break the game
  }
}

/** React binding: current on/off state plus a toggle that also unlocks audio. */
export function useSound(role: SoundRole): { enabled: boolean; toggle: () => void } {
  const enabled = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => enabledFor(role),
    () => false,
  );
  const toggle = useCallback(() => setSoundEnabled(role, !enabledFor(role)), [role]);
  return { enabled, toggle };
}
