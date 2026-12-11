// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PasscodeGate } from '../../src/client/components/PasscodeGate.js';
import { clearHostSession, setHostSession } from '../../src/client/lib/session.js';
import { setSocketForTests, type QuizClientSocket } from '../../src/client/lib/socket.js';
import { HostLiveStage } from '../../src/client/pages/HostLiveStage.js';
import { PlayerJoin } from '../../src/client/pages/PlayerJoin.js';
import type { HostHydrationSnapshot } from '../../src/domain/types.js';

type Listener = (...args: unknown[]) => void;

function createFakeSocket() {
  const listeners = new Map<string, Set<Listener>>();
  const emitWithAckMock = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const socket = {
    connected: true,
    active: true,
    on(event: string, fn: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return socket;
    },
    off(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return socket;
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    timeout: () => ({ emitWithAck: emitWithAckMock }),
  };
  return { socket: socket as unknown as QuizClientSocket, emitWithAckMock };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const lobbySnapshot = (): HostHydrationSnapshot => ({
  roomCode: 'K7M9PQ',
  quizId: 'quiz-1',
  quizTitle: 'Demo',
  totalQuestions: 3,
  phase: 'LOBBY',
  players: [{ playerId: 'p1', displayName: 'Priya', connected: true }],
  playerCount: 1,
  maxPlayers: 50,
});

afterEach(() => {
  setSocketForTests(null);
  clearHostSession('K7M9PQ');
  vi.restoreAllMocks();
});

describe('PasscodeGate', () => {
  it('shows the gate with a cooldown (no retry loop) when the first status check is rate limited', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429));

    render(
      <PasscodeGate>
        <p>secret dashboard</p>
      </PasscodeGate>,
    );

    expect(await screen.findByRole('heading', { name: 'Host passcode required' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts. Wait a minute and try again.');
    expect(screen.queryByText(/Retrying/)).not.toBeInTheDocument();
    expect(screen.queryByText('secret dashboard')).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('PlayerJoin', () => {
  it('keeps a pasted code with a separator and uses the join-screen RATE_LIMITED wording', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ exists: true, quizTitle: 'Demo', phase: 'LOBBY', playerCount: 3, maxPlayers: 50 }),
    );
    const fake = createFakeSocket();
    setSocketForTests(fake.socket);
    fake.emitWithAckMock.mockResolvedValue({ ok: false, error: { code: 'RATE_LIMITED', message: 'x' } });

    render(<PlayerJoin />);
    const codeInput = screen.getByLabelText('Room code');
    fireEvent.change(codeInput, { target: { value: 'k7m-9pq' } });
    expect(codeInput).toHaveValue('K7M9PQ');

    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Alex' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByText('Too many attempts. Wait a moment.')).toBeInTheDocument());
  });
});

describe('HostLiveStage', () => {
  it('offers Try again when host:join times out on a connected socket', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ passcodeRequired: false, authorized: true, publicBaseUrl: 'http://192.168.1.20:3000' }),
    );
    setHostSession('K7M9PQ', 'host-token');
    const fake = createFakeSocket();
    setSocketForTests(fake.socket);
    fake.emitWithAckMock
      .mockRejectedValueOnce(new Error('operation has timed out'))
      .mockResolvedValueOnce({ ok: true, data: lobbySnapshot() });

    render(<HostLiveStage roomCode="K7M9PQ" />);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't connect to the room");

    fireEvent.click(retry);
    expect(await screen.findByText('1 / 50 players')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows an error and closes the confirmation when a kick ack times out', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ passcodeRequired: false, authorized: true, publicBaseUrl: null }),
    );
    setHostSession('K7M9PQ', 'host-token');
    const fake = createFakeSocket();
    setSocketForTests(fake.socket);
    fake.emitWithAckMock
      .mockResolvedValueOnce({ ok: true, data: lobbySnapshot() })
      .mockRejectedValueOnce(new Error('operation has timed out'));

    render(<HostLiveStage roomCode="K7M9PQ" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Priya' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent("Can't reach the server. Try again."),
    );
    expect(screen.queryByText('Remove Priya?')).not.toBeInTheDocument();
  });
});
