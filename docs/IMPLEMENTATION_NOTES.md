# Implementation notes

This file records the concrete choices made where the specification allowed small implementation details, along with minor adjustments discovered during test execution.

## Choices and implementation details

1. **Test DOM cleanup (`tests/setup.ts`):** Vitest runs without `globals: true`, so `@testing-library/react`'s automatic `afterEach` cleanup does not register automatically. `tests/setup.ts` registers `afterEach(() => cleanup())` globally; `cleanup()` is a safe no-op in `node`-environment tests.
2. **Idempotent repository close (`src/infrastructure/sqlite-quiz-repo.ts`):** Node 24's `DatabaseSync.close()` throws `"database is not open"` if invoked twice. `SqliteQuizRepository` tracks a `closed` boolean so repeated `close()` calls during teardown or shutdown are safe.
3. **Room-switch cleanup in `RoomEngine` (`src/application/room-engine.ts`):** Added `releaseSocketIfBoundElsewhere()` at the start of `joinHost` and `joinPlayer` so a single socket switching directly from room A to room B cleanly marks its room-A identity disconnected and clears the old `socketIndex` binding before joining room B.
4. **Timer re-anchoring (`src/client/components/CountdownTimer.tsx`):** `CountdownTimer` accepts an optional `resetKey` (`questionIndex`) in addition to `remainingMs` so back-to-back questions with the same time limit still re-anchor `deadlineMono` reliably.
5. **Accessible option-remove labels (`src/client/pages/QuizEditor.tsx`):** Used `aria-label="Remove option A from question 1"` instead of `"Remove question 1 option A"` so screen readers hear clear phrasing and Testing Library label queries for `"Question 1 option A"` remain unambiguous.
6. **TypeScript and Tailwind v4 setup (`package.json`, `tsconfig.json`, `src/client/index.css`):** Added `@types/node@^24` to support strict checking of `node:sqlite` and configured Tailwind v4 via `@tailwindcss/vite` and `@import "tailwindcss";`.
7. **Host token fallback on `RoomEngine` lookup:** Room codes passed into `RoomEngine` methods are normalized (`trim().toUpperCase()`) internally as well as by Zod gateway schemas so direct unit callers remain resilient.
