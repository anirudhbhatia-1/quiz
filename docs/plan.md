# Live 50-Player Quiz Platform Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a live host-led multiplayer quiz web platform where up to 50 concurrent players join via room code or link and earn points scaled by accuracy and server-measured response speed.

**Architecture:** A single Node.js 24+ TypeScript process serves a React/Vite SPA, Express 5 REST endpoints, and Socket.IO room channels (`room:${code}:host` vs `room:${code}:players`). Pure scoring, validation, and room state transitions live in `src/domain` and `src/application` behind port interfaces (`QuizRepository`, `RoomBroadcaster`, `Clock`), while `node:sqlite` (`DatabaseSync`) persists quizzes and an in-memory `RoomEngine` runs live games.

**Tech Stack:** Node.js 24+, TypeScript (strict + `noUncheckedIndexedAccess`), Express 5, Socket.IO (`socket.io`, `socket.io-client`), `node:sqlite`, Zod, React 19, Vite, Tailwind CSS, `qrcode.react`, `lucide-react`, Vitest, Supertest, Testing Library.

**Spec:** [docs/prd.md](prd.md), [docs/features.md](features.md), [docs/architecture.md](architecture.md).

## Global Constraints

- Node.js >= 24.0.0 (`node:sqlite` built-in `DatabaseSync`; zero native C++ DB packages).
- Server-side files (`src/domain`, `src/application`, `src/infrastructure`) compile with `"module": "NodeNext"` and must use explicit `.js` relative import extensions.
- `MAX_PLAYERS_PER_ROOM = 50` enforced server-side in `RoomEngine`.
- `MAX_POINTS = 1000`, `MIN_CORRECT_POINTS = 500`, `LATE_GRACE_MS = 500`, wrong or unanswered = `0`.
- `src/domain/` must never import Express, Socket.IO, `node:sqlite`, or React.
- `question:show` and `question:host_show` payloads during `QUESTION_ACTIVE` must never contain `correctIndex`.
- Every HTTP request body and Socket.IO payload must be validated with Zod before reaching `QuizService` or `RoomEngine`.
- Display names: control and zero-width characters rejected, NFC-normalized, trimmed, whitespace collapsed, `1` to `24` code points, unique per room by `normalizeName()` (NFKC + lowercase).
- Quiz bounds: `1` to `50` questions per quiz, `2` to `4` options per question, `5` to `120` seconds per question (default `20`).
- Host tokens (`hostToken`) and optional `HOST_PASSCODE` must be verified with `crypto.timingSafeEqual` (via `safeEqualToken` / `safeEqualSecret` in `src/application/safe-equal.ts`).
- Player totals (`score`, `correctCount`, `totalCorrectResponseMs`) are committed in `closeActiveQuestion`, never in `submitAnswer` (ADR-006).
- Auto-close ("all connected answered") is re-evaluated after every accepted answer, disconnect and kick (ADR-007).
- One live socket per identity: a rejoin with the same token rebinds and sends `session:replaced` to the old socket. `handleDisconnect` ignores sockets that are no longer bound (ADR-008).
- Every `RoomEngine` method is synchronous and returns `Result<T>`. Engine tests call `assertInvariants(room)` (architecture §4.5) after each step.
- The authoritative algorithms, check order, and broadcast matrix are in [architecture.md §4.6–4.8](architecture.md). Implement against them, not against memory of this plan.

## Review Focus

- **Grace-window boundary vs late rejection:** Submissions at `timeLimitMs + 200 ms` must be accepted with `elapsedMs` clamped to `timeLimitMs` (`500` pts if right); submissions at `timeLimitMs + 600 ms` must reject with `ANSWER_WINDOW_CLOSED` (pinned in Task 6).
- **Mid-round reconnect state hydration:** Reconnecting with `sessionToken` during `QUESTION_ACTIVE` must restore exact score, recalculated `remainingMs`, and `hasAnsweredCurrent: true` so already-locked players cannot submit a second answer (pinned in Task 5 and Task 6).
- **Normalized duplicate names and 51st player rejection:** Joining with `"  alex "` when `"Alex"` is active must fail with `DUPLICATE_NAME`; the 51st distinct player must receive `ROOM_FULL` while an existing player reconnecting at `50/50` succeeds (pinned in Task 5 and Task 8).
- **Host authorization bypass and rate limiting:** Calling `host:start`, `host:end_question`, `host:next`, `host:kick`, or `host:close_room` with a missing or wrong `hostToken` must fail with `UNAUTHORIZED_HOST`; exceeding per-socket join/answer rate limits must fail with `RATE_LIMITED` (pinned in Task 5, Task 7, and Task 8).
- **Zero answer-key leakage during active rounds:** Inspecting serialized `question:show` JSON frames received by all 50 player sockets must verify `correctIndex` does not appear until `QUESTION_REVEAL` (pinned in Task 8).
- **No correctness leak through totals:** A player who answers correctly and immediately reconnects must see the same `totalScore` and `currentRank` as before answering until the question closes (pinned in Task 6 and Task 8).
- **Stale-socket races:** A late `disconnect` from a replaced socket must not flip a rebound player to `connected: false`, and must not trigger auto-close (pinned in Task 5 and Task 6).
- **Disconnect-driven auto-close:** With 49 of 50 answered, disconnecting the 50th closes the round; disconnecting everyone does not (pinned in Task 6).

## File Structure

- `package.json`, `tsconfig.json`, `tsconfig.server.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`: project tooling, strict TS config, Vite dev proxy (`/api`, `/socket.io`), and Vitest environment setup.
- `src/domain/constants.ts`: numeric limits, scoring constants, room TTLs, alphabet, and `EngineErrorCode` values.
- `src/domain/types.ts`: shared domain records, room snapshot types, `PlayerHydrationSnapshot`, `HostHydrationSnapshot`, Socket.IO payload types, and `Result<T>`.
- `src/domain/room-code.ts`: 6-character unambiguous room code generator (`generateRoomCode`).
- `src/domain/validation.ts`: Zod schemas for quiz CRUD, display name hygiene, room codes, and Socket.IO payloads.
- `src/domain/scoring.ts`: `calculateQuestionScore` and 4-level `sortLeaderboard` tie-breaker.
- `src/application/ports.ts`: `Clock`, `QuizRepository`, and `RoomBroadcaster` interfaces.
- `src/application/safe-equal.ts`: `safeEqualToken(a, b)` (length check + `timingSafeEqual`) and `safeEqualSecret(a, b)` (SHA-256 both, then `timingSafeEqual`).
- `src/application/quiz-service.ts`: quiz CRUD orchestration, duplication, and first-run starter quiz seeding.
- `src/application/room-engine.ts`: room state machine (`LOBBY` -> `QUESTION_ACTIVE` -> `QUESTION_REVEAL` -> `FINISHED`), monotonic timing, answer locking, mid-game join, kick, reconnect hydration, TTL sweep, and `disposeAll()`.
- `src/infrastructure/sqlite-quiz-repo.ts`: `node:sqlite` WAL schema initialization and transactional quiz queries.
- `src/infrastructure/socket-gateway.ts`: Socket.IO bindings, Zod payload validation, per-socket sliding-window rate limiter, and `RoomBroadcaster` adapter.
- `src/infrastructure/http-app.ts`: Express 5 REST router, constant-time `HOST_PASSCODE` middleware, uniform JSON error handling, and SPA fallback.
- `src/infrastructure/server.ts`: `createQuizServer()` composition root wiring repository, services, engine, HTTP, Socket.IO, and cleanup timer.
- `src/infrastructure/main.ts`: CLI process entrypoint binding `PORT` and graceful `SIGINT`/`SIGTERM` shutdown.
- `src/client/lib/`: `router.ts`, `api.ts`, `socket.ts`, `session.ts`, `errors.ts`, `format.ts`.
- `src/client/components/`: `PasscodeGate.tsx`, `CountdownTimer.tsx`, `OptionGrid.tsx`, `LeaderboardTable.tsx`, `QrShareCard.tsx`.
- `src/client/pages/`: `HostDashboard.tsx`, `QuizEditor.tsx`, `HostLiveStage.tsx`, `PlayerJoin.tsx`, `PlayerArena.tsx`, `NotFound.tsx`.
- `tests/`: unit, engine, infrastructure, 50-player Socket.IO integration, and React UI/accessibility tests.

---

### Task 1: Project scaffolding and toolchain verification

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.server.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`, `src/client/main.tsx`, `src/client/App.tsx`, `src/client/index.css`
- Test: `tests/smoke.test.ts`

**Interfaces:**
- Produces: npm scripts (`dev`, `build:client`, `build:server`, `build`, `start`, `test`, `typecheck`), strict TypeScript config, Vite dev server proxy (`/api` and `/socket.io` -> `http://localhost:3001`), Vitest setup.

- [ ] **Step 1: Initialize git repository and `package.json`**

Run `git init` and write `package.json` (`"type": "module"`, `"engines": { "node": ">=24.0.0" }`) with dependencies (`express`, `socket.io`, `socket.io-client`, `zod`, `react`, `react-dom`, `qrcode.react`, `lucide-react`) and devDependencies (`typescript`, `vite`, `@vitejs/plugin-react`, `vitest`, `supertest`, `@types/supertest`, `@types/express`, `@types/react`, `@types/react-dom`, `@testing-library/react`, `@testing-library/jest-dom`, `jsdom`, `tsx`, `tailwindcss`, `@tailwindcss/vite`, `concurrently`).

- [ ] **Step 2: Configure strict TypeScript, Vite, and Vitest**

Create:
- `tsconfig.json`: `"strict": true`, `"noUncheckedIndexedAccess": true`, `"moduleResolution": "Bundler"`, `"jsx": "react-jsx"`, `"noEmit": true`.
- `tsconfig.server.json`: extends `tsconfig.json` with `"noEmit": false`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"rootDir": "src"`, `"outDir": "dist/server"`, excluding `src/client`.
- `vite.config.ts`: outputs to `dist/client`, proxies `/api` and `/socket.io` (with `ws: true`) to `http://localhost:3001`.
- `vitest.config.ts`: `test.environment = 'node'` by default (supports `node:sqlite`), `setupFiles: ['tests/setup.ts']` (imports `@testing-library/jest-dom/vitest`). Every file under `tests/client/` starts with the docblock `// @vitest-environment jsdom`. Do **not** use `environmentMatchGlobs`: it is deprecated in Vitest 3 in favour of `projects`, and the per-file docblock works across versions.
- If Vitest fails to resolve `node:sqlite` (older Vite versions did not list it as a builtin), upgrade Vitest/Vite before adding workarounds. The smoke test in Step 3 exists to surface exactly this.
- `package.json` scripts exactly as in [architecture.md §10.2](architecture.md) (`dev` runs `tsx watch` plus `vite --host` via `concurrently`).
- `src/client/index.css`: `@import "tailwindcss";` (Tailwind v4 via `@tailwindcss/vite`) plus a `.tabular-nums` utility check.

- [ ] **Step 3: Write failing smoke test**

```ts
// tests/smoke.test.ts
import { describe, expect, it } from 'vitest';

describe('toolchain smoke', () => {
  it('supports node:sqlite DatabaseSync in Node 24+', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    expect(db).toBeDefined();
  });
});
```

- [ ] **Step 4: Install packages and run smoke test + typecheck**

Run: `npm install && npm test && npm run typecheck`
Expected: PASS on `tests/smoke.test.ts` and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json tsconfig.json tsconfig.server.json vite.config.ts vitest.config.ts index.html src/ tests/
git commit -m "chore: scaffold TypeScript, React, Vite, and Vitest workspace"
```

---

### Task 2: Domain constants, types, Zod validation, and room codes

**Files:**
- Create: `src/domain/constants.ts`, `src/domain/types.ts`, `src/domain/validation.ts`, `src/domain/room-code.ts`
- Test: `tests/domain/validation.test.ts`, `tests/domain/room-code.test.ts`

**Interfaces:**
- Produces:
  - Constants: `MAX_PLAYERS_PER_ROOM = 50`, `MAX_QUESTIONS_PER_QUIZ = 50`, `MIN_OPTIONS_PER_QUESTION = 2`, `MAX_OPTIONS_PER_QUESTION = 4`, `MIN_TIME_LIMIT_SEC = 5`, `MAX_TIME_LIMIT_SEC = 120`, `DEFAULT_TIME_LIMIT_SEC = 20`, `MAX_POINTS = 1000`, `MIN_CORRECT_POINTS = 500`, `LATE_GRACE_MS = 500`, `ROOM_CODE_LENGTH = 6`, `ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'`, `LOBBY_IDLE_TTL_MS = 3_600_000`, `FINISHED_TTL_MS = 7_200_000`
  - Additional constants: `CLEANUP_INTERVAL_MS`, `MAX_ACTIVE_ROOMS = 100`, display-name/title/prompt/option length limits, `RATE_WINDOW_MS`, `RATE_LIMIT_JOIN/ANSWER/HOST`, `LEADERBOARD_TOP_N`, `PODIUM_SIZE` (architecture §4.2)
  - Error codes (`EngineErrorCode`): `'VALIDATION_ERROR' | 'ROOM_NOT_FOUND' | 'ROOM_FULL' | 'ROOM_LIMIT_REACHED' | 'GAME_ALREADY_FINISHED' | 'DUPLICATE_NAME' | 'INVALID_SESSION' | 'PLAYER_KICKED' | 'PLAYER_NOT_FOUND' | 'UNAUTHORIZED_HOST' | 'INVALID_PHASE' | 'NO_PLAYERS' | 'STALE_QUESTION' | 'ALREADY_ANSWERED' | 'ANSWER_WINDOW_CLOSED' | 'RATE_LIMITED' | 'INTERNAL_ERROR'`, plus `ERROR_MESSAGES: Record<EngineErrorCode, string>` (architecture §8.4)
  - Types: `RoomPhase`, `QuestionInput`, `QuizInput`, `QuestionRecord`, `QuizRecord`, `QuizSummary`, `LeaderboardEntry`, `PublicRoomInfo`, `LobbyUpdatePayload`, `PlayerRoomStatusPayload`, `PlayerQuestionPayload`, `HostQuestionPayload`, `QuestionProgressPayload`, `HostRevealPayload`, `PlayerRoundResultPayload`, `HostFinishedPayload`, `PlayerFinishedPayload`, `PlayerHydrationSnapshot`, `HostHydrationSnapshot`, `Result<T>`, `Ack<T>`, `ClientToServerEvents`, `ServerToClientEvents`
  - Schemas: `quizInputSchema`, `displayNameSchema`, `roomCodeSchema`, `playerJoinPayloadSchema`, `answerSubmitSchema`, `hostActionSchema`, `hostKickSchema`
  - Function: `normalizeName(displayName: string): string` (NFKC + lowercase duplicate key)
  - Function: `generateRoomCode(existingCodes?: ReadonlySet<string>): string`

- [ ] **Step 1: Write failing tests for domain validation and room codes**

```ts
// tests/domain/validation.test.ts
import { describe, expect, it } from 'vitest';
import { displayNameSchema, quizInputSchema, roomCodeSchema, answerSubmitSchema } from '../../src/domain/validation.js';

describe('domain validation', () => {
  it('trims display names, collapses internal control chars check, and enforces 1..24 chars', () => {
    expect(displayNameSchema.parse('  Alex Rivera  ')).toBe('Alex Rivera');
    expect(() => displayNameSchema.parse('   ')).toThrow();
    expect(() => displayNameSchema.parse('A'.repeat(25))).toThrow();
    expect(() => displayNameSchema.parse('Bad\nName')).toThrow();
  });

  it('normalizes room codes to uppercase 6-char format', () => {
    expect(roomCodeSchema.parse(' k7m9pq ')).toBe('K7M9PQ');
    expect(() => roomCodeSchema.parse('ABC')).toThrow();
  });

  it('enforces quiz bounds: 1..50 questions, 2..4 options, valid correctIndex, 5..120s timer', () => {
    expect(() =>
      quizInputSchema.parse({
        title: 'Trivia',
        questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 2, timeLimitSec: 20 }],
      }),
    ).toThrow();
    expect(() =>
      quizInputSchema.parse({
        title: 'Trivia',
        questions: [{ prompt: 'Q1', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 4 }],
      }),
    ).toThrow();
    expect(() =>
      quizInputSchema.parse({
        title: 'Trivia',
        questions: [{ prompt: 'Q1', options: ['Only One'], correctIndex: 0, timeLimitSec: 20 }],
      }),
    ).toThrow();
  });

  it('validates answer optionIndex within 0..3 and non-negative questionIndex', () => {
    expect(answerSubmitSchema.parse({ roomCode: 'k7m9pq', sessionToken: 'tok', questionIndex: 0, optionIndex: 3 })).toEqual({
      roomCode: 'K7M9PQ',
      sessionToken: 'tok',
      questionIndex: 0,
      optionIndex: 3,
    });
    expect(() => answerSubmitSchema.parse({ roomCode: 'K7M9PQ', sessionToken: 'tok', questionIndex: -1, optionIndex: 0 })).toThrow();
    expect(() => answerSubmitSchema.parse({ roomCode: 'K7M9PQ', sessionToken: 'tok', questionIndex: 0, optionIndex: 4 })).toThrow();
  });

  it('collapses internal whitespace, rejects invisible characters, and counts code points', () => {
    expect(displayNameSchema.parse('Alex    Rivera')).toBe('Alex Rivera');
    expect(() => displayNameSchema.parse('Al​ex')).toThrow();
    expect(() => displayNameSchema.parse('Tab\tName')).toThrow();
    expect(displayNameSchema.parse('😀'.repeat(24))).toHaveLength(48); // 24 code points, 48 UTF-16 units: allowed
    expect(() => displayNameSchema.parse('😀'.repeat(25))).toThrow();
  });

  it('normalizeName makes case and full-width variants collide', () => {
    expect(normalizeName('ＡＬＥＸ')).toBe(normalizeName('alex'));
    expect(normalizeName('Alex')).toBe('alex');
  });

  it('rejects duplicate options within a question (case-insensitive)', () => {
    expect(() =>
      quizInputSchema.parse({ title: 'T', questions: [{ prompt: 'Q', options: ['Yes', ' yes '], correctIndex: 0, timeLimitSec: 20 }] }),
    ).toThrow();
  });

  it('player join needs a displayName or a sessionToken', () => {
    expect(() => playerJoinPayloadSchema.parse({ roomCode: 'K7M9PQ' })).toThrow();
    expect(playerJoinPayloadSchema.parse({ roomCode: 'k7m9pq', sessionToken: 'tok' }).roomCode).toBe('K7M9PQ');
  });
});
```
(Add `normalizeName` and `playerJoinPayloadSchema` to the import line.)

```ts
// tests/domain/room-code.test.ts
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
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/domain/validation.test.ts tests/domain/room-code.test.ts`
Expected: FAIL with module-not-found errors.

- [ ] **Step 3: Implement `constants.ts`, `types.ts`, `validation.ts`, and `room-code.ts`**

Keep zero imports from Express, Socket.IO, `node:sqlite`, or React. In `validation.ts`, implement `displayNameSchema` exactly per [architecture.md §4.8](architecture.md): reject control characters first, then invisible characters, then NFC, trim and collapse whitespace, then check the code-point length. Transform `roomCodeSchema` with `.trim().toUpperCase()` and the alphabet regex. Refine `quizInputSchema` so every question's `correctIndex < options.length` and its options are unique (architecture §5.3). `room-code.ts` loops `generateRoomCode` with `randomInt(0, 31)` per character and throws after 20 collisions.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/domain/validation.test.ts tests/domain/room-code.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/constants.ts src/domain/types.ts src/domain/validation.ts src/domain/room-code.ts tests/domain/
git commit -m "feat: add domain constants, types, Zod validation, and room codes"
```

---

### Task 3: Scoring formula and 4-level leaderboard tie-breaker

**Files:**
- Create: `src/domain/scoring.ts`
- Test: `tests/domain/scoring.test.ts`

**Interfaces:**
- Consumes: `MAX_POINTS`, `MIN_CORRECT_POINTS` (`src/domain/constants.ts`), `LeaderboardEntry` (`src/domain/types.ts`)
- Produces:
  - `calculateQuestionScore(params: { isCorrect: boolean; elapsedMs: number; timeLimitMs: number }): number`
  - `sortLeaderboard<T extends RankableEntry>(entries: readonly T[]): Array<T & { rank: number }>` where `RankableEntry = { playerId; displayName; score; correctCount; totalCorrectResponseMs }`. Being generic lets the engine pass full `LeaderboardEntry` objects (with `connected` and `lastRoundPoints`) and lets tests pass minimal objects.

- [ ] **Step 1: Write failing tests for scoring boundaries and 4-level tie-breaking**

```ts
// tests/domain/scoring.test.ts
import { describe, expect, it } from 'vitest';
import { calculateQuestionScore, sortLeaderboard } from '../../src/domain/scoring.js';

describe('calculateQuestionScore', () => {
  it('returns 0 for incorrect answers regardless of speed', () => {
    expect(calculateQuestionScore({ isCorrect: false, elapsedMs: 10, timeLimitMs: 20_000 })).toBe(0);
  });

  it('awards 1000 at <=0ms, 950 at 2s/20s, 750 at midpoint, and 500 at or past timeLimitMs', () => {
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: -50, timeLimitMs: 20_000 })).toBe(1000);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 2_000, timeLimitMs: 20_000 })).toBe(950);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 10_000, timeLimitMs: 20_000 })).toBe(750);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 20_000, timeLimitMs: 20_000 })).toBe(500);
    expect(calculateQuestionScore({ isCorrect: true, elapsedMs: 20_400, timeLimitMs: 20_000 })).toBe(500);
  });
});

describe('sortLeaderboard', () => {
  it('breaks ties by totalCorrectResponseMs asc, then correctCount desc, then displayName asc', () => {
    const sorted = sortLeaderboard([
      { playerId: 'p1', displayName: 'zara', score: 1500, correctCount: 2, totalCorrectResponseMs: 3100, lastRoundPoints: 700, rank: 0 },
      { playerId: 'p2', displayName: 'Liam', score: 1500, correctCount: 2, totalCorrectResponseMs: 3100, lastRoundPoints: 800, rank: 0 },
      { playerId: 'p3', displayName: 'Maya', score: 1800, correctCount: 2, totalCorrectResponseMs: 4000, lastRoundPoints: 900, rank: 0 },
      { playerId: 'p4', displayName: 'Noah', score: 1500, correctCount: 1, totalCorrectResponseMs: 3100, lastRoundPoints: 750, rank: 0 },
      { playerId: 'p5', displayName: 'Ada', score: 1500, correctCount: 2, totalCorrectResponseMs: 2200, lastRoundPoints: 750, rank: 0 },
    ]);
    expect(sorted.map((e) => [e.playerId, e.rank])).toEqual([
      ['p3', 1],
      ['p5', 2],
      ['p2', 3],
      ['p1', 4],
      ['p4', 5],
    ]);
  });

  it('falls back to playerId when names compare equal, and never mutates its input', () => {
    const input = [
      { playerId: 'b', displayName: 'Zoë', score: 0, correctCount: 0, totalCorrectResponseMs: 0 },
      { playerId: 'a', displayName: 'Zoe', score: 0, correctCount: 0, totalCorrectResponseMs: 0 },
    ];
    const sorted = sortLeaderboard(input);
    expect(sorted.map((e) => e.playerId)).toEqual(['a', 'b']);
    expect(input[0]!.playerId).toBe('b');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/domain/scoring.test.ts`
Expected: FAIL with module-not-found error.

- [ ] **Step 3: Implement `calculateQuestionScore` and `sortLeaderboard` in `src/domain/scoring.ts`**

Clamp `elapsedMs` to `[0, timeLimitMs]`, apply `Math.round(500 + 500 * (1 - clamped / timeLimitMs))`, and return a shallow-copied sorted array with 1-based `rank` assigned sequentially. The comparator is score desc, then `totalCorrectResponseMs` asc, then `correctCount` desc, then `a.displayName.localeCompare(b.displayName, 'en', { sensitivity: 'base' })`, then `playerId` asc.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/domain/scoring.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/domain/scoring.ts tests/domain/scoring.test.ts
git commit -m "feat: add speed-accuracy scoring and 4-level leaderboard tie-breaker"
```

---

### Task 4: SQLite quiz repository, QuizService, and starter quiz seeding

**Files:**
- Create: `src/application/ports.ts`, `src/application/quiz-service.ts`, `src/infrastructure/sqlite-quiz-repo.ts`
- Test: `tests/infrastructure/sqlite-quiz-repo.test.ts`, `tests/application/quiz-service.test.ts`

**Interfaces:**
- Consumes: `QuizInput`, `QuizRecord`, `QuizSummary`, `quizInputSchema`
- Produces:
  - `Clock`, `QuizRepository`, `RoomBroadcaster` interfaces in `src/application/ports.ts`
  - `SqliteQuizRepository` (`new SqliteQuizRepository(dbPath: string)`, `listSummaries()`, `findById(id)`, `create(input)`, `update(id, input)`, `delete(id)`, `count()`, `getMeta(key)`, `setMeta(key, value)`, `close()`)
  - `QuizService` (`listQuizzes()`, `getQuiz(id)`, `createQuiz(rawInput)`, `updateQuiz(id, rawInput)`, `duplicateQuiz(id)`, `deleteQuiz(id)`, `ensureStarterQuiz()`)

- [ ] **Step 1: Write failing tests for SQLite persistence and `QuizService` duplication + starter seed**

```ts
// tests/infrastructure/sqlite-quiz-repo.test.ts
import { describe, expect, it, afterEach } from 'vitest';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';

describe('SqliteQuizRepository', () => {
  const repos: SqliteQuizRepository[] = [];
  afterEach(() => {
    while (repos.length) repos.pop()?.close();
  });

  it('creates, reads, updates, lists, counts, and cascade-deletes quizzes', () => {
    const repo = new SqliteQuizRepository(':memory:');
    repos.push(repo);
    expect(repo.count()).toBe(0);

    const created = repo.create({
      title: 'JS Basics',
      questions: [{ prompt: 'typeof null?', options: ['object', 'null'], correctIndex: 0, timeLimitSec: 20 }],
    });
    expect(repo.count()).toBe(1);
    expect(repo.listSummaries()[0]).toMatchObject({ id: created.id, title: 'JS Basics', questionCount: 1, totalTimeSec: 20 });
    expect(repo.findById(created.id)?.questions[0]?.prompt).toBe('typeof null?');

    const updated = repo.update(created.id, {
      title: 'JS Core',
      questions: [
        { prompt: 'Q1', options: ['A', 'B'], correctIndex: 1, timeLimitSec: 15 },
        { prompt: 'Q2', options: ['C', 'D'], correctIndex: 0, timeLimitSec: 30 },
      ],
    });
    expect(updated?.questions).toHaveLength(2);
    expect(repo.delete(created.id)).toBe(true);
    expect(repo.findById(created.id)).toBeNull();
    expect(repo.count()).toBe(0);
  });
});
```

```ts
// tests/application/quiz-service.test.ts
import { describe, expect, it } from 'vitest';
import { SqliteQuizRepository } from '../../src/infrastructure/sqlite-quiz-repo.js';
import { QuizService } from '../../src/application/quiz-service.js';

describe('QuizService', () => {
  it('seeds a starter quiz only when empty and duplicates existing quizzes', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);

    svc.ensureStarterQuiz();
    expect(svc.listQuizzes()).toHaveLength(1);
    svc.ensureStarterQuiz();
    expect(svc.listQuizzes()).toHaveLength(1);

    const starter = svc.listQuizzes()[0]!;
    const dup = svc.duplicateQuiz(starter.id);
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.value.title).toContain('(Copy)');
    repo.close();
  });

  it('never re-seeds after every quiz is deleted', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    svc.ensureStarterQuiz();
    for (const q of svc.listQuizzes()) svc.deleteQuiz(q.id);
    svc.ensureStarterQuiz(); // simulates a restart against the same DB
    expect(svc.listQuizzes()).toHaveLength(0);
    repo.close();
  });

  it('keeps duplicated titles within 100 characters', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    const created = svc.createQuiz({ title: 'T'.repeat(100), questions: [{ prompt: 'Q', options: ['A', 'B'], correctIndex: 0, timeLimitSec: 20 }] });
    if (!created.ok) throw new Error('setup');
    const dup = svc.duplicateQuiz(created.value.id);
    expect(dup.ok && dup.value.title.length).toBe(100);
    expect(dup.ok && dup.value.title.endsWith(' (Copy)')).toBe(true);
    repo.close();
  });

  it('rejects invalid input with VALIDATION_ERROR details and persists nothing', () => {
    const repo = new SqliteQuizRepository(':memory:');
    const svc = new QuizService(repo);
    const res = svc.createQuiz({ title: '', questions: [] });
    expect(res.ok).toBe(false);
    expect(repo.count()).toBe(0);
    repo.close();
  });
});
```
Also add to the repository test: `update()` on an unknown id returns `null`, `update()` preserves `createdAt` and bumps `updatedAt`, and a file-backed DB (in a temp dir) reports `journal_mode` `wal`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/infrastructure/sqlite-quiz-repo.test.ts tests/application/quiz-service.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `ports.ts`, `sqlite-quiz-repo.ts`, and `quiz-service.ts`**

In `sqlite-quiz-repo.ts`, create parent directory when `dbPath !== ':memory:'`, enable `PRAGMA foreign_keys = ON`, enable `PRAGMA journal_mode = WAL` for file-backed DBs, set `busy_timeout`, create the `app_meta` table and `user_version = 1`, and execute `create` / `update` inside `BEGIN IMMEDIATE ... COMMIT` transactions with rollback on exception. Follow the exact queries and update semantics (delete and re-insert questions) in [architecture.md §5.2](architecture.md). In `QuizService`, validate all inputs via `quizInputSchema` (returning `VALIDATION_ERROR` with `details` from `error.issues`). Insert the 5-question `"General Trivia Starter"` quiz (content in architecture §5.2) inside `ensureStarterQuiz()`, gated by `app_meta.starter_seeded`. Truncate duplicate titles to 93 characters before appending `" (Copy)"`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/infrastructure/sqlite-quiz-repo.test.ts tests/application/quiz-service.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/application/ports.ts src/application/quiz-service.ts src/infrastructure/sqlite-quiz-repo.ts tests/infrastructure/sqlite-quiz-repo.test.ts tests/application/quiz-service.test.ts
git commit -m "feat: add SQLite quiz repository, QuizService, and starter seed"
```

---

### Task 5: RoomEngine lobby, capacity 50, mid-game join, host auth, and cleanup

**Files:**
- Create: `src/application/room-engine.ts`
- Test: `tests/application/helpers.ts`, `tests/application/room-engine-lobby.test.ts`

**Interfaces:**
- Consumes: `QuizRecord`, `RoomBroadcaster`, `Clock`, `MAX_PLAYERS_PER_ROOM`, `LOBBY_IDLE_TTL_MS`, `FINISHED_TTL_MS`, `generateRoomCode`, `displayNameSchema`
- Produces:
  - `RoomEngine` methods: `createRoom(quiz)`, `getPublicRoomInfo(roomCode)`, `joinHost({ roomCode, hostToken, socketId })`, `joinPlayer({ roomCode, displayName, sessionToken?, socketId })`, `kickPlayer({ roomCode, hostToken, playerId })`, `closeRoom({ roomCode, hostToken })`, `handleDisconnect(socketId)`, `cleanupExpiredRooms()`, `disposeAll()`

- [ ] **Step 1: Write test helpers and failing lobby/identity tests**

Create `tests/application/helpers.ts` exporting `createFakeClock()`, `createFakeBroadcaster()`, and `makeSampleQuiz(overrides?)`. Write `tests/application/room-engine-lobby.test.ts` asserting:
- 50 players can join; 51st receives `ROOM_FULL`.
- `"  alex "` collides with `"Alex"` (`DUPLICATE_NAME`).
- Reconnecting via `sessionToken` at 50/50 succeeds without creating a duplicate player.
- `kickPlayer` with wrong `hostToken` fails with `UNAUTHORIZED_HOST`; with valid `hostToken` removes player, frees a capacity slot, emits `toPlayerKicked`, and blocks rejoin with `PLAYER_KICKED`.
- Joining a `FINISHED` room fails with `GAME_ALREADY_FINISHED`.
- `cleanupExpiredRooms()` expires idle `LOBBY` rooms after 60m and `FINISHED` rooms after 120m.
- With the room full, a fresh join using a taken name returns `ROOM_FULL` (not `DUPLICATE_NAME`).
- Rejoin with an unknown `sessionToken` returns `INVALID_SESSION` and does not create a player, even when `displayName` is also sent.
- **Stale socket:** player joins on `s1`, rejoins on `s2`. The broadcaster records `toSessionReplaced(code, 's1', 'player')`. Then `handleDisconnect('s1')` leaves the player `connected: true` and `socketId === 's2'`.
- Same takeover for the host: `joinHost` on `h2` after `h1` calls `toSessionReplaced(code, 'h1', 'host')`, and a later `handleDisconnect('h1')` keeps `hostConnected: true`.
- `kickPlayer` with an unknown id returns `PLAYER_NOT_FOUND`; kicking twice returns `{ kicked: true }` both times; kicking in `FINISHED` returns `INVALID_PHASE`.
- After a kick, the same person can fresh-join with the same display name (a kick is not a ban), and the kicked token still returns `PLAYER_KICKED`.
- `createRoom` returns `ROOM_LIMIT_REACHED` once `MAX_ACTIVE_ROOMS` rooms exist.
- `cleanupExpiredRooms()` calls `toRoomClosed(code, { reason: 'This room expired.' })` and removes all `socketIndex` entries for the room.
- Host and player lobby broadcasts are split: `toHostLobby` carries the roster, `toPlayersStatus` carries counts and `hostConnected` only.

`createFakeClock()` keeps `mono` and `epoch` counters plus a list of pending timers. `advance(ms)` moves both counters forward and runs due timers in deadline order (including timers scheduled by those callbacks). `createFakeBroadcaster()` records every call as `{ method, args }` in an array for assertions.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/application/room-engine-lobby.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `RoomEngine` room lifecycle, token verification, and TTL sweep**

Deep-clone `quiz` on `createRoom(quiz)` (`structuredClone` + deep freeze). Generate `hostToken` and `sessionToken` via `randomBytes(24).toString('hex')` and validate `hostToken` via `safeEqualToken`. Maintain `socketIndex` for O(1) disconnect handling and `playerIdByToken` for O(1) rejoin. Follow `createRoom`, `joinHost`, `joinPlayer`, `kickPlayer`, `closeRoom`, `destroyRoom`, `handleDisconnect` and `cleanupExpiredRooms` step by step from [architecture.md §4.6](architecture.md).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/application/room-engine-lobby.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/application/room-engine.ts tests/application/helpers.ts tests/application/room-engine-lobby.test.ts
git commit -m "feat: add RoomEngine lobby, 50-player cap, host auth, kick, and TTL cleanup"
```

---

### Task 6: RoomEngine active gameplay, monotonic timing, grace window, and reconnect hydration

**Files:**
- Modify: `src/application/room-engine.ts`
- Test: `tests/application/room-engine-gameplay.test.ts`

**Interfaces:**
- Consumes: `calculateQuestionScore`, `sortLeaderboard`, `LATE_GRACE_MS`
- Produces:
  - `startGame({ roomCode, hostToken })`
  - `submitAnswer({ roomCode, sessionToken, questionIndex, optionIndex })`
  - `endQuestion({ roomCode, hostToken })`
  - `nextQuestion({ roomCode, hostToken })`

- [ ] **Step 1: Write failing tests for active round gameplay, grace window, auto-close, and mid-game reconnect/join**

Assert in `tests/application/room-engine-gameplay.test.ts`:
- `startGame` fails with `NO_PLAYERS` when 0 non-kicked players exist.
- Speed scoring ranks fast correct answer (`2_000 ms` on `10s` = `900` pts) above grace-window correct answer (`10_200 ms` = `500` pts), while wrong answer (`500 ms`) gets `0` pts.
- Submission at `timeLimitMs + 600 ms` returns `ANSWER_WINDOW_CLOSED`.
- Duplicate submission returns `ALREADY_ANSWERED`; stale `questionIndex` returns `STALE_QUESTION`.
- When 2 of 3 players are connected and 1 is disconnected, submitting the 2nd connected player's answer auto-closes the round immediately; when 0 players are connected, the round waits for timer or host manual close.
- Kicking an unanswered connected player mid-round removes them from vote counts and auto-closes `QUESTION_ACTIVE` if all remaining connected players have answered.
- Reconnecting mid-question restores `hasAnsweredCurrent: true` and `selectedOptionIndex` when already answered and keeps `remainingMs` accurate; joining mid-game (`QUESTION_ACTIVE` or `QUESTION_REVEAL`) works when `< 50` players and marks `missedDueToLateJoin: true` during reveal.
- `joinHost` returns full `HostHydrationSnapshot` (including `quizId`, `players`, and active/reveal/finished state); `nextQuestion` after the final question moves phase to `FINISHED`, emits `toHostFinished` (including `quizId`) and `toPlayerFinished`, and rejects further `nextQuestion` calls with `INVALID_PHASE`.
- **Commit at close:** player A answers correctly at 1 s. Before the close, `joinPlayer` (rejoin) hydration shows `totalScore: 0`, `currentRank: null`, `hasAnsweredCurrent: true`, `selectedOptionIndex` set, and the record's `score` is still `0`. After `endQuestion`, `score` equals the awarded points and `player:round_result.totalScore` matches.
- **Disconnect auto-close:** 3 connected players, 2 answered; `handleDisconnect` for the 3rd closes the round (`toHostReveal` recorded, `roundTimer === null`). Separately: 2 players, 0 answered, both disconnect, so the phase stays `QUESTION_ACTIVE` until `clock.advance(timeLimitMs + 500)`.
- **Timer callback delay:** advance `mono` past `timeLimitMs + 500` **without** running timers (simulating a blocked event loop), then `submitAnswer` returns `ANSWER_WINDOW_CLOSED` even though the phase is still `QUESTION_ACTIVE`.
- **Check order:** in `LOBBY`, `submitAnswer` returns `INVALID_PHASE`. In `QUESTION_REVEAL` for the same index, it returns `ANSWER_WINDOW_CLOSED`; for an older index, `STALE_QUESTION`. With a kicked player's token, `PLAYER_KICKED`; with an unknown token, `INVALID_SESSION`. `optionIndex: 3` on a 2-option question returns `VALIDATION_ERROR`.
- **No double close:** `endQuestion` followed by `clock.advance(timeLimitMs + 500)` records exactly one `toHostReveal`. A second `endQuestion` returns `INVALID_PHASE`.
- **Reveal payloads:** `toHostReveal` includes `prompt`, `options`, and `sum(optionCounts) + unansweredCount === registeredPlayerCount`. Kicked players' answers are excluded. A player who joined during the reveal is not counted for that question, and their `lastRoundResult.missedDueToLateJoin` is `true`.
- **Kick during reveal** re-emits `toHostReveal` with the same `optionCounts` and a `leaderboardTop10` that no longer contains the kicked player.
- **Late joiner timing:** joining 5 s into a 10 s question and answering immediately correct gives `750` pts, because elapsed is measured from question open.
- **Phase table:** every `INVALID_PHASE` cell in architecture §4.1 is exercised by one parameterized test.
- `assertInvariants(room)` passes after every step of every test above.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/application/room-engine-gameplay.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement active round transitions, timer cancellation, reveal generation, and hydration snapshots**

Ensure `question:show` and `question:host_show` omit `correctIndex`, `roundTimer` is cleared on any transition out of `QUESTION_ACTIVE`, and `disposeAll()` clears all timers across all rooms. Implement `openQuestion`, `submitAnswer` (with the exact check order), `maybeAutoClose`, `closeActiveQuestion` (with the score commit), `endQuestion`, `nextQuestion`, and the hydration and result builders verbatim from [architecture.md §4.6 and §7.4](architecture.md). Hook `maybeAutoClose` into `handleDisconnect` and `kickPlayer`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/application/room-engine-gameplay.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/application/room-engine.ts tests/application/room-engine-gameplay.test.ts
git commit -m "feat: add active gameplay loop, monotonic scoring, grace window, and hydration"
```

---

### Task 7: Express REST API, Socket.IO gateway with rate limiting, and server root

**Files:**
- Create: `src/infrastructure/http-app.ts`, `src/infrastructure/socket-gateway.ts`, `src/infrastructure/server.ts`, `src/infrastructure/main.ts`
- Test: `tests/infrastructure/http-app.test.ts`, `tests/infrastructure/socket-gateway.test.ts`

**Interfaces:**
- Consumes: `QuizService`, `RoomEngine`, Zod schemas (`playerJoinPayloadSchema`, `answerSubmitSchema`, `hostActionSchema`, `hostKickSchema`)
- Produces:
  - `createHttpApp({ quizService, roomEngine, hostPasscode?, staticDir?, corsOrigin? })`
  - `attachSocketGateway(io, engine)`
  - `createQuizServer({ dbPath?, hostPasscode?, staticDir?, corsOrigin? })` -> `{ app, io, httpServer, quizService, roomEngine, shutdown() }`
  - `main.ts` binding `process.env.PORT ?? 3001`

- [ ] **Step 1: Write failing tests for REST API, `HOST_PASSCODE` constant-time check, and Socket.IO rate limiting**

In `tests/infrastructure/http-app.test.ts`, test `/api/health`, `/api/host/status` (`passcodeRequired` and `authorized` with valid/missing/wrong header), quiz CRUD, `POST /api/quizzes/:id/duplicate`, `POST /api/rooms`, public `GET /api/rooms/:code`, and `401` enforcement when `hostPasscode` is set. Also test:
- `publicBaseUrl` echoes `publicUrl` (trailing slash stripped) or is `null`.
- A passcode of a different length than the configured one returns `401`, not a `500` (proves `safeEqualSecret` handles unequal lengths).
- The 11th wrong passcode within 60 s from one IP returns `429 RATE_LIMITED`; a correct passcode from another IP still succeeds.
- Malformed JSON returns `400 VALIDATION_ERROR`; a 300 KB body returns `413 PAYLOAD_TOO_LARGE`; an unknown `/api/nope` returns JSON `404 NOT_FOUND` even when `staticDir` is set.
- `GET /api/rooms/not-a-code` returns `200 { exists: false, maxPlayers: 50 }`.
- `POST /api/rooms` for a deleted quiz returns `404 QUIZ_NOT_FOUND`; with `MAX_ACTIVE_ROOMS` rooms open, it returns `503 ROOM_LIMIT_REACHED`.
- With `staticDir` pointing at a temp dir containing `index.html`, `GET /host/live/ABCDEF` serves it (Express 5 `'/{*splat}'` fallback).

In `tests/infrastructure/socket-gateway.test.ts`, test malformed payload rejection (`VALIDATION_ERROR`), per-socket rate limiting (`> 10` `player:answer` calls or `> 5` `player:join` calls inside 5s returning `RATE_LIMITED`), and clean `toRoomClosed` fan-out on `host:close_room`. Also test:
- An event sent without an ack callback is ignored without crashing the server.
- A `host:*` burst over 30 per 5 s returns `RATE_LIMITED`.
- An engine method that throws produces an `INTERNAL_ERROR` ack, and the server keeps serving other sockets.
- After a rejoin from socket B, socket A receives `session:replaced` and **no longer** receives `room:status`. After a kick, the kicked socket receives `player:kicked` and then no further room events.
- A socket that joins room X and then room Y only receives Y's events.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run tests/infrastructure/http-app.test.ts tests/infrastructure/socket-gateway.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `http-app.ts`, `socket-gateway.ts`, `server.ts`, and `main.ts`**

Validate every HTTP body and Socket.IO payload with Zod, join sockets into `room:${code}:host` or `room:${code}:players`, enforce sliding-window rate limits per socket ID (`5` joins / 5s, `10` answers / 5s, `30` host / 5s), run `ensureStarterQuiz()` on boot, schedule periodic `cleanupExpiredRooms()` every 5 minutes (`unref()` timer, which also prunes the passcode limiter map), and wire `SIGINT`/`SIGTERM` graceful shutdown in `main.ts`. Follow the middleware order and Express 5 notes in [architecture.md §6](architecture.md), the handler pipeline and Socket.IO options in §7.6, the adapter mapping table in §4.3, and the env schema in §10.1 (`PORT`, `DB_PATH`, `HOST_PASSCODE`, `CORS_ORIGIN`, `PUBLIC_URL`, `TRUST_PROXY`, `STATIC_DIR`). `createQuizServer` gains `publicUrl?`, `trustProxy?` and `maxActiveRooms?` options so tests can shrink the room limit.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run tests/infrastructure/http-app.test.ts tests/infrastructure/socket-gateway.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/infrastructure/http-app.ts src/infrastructure/socket-gateway.ts src/infrastructure/server.ts src/infrastructure/main.ts tests/infrastructure/
git commit -m "feat: add Express API, Socket.IO gateway with rate limiting, and server root"
```

---

### Task 8: 50-player concurrent Socket.IO integration and anti-leak verification

**Files:**
- Create: `tests/integration/fifty-player-quiz.test.ts`

**Interfaces:**
- Consumes: `createQuizServer`, `socket.io-client`

- [ ] **Step 1: Write 50-player end-to-end Socket.IO integration test**

Boot `createQuizServer({ dbPath: ':memory:' })` on port `0`, create a 2-question quiz, open a room, connect 1 host socket and 50 real `socket.io-client` sockets, and verify:
- 51st player socket ack receives `ROOM_FULL`.
- Player socket attempting `host:start` with forged `hostToken` receives `UNAUTHORIZED_HOST`.
- Every `question:show` JSON payload received across all 50 sockets does not contain `"correctIndex"`.
- Staggered submissions across 50 players produce strict descending scores for faster correct responders and `0` for incorrect responders.
- Disconnecting and reconnecting Player 12 mid-round restores their score and blocks a duplicate vote (`ALREADY_ANSWERED`).
- Host kicks an unanswered connected player mid-round on Question 2 after remaining connected players answered, verifying auto-close to `QUESTION_REVEAL`, `player:kicked` delivery, and blocked rejoin (`PLAYER_KICKED`).
- Finishing Question 2 emits `game:finished` (including `quizId`) with exact sorted standings and Top 3 podium.
- No frame received by any player socket during `QUESTION_ACTIVE` (`question:show`, `room:status`, acks) contains `correctIndex`, `isCorrect` or `pointsAwarded`. Collect them with `socket.onAny` and a phase flag.
- Player 12's rejoin hydration during Question 1 (after answering) shows the same `totalScore` as before answering.
- Player sockets never receive `room:lobby_update`. No player-channel frame contains another player's `playerId`.
- Use `Promise.all` over the 50 `player:join` emits so the joins genuinely race. Assert exactly 50 distinct `playerId`s and that `registeredPlayerCount` never exceeds 50.
- Close every client socket and call `shutdown()` in `afterAll`, so Vitest exits without open-handle warnings.

- [ ] **Step 2: Run integration test to confirm it passes**

Run: `npx vitest run tests/integration/fifty-player-quiz.test.ts`
Expected: PASS within `< 10s`.

- [ ] **Step 3: Commit**

```bash
git add tests/integration/fifty-player-quiz.test.ts
git commit -m "test: verify 50 concurrent Socket.IO players, auth, kick, and anti-leak rules"
```

---

### Task 9: Frontend core, PasscodeGate, HostDashboard, and QuizEditor

**Files:**
- Create: `src/client/lib/router.ts`, `src/client/lib/api.ts`, `src/client/lib/socket.ts`, `src/client/lib/session.ts`, `src/client/components/PasscodeGate.tsx`, `src/client/pages/HostDashboard.tsx`, `src/client/pages/QuizEditor.tsx`
- Modify: `src/client/App.tsx`, `src/client/index.css`
- Test: `tests/client/quiz-editor.test.tsx`

**Interfaces:**
- Consumes: `/api/host/status`, `/api/quizzes`, `/api/quizzes/:id`, `/api/quizzes/:id/duplicate`, `/api/rooms`
- Produces: History API router (`/`, `/host/quizzes/new`, `/host/quizzes/:id`, `/host/live/:code`, `/join`, `/join/:code`, `/play/:code`), pre-flight `PasscodeGate`, `HostDashboard` (with Duplicate and inline Delete confirmation), and `QuizEditor` (stable `clientKey` per question, edit-mode fetch + 404 fallback, add/remove/reorder questions, add/remove options with safe `correctIndex` adjustment).

- [ ] **Step 1: Write failing React tests for `QuizEditor` validation, option removal, and save payload**

Assert in `tests/client/quiz-editor.test.tsx`:
- Editing title, prompt, options, marking Option B correct, and saving invokes `onSave` with validated `QuizInput`.
- Removing Option A when Option C (`correctIndex: 2`) is selected shifts `correctIndex` down to `1`.
- Clicking Move Up / Move Down reorders questions correctly.
- Removing the option that **is** correct resets `correctIndex` to `0`; **Remove option** is disabled at 2 options and **Add option** is hidden at 4.
- A Zod error on `['questions', 1, 'options', 0]` sets `aria-invalid` on exactly that input, and focus moves to it on save.
- Typing into a question and then moving it up keeps the typed value in the moved question (proves stable `clientKey`s).
- The saved payload contains no `clientKey`.
- A `401` from `onSave` shows the passcode overlay while the form keeps its values.
Add `tests/client/format.test.ts` for `formatDuration` (`45s`, `3m 20s`, `3m`) and `tests/client/errors.test.ts` asserting every `EngineErrorCode` has a client message.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/client/quiz-editor.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement client helpers, `PasscodeGate`, `HostDashboard`, `QuizEditor`, and `App.tsx`**

Implement History API `usePathname` + `navigate` in `src/client/lib/router.ts`, `sessionStorage` helpers in `src/client/lib/session.ts`, `x-host-passcode` fetch wrapper in `src/client/lib/api.ts`, typed Socket.IO client factory in `src/client/lib/socket.ts`, and `HostDashboard` + `QuizEditor` UIs.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/client/quiz-editor.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/client/ tests/client/quiz-editor.test.tsx
git commit -m "feat: add HostDashboard, QuizEditor, PasscodeGate, and client helpers"
```

---

### Task 10: Host Live Stage, Player Join, Player Arena, and full verification

**Files:**
- Create: `src/client/components/CountdownTimer.tsx`, `src/client/components/OptionGrid.tsx`, `src/client/components/LeaderboardTable.tsx`, `src/client/components/QrShareCard.tsx`, `src/client/pages/HostLiveStage.tsx`, `src/client/pages/PlayerJoin.tsx`, `src/client/pages/PlayerArena.tsx`
- Test: `tests/client/player-arena.test.tsx`

**Interfaces:**
- Consumes: `src/client/lib/socket.ts`, `src/client/lib/session.ts`, `src/client/lib/api.ts`
- Produces:
  - `CountdownTimer` using client monotonic `performance.now() + remainingMs` (skew-immune) and `tabular-nums`
  - `HostLiveStage` (missing `hostToken` recovery card, projector lobby with QR + copy link + `N / 50`, toggleable mid-game roster drawer with kick, active question with `answered / connected` counter and early end, reveal bar chart + Top 10, final podium + full standings + Host Again + End room)
  - `PlayerJoin` (`/join` and `/join/:code` validation, session persistence, and redirect to `/play/:code`)
  - `PlayerArena` (redirects to `/join/:code` if `sessionToken` missing, auto-rejoins on Socket.IO `connect` event, lobby wait, `OptionGrid` with color + `A/B/C/D` + geometric shape + `1`..`4` keyboard shortcuts, disconnected lock banner, locked indicator, round result banner including `missedDueToLateJoin`, `room:closed`/`player:kicked` exit views, and final placement card)

- [ ] **Step 1: Write failing React tests for `OptionGrid` and `PlayerArena` accessibility & lock behavior**

Assert in `tests/client/player-arena.test.tsx`:
- Every option button renders letter (`A`..`D`), distinct geometric icon (`aria-hidden`), and meets accessible name queries.
- Pressing number keys `1` to `4` selects the corresponding option when unlocked, and is ignored when an `<input>` is focused or buttons are disabled.
- After locking, buttons become disabled and `"Answer locked in"` is rendered.
- Pressing `3` on a 2-option question, or `1` with `ctrlKey`, does nothing.
- `CountdownTimer` (with `vi.useFakeTimers()` and a mocked `performance.now`) shows `ceil` seconds, calls `onExpire` exactly once at 0, and re-anchors when `remainingMs` changes.
- An `ALREADY_ANSWERED` ack leaves the UI locked and triggers a re-join to fetch `selectedOptionIndex`.
- `player:kicked` and `room:closed` render the exit screens from features §6 and clear the session key. `room:closed` while showing the final card keeps the card and adds the note.
- `session:replaced` shows the takeover screen and suppresses auto-rejoin on the next `connect`.
- The reducer ignores a `player:round_result` whose `questionIndex` is lower than the one displayed.
Use a fake socket (a tiny `EventEmitter` exposing `connected`, `on`, `off`, `emit` and `timeout().emitWithAck`) injected through `src/client/lib/socket.ts`'s `setSocketForTests()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/client/player-arena.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement shared UI components, `HostLiveStage`, `PlayerJoin`, and `PlayerArena`**

Enforce `tabular-nums` on `CountdownTimer`, `LeaderboardTable`, and score readouts; skew-immune `performance.now() + remainingMs` timer deadline calculation; minimum 44x44 px touch targets on mobile buttons; and automatic `socket.on('connect')` re-join hydration using `sessionStorage` tokens on both host and player stages (plus an immediate rejoin when the shared socket is already connected at mount). Build each page as the reducer and state machine in [features.md §9](features.md); apply the share-URL, QR and clipboard rules from [architecture.md §9.5](architecture.md) and the accessibility checklist in features §10.

- [ ] **Step 3b: Manual LAN rehearsal (release gate)**

Run `npm run build && PUBLIC_URL=http://<lan-ip>:3001 npm start`. Join from at least 5 phones (iOS Safari and Android Chrome) by scanning the QR code. Lock one phone mid-question and refresh another tab mid-reveal. Confirm that the scores, the reconnect behaviour and the localhost warning (when `PUBLIC_URL` is unset and you browse via `localhost`) match features.md.

- [ ] **Step 4: Run full verification suite and production build**

Run: `npm run typecheck && npm test && npm run build`
Expected: TypeScript check, all domain/application/infrastructure/50-player integration/React tests, and `dist/client` + `dist/server` production build all PASS with exit code 0.

- [ ] **Step 5: Commit**

```bash
git add src/client/ tests/client/player-arena.test.tsx
git commit -m "feat: add HostLiveStage, PlayerJoin, and accessible PlayerArena"
```
