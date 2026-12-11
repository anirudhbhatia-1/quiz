# Feature specification: Live quiz platform

This document specifies every user-facing feature, screen state, validation rule, error message, and edge case required for v1 of LiveQuiz, aligned with [prd.md](prd.md).

---

## 1. Host dashboard and quiz builder

### 1.1 Optional host passcode gate
- Before rendering host authoring pages (`/`, `/host/quizzes/new`, `/host/quizzes/:id`), the client calls `GET /api/host/status` (sending `sessionStorage` key `livequiz:hostPasscode` as `x-host-passcode` if present).
- When `passcodeRequired === false` (server `HOST_PASSCODE` unset), host pages load immediately without a prompt.
- When `passcodeRequired === true` and `authorized === false`, the client renders `PasscodeGate` immediately before any form input so the host never loses unsaved quiz edits to a `401` on submit.
- Submitting the passcode validates against `GET /api/host/status` with header `x-host-passcode`. Valid passcodes save to `sessionStorage` (`livequiz:hostPasscode`); invalid ones stay on the prompt with `"Incorrect passcode. Try again."` without affecting public `/join` routes.
- **Gate UI:** a single password-type input (`autocomplete="current-password"`, labelled "Host passcode") and an **Unlock** button that shows `"Checking..."` while in flight. Enter submits. An empty submit is blocked client-side.
- **Too many attempts:** a `429 RATE_LIMITED` response shows `"Too many attempts. Wait a minute and try again."` and disables **Unlock** for 60 seconds.
- **Passcode changed mid-session:** if any host API call later returns `401`, the stored passcode is cleared and the gate reappears **as an overlay** above the current page. The quiz editor underneath stays mounted, so unsaved edits survive; after unlocking, the host can click **Save** again.
- **Network failure** on the status check: `"Can't reach the server. Retrying..."` with automatic retry every 3 seconds.

### 1.2 Seeded starter quiz
- On first startup against an empty database, `QuizService.ensureStarterQuiz()` inserts one ready-to-run 5-question sample quiz (`"General Trivia Starter"`, 4 options each, 15s to 20s timers, 85s total) so a host can test a 50-player room right away. The exact questions are listed in [architecture.md §5.2](architecture.md).
- Seeding is gated by an `app_meta.starter_seeded` flag, not just by an empty table. It happens at most once per database, so a host who deletes every quiz and restarts the server still sees the empty state, not a resurrected sample.

### 1.3 Quiz list view (`/`)
- Displays saved quizzes from `GET /api/quizzes` sorted by `updatedAt` descending.
- Each quiz card shows:
  - Quiz title
  - Question count (e.g., `10 questions`) and total question time sum (e.g., `3m 20s`)
  - Last updated formatted timestamp
  - Actions: **Host live**, **Edit**, **Duplicate** (`POST /api/quizzes/:id/duplicate` creating `"<title> (Copy)"`; titles longer than 93 characters are truncated first so the copy stays within 100), and **Delete**
- Deleting a quiz triggers an inline confirmation (`"Delete this quiz?"` with **Confirm** / **Cancel**) calling `DELETE /api/quizzes/:id` rather than a browser `window.confirm` alert.
- Empty state (if all quizzes are deleted): clear message and **Create your first quiz** button.
- **Header:** app title, **New quiz** button (to `/host/quizzes/new`), and a **Player join page** link (`/join`) so a host can test as a player in another tab.
- **Formatting rules** (`src/client/lib/format.ts`):
  - Total time: `< 60 s` shows `"45s"`; otherwise `"3m 20s"`, or `"3m"` when the seconds are 0.
  - Question count: `"1 question"` or `"N questions"`.
  - Last updated: `Intl.DateTimeFormat` with `{ dateStyle: 'medium', timeStyle: 'short' }` in the browser's locale.
- **Loading and errors:** skeleton cards while `GET /api/quizzes` is in flight. On failure, show `"Couldn't load quizzes."` with **Retry**.
- **Action feedback:** while **Host live**, **Duplicate** or **Delete** is in flight, that card's buttons are disabled, so a double click cannot create two rooms or two copies. A duplicate appears at the top of the list (newest `updatedAt`).
- **Host live errors:** `404 QUIZ_NOT_FOUND` shows `"This quiz no longer exists."` and refreshes the list. `503 ROOM_LIMIT_REACHED` shows `"The server is hosting too many rooms. Try again later."`
- **Resume live room:** if this tab's `sessionStorage` still holds any `livequiz:host:${code}` entries, a banner lists them (`"Live room K7M9PQ: Resume"`). Clicking opens `/host/live/K7M9PQ`. If that room has ended or expired, the stage shows "room not found", clears the key, and the banner disappears.

### 1.4 Quiz editor (`/host/quizzes/new` and `/host/quizzes/:id`)
- **Loading and missing quiz handling:** Edit mode (`/host/quizzes/:id`) fetches `GET /api/quizzes/:id` on mount, renders a loading state, and displays `"Quiz not found"` with a **Back to dashboard** link on `404`.
- **Stable list state:** Each question keeps a client-only `clientKey` UUID so **Move up**, **Move down**, and **Remove question** preserve controlled input focus and values without React index-key bugs.
- **Quiz metadata:**
  - Quiz title input (`1` to `100` characters after trim, required).
- **Question list controls:**
  - Minimum `1` question, maximum `50` questions per quiz.
  - **Add question** appends a blank question (`2` empty options, `correctIndex: 0`, `timeLimitSec: 20`).
  - **Move up** / **Move down** buttons reorder questions cleanly using standard accessible buttons.
  - **Remove question** is disabled when only `1` question remains.
- **Per-question fields:**
  - Prompt textarea (`1` to `300` characters after trim, required).
  - `2` to `4` answer option inputs (`1` to `120` characters each after trim, required).
  - **Add option** (visible when `< 4` options) and **Remove option** (enabled when `> 2` options).
  - Removing an option adjusts `correctIndex` deterministically: if the removed index equals `correctIndex`, `correctIndex` resets to `0`; if removed index `< correctIndex`, `correctIndex` decrements by `1`.
  - Radio button / toggle per option to mark the single correct answer (`A`, `B`, `C`, or `D`). The radios for one question share a `name` (`correct-${clientKey}`), so arrow keys move between them natively.
  - Options must be unique within a question (case-insensitive after trim); a duplicate shows `"Options must be unique"` under the option list.
  - Time limit selector offering quick chips (`10s`, `15s`, `20s`, `30s`, `45s`, `60s`) plus custom numeric input constrained to `5` to `120` seconds. The selected chip is `aria-pressed="true"`. Typing a custom value that matches a chip highlights that chip. Non-integers are rounded and out-of-range values are flagged, not silently clamped.
  - **Character counters** appear under the title (`/100`), prompt (`/300`) and each option (`/120`) once 80% of the limit is used.
- **Save and cancel behavior:**
  - Inline validation errors highlight offending fields before submitting and display server Zod error messages if an API call fails.
  - Client validation reuses the shared `quizInputSchema`, so client and server messages are identical. Errors are mapped by Zod `path` (for example `['questions', 2, 'options', 1]`) to the field, with `aria-invalid="true"` and `aria-describedby` pointing at the message. On a failed save, focus moves to the first invalid field and a summary at the top reads `"Fix 3 problems before saving."`
  - Saving disables the submit button while in flight (`"Saving..."`) and navigates back to `/` on success. **Cancel** returns to `/`.
  - Create mode sends `POST /api/quizzes`; edit mode sends `PUT /api/quizzes/:id`. `clientKey` values are stripped from the payload. If the quiz was deleted in another tab, `PUT` returns `404` and the editor shows `"This quiz was deleted. Save as a new quiz?"` with a button that re-sends the form as a `POST`.
  - **Unsaved changes:** the form tracks a `dirty` flag. While dirty, a `beforeunload` handler warns on tab close, and **Cancel** asks inline (`"Discard changes?"` with **Discard** / **Keep editing**).
  - A server `500` shows `"Couldn't save. Try again."` and keeps every field as typed.

---

## 2. Live room creation and host lobby

### 2.1 Creating a room
- Clicking **Host live** on any quiz calls `POST /api/rooms` with `{ quizId }`.
- Server snapshots the quiz questions, creates an in-memory room in `LOBBY` state, and returns `{ roomCode, hostToken }`.
- Client stores `{ roomCode, hostToken }` in `sessionStorage` (`livequiz:host:${roomCode}`) and navigates to `/host/live/${roomCode}`.
- The room runs a frozen copy of the quiz. Editing or deleting the saved quiz afterwards never changes the running game.
- Errors: `404` shows "This quiz no longer exists"; `503` shows the room-limit message; `401` re-shows the passcode gate.

### 2.2 Projector-friendly lobby and live host stage (`/host/live/:code`)
- **Missing host credentials recovery:** On mount, `HostLiveStage` reads `hostToken` from `sessionStorage` (`livequiz:host:${roomCode}`). If missing (for example, opened in a different browser), it renders `"Host token not found for room <CODE>"` with a **Back to dashboard** button rather than showing a broken stage.
- **Room gone:** if `host:join` returns `ROOM_NOT_FOUND` (room ended, expired, or the server restarted), the stage clears the stored host key and shows `"Room <CODE> no longer exists."` with **Back to dashboard**. `UNAUTHORIZED_HOST` (a stale token for a reused code) is handled the same way.
- **Session taken over:** on `session:replaced`, the stage shows `"This room is now being hosted from another tab or window."` with **Host from this tab instead**, which re-sends `host:join` and takes control back.
- **Connection pill:** `Connected` / `Reconnecting...` in the top bar. While reconnecting, host action buttons are disabled.
- **Join header (in `LOBBY`):**
  - Large uppercase 6-character room code (`K7M9PQ`, omitting ambiguous `0`, `O`, `1`, `I`, `L`), rendered in a monospace font with letter spacing and readable at 5 metres on a projector (at least 96 px).
  - Copyable join URL (`https://<origin>/join/K7M9PQ`) with a **Copy link** button that switches briefly to `"Copied!"`. `<origin>` is `PUBLIC_URL` when the server sets it, otherwise the page origin. On plain-HTTP LAN addresses, where the Clipboard API is unavailable, the button falls back to selecting the text (see [architecture.md §9.5](architecture.md)).
  - Client-rendered SVG QR code encoding the full join URL so smartphone users can scan from across a room.
  - **Localhost warning:** if the join URL's host is `localhost`/`127.0.0.1`, an amber notice under the QR code reads `"Phones can't open localhost. Set PUBLIC_URL or open this page using your computer's network address."`
- **Participant roster (live across all phases):**
  - Occupancy badge showing `<registeredCount> / 50 players` (plus a visual progress indicator). Disconnected players still count, because they hold their slot until removed.
  - Grid of player chips displaying each participant's `displayName` and connection indicator (solid dot = connected, dimmed badge = temporarily disconnected).
  - In `LOBBY`, chips sit center-stage; during `QUESTION_ACTIVE` and `QUESTION_REVEAL`, a toggleable **Players (`N/50`)** drawer remains available so the host can inspect disconnects or kick a disruptive player mid-game.
  - Clicking **Remove** on any player chip emits `host:kick` (`player:kicked` sent to that player, roster/counts updated immediately).
  - **Remove** is a labelled button (`aria-label="Remove Priya"`), revealed on hover/focus on desktop and always visible on touch. It asks inline first (`"Remove Priya?"` with **Remove** / **Cancel**) so a projector mis-click cannot eject someone. Remove is hidden in `FINISHED`.
  - Chips are listed in join order and sorted the same way in the drawer, so the projector layout does not jump as players connect and disconnect.
- **Pacing controls:**
  - **Start quiz** primary button: disabled with helper text `"Need at least 1 player to start"` when roster is empty; enabled as soon as `>= 1` player is registered.
  - Every host action button shows a pending state until its ack returns and cannot be clicked twice. On `INVALID_PHASE` (for example, the timer closed the question a moment before **End question** was clicked) the UI ignores the error silently, because the server event that changed the phase has already updated the stage.
  - **End room** secondary action emits `host:close_room`, broadcasts `room:closed` (`"Session closed by host."`), clears host token, and returns to `/`. Outside `FINISHED` it first asks inline: `"End this room for everyone? Players will be disconnected."` with **End room** / **Cancel**.

---

## 3. Player join and waiting experience

### 3.1 Join screens (`/join` and `/join/:code`)
- Opening `/join` shows two inputs: **Room code** (auto-trimmed, uppercased, max 6 chars) and **Display name** (max 24 chars).
- Opening `/join/K7M9PQ` pre-fills `K7M9PQ` (editable if mistyped) and focuses the **Display name** input immediately.
- **Input behavior:** the room code input uses `autocapitalize="characters"`, `autocomplete="off"`, `spellcheck="false"` and `inputmode="text"`. As the user types it uppercases and drops characters outside the code alphabet. Typed `0`, `O`, `1`, `I` and `L` show a hint (`"Codes never use 0, O, 1, I or L"`) instead of being silently removed. The name input uses `autocomplete="nickname"` and `enterkeyhint="go"`.
- **Room pre-check:** once the code has 6 valid characters (on load for `/join/:code`, and after typing), the page calls `GET /api/rooms/:code`, debounced by 300 ms. If the room exists, it shows the quiz title and `"23 / 50 joined"` above the name field. If it doesn't exist, is `FINISHED`, or is full, the matching error shows immediately and **Join** is disabled. The pre-check is advisory: the socket join is still authoritative, because things can change between the check and the join.
- **Already joined:** if `sessionStorage` already holds `livequiz:player:${code}`, the page shows `"You're already in room K7M9PQ as Priya."` with **Continue** (to `/play/K7M9PQ`) and **Join as someone else** (clears that key).
- Submitting queries/connects via Socket.IO `player:join` and displays clear inline error feedback on failure:
  - Room does not exist or expired: `"Room not found. Check the 6-character code."`
  - Room already finished: `"This quiz has already ended."`
  - 50 non-kicked players already registered: `"Room is full (50/50 players)."`
  - Normalized name (NFKC + lowercase, so `"  alex "` and `"ALEX"` match `"Alex"`) already taken in that room: `"Display name is already taken in this room."`
  - Empty or invalid name (including newlines, control characters, or invisible zero-width characters): `"Enter a display name between 1 and 24 characters."`
  - `RATE_LIMITED`: `"Too many attempts. Wait a moment."`
  - Socket not connected or ack timeout (5 s): `"Can't reach the server. Check your connection and try again."`
- **Join** shows `"Joining..."` and is disabled while in flight. Errors render in an `aria-live="assertive"` region tied to the relevant input with `aria-describedby`. Name errors focus the name field; room errors focus the code field.

### 3.2 Session token, route navigation, and waiting lobby
- On successful `player:join` ack, server returns `{ playerId, sessionToken, displayName, hydration }`.
- `PlayerJoin` saves `{ playerId, sessionToken, displayName }` in `sessionStorage` (`livequiz:player:${roomCode}`) and navigates to `/play/${roomCode}`.
- Opening `/play/:code` directly without a `sessionToken` in `sessionStorage` immediately redirects to `/join/${code}`.
- While room phase is `LOBBY`, `PlayerArena` shows:
  - Quiz title
  - `"You're in as <displayName>"` confirmation card
  - Current room player count (`23 / 50 joined`), updated from `room:status`
  - Live WebSocket status pill (`Connected` or `Reconnecting...`)
  - `"Waiting for the host to start..."` and, when `hostConnected` is `false`, a muted note `"Host is reconnecting..."`
  - A **Leave** link that clears `livequiz:player:${code}` and returns to `/join`. The player's roster slot stays until the host removes it, and the UI says so: `"Your spot stays reserved until the host removes it."`

---

## 4. Synchronized question round (`QUESTION_ACTIVE`)

### 4.1 Simultaneous round start
- Host clicking **Start quiz** (or **Next question**) transitions the room to `QUESTION_ACTIVE`, starts the server monotonic timer (`performance.now()`), and broadcasts `question:show` to players and `question:host_show` to the host.
- Players never receive `correctIndex` during `QUESTION_ACTIVE`.

### 4.2 Host live stage (`QUESTION_ACTIVE`)
- Top bar: `Question X of Y`, quiz title, room code pill, and **End question** button.
- Center stage:
  - Large high-contrast question prompt.
  - Synced countdown progress bar + numeric timer (`tabular-nums`, e.g., `14s`) shifting to an amber/red warning accent under `5s`.
  - Option preview cards (`A`, `B`, `C`, `D` with icon badges) so the audience can read options on a shared screen or projector.
  - Live submission counter: `34 / 50 answered` updating in real time via `question:progress`. The numerator is `answeredCount` and the denominator is `registeredPlayerCount`. A secondary line shows `"47 online"` (`connectedPlayerCount`), so the host can see why a round did or didn't auto-close: it closes when every **online** player has answered.
  - The host stage never shows the correct answer while the question is open, because the projector is public. A host who needs the key should keep their own copy of the quiz.
- **Host keyboard shortcuts** (desktop, ignored while a text input has focus): `N` triggers the primary action (**Start quiz**, **End question**, **Next question** or **Show final results**), and `P` toggles the players drawer. `Space`/`Enter` are deliberately not bound globally, because a presenter clicker or a stray keypress must not end a question early. The shortcuts are listed in a `?` tooltip.

### 4.3 Player arena (`QUESTION_ACTIVE`)
- Top bar: `Q X/Y`, current score (`1,750 pts` in `tabular-nums`), and synced countdown timer (`14s` in `tabular-nums`). The score is the **committed** total from previous questions. It does not change when the player answers, only at the reveal, so correctness never leaks early.
- **Countdown display:** shows `Math.ceil(remainingMs / 1000)` seconds and turns amber/red under 5 seconds. At local `0` it shows `"Time's up, waiting for results..."` and disables the buttons. The countdown is visual only: the server's clock decides, with a hidden 500 ms grace for in-flight taps.
- **Late joiner during an active question:** the grid appears with the time remaining. A banner `"You joined mid-question. Answer quickly!"` shows for 3 seconds.
- Question prompt card above `2` to `4` large tactile option buttons (`min-h-[64px]` on mobile, `>= 44x44 px` touch target everywhere).
- Each option pairs three visual cues so colorblind users can tell choices apart:
  - `A`: Triangle icon + distinct color + label `A`
  - `B`: Diamond icon + distinct color + label `B`
  - `C`: Circle icon + distinct color + label `C`
  - `D`: Square icon + distinct color + label `D`
- **Desktop keyboard shortcuts:** Pressing `1`, `2`, `3`, or `4` selects option `A`, `B`, `C`, or `D` when buttons are active, connected, and no text input/textarea/select has focus. Digits beyond the option count, auto-repeat keypresses, and presses with Ctrl/Cmd/Alt held are ignored.
- **Submission and lock:**
  - If the socket is temporarily disconnected, option buttons stay disabled under `"Reconnecting..."` so clicks are not lost silently.
  - Clicking/pressing an option sends `player:answer` with `{ roomCode, sessionToken, questionIndex, optionIndex }`.
  - Buttons disable immediately to prevent double clicks; once server ack confirms `{ accepted: true }`, the selected option stays highlighted under a `"Answer locked in"` banner while waiting for the round to close.
  - If an ack returns an error (e.g., `ANSWER_WINDOW_CLOSED`), UI shows `"Time's up for this question"` cleanly without crashing.
- **Ack outcomes** (one row per possible answer ack):

| Ack | Player UI |
|-----|-----------|
| `{ ok: true }` | Selected option highlighted, others dimmed; `"Answer locked in"` banner (`aria-live="polite"`) |
| `ALREADY_ANSWERED` | Treated as locked. Re-sends `player:join` with the token to learn which option was recorded (`selectedOptionIndex`) and highlights it. |
| `ANSWER_WINDOW_CLOSED` | `"Time's up for this question"`; buttons stay disabled; wait for the reveal |
| `STALE_QUESTION` | Silently re-hydrate via `player:join`. The screen catches up to the current question or reveal. |
| `INVALID_PHASE` | Silently re-hydrate |
| `RATE_LIMITED` | Re-enable the buttons after 1 s with `"Slow down. Try again."` |
| `PLAYER_KICKED` / `INVALID_SESSION` | Go to the kicked or "session expired" exit screen (§6) |
| `ROOM_NOT_FOUND` | Go to the "room no longer exists" exit screen |
| Ack timeout (5 s, usually a mid-flight disconnect) | Keep `"Submitting..."`; on reconnect, the hydration's `hasAnsweredCurrent` decides between locked and still open |

---

## 5. Answer reveal, scoring feedback, and final podium

### 5.1 Round closure rules
The server closes `QUESTION_ACTIVE` to `QUESTION_REVEAL` as soon as the first of these occurs:
1. Every currently connected non-kicked player has submitted an answer for the current question (with at least 1 connected player). This is re-checked after every accepted answer, every disconnect, and every kick.
2. Server timer expires at `timeLimitMs + 500 ms`.
3. Host clicks **End question**.

Scores for the question are added to each player's total at this moment, not when the answer was tapped.

### 5.2 Host reveal (`QUESTION_REVEAL`)
- Highlights the correct option card (`A` to `D`) with a checkmark and bold border while dimming wrong options.
- Displays a horizontal bar chart showing exact vote counts and percentage for each option, plus unanswered count.
  - Percentages use `registeredPlayerCount` at close (`sum(optionCounts) + unansweredCount`) as the denominator and are rounded to whole numbers. With 0 players, every bar shows `0%`.
  - Each bar repeats the option's letter and shape, and its text label (`"B · Mars · 31 votes (62%)"`) is always visible, so the chart never relies on color alone.
  - The prompt and options come from the reveal payload, so a host who refreshes during the reveal sees the identical screen.
- Displays the **Top 10 Leaderboard** table with `Rank`, `Player`, `Round pts` (`+842`), and `Total score` (`2,592`) using `tabular-nums`.
  - Disconnected players appear with a dimmed "offline" tag. They keep their rank.
  - If the host removes a player during the reveal, the table refreshes without them. The vote histogram stays as it was at close, as a historical record.
- Primary action button: **Next question** (for questions `1` to `N-1`) or **Show final results** (on question `N`).

### 5.3 Player reveal (`QUESTION_REVEAL`)
Each player receives a personalized `player:round_result` banner:
- **Correct:** `"Correct! +864 pts"` with reaction time (`"Answered in 2.72s"`), updated total score, and current rank (`"Rank 3 of 48"`).
- **Wrong:** `"Incorrect: 0 pts"` showing which option they tapped and clearly highlighting the right answer text.
- **No answer (or joined mid-reveal):** `"Time's up: 0 pts"` (or `"Joined during reveal: 0 pts"` when `missedDueToLateJoin` is true), showing the right answer text.
- Footer shows `"Waiting for host to advance..."` (or `"Host is reconnecting..."` when `hostConnected` is `false`).
- The banner is announced once through an `aria-live="polite"` region (for example `"Correct! Plus 864 points. Rank 3 of 48."`).
- The header score animates from the old committed total to the new one (an instant jump under `prefers-reduced-motion`).
- Reaction time is shown with two decimals (`elapsedMs / 1000`, `"2.72s"`). Rank is shown as `"Rank 3 of 48"`, where 48 counts non-kicked players, including disconnected ones.

### 5.4 Final podium and standings (`FINISHED`)
- **Host final view:**
  - Top 3 podium display (1st, 2nd, 3rd) showing player name, total score, and correct answer count (`9 / 10`).
  - Full scrollable standings table covering all up to 50 players sorted by score, cumulative correct response time (`ss.Xs`), correct count, and name.
  - **Host again** button calls `POST /api/rooms` using `quizId` from `game:finished`, saves the new `hostToken`, and opens the new lobby; **Back to dashboard** returns to `/`.
  - **Host again** uses the latest saved version of the quiz. If it was deleted, show `"This quiz no longer exists."` and keep the final screen. The old room stays `FINISHED` (and its players keep their results) until it expires. Players are not moved to the new room automatically; they join it with the new code.
  - Podium with fewer than 3 players shows only the filled places. A game where nobody scored still shows ranks, decided by the tie-breakers.
  - **Back to dashboard** does not close the room, so players keep their final screen. **End room** (with its confirmation) does close it.
- **Player final view:**
  - Personal final placement card (`"Rank 4 of 48"`), total score, accuracy (`"8 / 10 correct"`), cumulative correct response time (`"24.6s"`), and Top 3 summary.
  - `totalQuestions` is the full quiz length, so a late joiner sees, for example, `"3 / 10 correct"`.
  - If the host then ends the room (`room:closed`), the final card **stays visible** with a small note `"The host closed this room."`, and the session key is cleared. Players do not lose their result screen.

---

## 6. Reconnection, mid-game joins, and lifecycle recovery

- **Automatic Socket.IO re-hydration:** Both `HostLiveStage` and `PlayerArena` subscribe to Socket.IO's `connect` event. Whenever the socket connects initially or reconnects after a drop, the client automatically emits `host:join` or `player:join` with its `sessionStorage` token so state re-hydrates even without a full browser refresh.
- **Player browser refresh / Wi-Fi hiccup:** On mount, `PlayerArena` checks `sessionStorage` for `sessionToken` and sends `player:join` with `{ roomCode, sessionToken }` (any `displayName` is ignored on rejoin, so players cannot rename mid-game). Server rebinds the new socket and returns `PlayerHydrationSnapshot` (`LOBBY`, `QUESTION_ACTIVE` with live `remainingMs` and `hasAnsweredCurrent`, `QUESTION_REVEAL` with last round result, or `FINISHED`).
- **Host browser refresh:** `HostLiveStage` reads `hostToken` from `sessionStorage` and emits `host:join`, restoring `HostHydrationSnapshot` without disrupting connected players.
- **Mid-game join:** If a latecomer joins during `QUESTION_ACTIVE` or `QUESTION_REVEAL` while registered count `< 50`, they start with `0` points for prior questions and enter the current active state cleanly.
- **Host closes session or kicks player:** Receiving `room:closed` or `player:kicked` clears the room's `sessionStorage` key on the player client and shows an explanatory screen with a link back to `/join`.
- **Connection status indicator:** If the WebSocket disconnects temporarily, players see a non-blocking `"Reconnecting..."` banner and answer buttons pause until connection returns.
- **Room expiration:** Finished rooms expire 120 minutes after ending; inactive lobbies or abandoned rooms expire 60 minutes after their last state activity.
- **Stale disconnects never win:** when a refresh's new socket joins before the old socket's disconnect is processed, the player stays `Connected` on the host roster.
- **Same session in two tabs:** the most recent tab takes over. The older tab shows `"You opened this game in another tab."` with **Play here instead** (which takes the session back) and stops auto-reconnecting.
- **Session no longer valid** (`INVALID_SESSION`, for example a stale token after a room code was reused): clear the key and redirect to `/join/:code` with the notice `"Your previous session ended. Join again."`
- **Server restarted / room gone** (`ROOM_NOT_FOUND` on rejoin): clear the key and show `"This room no longer exists. It may have ended or the server restarted."` with **Join another room**.
- **Exit screens summary:**

| Trigger | Heading | Action |
|---------|---------|--------|
| `player:kicked` / `PLAYER_KICKED` | "You were removed from this room by the host." | **Join a room** (to `/join`) |
| `room:closed` (not `FINISHED`) | "The host ended this session." (or "This room expired.") | **Join a room** |
| `room:closed` while `FINISHED` | Final card stays, plus the note "The host closed this room." | none |
| `ROOM_NOT_FOUND` on rejoin | "This room no longer exists." | **Join another room** |
| `INVALID_SESSION` | redirect | `/join/:code` with notice |
| `session:replaced` | "You opened this game in another tab." | **Play here instead** |

---

## 7. Edge cases and error contract matrix

| Scenario | Server error code | Exact UI / system behavior |
|----------|-------------------|----------------------------|
| Player double-clicks answer button | `ALREADY_ANSWERED` | First submission wins; duplicate packet is ignored and UI stays in `"Answer locked in"`. |
| Player submits at `timeLimitMs + 200 ms` | None (accepted) | Accepted inside the 500 ms grace window; `elapsedMs` clamps to `timeLimitMs` (`500` pts if right). |
| Player submits at `timeLimitMs + 600 ms` | `ANSWER_WINDOW_CLOSED` | Rejected; player scores `0` and reveal screen displays `"Time's up: 0 pts"`. |
| Player sends wrong `questionIndex` (stale packet) | `STALE_QUESTION` | Rejected without mutating current question submissions. |
| Player submits invalid `optionIndex` (e.g., `3` on a 2-option question) | `VALIDATION_ERROR` | Rejected at Zod/engine boundary with no state change. |
| Player joins with `"  alex "` while `"Alex"` is active | `DUPLICATE_NAME` | Rejected with `"Display name is already taken in this room."` |
| 51st new player tries to join | `ROOM_FULL` | Rejected with `"Room is full (50/50 players)."` |
| Existing player at `50/50` refreshes browser | None (accepted) | Recognized by `sessionToken`; reconnects without consuming a 51st slot. |
| Kicked player tries to reconnect with old token | `PLAYER_KICKED` | Rejected with `"You were removed from this room by the host."`; clears local session. |
| Player socket emits `host:start` or `host:kick` | `UNAUTHORIZED_HOST` | Rejected without modifying room state. |
| 2 players offline when 48 connected players answer | None (auto-close) | Round closes immediately upon the 48th connected submission so game does not stall. |
| All 50 players disconnect temporarily | None (timer runs) | Round waits for server `timeLimitMs + 500 ms` timer (or host **End question**) instead of auto-closing at `0` connected players. |
| Host disconnects mid-question | None (room survives) | Room timer continues running normally; host regains full control upon reconnecting with `hostToken`. |
| Player sends >10 `player:answer` events in 5s | `RATE_LIMITED` | Socket gateway drops spam burst cleanly with error ack. |
| Two players tie on total score | None | Higher rank goes to lower `totalCorrectResponseMs`, then higher `correctCount`, then `displayName` ascending. |
| Player tries to join an expired or nonexistent room | `ROOM_NOT_FOUND` | Rejected with `"Room not found. Check the 6-character code."` |
| Host closes room via **End room** | None | Clears timers, emits `room:closed` to all clients, deletes room from memory, returns host to `/`. |
| Host kicks a player mid-round who was the last unanswered connected player | None | Marks player kicked, excludes their submission from histogram, and auto-closes `QUESTION_ACTIVE` to `QUESTION_REVEAL`. |
| 49 of 50 answered, the 50th (unanswered) player's phone drops | None (auto-close) | Round closes as soon as the server detects the disconnect (up to ~25 s), or earlier by timer or host. |
| Player answers, then reconnects before the reveal | None | Hydration returns `hasAnsweredCurrent: true` and their option. `totalScore`/rank are unchanged from before the question, so there is no correctness leak. |
| Refresh where the old socket's `disconnect` arrives after the new socket's `player:join` | None | The late disconnect is ignored because the player is already bound to the new socket. The roster shows them connected. |
| Same session opened in a second tab | None | The new tab takes over; the old tab gets `session:replaced` and stops receiving events. |
| Rejoin with an unknown `sessionToken` | `INVALID_SESSION` | Clear the key and redirect to `/join/:code` with "Your previous session ended. Join again." |
| Host kicks an unknown `playerId` | `PLAYER_NOT_FOUND` | No state change. The UI refreshes the roster from the next `room:lobby_update`. |
| Host clicks **Remove** twice on the same player | None | The second kick is idempotent (`{ kicked: true }`). |
| Host clicks **End question** just as the timer closes the round | `INVALID_PHASE` | Ignored silently; the reveal already rendered. |
| Player sends `player:answer` while the room is in `LOBBY` or `FINISHED` | `INVALID_PHASE` | No state change; the client re-hydrates. |
| Join with an invisible look-alike name (`"Al​ex"`) or full-width `"ＡＬＥＸ"` while `"Alex"` is in | `VALIDATION_ERROR` / `DUPLICATE_NAME` | Zero-width characters are rejected outright; the full-width form collides after NFKC. |
| 51st player tries a name that is already taken | `ROOM_FULL` | The capacity check runs first, so a full room never reveals which names are taken. |
| Server restarts mid-game | `ROOM_NOT_FOUND` on rejoin | Host and players see "This room no longer exists." Saved quizzes are intact. |
| 101st live room requested | `ROOM_LIMIT_REACHED` (HTTP `503`) | Dashboard shows the room-limit message. |
| 11th wrong passcode from one IP within 60 s | `RATE_LIMITED` (HTTP `429`) | The gate disables **Unlock** for 60 s. |
| Duplicating a quiz with a 100-character title | None | Title is truncated to 93 characters before `" (Copy)"`. |
| Host deletes every quiz, then restarts the server | None | The list stays empty; the starter quiz is not re-seeded. |
| Ack lost because the socket dropped mid-answer | None (client timeout) | The client waits for reconnect; the hydration's `hasAnsweredCurrent` settles it. |
| Host opens the lobby on `localhost` without `PUBLIC_URL` | None | Amber warning under the QR code. |

---

## 8. End-to-end implementation traceability

| Feature | Frontend route & component | Transport (`HTTP` / `Socket.IO`) | Application & domain handler | State / persistence target |
|---------|----------------------------|-----------------------------------|------------------------------|----------------------------|
| Passcode check & unlock | `/` -> `PasscodeGate` | `GET /api/host/status` (`x-host-passcode`) | `http-app.ts` `timingSafeEqual` check | `sessionStorage` (`livequiz:hostPasscode`) |
| Quiz CRUD & duplicate | `/`, `/host/quizzes/*` -> `HostDashboard`, `QuizEditor` | `GET/POST/PUT/DELETE /api/quizzes*` | `QuizService` + `quizInputSchema` | `SqliteQuizRepository` (`quizzes`, `questions` tables) |
| Room launch & lobby | `/host/live/:code` -> `HostLiveStage`, `QrShareCard` | `POST /api/rooms`, `host:join`, `room:lobby_update` | `RoomEngine.createRoom`, `joinHost`, `generateRoomCode` | `RoomEngine.rooms` map + `sessionStorage` (`livequiz:host:${code}`) |
| Player join & validation | `/join/:code` -> `PlayerJoin` | `GET /api/rooms/:code`, `player:join` | `RoomEngine.joinPlayer`, `displayNameSchema` | `RoomEngine.rooms` (`players` map) + `sessionStorage` (`livequiz:player:${code}`) |
| Synchronized question round | `HostLiveStage` + `PlayerArena` (`OptionGrid`, `CountdownTimer`) | `host:start`, `question:show`, `question:host_show`, `player:answer`, `question:progress` | `RoomEngine.startGame`, `submitAnswer`, `calculateQuestionScore` | `LiveRoom.submissions` map + monotonic `performance.now()` |
| Reveal, podium & Host again | `HostLiveStage`, `PlayerArena` (`LeaderboardTable`) | `host:end_question`, `host:next`, `question:reveal`, `player:round_result`, `game:finished`, `player:game_finished` | `RoomEngine.closeActiveQuestion`, `nextQuestion`, `sortLeaderboard` | `PlayerRecord` cumulative totals + `quizId` handoff to `POST /api/rooms` |
| Moderation & room exit | `HostLiveStage` roster + `PlayerArena` | `host:kick`, `host:close_room`, `player:kicked`, `room:closed` | `RoomEngine.kickPlayer`, `closeRoom`, `cleanupExpiredRooms` | `PlayerRecord.kicked = true`, timer disposal, socket index cleanup |
| Reconnect, takeover & late join | `HostLiveStage`, `PlayerArena` (`connect` listener) | `host:join`, `player:join` (`sessionToken`), `session:replaced`, `room:status`, `room:lobby_update` | `RoomEngine.joinHost`, `joinPlayer` (rejoin path), `handleDisconnect`, `maybeAutoClose` | `socketIndex` 1:1 binding, `playerIdByToken`, `firstEligibleQuestionIndex` |
| Share link & QR origin | `QrShareCard` | `GET /api/host/status` (`publicBaseUrl`) | `http-app.ts` reads `PUBLIC_URL` | none (derived per render) |
| Abuse limits | `PasscodeGate`, `PlayerJoin`, `PlayerArena` | `429` / `RATE_LIMITED` acks | Passcode limiter (`http-app.ts`), socket sliding window (`socket-gateway.ts`), `MAX_ACTIVE_ROOMS` (`RoomEngine.createRoom`) | In-memory maps pruned on disconnect and on the cleanup sweep |

---

## 9. Screen state machines

Each live page is a single reducer. The ack's hydration **replaces** state; server events **patch** it. These tables are the source of truth for which view renders.

### 9.1 `PlayerArena` (`/play/:code`)

| View | Entered when | Renders | Leaves to |
|------|--------------|---------|-----------|
| `connecting` | Mount with a stored session, or socket `disconnect` before the first hydration | Spinner, "Connecting..." | Any view, via hydration |
| `lobby` | Hydration or `room:status` with `phase: LOBBY` | §3.2 lobby card | `question` on `question:show` |
| `question` | `question:show` / hydration with `activeQuestion` and `hasAnsweredCurrent: false` | Prompt, `OptionGrid`, countdown | `submitting` on tap; `timeUp` at local 0; `reveal` on `player:round_result` |
| `submitting` | Tap or keypress sent | Grid disabled, chosen option pulsing | `locked` on ack ok or `ALREADY_ANSWERED`; `timeUp` on `ANSWER_WINDOW_CLOSED`; `question` on `RATE_LIMITED` (after 1 s) |
| `locked` | Ack ok, or hydration with `hasAnsweredCurrent: true` | Chosen option highlighted, "Answer locked in" | `reveal` |
| `timeUp` | Local countdown reached 0 without an answer, or `ANSWER_WINDOW_CLOSED` | "Time's up, waiting for results..." | `reveal` |
| `reveal` | `player:round_result`, or hydration with `lastRoundResult` | §5.3 banner | `question` on the next `question:show`; `final` on `player:game_finished` |
| `final` | `player:game_finished`, or hydration with `finalResult` | §5.4 final card | none (terminal) |
| `exit` | `player:kicked`, `room:closed` (non-final), `ROOM_NOT_FOUND`, `PLAYER_KICKED` | Exit screen (§6 table) | `/join` |
| `replaced` | `session:replaced` | Takeover screen | Any view, via **Play here instead** (rejoin) |

The connection banner ("Reconnecting...") is an overlay, not a view. It disables the grid in any view without discarding state.

### 9.2 `HostLiveStage` (`/host/live/:code`)

| View | Entered when | Renders |
|------|--------------|---------|
| `noToken` | No `livequiz:host:${code}` in sessionStorage | Recovery card, **Back to dashboard** |
| `connecting` | Token present, awaiting the `host:join` ack | Spinner |
| `lobby` | `phase: LOBBY` | §2.2 join header + roster + **Start quiz** |
| `active` | `question:host_show` or hydration `activeQuestion` | §4.2 stage + **End question** + players drawer |
| `reveal` | `question:reveal` or hydration `reveal` | §5.2 histogram + Top 10 + **Next question** / **Show final results** |
| `finished` | `game:finished` or hydration `finished` | §5.4 podium + standings + **Host again** |
| `gone` | `ROOM_NOT_FOUND` / `UNAUTHORIZED_HOST` on join, or `room:closed` | "Room no longer exists" + **Back to dashboard** |
| `replaced` | `session:replaced` | Takeover card + **Host from this tab instead** |

`room:lobby_update` patches the roster in every view. `question:progress` patches counters only in `active`, and only when `questionIndex` matches.

---

## 10. Accessibility checklist (per screen)

- **Landmarks:** each page has one `<main>` and one `<h1>` (dashboard: "Your quizzes"; player question: the prompt is an `<h2>` under a visually hidden `<h1>` "Question 3 of 10").
- **Focus management:** after a view change (lobby to question to reveal), focus moves to the new view's heading (`tabIndex={-1}`), so screen-reader users hear the change. Focus is never moved while the user is typing.
- **Live regions:** one polite region per page for status changes ("Answer locked in", round result, "Reconnecting..."). The countdown is **not** live-announced every second; it announces at 10 s and 5 s remaining only.
- **Option buttons:** accessible name `"Option A: Mars"`; shape icons are `aria-hidden`. After locking, the chosen button gets `aria-pressed="true"` and every button gets `aria-disabled="true"`.
- **Touch targets:** at least 44×44 px everywhere, and option buttons at least 64 px tall on mobile with 12 px gaps.
- **Contrast:** option colors are paired with white or near-black text chosen per color to reach at least 4.5:1. The amber option uses dark text.
- **Zoom:** layouts reflow at 200% zoom and at 320 px width without horizontal scrolling. Long prompts wrap, never truncate.
- **Reduced motion:** all non-essential animation is disabled under `prefers-reduced-motion: reduce`.
- **Color independence:** correct and incorrect states use an icon (check or cross) plus text, not color alone.

---

## 11. Engagement and polish

Everything here is presentation on top of the rules above: scoring, ranking and the prd §8 decisions are unchanged (architecture ADR-010).

### 11.1 Streaks, rank movement and round highlights
- **Player reveal:** after the result line, a flame chip shows `"3 in a row"` when the streak is 2 or more, and a chip shows `"Up 2 places"` (green) or `"Down 1 place"` (red) when the rank moved. Nothing shows for no movement or on a player's first ranked reveal.
- **Host reveal:** two callouts above the leaderboard: `"12 of 20 got it right"` and `"Fastest: Priya 1.42s"` (or `"Nobody got this one"`). Leaderboard rows show `▲2` / `▼1` beside the rank (with screen-reader text "up 2") and a flame with the streak count when it is 2 or more.
- **Avatars:** every player gets a coloured initial bubble whose colour is derived from the name, used in the lobby roster, leaderboard and podium. Purely decorative (`aria-hidden`); the name is always shown as text.

### 11.2 Final screen
- **Staged podium (host):** when a game finishes live, the podium is laid out 2nd–1st–3rd and revealed 3rd, then 2nd, then 1st, 1.5 s apart, with a **Reveal all** button. The full standings and awards appear with 1st place. Reloading the final screen, or `prefers-reduced-motion`, shows everything at once.
- **Confetti:** fires on the host when 1st place is revealed, and on a player's phone if they finished in the top 3 (`"Champion!"` / `"You made the podium!"`). Not shown under reduced motion.
- **Awards (host):** three cards: **Fastest finger** (fastest correct answer of the game), **Longest streak** (needs 2 or more), **Toughest question** (lowest correct percentage). Each has a friendly empty text when nobody qualifies.
- **Personal stats (player):** best streak and fastest correct answer under the final placement.
- **Download results (CSV):** host button exporting rank, name, score, correct count, total questions, correct response time and streak. UTF-8 with BOM and CRLF so Excel opens names correctly; names starting with `=`, `+`, `-`, `@` are prefixed with `'` to prevent spreadsheet formula injection.

### 11.3 Sound
- Short synthesized cues (WebAudio, no files): player join (host lobby), question start, last-5-seconds ticks and a time-up buzz (host), reveal, correct/wrong (player), and a fanfare on the final podium.
- A speaker toggle sits in the host header and in the player lobby/reveal header. **Default: on for the host screen, off for players** (a room full of beeping phones is noise). The choice persists per role in `localStorage`. Audio starts only after the first tap or key press (browser autoplay rules), and failures are silent.

### 11.4 Host stage extras
- **Full screen** button and `F` shortcut (hidden where the Fullscreen API is unavailable); the shortcuts help lists N, P and F.
- **Browser tab titles** follow the screen (`"Lobby K7M9PQ · LiveQuiz"`, `"Q3 · K7M9PQ · LiveQuiz"`, `"Final results · ..."`), so a host with many tabs can find the live one.

### 11.5 Quiz import and export (dashboard)
- **Export** on each quiz card downloads `<title>.livequiz.json`: `{ format: "livequiz.quiz", version: 1, exportedAt, quiz: { title, questions[] } }`, with questions in order and no ids or timestamps.
- **Import quiz** in the header accepts that file, or a bare `{ title, questions }` object. Unknown fields are dropped, and content is validated with the same `quizInputSchema` as the API before it is sent, so errors read like `"This quiz can't be imported: Options must be unique (questions › 1 › options)."` Files over 256 KB, non-JSON and files without questions are rejected with their own messages. A successful import shows `Imported "<title>".` and puts the quiz at the top of the list.

### 11.6 Page shell
- Favicon, `theme-color`, `color-scheme: dark` and a description meta tag in `index.html`.

