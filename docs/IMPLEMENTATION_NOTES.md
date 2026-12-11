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

## Post-build review fixes

A review of the finished build against `features.md` and `architecture.md`, plus a live browser run (host + two players, refreshes, kick, leave/rejoin, full game to podium), found and fixed the following.

**Bugs**

1. **Late answer ack undid the reveal (`PlayerArena.tsx`):** the answer that auto-closes a round makes the server send `player:round_result` *before* it acks that answer. The ack then set the view back to "Answer locked in", so the last player to answer never saw their result. `answer_locked` now applies only while that same question is still on screen. Regression test in `tests/client/player-arena.test.tsx`.
2. **Rate-limit reopen could resurrect a closed question (`PlayerArena.tsx`):** the 1 s `RATE_LIMITED` reopen timer was unguarded; it now reopens only if the player is still submitting the same question.
3. **Leave kept the player online (`PlayerArena.tsx`, `lib/socket.ts`):** Leave now disconnects the shared socket so the reserved spot shows offline and no longer blocks the all-answered auto-close. `getSocket()` reconnects a manually closed socket for the next page.
4. **Editor could PUT blank content (`QuizEditor.tsx`):** a non-404 load failure in edit mode now shows "Couldn't load this quiz." with Retry instead of an empty form, and retries after the passcode overlay unlocks. A `PUT` 404 no longer clears the unsaved-changes guard.
5. **Passcode gate retry loop (`PasscodeGate.tsx`):** a `429` on the first status check showed "Can't reach the server. Retrying..." and retried every 3 s with the stale passcode, keeping the IP blocked. It now clears the stored passcode and shows the gate with the 60 s cooldown.
6. **Silent failures on the host stage (`HostLiveStage.tsx`):** a kick ack timeout was an unhandled rejection; `host:join` and `player:join` timeouts left "Connecting..." forever. Both now show a retryable error (architecture §9.3).
7. **Stale state after Host again (`App.tsx`):** `HostLiveStage` and `PlayerArena` are keyed by room code so a new room mounts fresh.
8. **`question_closed` log (`room-engine.ts`, `server.ts`):** it lacked the required `reason` and was re-logged when a kick re-sent the reveal. The engine now reports each close once through an `onQuestionClosed` hook.

**Spec wording and UI**

- `ANSWER_WINDOW_CLOSED` shows "Time's up for this question"; exit screens use **Join a room** (kicked/closed) vs **Join another room** (room gone); join `RATE_LIMITED` reads "Too many attempts. Wait a moment."; leaderboard headers are `Round pts` / `Total score`; cumulative times use one decimal (`24.6s`, new `formatTotalSeconds`).
- Host reveal histogram no longer repeats the option letter (`A A · Venus`).
- Per-button pending labels for every host action; 44 px kick/end-room confirm targets; the remove `×` hides only on hover-capable devices; keyboard-reachable shortcuts help; `aria-expanded` on the drawer toggle; one polite live region on host and player pages; the QR card waits for `publicBaseUrl` instead of flashing a localhost URL.
- Player reveal marks the correct option with text, not colour alone; focus stays on the pressed option through submit/lock; the chosen option pulses while submitting; first hydration after refresh shows the score without counting up from 0.
- Join: pasted codes with separators are kept (`K7M-9PQ`), the old room's info clears when the code changes, and the pre-check error is linked to the input. Storage-blocked browsers get the "don't refresh" warning (architecture §9.2).
- Editor: option-list and timer errors are linked with `aria-describedby`; the timer field can be emptied; server-side validation errors focus the first invalid field.
- `main.ts` reports `EADDRINUSE` clearly and exits instead of crashing with a stack trace.

## Engagement and polish pass

Specified in `features.md` §11 and architecture §7.3 (engagement fields) and ADR-010. Summary of where it lives:

- **Engine (`room-engine.ts`):** per-player `currentStreak`, `bestStreak`, `fastestCorrectMs`, `rankAfterLastReveal`/`lastRankChange`, and per-question `questionStats`, all committed in `closeActiveQuestion`. New payload fields only; scoring is untouched. Tests: `tests/application/room-engine-highlights.test.ts`.
- **Client libs:** `lib/sound.ts` (WebAudio cues, per-role mute in localStorage), `lib/csv.ts` (results CSV with formula-injection guard), `lib/quizFile.ts` (quiz export/import validated with `quizInputSchema`), `lib/useDocumentTitle.ts`.
- **Components:** `Confetti` (canvas, reduced-motion aware), `Avatar` (name-derived colour), `SoundToggle`; `LeaderboardTable` gained the 2nd–1st–3rd podium with staged reveal, rank arrows and streak flames; `CountdownTimer` gained `onSecond` for tick cues.
- **Screens:** player reveal chips and final stats; host reveal callouts, staged podium, awards, CSV download, full screen (`F`); dashboard import/export. Tests: `tests/client/engagement.test.tsx`.

## Randomized engine stress test

`tests/application/room-engine-fuzz.test.ts` drives `RoomEngine` with seeded random sequences of every command (valid and invalid inputs, name variants, timer edges ±1 ms, delayed timer callbacks), compares every result, broadcast and hydration against a reference model written from architecture §4, and runs `assertInvariants` after each step. Default: 300 seeds × 150 steps (~8 s). Reproduce a failure with `FUZZ_SEED=<n>`; scale with `FUZZ_SEEDS`, `FUZZ_STEPS`, `FUZZ_SEED_BASE`.

It found no scoring or state-machine bug. Its three findings were fixed:
1. A repeat (idempotent) kick now refreshes `lastActivityEpochMs`, as §4.6 says, so the lobby idle timer counts it.
2. §4.5 invariant #7 (and `assertInvariants`) now applies to non-kicked players only; a kicked player's pending answer is never committed by design.
3. `submitAnswer` rejects a non-integer `optionIndex` with `VALIDATION_ERROR` (defence in depth; the gateway schema already blocks it).

## Accounts and Postgres storage (added after v1)

- **Storage:** `QuizRepository` is now asynchronous and owner-scoped. `SqliteQuizRepository` remains the default (an `owner_id` column is added to v1 databases, existing quizzes belong to owner `local`); `PostgresQuizRepository` is used when `DATABASE_URL` is set. Postgres tables live in a dedicated `livequiz` schema with row-level security enabled and no grants to `anon`/`authenticated`, so Supabase's public REST/GraphQL APIs cannot reach them; only the server's direct connection can. Migrations run idempotently on startup; the server refuses to start if the database is unreachable (the URL is never logged).
- **Accounts:** with `SUPABASE_URL` + `SUPABASE_PUBLISHABLE_KEY`, hosts authenticate with Supabase Auth (email + password, implicit flow so confirmation/reset links work on any device). The browser sends `Authorization: Bearer <access token>`; the server verifies it locally against the project's JWKS (ES256, `aud=authenticated`, issuer `<url>/auth/v1`) with `jose`, so no per-request call to Supabase. Every quiz route and `POST /api/rooms` is scoped to the token's `sub`; another owner's quiz is indistinguishable from a missing one (`404`). `GET /api/host/status` additionally returns `auth` (public URL + publishable key) and `account` in this mode, and `HOST_PASSCODE` is ignored.
- **Starter quiz:** seeded once per account on that account's first `GET /api/quizzes` (meta key `starter_seeded:<userId>`); passcode mode keeps the original global `starter_seeded` key.
- **Client:** `/login`, `/signup` and `/reset-password` render inside the authoring layout. The Supabase client (`@supabase/auth-js`, not the full SDK) and the login screens are a separate lazy chunk, so players never download them. The live stage is outside the gate; it reuses the persisted session token for "Host again".
- **Answer reveal waits for the timer:** the server no longer ends a round as soon as every player has answered, so a player who answers first (or the only player) can't see the right answer while time is still running. The round ends when the timer runs out or the host presses **End question**. Players see "Answer locked in" until then. `RoomEngine` keeps the old behaviour behind `closeWhenAllAnswered` (default `true` for engine tests; the server passes `false` unless `createQuizServer({ closeWhenAllAnswered: true })`).
