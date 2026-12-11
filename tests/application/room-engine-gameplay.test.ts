import { describe, expect, it } from 'vitest';
import { RoomEngine } from '../../src/application/room-engine.js';
import { FINISHED_TTL_MS, LATE_GRACE_MS } from '../../src/domain/constants.js';
import type { QuizRecord } from '../../src/domain/types.js';
import { assertInvariants, createFakeBroadcaster, createFakeClock, makeSampleQuiz } from './helpers.js';

describe('RoomEngine gameplay and timing', () => {
  it('scores faster right answers higher, accepts +200ms grace at 500 pts, and rejects +600ms', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const quiz = makeSampleQuiz({ timeLimitSec: 10 });
    const created = engine.createRoom(quiz);
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const pFast = engine.joinPlayer({ roomCode, displayName: 'Fast', socketId: 's1' });
    const pGrace = engine.joinPlayer({ roomCode, displayName: 'Grace', socketId: 's2' });
    const pWrong = engine.joinPlayer({ roomCode, displayName: 'Wrong', socketId: 's3' });
    const pLate = engine.joinPlayer({ roomCode, displayName: 'Late', socketId: 's4' });
    if (!pFast.ok || !pGrace.ok || !pWrong.ok || !pLate.ok) throw new Error('join failed');

    expect(engine.startGame({ roomCode, hostToken })).toEqual({ ok: true, value: { started: true } });
    assertInvariants(engine, roomCode, broadcaster);

    clock.advance(2_000);
    expect(
      engine.submitAnswer({
        roomCode,
        sessionToken: pFast.value.sessionToken,
        questionIndex: 0,
        optionIndex: 0,
      }).ok,
    ).toBe(true);
    assertInvariants(engine, roomCode, broadcaster);

    const dup = engine.submitAnswer({
      roomCode,
      sessionToken: pFast.value.sessionToken,
      questionIndex: 0,
      optionIndex: 1,
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('ALREADY_ANSWERED');

    const stale = engine.submitAnswer({
      roomCode,
      sessionToken: pWrong.value.sessionToken,
      questionIndex: 1,
      optionIndex: 0,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('STALE_QUESTION');

    expect(
      engine.submitAnswer({
        roomCode,
        sessionToken: pWrong.value.sessionToken,
        questionIndex: 0,
        optionIndex: 1,
      }).ok,
    ).toBe(true);

    // Within 500ms grace window (+200ms) -> accepted, clamped to 500 pts
    clock.advance(8_200);
    expect(
      engine.submitAnswer({
        roomCode,
        sessionToken: pGrace.value.sessionToken,
        questionIndex: 0,
        optionIndex: 0,
      }).ok,
    ).toBe(true);
    assertInvariants(engine, roomCode, broadcaster);

    // Past 500ms grace (+600ms) -> timer fired at 10_500ms -> ANSWER_WINDOW_CLOSED
    clock.advance(400);
    const late = engine.submitAnswer({
      roomCode,
      sessionToken: pLate.value.sessionToken,
      questionIndex: 0,
      optionIndex: 0,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe('ANSWER_WINDOW_CLOSED');
    assertInvariants(engine, roomCode, broadcaster);

    const reveal = broadcaster.lastEvent('toHostReveal')?.[1];
    expect(reveal).toBeDefined();
    expect(reveal?.leaderboardTop10.map((e) => [e.playerId, e.score])).toEqual([
      [pFast.value.playerId, 900],
      [pGrace.value.playerId, 500],
      [pLate.value.playerId, 0],
      [pWrong.value.playerId, 0],
    ]);
  });

  it('commits scores only at close and preserves pre-close totals on mid-question reconnect', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ timeLimitSec: 20 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const p1 = engine.joinPlayer({ roomCode, displayName: 'A', socketId: 's1' });
    const p2 = engine.joinPlayer({ roomCode, displayName: 'B', socketId: 's2' });
    if (!p1.ok || !p2.ok) throw new Error('join failed');

    engine.startGame({ roomCode, hostToken });
    clock.advance(1_000);
    const ans = engine.submitAnswer({
      roomCode,
      sessionToken: p1.value.sessionToken,
      questionIndex: 0,
      optionIndex: 0,
    });
    expect(ans).toEqual({ ok: true, value: { accepted: true, questionIndex: 0, optionIndex: 0 } });
    assertInvariants(engine, roomCode, broadcaster);

    // Reconnect before close: committed totalScore must still be 0 and rank null
    const recon = engine.joinPlayer({
      roomCode,
      sessionToken: p1.value.sessionToken,
      socketId: 's1_re',
    });
    expect(recon.ok).toBe(true);
    if (recon.ok) {
      expect(recon.value.hydration.totalScore).toBe(0);
      expect(recon.value.hydration.currentRank).toBeNull();
      expect(recon.value.hydration.hasAnsweredCurrent).toBe(true);
      expect(recon.value.hydration.selectedOptionIndex).toBe(0);
      expect(recon.value.hydration.activeQuestion?.remainingMs).toBe(19_000);
    }
    expect(engine._inspectRoomForTests(roomCode)?.players[0]?.score).toBe(0);

    // Host closes round -> points commit now
    expect(engine.endQuestion({ roomCode, hostToken })).toEqual({ ok: true, value: { closed: true } });
    assertInvariants(engine, roomCode, broadcaster);
    expect(engine._inspectRoomForTests(roomCode)?.players.find((p) => p.playerId === p1.value.playerId)?.score).toBe(975);
    const roundResult = broadcaster
      .eventsOf('toPlayerRoundResult')
      .find(([sid]) => sid === 's1_re')?.[1];
    expect(roundResult?.totalScore).toBe(975);
    expect(roundResult?.pointsAwarded).toBe(975);
  });

  it('auto-closes on answer, disconnect, and kick when connected players remain >=1, but waits if 0 connected', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ timeLimitSec: 20, questionCount: 3 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const p1 = engine.joinPlayer({ roomCode, displayName: 'P1', socketId: 's1' });
    const p2 = engine.joinPlayer({ roomCode, displayName: 'P2', socketId: 's2' });
    const p3 = engine.joinPlayer({ roomCode, displayName: 'P3', socketId: 's3' });
    if (!p1.ok || !p2.ok || !p3.ok) throw new Error('join failed');

    // Q0: 2 answered, 3rd disconnects -> immediate auto-close
    engine.startGame({ roomCode, hostToken });
    clock.advance(1_000);
    engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 0 });
    engine.submitAnswer({ roomCode, sessionToken: p2.value.sessionToken, questionIndex: 0, optionIndex: 1 });
    engine.handleDisconnect('s3');
    assertInvariants(engine, roomCode, broadcaster);
    expect(broadcaster.eventsOf('toHostReveal')).toHaveLength(1);

    // Reconnect p3 and advance to Q1: kick unanswered p3 -> immediate auto-close & excluded from reveal counts
    engine.joinPlayer({ roomCode, sessionToken: p3.value.sessionToken, socketId: 's3_re' });
    expect(engine.nextQuestion({ roomCode, hostToken })).toEqual({
      ok: true,
      value: { phase: 'QUESTION_ACTIVE' },
    });
    clock.advance(1_000);
    engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 1, optionIndex: 0 });
    engine.submitAnswer({ roomCode, sessionToken: p2.value.sessionToken, questionIndex: 1, optionIndex: 0 });
    engine.kickPlayer({ roomCode, hostToken, playerId: p3.value.playerId });
    assertInvariants(engine, roomCode, broadcaster);
    expect(broadcaster.eventsOf('toHostReveal')).toHaveLength(2);
    const revealQ1 = broadcaster.lastEvent('toHostReveal')?.[1];
    expect(revealQ1?.optionCounts).toEqual([2, 0, 0, 0]);
    expect(revealQ1?.unansweredCount).toBe(0);

    // Q2: both remaining players disconnect without answering -> stays QUESTION_ACTIVE until timer
    expect(engine.nextQuestion({ roomCode, hostToken })).toEqual({
      ok: true,
      value: { phase: 'QUESTION_ACTIVE' },
    });
    engine.handleDisconnect('s1');
    engine.handleDisconnect('s2');
    assertInvariants(engine, roomCode, broadcaster);
    expect(engine._inspectRoomForTests(roomCode)?.phase).toBe('QUESTION_ACTIVE');

    clock.advance(20_000 + LATE_GRACE_MS);
    assertInvariants(engine, roomCode, broadcaster);
    expect(engine._inspectRoomForTests(roomCode)?.phase).toBe('QUESTION_REVEAL');
  });

  it('rejects answers past grace even if timer callback is delayed, and prevents double close', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ timeLimitSec: 10 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const p1 = engine.joinPlayer({ roomCode, displayName: 'A', socketId: 's1' });
    if (!p1.ok) throw new Error('join failed');
    engine.startGame({ roomCode, hostToken });

    // Simulate delayed event-loop callback: advance mono clock past grace without running timers
    clock.advanceMonoOnly(10_600);
    const late = engine.submitAnswer({
      roomCode,
      sessionToken: p1.value.sessionToken,
      questionIndex: 0,
      optionIndex: 0,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe('ANSWER_WINDOW_CLOSED');

    expect(engine.endQuestion({ roomCode, hostToken })).toEqual({ ok: true, value: { closed: true } });
    clock.advance(20_000);
    expect(broadcaster.eventsOf('toHostReveal')).toHaveLength(1);
    const secondEnd = engine.endQuestion({ roomCode, hostToken });
    expect(secondEnd.ok).toBe(false);
    if (!secondEnd.ok) expect(secondEnd.error.code).toBe('INVALID_PHASE');
  });

  it('enforces exact check order on submitAnswer', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const quiz: QuizRecord = {
      id: 'q2',
      title: '2-Option',
      createdAt: 1,
      updatedAt: 1,
      questions: [
        { id: '1', position: 0, prompt: 'Q1', options: ['Yes', 'No'], correctIndex: 0, timeLimitSec: 10 },
        { id: '2', position: 1, prompt: 'Q2', options: ['Yes', 'No'], correctIndex: 1, timeLimitSec: 10 },
      ],
    };
    const created = engine.createRoom(quiz);
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const p1 = engine.joinPlayer({ roomCode, displayName: 'P1', socketId: 's1' });
    const pKicked = engine.joinPlayer({ roomCode, displayName: 'Kicked', socketId: 's2' });
    if (!p1.ok || !pKicked.ok) throw new Error('join failed');
    engine.kickPlayer({ roomCode, hostToken, playerId: pKicked.value.playerId });

    // Unknown room
    expect(engine.submitAnswer({ roomCode: 'ZZZZZZ', sessionToken: 'x', questionIndex: 0, optionIndex: 0 })).toMatchObject({
      ok: false,
      error: { code: 'ROOM_NOT_FOUND' },
    });
    // Unknown session
    expect(engine.submitAnswer({ roomCode, sessionToken: 'bad', questionIndex: 0, optionIndex: 0 })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_SESSION' },
    });
    // Kicked token
    expect(
      engine.submitAnswer({ roomCode, sessionToken: pKicked.value.sessionToken, questionIndex: 0, optionIndex: 0 }),
    ).toMatchObject({ ok: false, error: { code: 'PLAYER_KICKED' } });
    // LOBBY -> INVALID_PHASE
    expect(
      engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 0 }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });

    engine.startGame({ roomCode, hostToken });
    // Option index out of bounds for 2-option question -> VALIDATION_ERROR
    expect(
      engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 3 }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });

    engine.endQuestion({ roomCode, hostToken });
    // QUESTION_REVEAL: current index -> ANSWER_WINDOW_CLOSED, older/other index -> STALE_QUESTION
    expect(
      engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 0 }),
    ).toMatchObject({ ok: false, error: { code: 'ANSWER_WINDOW_CLOSED' } });
    expect(
      engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 1, optionIndex: 0 }),
    ).toMatchObject({ ok: false, error: { code: 'STALE_QUESTION' } });
  });

  it('handles late joiner timing, reveal exclusion + missedDueToLateJoin, kick during reveal, finished, and TTL', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ timeLimitSec: 10, questionCount: 1 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    const p1 = engine.joinPlayer({ roomCode, displayName: 'Early', socketId: 's1' });
    if (!p1.ok) throw new Error('join failed');
    engine.joinHost({ roomCode, hostToken, socketId: 'h1' });
    engine.startGame({ roomCode, hostToken });

    // Late joiner joins 5s into 10s question and answers right away -> 750 pts
    clock.advance(5_000);
    const pLateActive = engine.joinPlayer({ roomCode, displayName: 'Mid', socketId: 's2' });
    if (!pLateActive.ok) throw new Error('join failed');
    expect(pLateActive.value.hydration.activeQuestion?.remainingMs).toBe(5_000);
    engine.submitAnswer({ roomCode, sessionToken: pLateActive.value.sessionToken, questionIndex: 0, optionIndex: 0 });
    engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 1 });

    // Question auto-closed to QUESTION_REVEAL
    const reveal1 = broadcaster.lastEvent('toHostReveal')?.[1];
    expect(reveal1?.prompt).toBe('Question 1?');
    expect(reveal1?.options).toHaveLength(4);
    expect(reveal1?.optionCounts).toEqual([1, 1, 0, 0]);
    expect(reveal1?.unansweredCount).toBe(0);

    // Late joiner arriving DURING reveal is excluded from reveal counts and gets missedDueToLateJoin = true
    const pJoinReveal = engine.joinPlayer({ roomCode, displayName: 'RevealJoiner', socketId: 's3' });
    if (!pJoinReveal.ok) throw new Error('join failed');
    expect(pJoinReveal.value.hydration.lastRoundResult?.missedDueToLateJoin).toBe(true);

    // Host refresh during reveal sees full reveal state
    const hostHydration = engine.joinHost({ roomCode, hostToken, socketId: 'h2' });
    expect(hostHydration.ok && hostHydration.value.reveal?.optionCounts).toEqual([1, 1, 0, 0]);

    // Kick Mid during reveal -> histogram unchanged, Mid gone from leaderboardTop10
    engine.kickPlayer({ roomCode, hostToken, playerId: pLateActive.value.playerId });
    const revealAfterKick = broadcaster.lastEvent('toHostReveal')?.[1];
    expect(revealAfterKick?.optionCounts).toEqual([1, 1, 0, 0]);
    expect(revealAfterKick?.leaderboardTop10.some((e) => e.playerId === pLateActive.value.playerId)).toBe(false);

    // Next question moves to FINISHED
    expect(engine.nextQuestion({ roomCode, hostToken })).toEqual({ ok: true, value: { phase: 'FINISHED' } });
    const finished = broadcaster.lastEvent('toHostFinished')?.[1];
    expect(finished?.quizId).toBe('quiz-1');
    expect(finished?.standings).toHaveLength(2);

    // Fresh join rejected in FINISHED, rejoin allowed
    const freshAfterEnd = engine.joinPlayer({ roomCode, displayName: 'TooLate', socketId: 's4' });
    expect(freshAfterEnd).toMatchObject({ ok: false, error: { code: 'GAME_ALREADY_FINISHED' } });
    const rejoinAfterEnd = engine.joinPlayer({
      roomCode,
      sessionToken: p1.value.sessionToken,
      socketId: 's1_final',
    });
    expect(rejoinAfterEnd.ok && rejoinAfterEnd.value.hydration.finalResult?.totalPlayers).toBe(2);

    // Finished room TTL cleanup (120m)
    clock.advance(FINISHED_TTL_MS - 1000);
    expect(engine.cleanupExpiredRooms()).toBe(0);
    clock.advance(1000);
    expect(engine.cleanupExpiredRooms()).toBe(1);
    assertInvariants(engine, roomCode, broadcaster);
  });

  it('rejects commands in invalid phases per the phase matrix', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz({ questionCount: 1 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;

    // LOBBY with 0 players -> startGame fails NO_PLAYERS
    expect(engine.startGame({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'NO_PLAYERS' } });
    expect(engine.endQuestion({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    expect(engine.nextQuestion({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });

    const p1 = engine.joinPlayer({ roomCode, displayName: 'P1', socketId: 's1' });
    if (!p1.ok) throw new Error('join failed');

    // QUESTION_ACTIVE
    engine.startGame({ roomCode, hostToken });
    expect(engine.startGame({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    expect(engine.nextQuestion({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });

    // QUESTION_REVEAL
    engine.endQuestion({ roomCode, hostToken });
    expect(engine.startGame({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    expect(engine.endQuestion({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });

    // FINISHED
    engine.nextQuestion({ roomCode, hostToken });
    expect(engine.startGame({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    expect(engine.endQuestion({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    expect(engine.nextQuestion({ roomCode, hostToken })).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: p1.value.playerId })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_PHASE' },
    });
    expect(
      engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 0 }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
  });

  it('reports each question close exactly once with its reason (all_answered, host, timer)', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const closed: Array<{ questionIndex: number; reason: string; answeredCount: number }> = [];
    const engine = new RoomEngine(broadcaster, clock, {
      onQuestionClosed: ({ questionIndex, reason, answeredCount }) =>
        closed.push({ questionIndex, reason, answeredCount }),
    });
    const created = engine.createRoom(makeSampleQuiz({ questionCount: 3, timeLimitSec: 10 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;
    const p1 = engine.joinPlayer({ roomCode, displayName: 'P1', socketId: 's1' });
    const p2 = engine.joinPlayer({ roomCode, displayName: 'P2', socketId: 's2' });
    if (!p1.ok || !p2.ok) throw new Error('join failed');

    // Q0: everyone answers -> all_answered
    engine.startGame({ roomCode, hostToken });
    engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 0 });
    engine.submitAnswer({ roomCode, sessionToken: p2.value.sessionToken, questionIndex: 0, optionIndex: 1 });
    // A kick during reveal re-emits the reveal but must not count as another close.
    engine.kickPlayer({ roomCode, hostToken, playerId: p2.value.playerId });

    // Q1: host ends early -> host
    engine.nextQuestion({ roomCode, hostToken });
    engine.endQuestion({ roomCode, hostToken });

    // Q2: nobody answers -> timer (time limit + grace)
    engine.nextQuestion({ roomCode, hostToken });
    clock.advance(10_000 + LATE_GRACE_MS);

    expect(closed).toEqual([
      { questionIndex: 0, reason: 'all_answered', answeredCount: 2 },
      { questionIndex: 1, reason: 'host', answeredCount: 0 },
      { questionIndex: 2, reason: 'timer', answeredCount: 0 },
    ]);
  });
  it('waits for the timer before revealing when closeWhenAllAnswered is false', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const closed: string[] = [];
    const engine = new RoomEngine(broadcaster, clock, {
      closeWhenAllAnswered: false,
      onQuestionClosed: ({ reason }) => closed.push(reason),
    });
    const created = engine.createRoom(makeSampleQuiz({ questionCount: 1, timeLimitSec: 10 }));
    if (!created.ok) throw new Error('room failed');
    const { roomCode, hostToken } = created.value;
    const p1 = engine.joinPlayer({ roomCode, displayName: 'P1', socketId: 's1' });
    if (!p1.ok) throw new Error('join failed');

    engine.startGame({ roomCode, hostToken });
    const ack = engine.submitAnswer({ roomCode, sessionToken: p1.value.sessionToken, questionIndex: 0, optionIndex: 0 });
    expect(ack.ok).toBe(true);

    // Everyone has answered, but nobody learns the result yet.
    expect(broadcaster.eventsOf('toPlayerRoundResult')).toHaveLength(0);
    expect(broadcaster.eventsOf('toHostReveal')).toHaveLength(0);
    expect(closed).toEqual([]);

    clock.advance(10_000 + LATE_GRACE_MS);
    expect(closed).toEqual(['timer']);
    expect(broadcaster.eventsOf('toPlayerRoundResult')).toHaveLength(1);
    expect(broadcaster.eventsOf('toHostReveal')).toHaveLength(1);
  });
});
