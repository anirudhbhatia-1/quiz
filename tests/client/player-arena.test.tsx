// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CountdownTimer } from '../../src/client/components/CountdownTimer.js';
import { OptionGrid } from '../../src/client/components/OptionGrid.js';
import { QrShareCard } from '../../src/client/components/QrShareCard.js';
import { clearPlayerSession, getPlayerSession, setPlayerSession } from '../../src/client/lib/session.js';
import { setSocketForTests, type QuizClientSocket } from '../../src/client/lib/socket.js';
import { PlayerArena } from '../../src/client/pages/PlayerArena.js';
import type { Ack, PlayerHydrationSnapshot, PlayerJoinAckData } from '../../src/domain/types.js';

type Listener = (...args: unknown[]) => void;

function createFakeSocket() {
  const listeners = new Map<string, Set<Listener>>();
  const emitWithAckMock = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const socket = {
    connected: true,
    on(event: string, fn: Listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return socket;
    },
    off(event: string, fn: Listener) {
      listeners.get(event)?.delete(fn);
      return socket;
    },
    emit: vi.fn(),
    timeout: () => ({
      emitWithAck: emitWithAckMock,
    }),
    trigger(event: string, ...args: unknown[]) {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    },
  };
  return {
    socket: socket as unknown as QuizClientSocket,
    raw: socket,
    emitWithAckMock,
  };
}

function makePlayerJoinAck(hydration: PlayerHydrationSnapshot): Ack<PlayerJoinAckData> {
  return {
    ok: true,
    data: {
      playerId: 'p1',
      sessionToken: 'tok-1',
      displayName: 'Priya',
      hydration,
    },
  };
}

describe('OptionGrid', () => {
  it('renders accessible A-D option names with hidden icons, handles keys 1-4 safely, and supports disabled lock state', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <div>
        <input aria-label="Text box" />
        <OptionGrid options={['Red', 'Blue']} disabled={false} selectedIndex={null} onSelect={onSelect} />
      </div>,
    );

    const btnA = screen.getByRole('button', { name: 'Option A: Red' });
    const btnB = screen.getByRole('button', { name: 'Option B: Blue' });
    expect(btnA.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(btnB.querySelector('[aria-hidden="true"]')).not.toBeNull();

    // Key 3 on 2-option question does nothing; Ctrl+1 does nothing; repeat does nothing
    fireEvent.keyDown(window, { key: '3' });
    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    fireEvent.keyDown(window, { key: '1', repeat: true });
    expect(onSelect).not.toHaveBeenCalled();

    // Key while input focused does nothing
    const textInput = screen.getByLabelText('Text box');
    textInput.focus();
    fireEvent.keyDown(window, { key: '2' });
    expect(onSelect).not.toHaveBeenCalled();
    textInput.blur();

    // Pressing '2' selects option B (index 1)
    fireEvent.keyDown(window, { key: '2' });
    expect(onSelect).toHaveBeenCalledWith(1);

    rerender(<OptionGrid options={['Red', 'Blue']} disabled={true} selectedIndex={1} onSelect={onSelect} />);
    const lockedBtn = screen.getByRole('button', { name: 'Option B: Blue' });
    expect(lockedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(lockedBtn).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(lockedBtn);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('CountdownTimer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows ceil seconds, invokes onExpire once at 0, and re-anchors when remainingMs changes', () => {
    vi.useFakeTimers();
    let mono = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => mono);

    const onExpire = vi.fn();
    const { rerender } = render(<CountdownTimer timeLimitMs={10_000} remainingMs={3_200} onExpire={onExpire} />);

    expect(screen.getByText('4s')).toBeInTheDocument();

    act(() => {
      mono += 3_300;
      vi.advanceTimersByTime(3_300);
    });
    expect(screen.getByText('0s')).toBeInTheDocument();
    expect(onExpire).toHaveBeenCalledTimes(1);

    // Further ticks do not call onExpire again
    act(() => {
      mono += 500;
      vi.advanceTimersByTime(500);
    });
    expect(onExpire).toHaveBeenCalledTimes(1);

    // Re-anchor when remainingMs changes for a new question
    rerender(<CountdownTimer timeLimitMs={10_000} remainingMs={9_500} onExpire={onExpire} />);
    expect(screen.getByText('10s')).toBeInTheDocument();
  });
});

describe('QrShareCard', () => {
  it('warns when running on localhost without PUBLIC_URL and hides warning with LAN URL', () => {
    const { rerender } = render(<QrShareCard roomCode="K7M9PQ" publicBaseUrl={null} />);
    // jsdom default origin is localhost
    expect(screen.getByText(/can't open localhost/i)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /qr code to join room K7M9PQ/i })).toBeInTheDocument();

    rerender(<QrShareCard roomCode="K7M9PQ" publicBaseUrl="http://192.168.1.25:3001" />);
    expect(screen.queryByText(/can't open localhost/i)).toBeNull();
  });
});

describe('PlayerArena state machine and recovery', () => {
  beforeEach(() => {
    clearPlayerSession('K7M9PQ');
    setPlayerSession({
      roomCode: 'K7M9PQ',
      playerId: 'p1',
      sessionToken: 'tok-1',
      displayName: 'Priya',
    });
  });

  afterEach(() => {
    setSocketForTests(null);
    clearPlayerSession('K7M9PQ');
  });

  it('handles ALREADY_ANSWERED by re-hydrating selectedOptionIndex and ignores stale round_result events', async () => {
    const fake = createFakeSocket();
    setSocketForTests(fake.socket);

    fake.emitWithAckMock
      .mockResolvedValueOnce(
        makePlayerJoinAck({
          phase: 'QUESTION_ACTIVE',
          quizTitle: 'Demo',
          totalQuestions: 2,
          playerCount: 5,
          maxPlayers: 50,
          hostConnected: true,
          totalScore: 0,
          currentRank: null,
          activeQuestion: {
            questionIndex: 1,
            totalQuestions: 2,
            prompt: 'Q2 prompt?',
            options: ['Mars', 'Venus'],
            timeLimitMs: 15_000,
            remainingMs: 14_000,
          },
          hasAnsweredCurrent: false,
          selectedOptionIndex: null,
        }),
      )
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'ALREADY_ANSWERED', message: 'Your answer is already locked in.' },
      })
      .mockResolvedValueOnce(
        makePlayerJoinAck({
          phase: 'QUESTION_ACTIVE',
          quizTitle: 'Demo',
          totalQuestions: 2,
          playerCount: 5,
          maxPlayers: 50,
          hostConnected: true,
          totalScore: 0,
          currentRank: null,
          activeQuestion: {
            questionIndex: 1,
            totalQuestions: 2,
            prompt: 'Q2 prompt?',
            options: ['Mars', 'Venus'],
            timeLimitMs: 15_000,
            remainingMs: 12_000,
          },
          hasAnsweredCurrent: true,
          selectedOptionIndex: 0,
        }),
      );

    render(<PlayerArena roomCode="K7M9PQ" />);

    await waitFor(() => expect(screen.getByText('Q2 prompt?')).toBeInTheDocument());

    // Emit stale round result for Q0 (< active questionIndex 1) -> must be ignored
    act(() => {
      fake.raw.trigger('player:round_result', {
        questionIndex: 0,
        totalQuestions: 2,
        prompt: 'Old Q1?',
        options: ['A', 'B'],
        correctIndex: 0,
        selectedOptionIndex: 0,
        isCorrect: true,
        pointsAwarded: 900,
        elapsedMs: 1000,
        totalScore: 900,
        rank: 1,
        totalPlayers: 5,
        missedDueToLateJoin: false,
      });
    });
    expect(screen.getByText('Q2 prompt?')).toBeInTheDocument();

    // Tap Option B -> server returns ALREADY_ANSWERED -> re-hydrates Option A as locked
    fireEvent.click(screen.getByRole('button', { name: 'Option B: Venus' }));
    await waitFor(() => expect(screen.getByText(/answer locked in/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Option A: Mars' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders exit screen on player:kicked, keeps final card on room:closed in FINISHED, and suppresses auto-rejoin on session:replaced', async () => {
    const fake = createFakeSocket();
    setSocketForTests(fake.socket);

    fake.emitWithAckMock.mockResolvedValue(
      makePlayerJoinAck({
        phase: 'FINISHED',
        quizTitle: 'Demo',
        totalQuestions: 2,
        playerCount: 10,
        maxPlayers: 50,
        hostConnected: true,
        totalScore: 1800,
        currentRank: 1,
        finalResult: {
          rank: 1,
          totalPlayers: 10,
          totalScore: 1800,
          correctCount: 2,
          totalQuestions: 2,
          totalCorrectResponseMs: 3200,
          podiumTop3: [],
        },
      }),
    );

    render(<PlayerArena roomCode="K7M9PQ" />);
    await waitFor(() => expect(screen.getByText(/rank 1 of 10/i)).toBeInTheDocument());

    // room:closed while FINISHED keeps the final card and adds the closed note
    act(() => {
      fake.raw.trigger('room:closed', { reason: 'Session closed by host.' });
    });
    expect(screen.getByText(/rank 1 of 10/i)).toBeInTheDocument();
    expect(screen.getByText(/the host closed this room/i)).toBeInTheDocument();
    expect(getPlayerSession('K7M9PQ')).toBeNull();

    // session:replaced suppresses auto-rejoin on subsequent connect
    const callsBefore = fake.emitWithAckMock.mock.calls.length;
    act(() => {
      fake.raw.trigger('session:replaced', { role: 'player' });
    });
    expect(screen.getByText(/opened this game in another tab/i)).toBeInTheDocument();
    act(() => {
      fake.raw.trigger('connect');
    });
    expect(fake.emitWithAckMock.mock.calls.length).toBe(callsBefore);

    // player:kicked shows kicked exit screen
    act(() => {
      fake.raw.trigger('player:kicked', { reason: 'You were removed from this room by the host.' });
    });
    expect(screen.getByText(/removed from this room by the host/i)).toBeInTheDocument();
  });
});
