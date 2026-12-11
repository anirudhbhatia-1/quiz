# System architecture: Live quiz platform

This document defines the technical architecture, module boundaries, database schema, HTTP/Socket.IO contracts, timing/concurrency guarantees, and Architecture Decision Records (ADRs) for LiveQuiz, implementing [prd.md](prd.md) and [features.md](features.md).

---

## 1. High-level topology and runtime model

LiveQuiz runs as a single Node.js (v24+) TypeScript server process hosting an Express 5 HTTP app and a Socket.IO WebSocket server on the same `http.Server` instance.

```mermaid
flowchart LR
    Host["Host Browser (React SPA)"] <-->|"HTTP + Socket.IO"| HttpServer["Node.js http.Server (Port 3001)"]
    Players["Up to 50 Player Browsers (React SPA)"] <-->|"HTTP + Socket.IO"| HttpServer
    HttpServer --> Express["Express 5 App (REST API + Static SPA)"]
    HttpServer --> Gateway["SocketIoGateway (Room Channels + Rate Limit)"]
    Express --> QuizSvc["QuizService"]
    Express --> Engine["RoomEngine (In-Memory Live Rooms)"]
    Gateway --> Engine
    QuizSvc --> Repo["SqliteQuizRepository (node:sqlite WAL)"]
```

### Runtime execution modes
- **Local development:** Vite dev server runs on port `5173` with hot module replacement and proxies `/api/*` and `/socket.io/*` to the Node server on port `3001`.
- **Production / single-process deployment:** `npm run build` compiles the React client into `dist/client/` and the TypeScript server into `dist/server/`. Express serves both `/api/*` and the static `dist/client/` SPA fallback, while Socket.IO handles live room traffic on the same origin and port.

### Why a single Node process fits 50 concurrent players
- 50 connected sockets sending 1 answer payload per 15 to 30 seconds produces negligible CPU and memory overhead on a single V8 event loop.
- Keeping active room state (`LiveRoom`) in memory eliminates cross-process round trips and makes duplicate-answer locking synchronous and atomic.
- Built-in `node:sqlite` persists quiz definitions cleanly on disk without running a separate database server.

---

## 2. Tech stack

| Layer | Choice | Purpose |
|-------|--------|---------|
| Runtime | Node.js >= 24.0.0 | TypeScript execution, `performance.now()`, built-in `node:sqlite` |
| Language | TypeScript (strict + `noUncheckedIndexedAccess`) | Compile-time contract safety across domain, server, and client |
| HTTP API | Express 5 | JSON REST endpoints, optional passcode middleware, static SPA serving |
| Real-time | Socket.IO (`socket.io`, `socket.io-client`) | Room broadcasts, mobile Wi-Fi/cellular reconnects, ack callbacks |
| Persistence | `node:sqlite` (`DatabaseSync`) | Durable quiz and question storage in SQLite WAL mode |
| Validation | `zod` | Runtime boundary checks on HTTP payloads, env vars, and Socket.IO events |
| Frontend | React 19, Vite, Tailwind CSS, `qrcode.react`, `lucide-react` | Host dashboard, quiz editor, projector stage, and mobile player UI |
| Testing | Vitest, Supertest, Testing Library, `jsdom` | Unit tests, fake-clock engine tests, 50-client Socket.IO integration tests, UI tests |

---

## 3. Hexagonal module layout and dependency rules

```text
src/
  domain/                     # Pure rules, types, formulas, and schemas
    constants.ts              # Bounds, timeouts, scoring constants, error codes
    types.ts                  # Entities, DTOs, snapshots, Result<T>, errors
    scoring.ts                # calculateQuestionScore, sortLeaderboard
    room-code.ts              # 6-char unambiguous room code generator
    validation.ts             # Zod schemas for quizzes, names, room codes, answers
  application/                # Use-case orchestration behind port interfaces
    ports.ts                  # QuizRepository, RoomBroadcaster, Clock interfaces
    safe-equal.ts             # safeEqualToken() / safeEqualSecret() constant-time helpers
    quiz-service.ts           # Quiz CRUD + starter quiz seeding
    room-engine.ts            # Room state machine, timers, scoring, reconnect, cleanup
  infrastructure/             # External I/O adapters and composition root
    sqlite-quiz-repo.ts       # node:sqlite DDL, WAL setup, transactional CRUD
    socket-gateway.ts         # Socket.IO handlers, Zod guards, rate limiting, broadcaster
    http-app.ts               # Express REST router, HOST_PASSCODE gate, static SPA
    server.ts                 # createQuizServer() wiring dependencies and lifecycle
    main.ts                   # CLI entrypoint binding PORT and handling SIGINT/SIGTERM
  client/                     # React SPA
    lib/
      router.ts               # Minimal History API pathname + navigate hook
      api.ts                  # Typed fetch wrapper with x-host-passcode injection
      socket.ts               # Typed Socket.IO client wrapper (one shared socket per tab)
      session.ts              # sessionStorage helpers for host/player/passcode tokens
      errors.ts               # EngineErrorCode / HTTP code -> user-facing message map
      format.ts               # formatDuration (3m 20s), formatSeconds (2.72s), formatPoints (1,750)
    components/
      CountdownTimer.tsx      # Server-synced timer display with tabular-nums
      OptionGrid.tsx          # A/B/C/D + icon buttons + keyboard 1..4 shortcuts
      LeaderboardTable.tsx    # Top 10 / full standings table + Top 3 podium
      QrShareCard.tsx         # Projector room code, copy URL, SVG QR code
      PasscodeGate.tsx        # Inline unlock form when HOST_PASSCODE is active
    pages/
      HostDashboard.tsx       # Saved quizzes list, duplicate/delete, Host Live button
      QuizEditor.tsx          # Create/edit/reorder quiz questions and options
      HostLiveStage.tsx       # Host Lobby -> Active Question -> Reveal -> Podium
      PlayerJoin.tsx          # /join and /join/:code entry screen
      PlayerArena.tsx         # Player Lobby -> Answer Grid -> Reveal -> Final Rank
      NotFound.tsx            # Unknown route fallback with links to / and /join
tests/
  domain/                     # Pure deterministic tests
  application/                # RoomEngine & QuizService tests using fake Clock/Broadcaster
  infrastructure/             # SqliteQuizRepository & Express Supertest tests
  integration/                # Real server + 50 concurrent Socket.IO clients test
  client/                     # React Testing Library UI & accessibility tests
```

### Allowed import matrix

| Layer | Can import from | Forbidden imports |
|-------|-----------------|-------------------|
| `src/domain` | `zod`, `node:crypto` (`randomInt` in `room-code.ts`), other `domain` files | `application`, `infrastructure`, `client`, Express, Socket.IO, `node:sqlite`, React |
| `src/application` | `src/domain`, `node:crypto` (token generation), other `application` files | `infrastructure`, `client`, Express, Socket.IO, `node:sqlite`, React |
| `src/infrastructure` | `src/domain`, `src/application`, Express, Socket.IO, `node:sqlite`, `zod` | `src/client` React internals (only serves built `staticDir`) |
| `src/client` | `src/domain/types`, `constants`, `validation`, `scoring` (all browser-safe), React, `socket.io-client`, `zod` | `src/domain/room-code.ts` (imports `node:crypto`), `src/application`, `src/infrastructure`, `node:*` modules |

The client reuses `quizInputSchema` and `displayNameSchema` so editor and join-form errors match server errors exactly. `room-code.ts` is the only domain file that touches `node:crypto`, so it is the only domain file the client must not import.

Server-side TypeScript (`src/domain`, `src/application`, `src/infrastructure`) compiles under `"module": "NodeNext"` and uses explicit `.js` extensions on relative imports so compiled ESM executes directly on Node 24.

---

## 4. Core domain models and state machine

### 4.1 Room lifecycle state machine

```mermaid
stateDiagram-v2
    [*] --> LOBBY: createRoom(quiz)
    LOBBY --> QUESTION_ACTIVE: hostStart (players >= 1)
    LOBBY --> CLOSED: hostCloseRoom or idleTTL(60m)
    QUESTION_ACTIVE --> QUESTION_REVEAL: allConnectedAnswered OR timerExpired(+500ms) OR hostEndQuestion
    QUESTION_REVEAL --> QUESTION_ACTIVE: hostNext (more questions)
    QUESTION_REVEAL --> FINISHED: hostNext (final question done)
    QUESTION_ACTIVE --> CLOSED: hostCloseRoom
    QUESTION_REVEAL --> CLOSED: hostCloseRoom or idleTTL(60m)
    FINISHED --> CLOSED: hostCloseRoom or finishedTTL(120m)
```

`CLOSED` is not a stored phase: closing deletes the room from `rooms`, so later lookups return `ROOM_NOT_FOUND`. `QUESTION_ACTIVE` cannot idle-expire because its round timer always moves it to `QUESTION_REVEAL` within `timeLimitMs + 500 ms`.

#### Allowed commands per phase

| Command | `LOBBY` | `QUESTION_ACTIVE` | `QUESTION_REVEAL` | `FINISHED` |
|---------|---------|-------------------|-------------------|------------|
| `host:join` | OK | OK | OK | OK |
| `host:start` | OK (needs >= 1 non-kicked player, else `NO_PLAYERS`) | `INVALID_PHASE` | `INVALID_PHASE` | `INVALID_PHASE` |
| `host:end_question` | `INVALID_PHASE` | OK | `INVALID_PHASE` | `INVALID_PHASE` |
| `host:next` | `INVALID_PHASE` | `INVALID_PHASE` (end the question first) | OK (next question, or `FINISHED` after the last) | `INVALID_PHASE` |
| `host:kick` | OK | OK (may auto-close the round) | OK (re-emits the reveal with a recomputed leaderboard) | `INVALID_PHASE` |
| `host:close_room` | OK | OK | OK | OK |
| `player:join` (new) | OK | OK (late join) | OK (late join) | `GAME_ALREADY_FINISHED` |
| `player:join` (`sessionToken` rejoin) | OK | OK | OK | OK (shows the final result) |
| `player:answer` | `INVALID_PHASE` | OK | `ANSWER_WINDOW_CLOSED` (same index) / `STALE_QUESTION` | `INVALID_PHASE` |

### 4.2 Domain constants (`src/domain/constants.ts`)

- `MAX_PLAYERS_PER_ROOM = 50`
- `MAX_QUESTIONS_PER_QUIZ = 50`
- `MIN_OPTIONS_PER_QUESTION = 2`
- `MAX_OPTIONS_PER_QUESTION = 4`
- `MIN_TIME_LIMIT_SEC = 5`
- `MAX_TIME_LIMIT_SEC = 120`
- `DEFAULT_TIME_LIMIT_SEC = 20`
- `MAX_POINTS = 1000`
- `MIN_CORRECT_POINTS = 500`
- `LATE_GRACE_MS = 500`
- `ROOM_CODE_LENGTH = 6`
- `ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'`
- `LOBBY_IDLE_TTL_MS = 60 * 60 * 1000` (60 minutes; applies to every non-`FINISHED` phase)
- `FINISHED_TTL_MS = 120 * 60 * 1000` (120 minutes)
- `CLEANUP_INTERVAL_MS = 5 * 60 * 1000` (TTL sweep cadence; expiry is therefore accurate to within 5 minutes)
- `MAX_ACTIVE_ROOMS = 100` (protects memory when `HOST_PASSCODE` is unset and room creation is public)
- `MIN_DISPLAY_NAME_LENGTH = 1`, `MAX_DISPLAY_NAME_LENGTH = 24` (counted in Unicode code points)
- `MAX_QUIZ_TITLE_LENGTH = 100`, `MAX_PROMPT_LENGTH = 300`, `MAX_OPTION_LENGTH = 120`
- `RATE_WINDOW_MS = 5_000`, `RATE_LIMIT_JOIN = 5`, `RATE_LIMIT_ANSWER = 10`, `RATE_LIMIT_HOST = 30`
- `LEADERBOARD_TOP_N = 10`, `PODIUM_SIZE = 3`

### 4.3 Application ports (`src/application/ports.ts`)

```ts
export interface Clock {
  nowMono(): number; // performance.now() in production
  nowEpoch(): number; // Date.now() in production
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface QuizRepository {
  listSummaries(): QuizSummary[];
  findById(id: string): QuizRecord | null;
  create(input: QuizInput): QuizRecord;
  update(id: string, input: QuizInput): QuizRecord | null;
  delete(id: string): boolean;
  count(): number;
  getMeta(key: string): string | null;   // app_meta lookup (starter seed flag)
  setMeta(key: string, value: string): void;
}

export interface RoomBroadcaster {
  toHostLobby(roomCode: string, payload: LobbyUpdatePayload): void;         // room:lobby_update (full roster)
  toPlayersStatus(roomCode: string, payload: PlayerRoomStatusPayload): void; // room:status (counts only)
  toPlayersQuestion(roomCode: string, payload: PlayerQuestionPayload): void;
  toHostQuestion(roomCode: string, payload: HostQuestionPayload): void;
  toHostProgress(roomCode: string, payload: QuestionProgressPayload): void;
  toHostReveal(roomCode: string, payload: HostRevealPayload): void;
  toPlayerRoundResult(socketId: string, payload: PlayerRoundResultPayload): void;
  toHostFinished(roomCode: string, payload: HostFinishedPayload): void;
  toPlayerFinished(socketId: string, payload: PlayerFinishedPayload): void;
  toPlayerKicked(roomCode: string, socketId: string, payload: { reason: string }): void; // emit, then leave channels
  toSessionReplaced(roomCode: string, socketId: string, role: 'host' | 'player'): void; // emit, then leave channels
  toRoomClosed(roomCode: string, payload: { reason: string }): void;                   // emit, then all sockets leave
}
```

**Why the broadcaster owns "leave channel" side effects:** after a kick, a close, or a session takeover, the old socket must stop receiving room broadcasts immediately. Only the Socket.IO adapter can call `io.in(socketId).socketsLeave([...])`, so the engine requests it through the port instead of importing Socket.IO.

**Gateway adapter mapping** (`socket-gateway.ts`):

| Port method | Socket.IO call |
|-------------|----------------|
| `toHostLobby` | `io.to(hostCh).emit('room:lobby_update', p)` |
| `toPlayersStatus` | `io.to(playersCh).emit('room:status', p)` |
| `toPlayersQuestion` | `io.to(playersCh).emit('question:show', p)` |
| `toHostQuestion` | `io.to(hostCh).emit('question:host_show', p)` |
| `toHostProgress` | `io.to(hostCh).emit('question:progress', p)` |
| `toHostReveal` | `io.to(hostCh).emit('question:reveal', p)` |
| `toPlayerRoundResult` | `io.to(socketId).emit('player:round_result', p)` |
| `toHostFinished` | `io.to(hostCh).emit('game:finished', p)` |
| `toPlayerFinished` | `io.to(socketId).emit('player:game_finished', p)` |
| `toPlayerKicked` | `io.to(socketId).emit('player:kicked', p)` then `io.in(socketId).socketsLeave([hostCh, playersCh])` and clear `socket.data` |
| `toSessionReplaced` | `io.to(socketId).emit('session:replaced', { role })` then `socketsLeave` and clear `socket.data` |
| `toRoomClosed` | `io.to([hostCh, playersCh]).emit('room:closed', p)` then `io.in([hostCh, playersCh]).socketsLeave([hostCh, playersCh])` |

where `hostCh = room:${code}:host` and `playersCh = room:${code}:players`.

### 4.4 In-memory `LiveRoom` structure

Inside `RoomEngine`, each room is stored in `rooms: Map<string, LiveRoom>`:
- `roomCode`: string (`6` uppercase chars)
- `hostToken`: string (`48` hex chars from `randomBytes(24)`)
- `hostSocketId`: `string | null`
- `quizSnapshot`: deep-cloned `QuizRecord` frozen at room creation
- `phase`: `'LOBBY' | 'QUESTION_ACTIVE' | 'QUESTION_REVEAL' | 'FINISHED'`
- `currentQuestionIndex`: `-1` in `LOBBY`, `0..quizSnapshot.questions.length - 1` thereafter
- `questionOpenedMonoMs`: `number` (set via `clock.nowMono()`)
- `questionTimeLimitMs`: `number` (`timeLimitSec * 1000`)
- `roundTimer`: `ReturnType<typeof setTimeout> | null`
- `players`: `Map<string, PlayerRecord>` keyed by `playerId`:
  - `playerId`: UUID string
  - `sessionToken`: 48 hex chars (`randomBytes(24)`)
  - `displayName`: trimmed string (1..24 chars)
  - `normalizedName`: `normalizeName(displayName)` = `displayName.normalize('NFKC').toLowerCase()` (§4.8)
  - `socketId`: `string | null`
  - `connected`: `boolean`
  - `kicked`: `boolean`
  - `score`: integer total
  - `correctCount`: integer total
  - `totalCorrectResponseMs`: integer sum of clamped `elapsedMs` for correct answers
  - `lastRoundPoints`: integer points from most recently closed question
  - `firstEligibleQuestionIndex`: `0` if joined in `LOBBY`; `q` if joined during `QUESTION_ACTIVE` of question `q`; `q + 1` if joined during `QUESTION_REVEAL` of question `q`. Used to set `missedDueToLateJoin`.
  - `joinedAtEpochMs`: number
  - Note: `score`, `correctCount`, `totalCorrectResponseMs` and `lastRoundPoints` are **committed totals** that change only when a question closes (see §4.6 `closeActiveQuestion`). They never include the open question's points.
- `playerIdByToken`: `Map<string, string>` (`sessionToken` -> `playerId`) for O(1) rejoin lookup. Kicked players stay in this map so their token resolves to `PLAYER_KICKED` instead of `INVALID_SESSION`.
- `submissions`: `Map<string, AnswerSubmission>` keyed by `${questionIndex}:${playerId}`:
  - `optionIndex`: `0..3`
  - `elapsedMs`: clamped `[0, questionTimeLimitMs]`
  - `isCorrect`: `boolean`
  - `pointsAwarded`: `0` or `500..1000` (computed when the answer arrives, committed to the player's totals when the question closes)
  - `receivedMonoMs`: number (diagnostics only)
- `lastReveal`: `{ questionIndex, optionCounts, unansweredCount } | null`: the historical vote tally frozen at close time, so host rehydration during `QUESTION_REVEAL` returns the same histogram even if players later join or are kicked
- `createdAtEpochMs`, `lastActivityEpochMs`, `finishedAtEpochMs: number | null`

A reverse index `socketIndex: Map<string, { roomCode: string; role: 'host' | 'player'; playerId?: string }>` handles disconnects in O(1) time. It lives in `RoomEngine` (not on each room) because a disconnect only carries the `socket.id`.

**Derived counts** (computed on demand. 50 players makes O(n) scans trivial):
- `registeredPlayerCount` = players where `!kicked`
- `connectedPlayerCount` = players where `!kicked && connected`
- `answeredCount(q)` = submissions for `q` whose player is `!kicked` (includes players who answered and then disconnected)
- `hostConnected` = `hostSocketId !== null`

### 4.5 Engine invariants

These must hold after every synchronous engine call. Engine tests should assert them via a `assertInvariants(room)` test helper:

1. `phase === 'QUESTION_ACTIVE'` if and only if `roundTimer !== null`.
2. `currentQuestionIndex === -1` if and only if `phase === 'LOBBY'`.
3. `registeredPlayerCount <= MAX_PLAYERS_PER_ROOM`.
4. No two non-kicked players share a `normalizedName`.
5. At most one submission exists per `(questionIndex, playerId)`.
6. For every `socketIndex` entry `{ roomCode, role: 'player', playerId }`, `rooms.get(roomCode).players.get(playerId).socketId` equals that socket id. Stale entries are deleted on rebind, kick and close.
7. A non-kicked player's committed `score` equals the sum of `pointsAwarded` over their submissions for closed questions (`questionIndex < currentQuestionIndex`, or `<= currentQuestionIndex` when the phase is `QUESTION_REVEAL` or `FINISHED`). A kicked player's score is frozen at the kick: an answer to the question that was open at that moment stays in `submissions` but is never committed (§4.6 `closeActiveQuestion` commits non-kicked players only).
8. No payload sent to `room:${code}:players` or `room:${code}:host` while `phase === 'QUESTION_ACTIVE'` contains `correctIndex`, `isCorrect`, `pointsAwarded`, or any total that includes the open question.

### 4.6 `RoomEngine` algorithms (end to end)

Every public method is synchronous, returns `Result<T>` (`{ ok: true, value } | { ok: false, error: { code, message } }`), never throws for expected failures, and updates `room.lastActivityEpochMs = clock.nowEpoch()` on success (including idempotent successes such as a repeat kick, since a host click shows the host is present). Shared helpers:

- `getRoom(code)`: returns `rooms.get(code)` or `ROOM_NOT_FOUND`.
- `authHost(room, hostToken)`: `safeEqualToken(room.hostToken, hostToken)` or `UNAUTHORIZED_HOST`.
- `standings(room)`: `sortLeaderboard(nonKickedPlayers.map(toEntry))`, where `toEntry` maps the committed `PlayerRecord` totals into a `LeaderboardEntry`.
- `rankOf(room, playerId)`: index in `standings(room)` + 1, or `null` while `currentQuestionIndex === -1`.
- `emitRoster(room)`: `toHostLobby(fullRoster)` + `toPlayersStatus({ phase, quizTitle, playerCount, maxPlayers, hostConnected })`.
- `emitProgress(room)`: only while `QUESTION_ACTIVE`; `toHostProgress({ questionIndex, answeredCount, connectedPlayerCount, registeredPlayerCount })`.

#### `createRoom(quiz: QuizRecord)`
1. If `rooms.size >= MAX_ACTIVE_ROOMS`, return `ROOM_LIMIT_REACHED`.
2. `roomCode = generateRoomCode(new Set(rooms.keys()))`. It retries up to 20 times on collision and then throws. 31^6 ≈ 887M codes makes this practically unreachable.
3. `hostToken = randomBytes(24).toString('hex')`.
4. `quizSnapshot = deepFreeze(structuredClone(quiz))`.
5. Insert `{ phase: 'LOBBY', currentQuestionIndex: -1, roundTimer: null, hostSocketId: null, players: new Map(), playerIdByToken: new Map(), submissions: new Map(), lastReveal: null, createdAtEpochMs: now, lastActivityEpochMs: now, finishedAtEpochMs: null }`.
6. Return `{ roomCode, hostToken }`. No broadcast: nobody is subscribed yet.

#### `joinHost({ roomCode, hostToken, socketId })`
1. `getRoom`, then `authHost`.
2. `previousSocketId = room.hostSocketId`. If it is non-null and differs from `socketId`, delete it from `socketIndex` and call `toSessionReplaced(roomCode, previousSocketId, 'host')`.
3. Set `room.hostSocketId = socketId`, `socketIndex.set(socketId, { roomCode, role: 'host' })`.
4. `emitRoster(room)` (players see `hostConnected: true`).
5. Return `buildHostHydration(room)` (§7.4).

#### `joinPlayer({ roomCode, displayName?, sessionToken?, socketId })`
1. `getRoom`.
2. **Rejoin path** (`sessionToken` present):
   1. `playerId = room.playerIdByToken.get(sessionToken)`. If missing, return `INVALID_SESSION`. Never fall through to a fresh join, because that would silently create a second roster entry.
   2. If `player.kicked`, return `PLAYER_KICKED`.
   3. `previousSocketId = player.socketId`. If it is non-null and differs from `socketId`, delete it from `socketIndex` and call `toSessionReplaced(roomCode, previousSocketId, 'player')`.
   4. Set `player.socketId = socketId`, `player.connected = true`, `socketIndex.set(...)`.
   5. `emitRoster(room)`. If `QUESTION_ACTIVE`, `emitProgress(room)`, because `connectedPlayerCount` changed.
   6. Return `{ playerId, sessionToken, displayName: player.displayName, hydration: buildPlayerHydration(room, player) }`. A rejoin is allowed in every phase including `FINISHED`, and does **not** count against capacity.
3. **Fresh join path** (no `sessionToken`):
   1. If `phase === 'FINISHED'`, return `GAME_ALREADY_FINISHED`.
   2. `name = displayNameSchema.safeParse(displayName)`. On failure, return `VALIDATION_ERROR` with message `"Enter a display name between 1 and 24 characters."`.
   3. If `registeredPlayerCount >= MAX_PLAYERS_PER_ROOM`, return `ROOM_FULL` (`"Room is full (50/50 players)."`).
   4. `normalizedName = normalizeName(name)` (§4.8). If any non-kicked player has the same `normalizedName`, return `DUPLICATE_NAME`.
   5. Create the `PlayerRecord`: `playerId = randomUUID()`, `sessionToken = randomBytes(24).toString('hex')`, zeroed totals, `connected: true`, `kicked: false`, and `firstEligibleQuestionIndex` per §4.4.
   6. Insert into `players` and `playerIdByToken`; index the socket.
   7. `emitRoster(room)`. If `QUESTION_ACTIVE`, `emitProgress(room)`.
   8. Return the same shape as a rejoin.
4. Capacity check order matters: `ROOM_FULL` is checked **before** `DUPLICATE_NAME` so a full room never reveals which names are taken.

#### `startGame({ roomCode, hostToken })`
1. `getRoom`, `authHost`. Phase must be `LOBBY` (`INVALID_PHASE`). `registeredPlayerCount >= 1` (`NO_PLAYERS`).
2. `openQuestion(room, 0)`.
3. Return `{ started: true }`.

#### `openQuestion(room, index)` (private)
1. `room.phase = 'QUESTION_ACTIVE'`, `room.currentQuestionIndex = index`, `room.lastReveal = null`.
2. `q = quizSnapshot.questions[index]`, `room.questionTimeLimitMs = q.timeLimitSec * 1000`.
3. `room.questionOpenedMonoMs = clock.nowMono()`.
4. `room.roundTimer = clock.setTimeout(() => closeActiveQuestion(room, 'timer'), room.questionTimeLimitMs + LATE_GRACE_MS)`.
5. `toPlayersQuestion(publicQuestion(room))` with `remainingMs = timeLimitMs`. `toHostQuestion({ ...publicQuestion, answeredCount: 0, connectedPlayerCount, registeredPlayerCount })`.
6. If `connectedPlayerCount === 0`, nothing else happens: the timer bounds the round.

#### `submitAnswer({ roomCode, sessionToken, questionIndex, optionIndex })`
Checks run in this exact order (the first failure wins). The order is pinned by tests:
1. `getRoom` -> `ROOM_NOT_FOUND`.
2. `playerIdByToken.get(sessionToken)` -> `INVALID_SESSION`. `player.kicked` -> `PLAYER_KICKED`.
3. `phase === 'LOBBY' || phase === 'FINISHED'` -> `INVALID_PHASE`.
4. `questionIndex !== currentQuestionIndex` -> `STALE_QUESTION`.
5. `phase === 'QUESTION_REVEAL'` -> `ANSWER_WINDOW_CLOSED` (the host ended the question, or the timer fired).
6. `optionIndex` not an integer, `< 0`, or `>= q.options.length` -> `VALIDATION_ERROR` (the gateway schema already guarantees an integer 0..3; the engine re-checks as defence in depth).
7. `submissions.has(key)` -> `ALREADY_ANSWERED`.
8. `rawElapsed = clock.nowMono() - questionOpenedMonoMs`; `rawElapsed > questionTimeLimitMs + LATE_GRACE_MS` -> `ANSWER_WINDOW_CLOSED`. This covers the case where the timer callback is delayed by event-loop load: the elapsed check is authoritative, not the phase.
9. `elapsedMs = Math.min(Math.max(Math.round(rawElapsed), 0), questionTimeLimitMs)`, `isCorrect = optionIndex === q.correctIndex`, `pointsAwarded = calculateQuestionScore({ isCorrect, elapsedMs, timeLimitMs })`.
10. `submissions.set(key, { optionIndex, elapsedMs, isCorrect, pointsAwarded, receivedMonoMs })`. Steps 7 through 10 run with no `await` in between, so the check and the write are atomic (§8.1).
11. `emitProgress(room)`.
12. `maybeAutoClose(room)`.
13. Return `{ accepted: true, questionIndex, optionIndex }`. The ack deliberately omits `isCorrect` and `pointsAwarded`.

#### `maybeAutoClose(room)` (private)
Called after `submitAnswer`, `kickPlayer`, `handleDisconnect` and `joinPlayer` (rejoin) while `QUESTION_ACTIVE`:
```ts
const connected = nonKicked.filter(p => p.connected);
if (connected.length >= 1 && connected.every(p => submissions.has(`${idx}:${p.playerId}`))) {
  closeActiveQuestion(room, 'all_answered');
}
```
Calling it after a disconnect is deliberate. If 49 players have answered and the 50th unanswered player's phone drops, the round closes immediately instead of stalling until the timer. If every player disconnects, `connected.length === 0`, so the round waits for the timer or the host.

#### `closeActiveQuestion(room, reason: 'timer' | 'all_answered' | 'host')` (private)
1. Guard: if `room.phase !== 'QUESTION_ACTIVE'`, return. This makes a double close impossible even if a timer callback races a host action.
2. `clock.clearTimeout(room.roundTimer)`; `room.roundTimer = null`; `room.phase = 'QUESTION_REVEAL'`.
3. **Commit scores.** For each non-kicked player: `sub = submissions.get(key)`; `points = sub?.pointsAwarded ?? 0`; `score += points`; `lastRoundPoints = points`; if `sub?.isCorrect`, then `correctCount += 1` and `totalCorrectResponseMs += sub.elapsedMs`.
4. Tally `optionCounts[i]` over submissions for this question from non-kicked players. `unansweredCount = registeredPlayerCount - sum(optionCounts)`. Store both in `room.lastReveal`.
5. `ranked = standings(room)`.
6. `toHostReveal({ questionIndex, totalQuestions, prompt, options, correctIndex, optionCounts, unansweredCount, leaderboardTop10: ranked.slice(0, 10) })`.
7. For each non-kicked **connected** player: `toPlayerRoundResult(player.socketId, buildRoundResult(room, player, ranked))`. Disconnected players get the same object later via hydration.

#### `endQuestion({ roomCode, hostToken })`
`getRoom`, `authHost`, phase must be `QUESTION_ACTIVE` (`INVALID_PHASE`), then `closeActiveQuestion(room, 'host')`. Returns `{ closed: true }`.

#### `nextQuestion({ roomCode, hostToken })`
1. `getRoom`, `authHost`, phase must be `QUESTION_REVEAL` (`INVALID_PHASE`).
2. If `currentQuestionIndex < totalQuestions - 1`, call `openQuestion(room, currentQuestionIndex + 1)` and return `{ phase: 'QUESTION_ACTIVE' }`.
3. Otherwise set `phase = 'FINISHED'` and `finishedAtEpochMs = clock.nowEpoch()`. Compute `ranked = standings(room)`, then send `toHostFinished({ quizId, quizTitle, podiumTop3: ranked.slice(0, 3), standings: ranked })` and, to each connected non-kicked player, `toPlayerFinished(buildFinalResult(...))`. `emitRoster(room)` (phase changed). Return `{ phase: 'FINISHED' }`.

#### `kickPlayer({ roomCode, hostToken, playerId })`
1. `getRoom`, `authHost`. Phase `FINISHED` -> `INVALID_PHASE`.
2. If `players.get(playerId)` is missing, return `PLAYER_NOT_FOUND`. If the player is already kicked, return `{ kicked: true }` (idempotent: a double click on Remove is harmless).
3. If `player.socketId` is set: `toPlayerKicked(roomCode, socketId, { reason: 'You were removed from this room by the host.' })` and `socketIndex.delete(socketId)`.
4. `player.kicked = true`, `player.connected = false`, `player.socketId = null`. Keep the token in `playerIdByToken`.
5. `emitRoster(room)`.
6. If `QUESTION_ACTIVE`: `emitProgress(room)` then `maybeAutoClose(room)`.
7. If `QUESTION_REVEAL`: re-emit `toHostReveal` with the frozen `lastReveal` counts and a recomputed `leaderboardTop10`, so the kicked name disappears from the projected table.
8. Return `{ kicked: true }`.

Kick is not a ban: the same person can fresh-join with any free name. A device ban is out of scope for v1 (PRD §7).

#### `closeRoom({ roomCode, hostToken })`
`getRoom`, `authHost`, then `destroyRoom(room, 'Session closed by host.')`. Returns `{ closed: true }`.

#### `destroyRoom(room, reason)` (private)
Clear `roundTimer` if set. Call `toRoomClosed(roomCode, { reason })`. Delete every `socketIndex` entry that points at this room. Then `rooms.delete(roomCode)`.

#### `handleDisconnect(socketId)`
1. `entry = socketIndex.get(socketId)`. If missing, return (the socket never joined, or was already replaced, kicked or closed).
2. `socketIndex.delete(socketId)`. Look up the room. If it is gone, return.
3. **Host:** only if `room.hostSocketId === socketId`, set `hostSocketId = null` and `emitRoster(room)`.
4. **Player:** only if `player.socketId === socketId`, set `socketId = null` and `connected = false`, then `emitRoster(room)`. If `QUESTION_ACTIVE`: `emitProgress(room)` and `maybeAutoClose(room)`.
5. The `socketId ===` guard in steps 3 and 4 is essential. On refresh or a second tab, the new socket's `join` can arrive **before** the old socket's `disconnect` (polling transport, slow TCP close). Without the guard, the late disconnect would mark a live player offline.
6. Disconnects update `lastActivityEpochMs` as well.

#### `getPublicRoomInfo(code)`
Returns `{ exists: false, maxPlayers: 50 }` when the room is missing, otherwise `{ exists: true, phase, quizTitle, playerCount: registeredPlayerCount, maxPlayers: 50 }`. It never returns tokens, player names or question content.

#### `cleanupExpiredRooms()`
For each room, if `phase === 'FINISHED' ? now - finishedAtEpochMs >= FINISHED_TTL_MS : now - lastActivityEpochMs >= LOBBY_IDLE_TTL_MS`, call `destroyRoom(room, 'This room expired.')`. Returns the number of rooms removed (useful for logs and tests).

#### `disposeAll()`
Clears every `roundTimer`, empties `rooms` and `socketIndex`. It emits nothing, because the process is shutting down.

#### Builders
- `buildRoundResult(room, player, ranked)` returns `{ questionIndex, totalQuestions, prompt, options, correctIndex, selectedOptionIndex: sub?.optionIndex ?? null, isCorrect: sub?.isCorrect ?? false, pointsAwarded: sub?.pointsAwarded ?? 0, elapsedMs: sub?.elapsedMs ?? null, totalScore: player.score, rank, totalPlayers: ranked.length, missedDueToLateJoin: questionIndex < player.firstEligibleQuestionIndex }`.
- `buildFinalResult(room, player, ranked)` returns `{ rank, totalPlayers, totalScore, correctCount, totalQuestions, totalCorrectResponseMs, podiumTop3 }`.

### 4.7 Broadcast matrix (trigger -> events)

| Trigger | Host channel | Players channel | Individual player socket |
|---------|--------------|-----------------|--------------------------|
| Host joins or rejoins | `room:lobby_update` | `room:status` (`hostConnected: true`) | Old host socket: `session:replaced` |
| Host socket disconnects | `room:lobby_update` | `room:status` (`hostConnected: false`) | none |
| Player fresh join / rejoin | `room:lobby_update`, plus `question:progress` if active | `room:status` | Old socket on rejoin: `session:replaced` |
| Player disconnects | `room:lobby_update`, plus `question:progress` if active | `room:status` | none |
| `host:start` / `host:next` (more questions) | `question:host_show` | `question:show` | none |
| Answer accepted | `question:progress` | none | none (ack only) |
| Question closes (any reason) | `question:reveal` | none | `player:round_result` to each connected player |
| `host:next` after last question | `game:finished`, `room:lobby_update` | `room:status` | `player:game_finished` to each connected player |
| `host:kick` | `room:lobby_update`, plus `question:progress` (active) or `question:reveal` (reveal) | `room:status` | Kicked socket: `player:kicked` |
| `host:close_room` / TTL expiry | `room:closed` | `room:closed` | none |

### 4.8 Name normalization (`displayNameSchema` + `normalizeName`)

`displayNameSchema` runs these steps in order. The order matters: control characters must be rejected **before** whitespace is collapsed, otherwise `"Bad\nName"` would collapse to `"Bad Name"` and pass.
1. Must be a string.
2. Reject if it matches `/[\u0000-\u001F\u007F-\u009F]/` (C0/C1 control characters, including `\n` and `\t`).
3. Reject if it matches `/[​-‏ -‮⁠-⁤﻿]/` (zero-width and bidi-override characters that would allow invisible look-alike duplicates such as `"Al​ex"`).
4. `.normalize('NFC')`, then `.trim()`, then `.replace(/\s+/g, ' ')`.
5. Length in code points (`Array.from(s).length`) must be `1..24`.

`normalizeName(displayName) = displayName.normalize('NFKC').toLowerCase()` is the duplicate key, so full-width `"ＡＬＥＸ"` collides with `"Alex"`.

---

## 5. SQLite persistence (`node:sqlite`)

### 5.1 Schema and PRAGMAs
Executed on startup in `SqliteQuizRepository`:

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL; -- skipped cleanly when dbPath === ':memory:'

CREATE TABLE IF NOT EXISTS quizzes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  quiz_id TEXT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  options_json TEXT NOT NULL,
  correct_index INTEGER NOT NULL,
  time_limit_sec INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_questions_quiz_position
  ON questions(quiz_id, position);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

PRAGMA user_version = 1; -- schema version; future migrations branch on this value
```

Additional connection settings:
- `PRAGMA busy_timeout = 5000;` so a second process (for example a CLI backup) never surfaces `SQLITE_BUSY` immediately.
- If `dbPath !== ':memory:'`, the parent directory is created with `mkdirSync(dirname(dbPath), { recursive: true })` before opening.
- All statements are prepared once in the constructor (`db.prepare(...)`) and reused.
- Depending on the Node 24 minor version, `node:sqlite` may print an `ExperimentalWarning` at startup. It is harmless; do not suppress other warnings globally to hide it.

### 5.2 Transactional writes and starter seed
- `create(input)` and `update(id, input)` wrap inserts/deletes inside `BEGIN IMMEDIATE ... COMMIT` (rolling back on error) so a quiz never ends up with partial questions.
- **`create`**: `id = randomUUID()`, `created_at = updated_at = Date.now()`. Insert the `quizzes` row, then one `questions` row per question with `id = randomUUID()`, `position = i` (0-based), and `options_json = JSON.stringify(options)`.
- **`update`**: `SELECT 1 FROM quizzes WHERE id = ?`; if missing, return `null` (the route maps this to `404`). Otherwise `UPDATE quizzes SET title = ?, updated_at = ?`, then `DELETE FROM questions WHERE quiz_id = ?`, and re-insert every question with fresh ids and positions. Whole-list replacement is simpler than diffing, and safe because live rooms hold their own snapshot and nothing references `questions.id`. `created_at` is preserved.
- **`delete`**: `DELETE FROM quizzes WHERE id = ?`. Questions go via `ON DELETE CASCADE`. Returns `changes > 0`.
- **`findById`**: `SELECT * FROM quizzes WHERE id = ?`, then `SELECT * FROM questions WHERE quiz_id = ? ORDER BY position`. `JSON.parse(options_json)` back to `string[]`.
- **`listSummaries`**:
  ```sql
  SELECT q.id, q.title, q.created_at, q.updated_at,
         COUNT(qs.id) AS question_count,
         COALESCE(SUM(qs.time_limit_sec), 0) AS total_time_sec
  FROM quizzes q LEFT JOIN questions qs ON qs.quiz_id = q.id
  GROUP BY q.id
  ORDER BY q.updated_at DESC, q.id ASC;
  ```
- **`count`**: `SELECT COUNT(*) AS n FROM quizzes`.
- **Row-to-domain mapping**: snake_case columns map to camelCase (`createdAt`, `updatedAt`, `timeLimitSec`, `correctIndex`). Timestamps are epoch milliseconds (numbers) in every API payload.

**Starter seed (`QuizService.ensureStarterQuiz()`):** runs once at boot.
1. If `app_meta` has `starter_seeded`, return. The quiz is never re-inserted, even if the host later deletes every quiz and restarts the server.
2. If `repo.count() === 0`, insert the starter quiz below.
3. Set `app_meta.starter_seeded = '1'`, whether or not anything was inserted. A database that already had quizzes is marked too.

Starter quiz `"General Trivia Starter"` (5 questions, 85 s total):

| # | Prompt | Options (correct in **bold**) | Time |
|---|--------|-------------------------------|------|
| 1 | Which planet is known as the Red Planet? | Venus, **Mars**, Jupiter, Mercury | 15 s |
| 2 | How many continents are there on Earth? | 5, 6, **7**, 8 | 15 s |
| 3 | What is the chemical symbol for gold? | Ag, **Au**, Gd, Go | 20 s |
| 4 | Which is the largest ocean on Earth? | Atlantic, Indian, Arctic, **Pacific** | 15 s |
| 5 | Who painted the Mona Lisa? | Vincent van Gogh, **Leonardo da Vinci**, Pablo Picasso, Claude Monet | 20 s |

**Duplicate (`QuizService.duplicateQuiz(id)`):** load the quiz; if missing, return `QUIZ_NOT_FOUND`. New title = `title.length <= 93 ? title + ' (Copy)' : title.slice(0, 93).trimEnd() + ' (Copy)'`, so the result never exceeds the 100-character limit. Then `repo.create({ title, questions })` with the same prompts, options, `correctIndex` and timers.

### 5.3 Quiz validation (`quizInputSchema`)

```ts
const questionSchema = z.object({
  prompt: z.string().trim().min(1).max(300),
  options: z.array(z.string().trim().min(1).max(120)).min(2).max(4),
  correctIndex: z.number().int().min(0),
  timeLimitSec: z.number().int().min(5).max(120).default(20),
})
  .refine(q => q.correctIndex < q.options.length, { path: ['correctIndex'], message: 'Pick one of the listed options as correct' })
  .refine(q => new Set(q.options.map(o => o.toLowerCase())).size === q.options.length, { path: ['options'], message: 'Options must be unique' });

export const quizInputSchema = z.object({
  title: z.string().trim().min(1).max(100),
  questions: z.array(questionSchema).min(1).max(50),
});
```
Unknown keys are stripped (Zod default), so a client sending `id` or `clientKey` inside a question is harmless. Validation errors become `details: [{ path: ['questions', 2, 'options', 1], message }]` (from `error.issues`), which the editor maps back to fields.

---

## 6. REST HTTP API contract

All JSON error responses use a uniform envelope:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Quiz must have at least 1 question",
    "details": []
  }
}
```

### Endpoints

| Method | Path | Auth | Request body | Success status & body |
|--------|------|------|--------------|-----------------------|
| `GET` | `/api/health` | Public | None | `200 { "ok": true }` |
| `GET` | `/api/host/status` | Public | None | `200 { "passcodeRequired": boolean, "authorized": boolean, "publicBaseUrl": string \| null }` |
| `GET` | `/api/quizzes` | `HOST_PASSCODE` if set | None | `200 QuizSummary[]` |
| `GET` | `/api/quizzes/:id` | `HOST_PASSCODE` if set | None | `200 QuizRecord` or `404` |
| `POST` | `/api/quizzes` | `HOST_PASSCODE` if set | `QuizInput` | `201 QuizRecord` or `400` |
| `PUT` | `/api/quizzes/:id` | `HOST_PASSCODE` if set | `QuizInput` | `200 QuizRecord` or `400/404` |
| `POST` | `/api/quizzes/:id/duplicate` | `HOST_PASSCODE` if set | None | `201 QuizRecord` or `404` |
| `DELETE` | `/api/quizzes/:id` | `HOST_PASSCODE` if set | None | `204` or `404` |
| `POST` | `/api/rooms` | `HOST_PASSCODE` if set | `{ "quizId": string }` | `201 { "roomCode": string, "hostToken": string }`, `404 QUIZ_NOT_FOUND`, or `503 ROOM_LIMIT_REACHED` |
| `GET` | `/api/rooms/:code` | Public | None | `200 { "exists": boolean, "phase"?: RoomPhase, "quizTitle"?: string, "playerCount"?: number, "maxPlayers": 50 }`. A malformed code returns `200 { exists: false, maxPlayers: 50 }`, not `400`, so the join page has one code path. |

#### HTTP error codes

| Status | `error.code` | When |
|--------|--------------|------|
| `400` | `VALIDATION_ERROR` | Zod failure (`details` = issues) or malformed JSON (`entity.parse.failed`) |
| `401` | `UNAUTHORIZED_HOST` | Passcode required and the header is missing or wrong |
| `404` | `QUIZ_NOT_FOUND` | Unknown quiz id on `GET/PUT/DELETE /api/quizzes/:id`, `/duplicate`, or `POST /api/rooms` |
| `404` | `NOT_FOUND` | Unknown `/api/*` route |
| `413` | `PAYLOAD_TOO_LARGE` | Body over `256kb` |
| `429` | `RATE_LIMITED` | Too many failed passcode attempts from one IP |
| `500` | `INTERNAL_ERROR` | Unexpected exception. The message is generic and the stack is logged server-side only. |
| `503` | `ROOM_LIMIT_REACHED` | `MAX_ACTIVE_ROOMS` live rooms already exist |

#### Middleware order (`createHttpApp`)
1. `app.disable('x-powered-by')`. Set `app.set('trust proxy', TRUST_PROXY)` when configured, so `req.ip` is the real client behind a reverse proxy.
2. `express.json({ limit: '256kb' })`. The largest valid quiz (50 × (300 + 4 × 120) characters) is about 40 KB of JSON, so 256 KB leaves headroom without inviting abuse.
3. CORS only when `corsOrigin` is configured (§10.1). The default same-origin setup needs no CORS headers.
4. Public routes: `/api/health`, `/api/host/status`, `GET /api/rooms/:code`.
5. `requireHostPasscode` middleware, mounted on `/api/quizzes` and `POST /api/rooms` only.
6. Protected routes.
7. `/api` 404 catch-all returning `NOT_FOUND`. This must run before the SPA fallback, so a typo in an API path returns JSON, not `index.html`.
8. Static `staticDir` plus the SPA fallback (production only).
9. Error handler `(err, req, res, next)`: map `entity.parse.failed` to 400, `entity.too.large` to 413, everything else to 500.

**Express 5 specifics:**
- Async route handlers that throw or reject reach the error handler automatically.
- The path syntax uses `path-to-regexp` v8, so a bare `'*'` is invalid. Register the SPA fallback as `app.get('/{*splat}', ...)` (or a final `app.use` that checks `req.method === 'GET'` and `!req.path.startsWith('/api')`).

- **Passcode verification:** If `HOST_PASSCODE` is non-empty, middleware reads `req.header('x-host-passcode') ?? ''` and calls `safeEqualSecret(provided, HOST_PASSCODE)`. That function SHA-256 hashes both values and compares the two 32-byte digests with `crypto.timingSafeEqual`, which avoids both the unequal-length exception and length leakage. On mismatch it returns `401 { error: { code: "UNAUTHORIZED_HOST", message: "Valid host passcode required" } }`.
- **`/api/host/status`** uses the same comparison. `authorized` is `true` whenever `passcodeRequired` is `false`. `publicBaseUrl` echoes the `PUBLIC_URL` env var (trailing slash stripped) or `null`.
- **Passcode brute-force limit:** failed passcode checks (from the middleware or from `/api/host/status` with a non-empty wrong header) are counted per `req.ip` in a fixed 60 s window. After 10 failures, that IP gets `429 RATE_LIMITED` on passcode-protected routes until the window resets. Successful requests are never limited. State is an in-memory `Map<ip, { count, windowStart }>`, pruned on each cleanup sweep.
- **SPA fallback:** In production (`staticDir` provided), non-`/api/*` and non-`/socket.io/*` GET requests serve `index.html` with `Cache-Control: no-cache`. Hashed assets under `/assets/*` are served with `Cache-Control: public, max-age=31536000, immutable`.

---

## 7. Socket.IO protocol and reconnect hydration

Socket.IO attaches to the same `http.Server`. Every client-to-server event accepts an acknowledgement callback `ack(response)` shaped as:
- Success: `{ ok: true, data: ... }`
- Failure: `{ ok: false, error: { code: EngineErrorCode, message: string } }`

### 7.1 Socket.IO room channels
- Host socket joins `room:${roomCode}:host`.
- Player sockets join `room:${roomCode}:players`.
- Per-player round results (`player:round_result`, `player:game_finished`, `player:kicked`) are emitted directly via `io.to(player.socketId)` so individual scores/selections stay private to that player.
- A socket belongs to at most one room and one role. On a successful `host:join` or `player:join`, the gateway first leaves any channels recorded in `socket.data` (for example, a tab that switched rooms), then joins the new channel and sets `socket.data = { roomCode, role, playerId? }`.
- `socket.join(...)` runs **after** the engine call returns `ok` and **before** the ack is sent. With the default in-memory adapter `join` is synchronous, so every broadcast emitted after the ack reaches the new socket.

### 7.2 Client-to-server events

| Event | Zod-validated payload | Ack `data` on success |
|-------|-----------------------|-----------------------|
| `host:join` | `{ roomCode, hostToken }` | Full `HostHydrationSnapshot` (`phase`, `quizTitle`, `players`, `activeQuestion?`, `reveal?`, `finished?`) |
| `host:start` | `{ roomCode, hostToken }` | `{ started: true }` |
| `host:end_question` | `{ roomCode, hostToken }` | `{ closed: true }` |
| `host:next` | `{ roomCode, hostToken }` | `{ phase: 'QUESTION_ACTIVE' \| 'FINISHED' }` |
| `host:kick` | `{ roomCode, hostToken, playerId }` | `{ kicked: true }` |
| `host:close_room` | `{ roomCode, hostToken }` | `{ closed: true }` |
| `player:join` | `{ roomCode, displayName?, sessionToken? }` (at least one of the two) | `{ playerId, sessionToken, displayName, hydration: PlayerHydrationSnapshot }` |
| `player:answer` | `{ roomCode, sessionToken, questionIndex, optionIndex }` | `{ accepted: true, questionIndex, optionIndex }` |

Payload schemas (`src/domain/validation.ts`):
```ts
const tokenSchema = z.string().min(1).max(128);           // the engine decides validity; format is not a secret
const roomCodeSchema = z.string().trim().toUpperCase().regex(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
export const hostActionSchema = z.object({ roomCode: roomCodeSchema, hostToken: tokenSchema });
export const hostKickSchema = hostActionSchema.extend({ playerId: z.string().uuid() });
export const playerJoinPayloadSchema = z.object({
  roomCode: roomCodeSchema,
  displayName: z.string().max(200).optional(),            // raw; displayNameSchema runs in the engine on fresh joins only
  sessionToken: tokenSchema.optional(),
}).refine(p => p.sessionToken !== undefined || p.displayName !== undefined, { message: 'displayName or sessionToken required' });
export const answerSubmitSchema = z.object({
  roomCode: roomCodeSchema, sessionToken: tokenSchema,
  questionIndex: z.number().int().min(0).max(49),
  optionIndex: z.number().int().min(0).max(3),
});
```
When `sessionToken` is present, `displayName` is ignored: a player cannot rename themselves on rejoin.

### 7.3 Server-to-client events and exact payloads

1. **`room:lobby_update`** (to `host` only. Players never receive other players' `playerId`s):
   ```ts
   {
     phase: RoomPhase;
     quizTitle: string;
     players: Array<{ playerId: string; displayName: string; connected: boolean }>; // non-kicked, in join order
     playerCount: number;          // registered non-kicked
     connectedCount: number;
     maxPlayers: 50;
   }
   ```
1b. **`room:status`** (to `players`): slim room status for the player lobby and header.
   ```ts
   {
     phase: RoomPhase;
     quizTitle: string;
     playerCount: number;
     maxPlayers: 50;
     hostConnected: boolean;
   }
   ```
2. **`question:show`** (to `players`, **never** includes `correctIndex`):
   ```ts
   {
     questionIndex: number;
     totalQuestions: number;
     prompt: string;
     options: string[];
     timeLimitMs: number;
     remainingMs: number;
   }
   ```
3. **`question:host_show`** (to `host`, **never** includes `correctIndex` while open):
   ```ts
   {
     questionIndex: number;
     totalQuestions: number;
     prompt: string;
     options: string[];
     timeLimitMs: number;
     remainingMs: number;
     answeredCount: number;
     connectedPlayerCount: number;
     registeredPlayerCount: number;
   }
   ```
   `remainingMs` always means time left until `timeLimitMs`, **not** including the 500 ms grace: `Math.max(0, timeLimitMs - Math.round(clock.nowMono() - questionOpenedMonoMs))`. The grace window is invisible to UIs and exists only to absorb latency.
4. **`question:progress`** (to `host`):
   ```ts
   {
     questionIndex: number;
     answeredCount: number;
     connectedPlayerCount: number;
     registeredPlayerCount: number;
   }
   ```
5. **`question:reveal`** (to `host`):
   ```ts
   {
     questionIndex: number;
     totalQuestions: number;
     prompt: string;          // included so a host who refreshes during reveal can redraw the question
     options: string[];
     correctIndex: number;
     optionCounts: number[]; // length === options.length; non-kicked submissions only
     unansweredCount: number; // registered non-kicked players without a submission
     leaderboardTop10: LeaderboardEntry[];
   }
   ```
   `sum(optionCounts) + unansweredCount === registeredPlayerCount` at the moment of close. Players who join **during** the reveal are not counted for that question.
6. **`player:round_result`** (to individual `player.socketId`):
   ```ts
   {
     questionIndex: number;
     totalQuestions: number;
     prompt: string;
     options: string[];       // so the reveal can show the right answer text after a refresh
     correctIndex: number;
     selectedOptionIndex: number | null;
     isCorrect: boolean;
     pointsAwarded: number;
     elapsedMs: number | null;
     totalScore: number;      // committed total including this question
     rank: number;
     totalPlayers: number;    // registered non-kicked players
     missedDueToLateJoin: boolean;
   }
   ```
7. **`game:finished`** (to `host`):
   ```ts
   {
     quizId: string;
     quizTitle: string;
     podiumTop3: LeaderboardEntry[];
     standings: LeaderboardEntry[];
   }
   ```
8. **`player:game_finished`** (to individual `player.socketId`):
   ```ts
   {
     rank: number;
     totalPlayers: number;
     totalScore: number;
     correctCount: number;
     totalQuestions: number;
     totalCorrectResponseMs: number;
     podiumTop3: LeaderboardEntry[];
   }
   ```
9. **`player:kicked`** (to kicked `player.socketId`): `{ reason: string }`
10. **`room:closed`** (to `host` and `players`): `{ reason: string }` (`"Session closed by host."` or `"This room expired."`)
11. **`session:replaced`** (to the old socket when the same `hostToken` or `sessionToken` joins from another socket): `{ role: 'host' | 'player' }`. The old tab shows "This session was opened in another tab or window" and stops auto-rejoining, so two tabs cannot ping-pong ownership forever.

`LeaderboardEntry`:
```ts
{ playerId: string; displayName: string; score: number; correctCount: number;
  totalCorrectResponseMs: number; lastRoundPoints: number; rank: number; connected: boolean;
  streak: number;              // consecutive correct answers up to the latest reveal
  rankChange: number | null }  // places gained (+) / lost (-) at the latest reveal; null before a player's first ranked reveal
```

**Engagement fields (presentation only, ADR-010).** These are derived from committed results in `closeActiveQuestion` and never change scoring or ranking:

| Payload | Added fields |
| --- | --- |
| `question:reveal` (`HostRevealPayload`) | `correctCount: number`; `fastestCorrect: { displayName; elapsedMs } \| null` (non-kicked players only) |
| `player:round_result` | `streak: number` (0 after a miss on an eligible question; a late joiner's missed questions neither break nor extend it); `rankChange: number \| null` |
| `game:finished` (`HostFinishedPayload`) | `awards: { fastestAnswer: { displayName; elapsedMs; questionIndex } \| null; longestStreak: { displayName; streak } \| null` (needs ≥ 2, ties go to the earliest joiner); `toughestQuestion: { questionIndex; prompt; correctPct } \| null` (lowest correct share among eligible players; ties go to the earlier question) `}` |
| `player:game_finished` | `bestStreak: number`; `fastestCorrectMs: number \| null` |

Kicked players are excluded from every award and from `fastestCorrect`. Rank movement is stored at close, so a kick during the reveal re-sends the same `rankChange` values.
Naming: the internal field is `score`, and player-facing payloads call the same value `totalScore`.

### 7.4 Reconnect hydration (`PlayerHydrationSnapshot` and `HostHydrationSnapshot`)

When `player:join` reconnects via `sessionToken` (or joins mid-game), the ack returns `PlayerHydrationSnapshot`:
```ts
export interface PlayerHydrationSnapshot {
  phase: RoomPhase;
  quizTitle: string;
  totalQuestions: number;
  playerCount: number;
  maxPlayers: 50;
  hostConnected: boolean;
  totalScore: number;                     // committed total only, never including the open question
  currentRank: number | null;             // null until the first question closes
  activeQuestion?: PlayerQuestionPayload; // remainingMs recalculated from clock.nowMono()
  hasAnsweredCurrent?: boolean;
  selectedOptionIndex?: number | null;
  lastRoundResult?: PlayerRoundResultPayload; // includes missedDueToLateJoin
  finalResult?: PlayerFinishedPayload;
}
```

`buildPlayerHydration(room, player)` per phase:

| Phase | Fields set |
|-------|-----------|
| `LOBBY` | base fields only; `currentRank: null` |
| `QUESTION_ACTIVE` | `activeQuestion` (fresh `remainingMs`), `hasAnsweredCurrent`, `selectedOptionIndex` (own choice or `null`). `totalScore` and `currentRank` reflect the **previous** closed question, which is why `PlayerRecord` totals are committed at close rather than on submit. Committing on submit would leak correctness to a player who reconnects after answering. |
| `QUESTION_REVEAL` | `lastRoundResult` = `buildRoundResult(...)` for `currentQuestionIndex` (with `missedDueToLateJoin` set for players who joined during this reveal) |
| `FINISHED` | `finalResult` = `buildFinalResult(...)` |

When `host:join` connects or refreshes, the ack returns `HostHydrationSnapshot`:
```ts
export interface HostHydrationSnapshot {
  roomCode: string;
  quizId: string;
  quizTitle: string;
  totalQuestions: number;
  phase: RoomPhase;
  players: Array<{ playerId: string; displayName: string; connected: boolean }>;
  playerCount: number;
  maxPlayers: 50;
  activeQuestion?: HostQuestionPayload; // remainingMs recalculated, no correctIndex
  reveal?: HostRevealPayload;           // frozen lastReveal counts + recomputed leaderboardTop10
  finished?: HostFinishedPayload;
}
```
`players` in the host snapshot is the full non-kicked roster with `connected` flags, identical to the latest `room:lobby_update`.

### 7.5 End-to-end round and reconnect sequence

```mermaid
sequenceDiagram
    participant Host
    participant Server as Node + Socket.IO + RoomEngine
    participant P1 as Player 1
    Host->>Server: POST /api/rooms { quizId }
    Server-->>Host: 201 { roomCode, hostToken }
    Host->>Server: socket host:join { roomCode, hostToken }
    P1->>Server: socket player:join { roomCode, displayName }
    Server-->>P1: ack { playerId, sessionToken, hydration }
    Host->>Server: socket host:start { roomCode, hostToken }
    Server-->>Host: question:host_show (remainingMs, no correctIndex)
    Server-->>P1: question:show (remainingMs, no correctIndex)
    P1->>Server: socket player:answer { questionIndex, optionIndex }
    Server-->>P1: ack { accepted: true, questionIndex, optionIndex }
    Server-->>Host: question:progress { answeredCount, connectedPlayerCount }
    Note over Server: Timer expires (+500ms grace) or all connected answered
    Server-->>Host: question:reveal { correctIndex, optionCounts, leaderboardTop10 }
    Server-->>P1: player:round_result { isCorrect, pointsAwarded, totalScore, rank }
    P1--xServer: Brief network drop & Socket.IO reconnect
    P1->>Server: socket connect -> auto player:join { roomCode, sessionToken }
    Server-->>P1: ack { hydration (restored score & phase) }
```

### 7.6 Gateway handler pipeline (`socket-gateway.ts`)

Every client-to-server handler follows the same wrapper (`handle(event, schema, limiterKey, fn)`):

1. **Ack guard:** if the last argument is not a function, drop the event silently. A client without an ack is malformed, and acking is the only reply channel.
2. **Rate limit** (before parsing, so spam costs as little CPU as possible): `limiter.hit(socket.id, limiterKey)`. If it returns `false`, `ack({ ok: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a moment.' } })`.
3. **Zod parse:** `schema.safeParse(payload)`. On failure, `ack({ ok: false, error: { code: 'VALIDATION_ERROR', message: firstIssue.message } })`.
4. **Engine call** with `socketId: socket.id`. Wrapped in `try/catch`: an unexpected throw is logged with the event name and room code (never tokens) and acks `{ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } }`. The process never crashes on one bad event.
5. **Channel bookkeeping** on `ok` (join events only): leave the old channels, `socket.join(newChannel)`, set `socket.data`.
6. **Ack** `{ ok: true, data: value }`. The `value` → `data` rename happens only here.

Limiter keys: `join` (`player:join`), `answer` (`player:answer`), `host` (all `host:*` events, 30 per 5 s, so a frantic host is never blocked). The `disconnect` handler calls `engine.handleDisconnect(socket.id)` and `limiter.forget(socket.id)`.

**Sliding-window limiter:** `Map<socketId, Map<key, number[]>>` of monotonic timestamps. `hit()` drops entries older than `RATE_WINDOW_MS`, rejects if `length >= limit`, otherwise pushes `now`. Memory is bounded at 30 numbers per key per socket.

**Socket.IO server options:**
```ts
new Server(httpServer, {
  serveClient: false,
  maxHttpBufferSize: 16 * 1024,   // largest legitimate client payload is < 1 KB
  pingInterval: 15_000,           // ~25 s worst-case dead-peer detection (default is ~45 s)
  pingTimeout: 10_000,
  cors: corsOrigin ? { origin: corsOrigin } : undefined,
  // connectionStateRecovery is intentionally OFF: explicit join hydration is the single recovery path
});
```
The ping values trade faster detection of dead phones (which speeds up the `maybeAutoClose` after a disconnect) against false disconnects on throttled background tabs. Do not go below `pingInterval: 10_000`.

### 7.7 Typed event maps

`src/domain/types.ts` exports `ClientToServerEvents` and `ServerToClientEvents` (for example `'player:answer': (payload: AnswerSubmitPayload, ack: (res: Ack<AnswerAccepted>) => void) => void`). Both sides instantiate `Server<ClientToServerEvents, ServerToClientEvents, {}, SocketData>` and `Socket<ServerToClientEvents, ClientToServerEvents>`, so an event-name typo or a payload drift fails `npm run typecheck`. `Ack<T> = { ok: true; data: T } | { ok: false; error: { code: EngineErrorCode; message: string } }`.

---

## 8. Concurrency, timing, rate limiting, and security guarantees

### 8.1 Atomic answer submission
Because Node.js executes synchronous `RoomEngine.submitAnswer` calls sequentially on a single thread:
1. Checking `submissions.has(`${questionIndex}:${playerId}`)` and inserting the new `AnswerSubmission` happens inside one synchronous function frame with zero `await` points between check and write.
2. Duplicate submissions arriving within the same millisecond are guaranteed to serialize cleanly: the first locks in, the second receives `ALREADY_ANSWERED`.

### 8.2 Monotonic timing and grace window math
- On round open: `room.questionOpenedMonoMs = clock.nowMono()`, and a timer is scheduled for `questionTimeLimitMs + LATE_GRACE_MS` (`timeLimitMs + 500`).
- On submission:
  - `rawElapsed = clock.nowMono() - room.questionOpenedMonoMs`.
  - If `room.phase === 'QUESTION_REVEAL'` (for the current index) or `rawElapsed > room.questionTimeLimitMs + LATE_GRACE_MS`, reject with `ANSWER_WINDOW_CLOSED`. (`LOBBY`/`FINISHED` reject earlier with `INVALID_PHASE`; see the full check order in §4.6.)
  - Otherwise clamp `clampedElapsed = Math.min(Math.max(Math.round(rawElapsed), 0), room.questionTimeLimitMs)` and score immediately using `calculateQuestionScore`.
- On early close (all connected non-kicked players answered, or `host:end_question`):
  - `clock.clearTimeout(room.roundTimer)` clears the pending round timer before transitioning `room.phase = 'QUESTION_REVEAL'` so a timer callback can never double-close the round.
- On mid-round player kick (`kickPlayer` during `QUESTION_ACTIVE`):
  - Sets `player.kicked = true` and `player.connected = false`. Kicked players are excluded from `optionCounts`, `answeredCount`, `connectedPlayerCount`, and leaderboard calculations, and `RoomEngine` re-evaluates the connected-player auto-close rule immediately so an AFK kicked player never stalls a round.
- On mid-round disconnect: the same auto-close re-evaluation runs (§4.6 `maybeAutoClose`), guarded by `connected.length >= 1`.

**Latency budget behind the 500 ms grace window.** Let `L` be the one-way latency (server to client and back, assumed symmetric).
- The client receives `question:show` at server time `open + L` and sets its local deadline to `performance.now() + remainingMs`. Its countdown therefore reaches `0` at server time `open + timeLimitMs + L`.
- A tap at local `0` arrives at the server at `open + timeLimitMs + 2L`.
- The grace window accepts it while `2L <= 500 ms`, so any round trip up to 500 ms is fully covered. Typical mobile RTT is 50 to 250 ms.
- A client that rehydrates mid-question gets a freshly computed `remainingMs`, so the same analysis holds.
- Clients disable the option buttons when their local countdown reaches `0`. The server never relies on that; its elapsed check is authoritative.
- Late joiners are measured from `questionOpenedMonoMs`, not from their join time, so joining late costs speed points. This is intentional: every player races the same clock.

### 8.3 Per-socket rate limiting
`socket-gateway.ts` maintains a small sliding-window counter map per connected `socket.id`:
- `player:join`: max `5` attempts per `5,000 ms` per socket.
- `player:answer`: max `10` attempts per `5,000 ms` per socket.
- `host:*` (all host events combined): max `30` per `5,000 ms` per socket.
- Excess bursts immediately ack `{ ok: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a moment.' } }` and clean up on socket `disconnect`.
- Limits are per socket, so a reconnect (which gets a new `socket.id`) starts a fresh window. That is acceptable: the limiter's job is to stop a single connection from flooding, not to throttle reconnect storms (Socket.IO's client already backs off exponentially).

### 8.4 Error codes (`EngineErrorCode`)

| Code | Default message (server) | Raised by |
|------|--------------------------|-----------|
| `VALIDATION_ERROR` | First Zod issue message, or `"Enter a display name between 1 and 24 characters."` | Gateway Zod parse, `joinPlayer` name check, `submitAnswer` option bounds |
| `ROOM_NOT_FOUND` | `"Room not found. Check the 6-character code."` | Any room lookup |
| `ROOM_FULL` | `"Room is full (50/50 players)."` | Fresh `joinPlayer` |
| `ROOM_LIMIT_REACHED` | `"The server is hosting too many rooms. Try again later."` | `createRoom` |
| `GAME_ALREADY_FINISHED` | `"This quiz has already ended."` | Fresh `joinPlayer` in `FINISHED` |
| `DUPLICATE_NAME` | `"Display name is already taken in this room."` | Fresh `joinPlayer` |
| `INVALID_SESSION` | `"Your session for this room is no longer valid. Join again."` | Rejoin or answer with an unknown `sessionToken` |
| `PLAYER_KICKED` | `"You were removed from this room by the host."` | Rejoin or answer by a kicked player |
| `PLAYER_NOT_FOUND` | `"That player is not in this room."` | `kickPlayer` with an unknown id |
| `UNAUTHORIZED_HOST` | `"Host credentials are invalid for this room."` | Any `host:*` |
| `INVALID_PHASE` | `"That action isn't available right now."` | Phase table in §4.1 |
| `NO_PLAYERS` | `"Need at least 1 player to start."` | `startGame` |
| `STALE_QUESTION` | `"That question is no longer active."` | `submitAnswer` |
| `ALREADY_ANSWERED` | `"Your answer is already locked in."` | `submitAnswer` |
| `ANSWER_WINDOW_CLOSED` | `"Time's up for this question."` | `submitAnswer` |
| `RATE_LIMITED` | `"Too many requests. Wait a moment."` | Gateway limiter |
| `INTERNAL_ERROR` | `"Something went wrong."` | Gateway catch-all |

HTTP-only codes (`QUIZ_NOT_FOUND`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`) are listed in §6. The client keeps its own copy of the user-facing text in `src/client/lib/errors.ts`, keyed by code, and falls back to the server `message` for unknown codes.

---

## 9. Frontend SPA architecture and UI standards

### 9.1 Client routing
Implemented via a lightweight History API helper (`src/client/lib/router.ts`) supporting:
- `/`: `HostDashboard`
- `/host/quizzes/new`: `QuizEditor` (create mode)
- `/host/quizzes/:id`: `QuizEditor` (edit mode)
- `/host/live/:code`: `HostLiveStage`
- `/join`: `PlayerJoin`
- `/join/:code`: `PlayerJoin` (pre-filled room code)
- `/play/:code`: `PlayerArena`
- anything else: `NotFound`

Router mechanics:
- `usePathname()` subscribes to `popstate` plus a custom `livequiz:navigate` event, and returns `location.pathname`.
- `navigate(path, { replace? })` calls `history.pushState` (or `replaceState`) and dispatches `livequiz:navigate`.
- `matchRoute(pathname)` tries an ordered list of regexes and returns `{ name, params }`. Route `:code` params are uppercased before use; `:id` params are passed through.
- A `<Link>` component renders a real `<a href>` (so middle-click and copy-link work) and intercepts a plain left click to call `navigate`.
- Host pages (`/`, `/host/quizzes/*`) render inside `PasscodeGate`. Player pages and `/host/live/:code` do not: a live stage is authorized by its `hostToken`.

### 9.2 Browser storage keys
All tokens stay in `sessionStorage` so closing the tab does not leak old host/player credentials across future events, while page refreshes survive seamlessly:
- `livequiz:hostPasscode`: optional `HOST_PASSCODE`
- `livequiz:host:${roomCode}`: `{ roomCode, hostToken }`
- `livequiz:player:${roomCode}`: `{ roomCode, playerId, sessionToken, displayName }`

`session.ts` wraps every access in `try/catch`. Safari private mode and storage-disabled browsers can throw on `setItem`; in that case the app keeps working for the current page load and warns that a refresh will lose the session. Values are JSON, and a parse failure is treated as missing.

**Trade-off (sessionStorage vs localStorage):** `sessionStorage` survives refresh and mobile tab restoration but not "open in new tab". A player who opens the join link in a second tab joins as a new person, and their first entry becomes a disconnected ghost the host can remove. This was accepted to keep shared or kiosk devices from carrying credentials into the next event.

### 9.3 Socket lifecycle and client timer sync
- **One socket per tab:** `getSocket()` lazily creates a single `io({ autoConnect: true })` instance (same origin; the Vite proxy forwards `/socket.io` in dev). Pages attach listeners on mount and remove exactly those listeners on unmount. They never call `socket.disconnect()` while navigating between pages.
- **Auto-rejoin on reconnect:** `HostLiveStage` and `PlayerArena` subscribe to Socket.IO `connect` and `disconnect` events. Every time `connect` fires (initial mount or transport recovery), the component emits `host:join` or `player:join` with its `sessionStorage` credentials to hydrate state atomically. Because the socket is shared, it may **already** be connected when the page mounts (for example, `PlayerJoin` just used it), so on mount the page runs `if (socket.connected) rejoin(); socket.on('connect', rejoin);`. Missing player tokens redirect `/play/:code` to `/join/:code`; missing host tokens render an explanatory recovery card linking to `/`.
- **Hydration replaces, events patch:** the ack's hydration snapshot replaces the page's whole state through a reducer `dispatch({ type: 'hydrate', snapshot })`. Later server events dispatch patch actions. Socket.IO preserves order on a single connection, and the server sends the ack in the same synchronous frame as the channel join, so no event can be lost between hydration and listening.
- **Stale-event guard:** reducers ignore `question:show` or `player:round_result` whose `questionIndex` is lower than the one already displayed, and ignore `question:show` for the current index once that index has been revealed.
- **Ack timeouts:** answers use `socket.timeout(5000).emitWithAck('player:answer', payload)`. On timeout (the ack was lost to a disconnect), the UI stays in `submitting` until the next `connect` triggers `player:join`. The hydration's `hasAnsweredCurrent` and `selectedOptionIndex` then settle whether the answer landed. Join and host commands use the same 5 s timeout and show a retryable error.
- **`session:replaced` handling:** set a `replaced` flag that disables auto-rejoin for this page instance, then show the takeover screen with a **Use this tab instead** button, which clears the flag and rejoins.
- **Skew-free countdown rendering:** `CountdownTimer` converts server-supplied `remainingMs` to a client monotonic deadline (`deadlineMono = performance.now() + remainingMs`) on receipt and updates every 100 ms using `performance.now()`. Client wall-clock (`Date.now()`) is never compared against server timestamps, so wrong device system clocks never distort timers. The deadline is re-anchored on **every** `question:show` and every hydration, which also repairs drift after a phone sleeps and `performance.now()` pauses. Display value: `Math.ceil(remaining / 1000)` seconds, so `"1s"` shows until the deadline passes, then `"0s"`. At `0` the component calls `onExpire()` once, and `PlayerArena` disables the buttons and shows "Time's up, waiting for results...".

### 9.4 Visual and accessibility invariants
- **Contrast and palette:** Deep slate studio stage (`#0F172A`) for host projector clarity and high-contrast cards (`#FFFFFF` / `#F8FAFC`) for forms and mobile player prompt readability.
- **Option color + shape + letter cues:**
  - `A`: Rose/Red + `A` + Triangle icon (`1`)
  - `B`: Blue + `B` + Diamond icon (`2`)
  - `C`: Amber + `C` + Circle icon (`3`)
  - `D`: Emerald + `D` + Square icon (`4`)
- **Typography:** System/Inter sans-serif paired with `tabular-nums` on every timer, score, rank, and vote count.
- **Input safety:** Keyboard listeners (`1` to `4`) ignore events when `document.activeElement` is an `INPUT`, `TEXTAREA`, or `SELECT` (or `isContentEditable`), when option buttons are disabled, when `event.repeat` is true, when any of `ctrlKey`/`metaKey`/`altKey` is held, or when the digit exceeds the number of options (pressing `3` on a 2-option question does nothing).
- **Text rendering:** user-supplied strings are only ever rendered as React text children. `dangerouslySetInnerHTML` is banned (enforce with lint), and long unbroken names wrap with `overflow-wrap: anywhere`.
- **Motion:** transitions (option highlight, bar-chart growth, podium rise) are wrapped in `@media (prefers-reduced-motion: no-preference)`.

### 9.5 Share URL and QR origin

`QrShareCard` builds the join URL as `base + '/join/' + roomCode`, where `base = status.publicBaseUrl ?? window.location.origin`.
- If `base`'s hostname is `localhost`, `127.0.0.1` or `[::1]`, the card shows a warning: **"Players on other devices can't open localhost. Set `PUBLIC_URL` or open this page via your computer's network address."** In development, Vite must be started with `--host` for LAN devices to reach it.
- QR: `<QRCodeSVG value={joinUrl} level="M" marginSize={2} />`, rendered at least 240 px so it can be scanned from across a room. It has `role="img"` and `aria-label="QR code to join room K7M9PQ"`.
- **Copy link:** use `navigator.clipboard.writeText` when `window.isSecureContext`. Otherwise (plain-HTTP LAN address), select the text in a read-only input and call `document.execCommand('copy')`. If both fail, leave the text selected with a "Press Ctrl/Cmd+C to copy" hint. The button shows `"Copied!"` for 2 s.

### 9.6 Client API wrapper (`api.ts`)

- `apiFetch<T>(path, init)` adds `Content-Type: application/json` and `x-host-passcode` (if stored). It parses the error envelope and throws `ApiError { status, code, message, details }`.
- On `401 UNAUTHORIZED_HOST`, it clears `livequiz:hostPasscode` and dispatches `livequiz:passcode-required`, which `PasscodeGate` listens for to re-show the prompt **without unmounting** the editor underneath, so unsaved edits survive a passcode change on the server.
- `204` responses resolve to `undefined`.

---

## 10. Configuration, deployment, and operations

### 10.1 Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | HTTP and Socket.IO listening port |
| `DB_PATH` | `./data/quiz.sqlite` | SQLite file path (parent directory created automatically if missing) |
| `HOST_PASSCODE` | `""` (disabled) | Optional shared secret required for host dashboard/API actions |
| `CORS_ORIGIN` | unset (no CORS headers) | Only needed when the SPA is served from a different origin than the API. The Vite dev proxy makes dev same-origin, so it is normally unset. |
| `PUBLIC_URL` | unset | Base URL players should use (for example `http://192.168.1.20:3001` or `https://quiz.example.com`). Used for the join link and QR code. |
| `TRUST_PROXY` | unset | Passed to `app.set('trust proxy', ...)` (for example `1` or `loopback`) so `req.ip` is correct behind a reverse proxy for the passcode limiter |
| `STATIC_DIR` | `<dist>/client` resolved from `import.meta.url` | Override where the built SPA is served from |

Env parsing happens once in `main.ts` with a Zod schema: `PORT` is coerced to an int in `1..65535`, `PUBLIC_URL` must be a valid `http(s)` URL if set, and an invalid value exits with a clear message before anything binds.

### 10.2 Build layout and npm scripts

```text
dist/
  client/                 # vite build (index.html + assets/*.js|css with content hashes)
  server/
    domain/ application/ infrastructure/   # tsc -p tsconfig.server.json (rootDir: src, src/client excluded)
```
`main.js` resolves the default static dir as `fileURLToPath(new URL('../../client/', import.meta.url))`, which goes from `dist/server/infrastructure/` to `dist/client/`.

| Script | Command |
|--------|---------|
| `dev` | `concurrently -k -n api,web "tsx watch src/infrastructure/main.ts" "vite --host"` |
| `build:client` | `vite build` |
| `build:server` | `tsc -p tsconfig.server.json` |
| `build` | `npm run build:client && npm run build:server` |
| `start` | `node dist/server/infrastructure/main.js` |
| `test` | `vitest run` |
| `typecheck` | `tsc -p tsconfig.json --noEmit && tsc -p tsconfig.server.json --noEmit` |

### 10.3 Graceful shutdown
`main.ts` handles `SIGINT` and `SIGTERM` by:
1. Stopping the periodic room-cleanup interval.
2. Clearing all active `LiveRoom` timers inside `RoomEngine.disposeAll()`.
3. Closing Socket.IO connections and the HTTP server.
4. Closing the SQLite `DatabaseSync` handle cleanly.

A second signal during shutdown forces `process.exit(1)`. A 10 s watchdog also force-exits if `httpServer.close()` hangs on keep-alive connections.

Restarting the process loses every live room (by design, ADR-001). Connected clients reconnect, their `host:join`/`player:join` gets `ROOM_NOT_FOUND`, and the UI shows "This room no longer exists" (see §11).

### 10.4 Logging

One line per notable event, as JSON to stdout: `room_created`, `game_started`, `question_closed` (with `reason` and `answeredCount`), `game_finished`, `room_closed` (with `reason`), `player_kicked`, `rate_limited`, `internal_error`. **Never log** `hostToken`, `sessionToken`, `HOST_PASSCODE`, or the `x-host-passcode` header. Display names may be logged at debug level only.

---

## 11. Failure modes and recovery

| Failure | Detection | Server behavior | Client behavior |
|---------|-----------|-----------------|-----------------|
| Player phone locks or the network drops | Socket `disconnect` (within ~25 s) | `connected = false`; roster/progress update; `maybeAutoClose` | "Reconnecting..." banner; on `connect`, auto `player:join` with token |
| Player refreshes the tab | New socket `player:join` with token, old `disconnect` possibly later | Rebind; the old socket's late disconnect is ignored (§4.6 guard) | Normal hydration |
| Same player opens a 2nd tab with the same session (copy of sessionStorage via "duplicate tab") | `player:join` with a token already bound | Rebind to the new socket, `session:replaced` to the old one | Old tab shows the takeover screen and stops auto-rejoining |
| Host refreshes or loses Wi-Fi | Host socket `disconnect` | Room and timers keep running; players see `hostConnected: false` | Host auto `host:join` and gets the full hydration |
| Host never returns | `lastActivityEpochMs` stops moving | Expired after 60 min (or 120 min after `FINISHED`) | Players see `room:closed` "This room expired." |
| Server restarts | Socket reconnects to a fresh process | `ROOM_NOT_FOUND` for all old rooms | Player: clear session, show "This room no longer exists" with a link to `/join`. Host: card with **Back to dashboard**. |
| Ack lost mid-answer | `emitWithAck` timeout | none | Wait for reconnect hydration (`hasAnsweredCurrent`) |
| Timer callback delayed by event-loop load | n/a | Late answers still rejected by the `rawElapsed` check; close happens when the callback runs | Countdown already at `0`, so buttons are disabled |
| Disk full or SQLite error on save | Exception in repo | Transaction rolled back, `500 INTERNAL_ERROR` | Editor keeps the form and shows "Couldn't save. Try again." |
| 101st room requested | `rooms.size >= MAX_ACTIVE_ROOMS` | `503 ROOM_LIMIT_REACHED` | Dashboard toast with the message |

---

## 12. Architecture decision records (ADRs)

- **ADR-001: Single Node.js process + in-memory `RoomEngine` instead of Redis pub/sub.**
  50 concurrent players per room fit comfortably inside one Node.js event loop, eliminating external Redis ops and distributed locks. `RoomBroadcaster` and `Clock` ports isolate `RoomEngine` if multi-node scaling is needed later.
- **ADR-002: Node 24 built-in `node:sqlite` (`DatabaseSync`) instead of `better-sqlite3` or PostgreSQL.**
  Zero native addon compilation failures across macOS/Linux and zero external DB servers, while retaining ACID transactions and `ON DELETE CASCADE` integrity.
- **ADR-003: Passwordless room-code + `sessionToken` for players and `hostToken` (+ optional `HOST_PASSCODE`) for hosts.**
  Removes signup friction for 50 live players while protecting live host controls and optional public-deployment authoring.
- **ADR-004: Server `performance.now()` monotonic timing + `500 ms` late-packet grace window.**
  Protects score fairness against client clock tampering and NTP jumps while absorbing routine mobile network latency near `0.0s`.
- **ADR-005: Dedicated host vs player Socket.IO room channels (`room:${code}:host` vs `room:${code}:players`).**
  Prevents accidental leakage of `correctIndex` or private player metadata by construction at the transport boundary.
- **ADR-006: Score points when an answer arrives, commit them to totals when the question closes.**
  Points must be computed from the arrival time, so they are calculated in `submitAnswer`. But adding them to `PlayerRecord.score` right away would let a player who reconnects mid-question (or any UI showing the live total) see whether they were right before the reveal. Deferring the commit to `closeActiveQuestion` closes that leak. It also makes a mid-round kick need no score reversal.
- **ADR-007: A disconnect re-evaluates the auto-close rule.**
  "All connected players answered" is evaluated whenever the connected set shrinks (disconnect or kick), not only on submission. Otherwise one dropped phone would stall 49 players until the timer. The `connected.length >= 1` guard keeps a total outage from closing the round instantly.
- **ADR-008: An explicit `session:replaced` takeover instead of multi-socket players.**
  One player maps to exactly one live socket. A newer join with the same token wins, and the older socket is told and detached. This keeps `socketIndex` a strict 1:1 mapping (invariant 6) and makes the "late disconnect from a stale socket" race harmless.
- **ADR-009: `room:status` (players) is separate from `room:lobby_update` (host).**
  Players only need counts and `hostConnected`. Keeping the roster (with kickable `playerId`s) on the host channel shrinks fan-out and avoids exposing other players' ids.
- **ADR-010: Engagement stats are derived, never scored.**
  Streaks, rank movement, fastest answers and end-of-game awards make the game livelier but must not change the scoring rules in §4.6 or the pending product decisions in prd §8. They are computed from committed results at question close (so they cannot leak correctness early) and ride on existing events as extra fields; no new events or commands were added. Sounds, confetti and the staged podium are client-only and respect `prefers-reduced-motion` and a per-role mute toggle.
