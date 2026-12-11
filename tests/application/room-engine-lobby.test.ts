import { describe, expect, it } from 'vitest';
import { RoomEngine } from '../../src/application/room-engine.js';
import { LOBBY_IDLE_TTL_MS } from '../../src/domain/constants.js';
import { assertInvariants, createFakeBroadcaster, createFakeClock, makeSampleQuiz } from './helpers.js';

describe('RoomEngine lobby and identity', () => {
  it('caps rooms at 50 players, checks capacity before duplicate name, and allows rejoin at 50/50', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock);
    const created = engine.createRoom(makeSampleQuiz());
    if (!created.ok) throw new Error('expected room');
    const { roomCode } = created.value;
    assertInvariants(engine, roomCode, broadcaster);

    const first = engine.joinPlayer({ roomCode, displayName: 'Alex', socketId: 's0' });
    expect(first.ok).toBe(true);
    assertInvariants(engine, roomCode, broadcaster);

    const dup = engine.joinPlayer({ roomCode, displayName: '  alex ', socketId: 's_dup' });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe('DUPLICATE_NAME');
    assertInvariants(engine, roomCode, broadcaster);

    for (let i = 1; i < 50; i += 1) {
      expect(engine.joinPlayer({ roomCode, displayName: `P${i}`, socketId: `s${i}` }).ok).toBe(true);
    }
    assertInvariants(engine, roomCode, broadcaster);

    // At 50/50, fresh join with taken name still returns ROOM_FULL (capacity checked first)
    const overflowTakenName = engine.joinPlayer({ roomCode, displayName: 'Alex', socketId: 's50' });
    expect(overflowTakenName.ok).toBe(false);
    if (!overflowTakenName.ok) expect(overflowTakenName.error.code).toBe('ROOM_FULL');

    // Reconnecting existing player still succeeds at 50/50
    if (first.ok) {
      const recon = engine.joinPlayer({
        roomCode,
        displayName: 'RenamedIgnored',
        sessionToken: first.value.sessionToken,
        socketId: 's0_new',
      });
      expect(recon.ok).toBe(true);
      if (recon.ok) expect(recon.value.displayName).toBe('Alex');
    }
    assertInvariants(engine, roomCode, broadcaster);
  });

  it('rejects unknown sessionToken even when displayName is supplied', () => {
    const engine = new RoomEngine(createFakeBroadcaster(), createFakeClock());
    const created = engine.createRoom(makeSampleQuiz());
    if (!created.ok) throw new Error('expected room');
    const { roomCode } = created.value;

    const res = engine.joinPlayer({
      roomCode,
      displayName: 'Alex',
      sessionToken: 'unknown-token',
      socketId: 's1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('INVALID_SESSION');
    expect(engine.getPublicRoomInfo(roomCode).playerCount).toBe(0);
  });

  it('splits host lobby roster from slim player room status broadcasts', () => {
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, createFakeClock());
    const created = engine.createRoom(makeSampleQuiz());
    if (!created.ok) throw new Error('expected room');
    const { roomCode, hostToken } = created.value;

    engine.joinHost({ roomCode, hostToken, socketId: 'h1' });
    engine.joinPlayer({ roomCode, displayName: 'Priya', socketId: 'p1' });

    const lastHost = broadcaster.lastEvent('toHostLobby');
    expect(lastHost?.[1].players).toHaveLength(1);
    expect(lastHost?.[1].players[0]?.playerId).toBeDefined();

    const lastPlayer = broadcaster.lastEvent('toPlayersStatus');
    expect(lastPlayer?.[1]).toEqual({
      phase: 'LOBBY',
      quizTitle: 'Sample Quiz',
      playerCount: 1,
      maxPlayers: 50,
      hostConnected: true,
    });
    expect(JSON.stringify(lastPlayer?.[1])).not.toContain('Priya');
  });

  it('handles session:replaced takeover and ignores stale disconnects for player and host', () => {
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, createFakeClock());
    const created = engine.createRoom(makeSampleQuiz());
    if (!created.ok) throw new Error('expected room');
    const { roomCode, hostToken } = created.value;

    engine.joinHost({ roomCode, hostToken, socketId: 'h1' });
    engine.joinHost({ roomCode, hostToken, socketId: 'h2' });
    expect(broadcaster.lastEvent('toSessionReplaced')).toEqual([roomCode, 'h1', 'host']);
    engine.handleDisconnect('h1');
    expect(broadcaster.lastEvent('toPlayersStatus')?.[1].hostConnected).toBe(true);

    const p1 = engine.joinPlayer({ roomCode, displayName: 'Sam', socketId: 's1' });
    if (!p1.ok) throw new Error('expected join ok');
    engine.joinPlayer({ roomCode, sessionToken: p1.value.sessionToken, socketId: 's2' });
    expect(broadcaster.lastEvent('toSessionReplaced')).toEqual([roomCode, 's1', 'player']);

    engine.handleDisconnect('s1');
    const roster = broadcaster.lastEvent('toHostLobby')?.[1].players ?? [];
    expect(roster.find((p) => p.playerId === p1.value.playerId)?.connected).toBe(true);
    assertInvariants(engine, roomCode, broadcaster);
  });

  it('validates hostToken on kick, supports idempotent kicks, and allows fresh rejoin with same name', () => {
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, createFakeClock());
    const created = engine.createRoom(makeSampleQuiz());
    if (!created.ok) throw new Error('expected room');
    const { roomCode, hostToken } = created.value;
    const p1 = engine.joinPlayer({ roomCode, displayName: 'Sam', socketId: 's1' });
    if (!p1.ok) throw new Error('expected join ok');

    const badKick = engine.kickPlayer({ roomCode, hostToken: 'wrong', playerId: p1.value.playerId });
    expect(badKick.ok).toBe(false);
    if (!badKick.ok) expect(badKick.error.code).toBe('UNAUTHORIZED_HOST');

    const missingKick = engine.kickPlayer({
      roomCode,
      hostToken,
      playerId: '00000000-0000-0000-0000-000000000000',
    });
    expect(missingKick.ok).toBe(false);
    if (!missingKick.ok) expect(missingKick.error.code).toBe('PLAYER_NOT_FOUND');

    expect(engine.kickPlayer({ roomCode, hostToken, playerId: p1.value.playerId })).toEqual({
      ok: true,
      value: { kicked: true },
    });
    expect(broadcaster.lastEvent('toPlayerKicked')).toEqual([
      roomCode,
      's1',
      { reason: 'You were removed from this room by the host.' },
    ]);

    // Idempotent second kick
    expect(engine.kickPlayer({ roomCode, hostToken, playerId: p1.value.playerId })).toEqual({
      ok: true,
      value: { kicked: true },
    });

    // Old token blocked
    const rejoin = engine.joinPlayer({
      roomCode,
      sessionToken: p1.value.sessionToken,
      socketId: 's1_b',
    });
    expect(rejoin.ok).toBe(false);
    if (!rejoin.ok) expect(rejoin.error.code).toBe('PLAYER_KICKED');

    // Kick is not a ban: fresh join with same name succeeds
    const fresh = engine.joinPlayer({ roomCode, displayName: 'Sam', socketId: 's1_c' });
    expect(fresh.ok).toBe(true);
    assertInvariants(engine, roomCode, broadcaster);
  });

  it('enforces MAX_ACTIVE_ROOMS, closes rooms cleanly, and expires idle lobbies on sweep', () => {
    const clock = createFakeClock();
    const broadcaster = createFakeBroadcaster();
    const engine = new RoomEngine(broadcaster, clock, { maxActiveRooms: 2 });
    const quiz = makeSampleQuiz();

    const r1 = engine.createRoom(quiz);
    expect(r1.ok).toBe(true);
    const r2 = engine.createRoom(quiz);
    expect(r2.ok).toBe(true);
    const r3 = engine.createRoom(quiz);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error.code).toBe('ROOM_LIMIT_REACHED');

    if (!r1.ok || !r2.ok) throw new Error('expected rooms');
    engine.joinPlayer({ roomCode: r1.value.roomCode, displayName: 'A', socketId: 'sA' });
    engine.joinPlayer({ roomCode: r2.value.roomCode, displayName: 'B', socketId: 'sB' });

    expect(engine.closeRoom({ roomCode: r1.value.roomCode, hostToken: r1.value.hostToken })).toEqual({
      ok: true,
      value: { closed: true },
    });
    expect(broadcaster.lastEvent('toRoomClosed')).toEqual([
      r1.value.roomCode,
      { reason: 'Session closed by host.' },
    ]);
    expect(engine.getPublicRoomInfo(r1.value.roomCode).exists).toBe(false);

    clock.advance(LOBBY_IDLE_TTL_MS);
    expect(engine.cleanupExpiredRooms()).toBe(1);
    expect(broadcaster.lastEvent('toRoomClosed')).toEqual([
      r2.value.roomCode,
      { reason: 'This room expired.' },
    ]);
    expect(engine.getPublicRoomInfo(r2.value.roomCode).exists).toBe(false);
  });
});
