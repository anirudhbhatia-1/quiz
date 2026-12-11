# Product requirements document (PRD): Live quiz platform

- **Product:** LiveQuiz (working title)
- **Target release:** v1.0 (MVP)
- **Target room capacity:** Up to 50 concurrent players per live room
- **Primary mode:** Live, host-led synchronized multiplayer quiz over web browsers

---

## 1. Problem statement and product goal

Hosting a live quiz for a class, meetup, team workshop, or trivia event breaks down when participants have to download an app, register accounts, or deal with scoring that ignores reaction speed or breaks under 50 concurrent connections.

LiveQuiz solves this with a browser-based platform where:
1. A host builds or picks a multiple-choice quiz and launches a live room in one click.
2. Up to 50 participants join in seconds using only a 6-character room code (or direct link / QR scan) and a display name.
3. Every player sees each question at the same time on a synchronized countdown timer.
4. Only correct answers earn points, and faster correct answers earn more points based on authoritative server timestamps.

Success for v1 means running a full 50-player live session smoothly from lobby to final podium without answer leaks, duplicate votes, dropped scores on phone refresh, or manual scorekeeping.

---

## 2. Users, roles, and environments

### 2.1 Host (presenter / moderator)
- **Context:** Uses a laptop or desktop browser. Often shares the host screen on a projector, TV, or video call (Zoom, Google Meet, Teams) while running the session.
- **Goals:**
  - Create, edit, and reuse multiple-choice quizzes without technical setup.
  - Share an easy-to-read room code, link, or QR code and watch participants enter in real time.
  - Control pacing (`Start`, `End question`, `Next question`, `Finish`) and remove disruptive nicknames.
  - Keep the shared screen clean: no sensitive secrets (`hostToken`) or upcoming correct answers may appear on screen before reveal.

### 2.2 Player (participant)
- **Context:** Joins from a mobile phone (iOS Safari, Android Chrome) or laptop browser over conference Wi-Fi or cellular data.
- **Goals:**
  - Enter a room with zero sign-up or email verification.
  - Tap or press a clear answer button quickly on a small screen without accidental misclicks.
  - See immediate confirmation that their answer was recorded, followed by their round points, total score, and live rank after the timer closes.
  - Recover cleanly if their phone screen locks or the browser tab refreshes mid-game.

---

## 3. End-to-end user journeys

### Journey A: Host prepares a quiz
1. Host opens `/` (Host Dashboard). On first launch, a seeded sample quiz is available so the host can test a room immediately or create a new quiz.
2. If the server is configured with `HOST_PASSCODE`, the host enters the shared passcode once to unlock quiz authoring and room hosting.
3. Host creates or edits a quiz (title, 1 to 50 questions, 2 to 4 options per question, 1 correct option, per-question timer between 5 and 120 seconds).
4. Host saves the quiz to persistent storage and clicks **Host live**.

### Journey B: Lobby and 50-player onboarding
1. Server creates a live room with a 6-character code (e.g., `K7M9PQ`), sets status to `LOBBY`, and opens `/host/live/K7M9PQ`.
2. Host displays the room code, copyable `/join/K7M9PQ` link, and QR code.
3. Players open the link or navigate to `/join`, enter `K7M9PQ` and a display name (e.g., `Priya`), and enter the waiting lobby.
4. Host watches the live player list and capacity counter (`18 / 50 joined`). Host can kick an inappropriate name before starting.
5. When ready (at least 1 player joined), host clicks **Start quiz**.

### Journey C: Synchronized question round
1. All connected screens transition simultaneously to Question 1 (`QUESTION_ACTIVE`).
2. Players see the question prompt, option buttons (`A` to `D`), and a live countdown synced to the server deadline. Correctness is withheld.
3. Each player taps an option (or presses `1` to `4` on desktop). Their screen locks immediately (`"Answer locked in"`) while the host screen shows live submission progress (`39 / 50 answered`).
4. The question closes as soon as all connected players answer, the timer expires (plus a 500 ms grace window), or the host clicks **End question**.
5. Everyone transitions to `QUESTION_REVEAL`: players see whether they were right, their exact points gained, and their current rank; the host screen shows the option vote distribution and Top 10 leaderboard.
6. Host clicks **Next question** until the final question concludes.

### Journey D: Mid-game disconnect and recovery
1. During Question 2, Player 14's phone locks or switches from Wi-Fi to 5G.
2. The player's browser holds `{ playerId, sessionToken }` in `sessionStorage` and automatically reconnects when connectivity returns.
3. Server restores Player 14's exact score, rank, and current question state (still open to answer if unanswered, or locked if already submitted) without creating a duplicate roster entry.

### Journey E: Game completion (`FINISHED`)
1. After the final question reveal, host clicks **Show final results**.
2. Host view displays the Top 3 podium and full scrollable standings of all players.
3. Each player's device shows their personal final placement (e.g., `Rank 4 of 48`), total score, correct answers count, and cumulative response time.
4. Host can click **Host again** to start a fresh room code from the same quiz, or return to the dashboard.

---

## 4. Gameplay rules and scoring specification

### 4.1 Scoring formula
Points reward accuracy first and response speed second:

- **Wrong answer or no answer:** `0` points.
- **Correct answer:**
  $$\text{points} = \text{round}\left(500 + 500 \times \left(1 - \frac{\text{elapsedMs}}{\text{timeLimitMs}}\right)\right)$$
  where $\text{elapsedMs} = \min(\max(\text{serverReceivedMonoMs} - \text{questionOpenedMonoMs}, 0), \text{timeLimitMs})$.

### 4.2 Worked scoring examples (for a 20-second question, `timeLimitMs = 20,000`)

| Scenario | Server elapsed time | Clamped elapsed time | Correct? | Points awarded |
|----------|---------------------|----------------------|----------|----------------|
| Instant click | `0 ms` | `0 ms` | Yes | `1000` |
| Very fast response | `2,000 ms` (2.0s) | `2,000 ms` | Yes | `950` |
| Mid-timer response | `10,000 ms` (10.0s) | `10,000 ms` | Yes | `750` |
| Last-second response | `19,800 ms` (19.8s) | `19,800 ms` | Yes | `505` |
| Arrived within grace (`+250 ms`) | `20,250 ms` | `20,000 ms` | Yes | `500` |
| Arrived past grace (`+650 ms`) | `20,650 ms` | N/A | Rejected (late) | `0` |
| Fast wrong answer | `1,200 ms` | N/A | No | `0` |
| Unanswered | N/A | N/A | No | `0` |

### 4.3 Timing and fairness rules
- **Authoritative server clock:** The server records `questionOpenedMonoMs` via a monotonic clock (`performance.now()`) when broadcasting `question:show`, and measures elapsed time when the submission arrives at the server. Browser system clocks are never trusted for scoring.
- **Network grace window (`500 ms`):** Submissions arriving up to `500 ms` after `timeLimitMs` are accepted as valid (with `elapsedMs` clamped to `timeLimitMs`, yielding `500` points if correct) so normal network round-trip latency does not unfairly drop a click made right before `0.0s`. Submissions arriving after `timeLimitMs + 500 ms` (or after the host closes the round) are rejected with `ANSWER_WINDOW_CLOSED`.
- **Single locked submission:** A player's first valid submission on a question locks immediately. Changing an answer mid-question or submitting multiple times is rejected with `ALREADY_ANSWERED`.
- **No streak multiplier in v1:** Scoring stays strictly proportional to accuracy and speed on each question so players understand their score math immediately.

### 4.4 Mid-game joining policy
- Players may join a room while it is in `LOBBY`, `QUESTION_ACTIVE`, or `QUESTION_REVEAL`, provided total registered non-kicked players is below `50`.
- Late joiners begin with `0` points for earlier missed questions and enter the current live state (joining during `QUESTION_ACTIVE` lets them answer with whatever time remains; joining during `QUESTION_REVEAL` shows the reveal wait screen until the next question starts).
- A late joiner's response time is measured from when the question opened for everyone, not from their join time. Joining late therefore costs speed points, so every player races the same clock.
- A late joiner who arrives during `QUESTION_ACTIVE` counts toward "all connected players answered", so the round waits for them too (bounded by the timer).
- Joining a `FINISHED` room is rejected with `GAME_ALREADY_FINISHED`.

### 4.5 Leaderboard ranking and tie-breakers
Standings sort deterministically by:
1. `totalScore` descending
2. `totalCorrectResponseMs` ascending (faster cumulative correct reaction time wins ties)
3. `correctCount` descending
4. `displayName` ascending (case-insensitive alphabetical order for exact ties, compared with `localeCompare(b, 'en', { sensitivity: 'base' })` so the order is identical on every server)
5. `playerId` ascending (final fallback so the order is total even when two names compare equal, such as `"Zoë"` and `"Zoe"`)

Ranks are sequential (`1, 2, 3, ...`) with no shared ranks, because the tie-breakers always produce a strict order. Kicked players are excluded from standings; disconnected players are included.

---

## 5. Detailed functional requirements

### FR-1: Quiz authoring and management
- **Rules:**
  - Host can create, list, edit, duplicate, and delete quizzes.
  - Quiz title: trimmed string, 1 to 100 characters.
  - Questions per quiz: 1 to 50.
  - Question prompt: trimmed string, 1 to 300 characters.
  - Options per question: 2 to 4 non-empty strings, each 1 to 120 characters, unique within the question (case-insensitive after trim). Two identical options would make the reveal ambiguous.
  - `correctIndex`: integer within `0` to `options.length - 1`.
  - `timeLimitSec`: integer between `5` and `120` seconds (default `20`).
  - Host can add, remove, and reorder questions before saving.
- **Acceptance criteria:**
  - Given an invalid payload (e.g., empty prompt, 1 option, `correctIndex` out of bounds, or `timeLimitSec = 3`), saving fails with field-level validation errors and nothing is persisted.
  - Given a valid quiz, reloading the browser or restarting the server retains the saved quiz in SQLite.
  - Duplicating a quiz whose title is already 100 characters produces a valid title (the original is truncated to 93 characters before `" (Copy)"` is appended).
  - The starter quiz is seeded once per database. Deleting every quiz and restarting the server leaves the list empty.

### FR-2: Optional host passcode protection
- **Rules:**
  - When `HOST_PASSCODE` environment variable is unset or empty, quiz management and room creation work directly without a login screen.
  - When `HOST_PASSCODE` is set, all quiz CRUD endpoints and `POST /api/rooms` verify header `x-host-passcode` using constant-time comparison and return `401 Unauthorized` on mismatch.
  - A public status check (`GET /api/host/status`) tells the frontend whether a passcode is required and whether the current header is valid so the host unlocks access before filling out quiz forms.
  - Public join endpoints (`GET /api/rooms/:code`) and player WebSocket join/answer flows never require `HOST_PASSCODE`.
- **Acceptance criteria:**
  - With `HOST_PASSCODE=demo`, requests without a matching header receive HTTP `401`, `/api/host/status` returns `{ passcodeRequired: true, authorized: false }`, and players can still join a created room via room code.

### FR-3: Live room creation and shareable lobby
- **Rules:**
  - Creating a room clones a snapshot of the selected quiz so subsequent edits to the saved quiz do not alter an active game.
  - Room code is 6 uppercase characters drawn from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (omits `0`, `O`, `1`, `I`, `L` to avoid projector misreads).
  - Server generates a secret `hostToken` returned only to the host creator.
  - Host lobby renders the code, a one-click copy URL (`/join/:code`), and a QR code.
- **Acceptance criteria:**
  - Host receives a unique 6-character code, active lobby updates whenever a player joins or disconnects, and editing the original quiz mid-game does not change questions in the running room.

### FR-4: Player join, capacity enforcement, and name hygiene
- **Rules:**
  - Player submits `roomCode` (case-insensitive, trimmed to uppercase) and `displayName`.
  - `displayName` rejects control characters (including newlines and tabs) and invisible zero-width or bidi-override characters. It is then NFC-normalized, trimmed, and internal whitespace runs are collapsed to one space. The result must be 1 to 24 characters, counted in Unicode code points, so an emoji counts as one character.
  - Duplicate check compares `displayName.normalize('NFKC').toLowerCase()` across all registered (non-kicked) players in the room, so `"  alex "`, `"ALEX"` and full-width `"ＡＬＥＸ"` all collide with `"Alex"`.
  - Room capacity cap is `50` registered non-kicked players (`MAX_PLAYERS_PER_ROOM = 50`). Disconnected players keep their slot until the host removes them.
  - When the room is full, the join fails with `ROOM_FULL` before the name is checked, so a full room never reveals which names are taken.
  - Successful join issues `{ playerId, sessionToken }` returned only to that player's connection.
  - A rejoin with a `sessionToken` the room does not recognize fails with `INVALID_SESSION`. It never silently creates a second player.
- **Acceptance criteria:**
  - The 50th distinct player joins cleanly; the 51st new player receives `"Room is full (50/50 players)"`.
  - Joining as `"  alex "` when `"Alex"` is in the room fails with `"Display name is already taken in this room"`.

### FR-5: Host authorization and moderation
- **Rules:**
  - Every host socket control (`host:join`, `host:start`, `host:end_question`, `host:next`, `host:kick`, `host:close_room`) must present the room's `hostToken`.
  - Host can kick any player by `playerId` during `LOBBY` or active gameplay.
  - Kicked players receive `player:kicked`, are removed from the active roster, standings, and active-question vote counts, free up a slot in the 50-player cap, and cannot rejoin using their revoked `sessionToken`. If kicking a player mid-round leaves all remaining connected players having answered, the round auto-closes cleanly.
  - Kicking is allowed in `LOBBY`, `QUESTION_ACTIVE` and `QUESTION_REVEAL`, and rejected in `FINISHED` (`INVALID_PHASE`). Kicking an unknown `playerId` returns `PLAYER_NOT_FOUND`; kicking an already-kicked player succeeds idempotently.
  - A kick during `QUESTION_REVEAL` refreshes the host's Top 10 so the removed name disappears from the projected leaderboard.
  - A kick is not a ban: the same person can join again under any free name with a fresh session. Device or IP bans are out of scope for v1.
  - Host controls need only the `hostToken`, not `HOST_PASSCODE`. The token itself is only obtainable through the passcode-protected `POST /api/rooms`.
- **Acceptance criteria:**
  - A player socket emitting `host:start` with a missing or forged `hostToken` receives `UNAUTHORIZED_HOST` and cannot mutate room state.
  - Kicking the sole remaining unanswered connected player during `QUESTION_ACTIVE` transitions the room to `QUESTION_REVEAL`.

### FR-6: Synchronized question delivery and anti-spoiler protection
- **Rules:**
  - When `QUESTION_ACTIVE` begins, players receive `{ questionIndex, totalQuestions, prompt, options, timeLimitMs, remainingMs }`.
  - `correctIndex` is strictly excluded from all player payloads during `QUESTION_ACTIVE`.
  - Host receives the same question view plus `{ answeredCount, connectedPlayerCount, registeredPlayerCount }`, without exposing `correctIndex` on the visible stage before reveal.
  - `remainingMs` counts down to `timeLimitMs` only. The 500 ms grace window is never shown in any UI.
  - No payload sent during `QUESTION_ACTIVE` contains `correctIndex`, `isCorrect`, `pointsAwarded`, or a total that includes the open question.
- **Acceptance criteria:**
  - Inspecting serialized Socket.IO frames received by every player socket during `QUESTION_ACTIVE` shows zero occurrences of `correctIndex`.

### FR-7: Answer submission, locking, and scoring
- **Rules:**
  - Player sends `{ roomCode, sessionToken, questionIndex, optionIndex }`.
  - Server verifies: room exists, phase is `QUESTION_ACTIVE`, `questionIndex` matches current question, `optionIndex` is valid for current question's options, player is registered and not kicked, player has not already answered this question, and elapsed time is within `timeLimitMs + 500 ms`.
  - Accepted submission stores `{ optionIndex, elapsedMs, isCorrect, pointsAwarded }` (points are computed from the arrival time), increments host `answeredCount`, and replies with `{ accepted: true, questionIndex, optionIndex }`. The reply never includes correctness or points.
  - The player's cumulative totals (`totalScore`, `correctCount`, `totalCorrectResponseMs`) are **committed when the question closes**, not when the answer arrives. Committing on arrival would let a player who reconnects mid-question see their new total and infer whether they were right before the reveal (architecture ADR-006).
  - Validation runs in a fixed order, and the first failure wins: room exists, then session valid, then not kicked, then phase, then question index, then option index, then not already answered, then within time.
- **Acceptance criteria:**
  - Double-clicking an answer sends at most one recorded submission; the second attempt returns `ALREADY_ANSWERED` without altering points.
  - A player who answers and then reconnects before the reveal sees the same `totalScore` and rank they had before answering.

### FR-8: Round closure triggers
- **Rules:**
  - `QUESTION_ACTIVE` closes to `QUESTION_REVEAL` on whichever happens first:
    1. All currently connected non-kicked players have submitted an answer for the active question (provided at least 1 connected player exists).
    2. Server timer reaches `timeLimitMs + 500 ms`.
    3. Host clicks **End question**.
  - Closing cancels any pending round timer cleanly so a round can never close twice.
  - Rule 1 is re-evaluated whenever the set of connected players shrinks or the answers grow: after each accepted answer, each disconnect, and each kick.
- **Acceptance criteria:**
  - When 48 connected players answer and 2 disconnected players are offline, the round auto-closes immediately upon the 48th connected player's submission rather than stalling until timer expiry.
  - When 49 of 50 players have answered and the 50th (unanswered) player disconnects, the round closes as soon as the server detects the disconnect.
  - When every player is disconnected, the round does not auto-close; it waits for the timer or the host.

### FR-9: Answer reveal, host histogram, and final podium
- **Rules:**
  - On `QUESTION_REVEAL`, host receives `{ questionIndex, totalQuestions, prompt, options, correctIndex, optionCounts, unansweredCount, leaderboardTop10 }`.
  - Each player receives a personalized `player:round_result` containing `{ questionIndex, totalQuestions, prompt, options, correctIndex, selectedOptionIndex, isCorrect, pointsAwarded, elapsedMs, totalScore, rank, totalPlayers, missedDueToLateJoin }`.
  - `prompt` and `options` are repeated in reveal payloads so a host or player who refreshes during the reveal can redraw the question and the correct answer text.
  - On `FINISHED`, host receives `{ quizId, quizTitle, podiumTop3, standings }` (all players ranked) and each player receives `player:game_finished` with personal final summary.
- **Acceptance criteria:**
  - Option vote counts sum exactly to the submissions received from non-kicked players for that question. `sum(optionCounts) + unansweredCount` equals the number of registered non-kicked players when the question closed. Every player's `rank` matches the server's sorted `standings`.

### FR-10: Session persistence, reconnection, and room expiry
- **Rules:**
  - Both browser refresh and automatic Socket.IO transport reconnection automatically re-emit `player:join` (`{ roomCode, sessionToken }`) or `host:join` (`{ roomCode, hostToken }`) using stored `sessionStorage` credentials.
  - Server rebinds the new socket ID, marks the participant `connected: true`, and returns the full phase hydration snapshot (`LOBBY`, `QUESTION_ACTIVE` with recalculated `remainingMs` and `hasAnsweredCurrent`, `QUESTION_REVEAL`, or `FINISHED`).
  - If someone opens `/host/live/:code` on a browser without a matching `hostToken`, the UI prompts cleanly with a Back to Dashboard action instead of crashing.
  - Background cleanup removes finished rooms 120 minutes after completion and idle `LOBBY` / abandoned rooms 60 minutes after last activity. Activity is any successful join, rejoin, disconnect, answer or host command. The sweep runs every 5 minutes, so expiry happens within 5 minutes of the deadline. Expiry sends `room:closed` ("This room expired.") to anyone still connected.
  - **One live socket per identity:** if the same `sessionToken` or `hostToken` joins from a second socket (for example a duplicated tab), the newer socket takes over and the older one receives `session:replaced` and stops receiving room events. A late `disconnect` from the older socket never marks the participant offline.
  - **Unknown session:** a rejoin whose `sessionToken` the room does not recognize gets `INVALID_SESSION`. The client clears the stored session and returns to `/join/:code` with the code pre-filled.
  - **Server restart:** live rooms are in memory and are lost on restart. Reconnecting clients receive `ROOM_NOT_FOUND`, and both host and player UIs explain that the room no longer exists instead of retrying forever. Saved quizzes are unaffected.
- **Acceptance criteria:**
  - Reconnecting mid-question restores exact `totalScore` and preserves lock status if the player already answered that question.
  - Refreshing a player tab where the old socket's disconnect arrives after the new socket's join leaves the player shown as connected.

### FR-11: Sharing, capacity safeguards, and operations
- **Rules:**
  - **Join URL base:** the lobby's join link and QR code use `PUBLIC_URL` when the server sets it, otherwise the browser's current origin. If that origin is `localhost` or `127.0.0.1`, the lobby warns the host that phones cannot reach it.
  - **Room limit:** at most `MAX_ACTIVE_ROOMS = 100` live rooms per server. Beyond that, `POST /api/rooms` returns `503 ROOM_LIMIT_REACHED`. This matters most when `HOST_PASSCODE` is unset and room creation is open to anyone.
  - **Passcode brute force:** after 10 failed passcode attempts from one IP within 60 seconds, further passcode-protected requests from that IP get `429 RATE_LIMITED` until the window resets.
  - **Host again:** uses the **latest saved version** of the quiz (by `quizId`). If the quiz was deleted after the game started, the host sees "This quiz no longer exists" and the old room is unaffected.
  - **Payload limits:** HTTP bodies are capped at 256 KB and Socket.IO messages at 16 KB.
- **Acceptance criteria:**
  - With 100 live rooms, the 101st `POST /api/rooms` returns `503` and no room is created.
  - Opening the host lobby at `http://localhost:5173` without `PUBLIC_URL` shows the localhost warning next to the QR code.

---

## 6. Non-functional requirements

### 6.1 Performance and concurrency
- **Capacity:** One room reliably handles 50 simultaneous Socket.IO clients (`MAX_PLAYERS_PER_ROOM = 50`).
- **Throughput:** Handling a burst of 50 simultaneous `player:answer` packets completes within a single event-loop turn (<50 ms server processing time), with broadcast fan-out under 150 ms p95 on standard networks.
- **Memory footprint:** Live room state stays lightweight in RAM (a 50-player, 20-question room occupies well under 1 MB).

### 6.2 Reliability and failure isolation
- Quiz edits and reads use SQLite transactions with WAL mode enabled so reads do not block writes.
- Unexpected player disconnects never crash the room or stall the timer.
- Timer handles are always stored on the room and cleared upon transition or room expiry to prevent memory/timer leaks.

### 6.3 Security and abuse prevention
- Strict schema validation (`zod`) on every HTTP request body and Socket.IO message.
- Constant-time comparison (`crypto.timingSafeEqual`) for `hostToken` and `HOST_PASSCODE`.
- Per-socket rate limiting (max 10 answer submissions per 5 seconds, max 5 join attempts per 5 seconds, max 30 host commands per 5 seconds) to curb automated flooding.
- Per-IP limit on failed `HOST_PASSCODE` attempts (10 per 60 seconds).
- All user-entered strings (`displayName`, quiz text) are rendered via safe text nodes (no raw HTML injection).
- Secrets (`hostToken`, `sessionToken`, `HOST_PASSCODE`) never appear in URLs, logs, or projector-visible UI.
- Invisible-character and look-alike name tricks are blocked by the name normalization rules in FR-4.

### 6.4 Mobile usability and accessibility
- Player interface renders cleanly from `320px` viewport width upward with zero horizontal scrolling.
- Answer buttons are minimum `44x44 px` touch targets on mobile and map to keys `1` to `4` on desktop keyboards.
- Every option combines three cues: distinct color, letter badge (`A`, `B`, `C`, `D`), and distinct geometric shape (triangle, diamond, circle, square) for colorblind accessibility.
- Text contrast meets WCAG AA (`>= 4.5:1`).
- Countdown timers, point deltas, and leaderboard scores use `font-variant-numeric: tabular-nums` to avoid visual layout jitter as numbers change.

### 6.5 Browser compatibility
- Latest two major versions of Google Chrome (desktop & Android), Apple Safari (macOS & iOS), Mozilla Firefox, and Microsoft Edge.

---

## 7. Explicit non-goals (out of scope for v1)

To deliver a focused, reliable v1 without over-engineering:
- **Player user accounts / login / profiles:** Players join fast with code + display name only.
- **Team mode:** Individual scoring only.
- **Rich media uploads:** Text prompts and text options only (no image, audio, or video hosting).
- **Non-MCQ question types:** No free-text typing, ordering, sliders, or multi-answer checkboxes.
- **Multi-server clustering / Redis:** Single Node.js process handles 50-player rooms cleanly; horizontal scaling is deferred until multi-thousand-user demand exists.
- **Analytics export / payments / public quiz marketplace:** Host manages their own quizzes privately on the instance.

---

## 8. Product decisions still to confirm

All four docs implement the **current default** for each choice below. Each row also lists what would change if the alternative is chosen, so the decision can be made without re-deriving the impact.

| # | Decision | v1 default (implemented in the docs) | If the alternative is chosen |
|---|----------|--------------------------------------|------------------------------|
| 1 | Instant answer lock vs answer changing | Locks on first tap (`ALREADY_ANSWERED` on any second submission). Speed reflects a decisive first choice. | `submitAnswer` would overwrite the submission and recompute points from the **latest** arrival time. "All connected answered" auto-close would have to be removed or delayed, since an early close would cut off changes. The UI would show "Tap another option to change" instead of locking. Tests for `ALREADY_ANSWERED` would become overwrite tests. |
| 2 | Late joins after Question 1 starts | Allowed (up to 50) with 0 points for missed questions. | `joinPlayer` fresh-join path would return a new `GAME_IN_PROGRESS` error outside `LOBBY`, and `firstEligibleQuestionIndex`/`missedDueToLateJoin` could be dropped. Rejoins by `sessionToken` must stay allowed in every phase. |
| 3 | Immediate timer vs 3-second pre-read | Options are clickable as soon as the question appears. | A new phase `QUESTION_PREVIEW` (3 s) would sit before `QUESTION_ACTIVE`. `question:show` would be sent at preview start with `optionsUnlockInMs: 3000`, and `questionOpenedMonoMs` would be set when the preview ends, so scoring stays fair. Answers during the preview would get `INVALID_PHASE`. |
| 4 | Score visibility during a question | A player sees only their committed total from previous questions until the reveal. | Showing a live total would leak correctness before the reveal. It is not recommended. |

---

## 9. Release verification checklist

v1 is ready to ship only when all of the following pass with observed output:
1. Pure unit tests pass for scoring bounds (`0`, `500` to `1000`), late grace clamping, tie-breakers, validation schemas, and room code generation.
2. Engine tests verify capacity (`50` allowed, `51` rejected), duplicate names, host authorization, kick enforcement, auto-close on connected players (after an answer, a disconnect, and a kick), stale-socket disconnect handling, `session:replaced` takeover, score commit at close (no early total change), and reconnect state restoration.
3. End-to-end Socket.IO integration test spins up a real server with 50 concurrent player sockets across a multi-question quiz and passes with zero `correctIndex` leaks and accurate final standings.
4. Production Vite build and React Testing Library accessibility/interaction tests pass cleanly.
5. Manual LAN rehearsal: a host laptop plus at least 5 real phones (iOS Safari and Android Chrome) on the same Wi-Fi complete a full quiz using the QR code, including one phone locked mid-question and one tab refreshed mid-reveal.

---

## 10. Specification decisions resolved during the end-to-end review

These gaps or contradictions were found while tracing every flow through all four docs. Each is now fixed consistently in `features.md`, `architecture.md` and `plan.md`.

| # | Issue found | Resolution |
|---|-------------|------------|
| 1 | Totals were committed on submit, so a mid-question reconnect (or any live score readout) revealed correctness before the reveal. | Points are computed on arrival and committed at close (FR-7, ADR-006). |
| 2 | Auto-close was only re-checked on answer and kick. A single phone dropping after everyone else answered stalled the round. | Also re-checked on disconnect, guarded by at least 1 connected player (FR-8, ADR-007). |
| 3 | A stale socket's late `disconnect` (after a refresh or a second tab) could mark a live player offline. | Disconnects only apply if the socket is still the bound one; added the `session:replaced` takeover (FR-10, ADR-008). |
| 4 | Reveal payloads lacked `prompt`/`options`, so a refresh during the reveal could not redraw the question or the right answer text. | Added to `question:reveal` and `player:round_result` (FR-9). |
| 5 | The starter quiz would be re-seeded after a host deleted every quiz and restarted, contradicting "never re-inserts". | An `app_meta.starter_seeded` flag gates seeding (FR-1). |
| 6 | `player:join` was inconsistent: the payload required `displayName` in one place and only `{ roomCode, sessionToken }` in another, and an unknown token's behavior was undefined. | `displayName` is optional when `sessionToken` is present; an unknown token returns `INVALID_SESSION` (FR-4, FR-10). |
| 7 | `" (Copy)"` could push a 100-character title over the limit. | Truncate to 93 characters first (FR-1). |
| 8 | Name rules allowed invisible zero-width look-alikes, and the plan's test (`"Bad\nName"` must fail) conflicted with "collapse whitespace" unless the order was fixed. | Reject control and invisible characters first, then normalize; compare with NFKC lowercase (FR-4). |
| 9 | The QR code encoded `localhost` when the host ran the server locally, which phones cannot open. | `PUBLIC_URL` plus a localhost warning (FR-11). |
| 10 | No cap on live rooms or on passcode guessing. | `MAX_ACTIVE_ROOMS`, a per-IP passcode limiter, and payload caps (FR-11). |
| 11 | Host counter wording was inconsistent (`answered / 50` vs `answered / connected`). | Primary `answered / registered`, secondary "`N` online" (features §4.2). |
| 12 | The player roster (with kickable `playerId`s) was broadcast to every player. | Players get the slim `room:status`; the full roster goes to the host only (ADR-009). |
| 13 | Answer rejections in `LOBBY`/`FINISHED` were labelled `ANSWER_WINDOW_CLOSED`, the check order was unspecified, and there were no codes for unknown session, unknown kick target, or room limit. | Fixed check order; added `INVALID_SESSION`, `PLAYER_NOT_FOUND`, `ROOM_LIMIT_REACHED`, `INTERNAL_ERROR`. |
| 14 | The `sortLeaderboard` order could be non-deterministic for names that compare equal. | Pinned the locale; `playerId` is the final fallback (§4.5). |
| 15 | Tooling: Vitest's `environmentMatchGlobs` is deprecated, and Express 5 rejects the bare `'*'` route used for SPA fallbacks. | Per-file `// @vitest-environment jsdom` docblocks; `'/{*splat}'` fallback (plan Task 1, Task 7). |
