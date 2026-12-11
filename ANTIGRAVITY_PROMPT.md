You are building **LiveQuiz**, a live, host-led multiplayer quiz web app for up to 50 players per room, from a complete written specification. Build the whole thing end to end in this workspace: server, database, real-time layer, React client, and tests. Finish with a production build that runs.

## 1. Source of truth (read all four files fully before writing any code)

- `docs/prd.md`: requirements (FR-1 to FR-11), scoring rules, non-goals (§7), product decisions (§8), release checklist (§9), and the fix log (§10).
- `docs/features.md`: every screen, UI message, error message, edge case (§7), screen state machines (§9), and accessibility checklist (§10).
- `docs/architecture.md`: module layout, import rules, constants, ports, the `LiveRoom` data model, engine invariants (§4.5), **step-by-step engine algorithms (§4.6)**, broadcast matrix (§4.7), name normalization (§4.8), SQLite schema and queries (§5), HTTP contract (§6), Socket.IO protocol and payloads (§7), timing and rate limiting (§8), client architecture (§9), config, build and logging (§10), and failure modes (§11).
- `docs/plan.md`: the implementation plan. Tasks 1 to 10, in order, with the tests to write in each.

If two docs disagree:
- architecture.md §4 to §8 wins for server logic and payloads.
- features.md wins for UI text and behaviour.
- prd.md §10 records decisions that override any older wording.

Do not invent behaviour the docs already define. When the docs are silent, pick the simplest option consistent with them and record it in `docs/IMPLEMENTATION_NOTES.md`.

**Product decisions:** use the v1 defaults in prd.md §8 exactly:
- the answer locks on the first tap
- late joins are allowed
- no pre-read countdown
- totals are hidden until the reveal

## 2. Environment

1. Run `node --version`. If it is below 24.0.0, stop and tell me. The project depends on the built-in `node:sqlite`.
2. The workspace has no git repository yet. Run `git init` and create `.gitignore` (`node_modules`, `dist`, `data`, `.env`, `*.sqlite*`).
3. Use exactly the stack in architecture.md §2. Do not substitute any library (no better-sqlite3, Prisma, Redux, Next.js, react-router, or Redis).

## 3. How to work

Execute `docs/plan.md` Task 1 through Task 10 in order. For every task:

1. Write the tests listed in that task first, including the extra bullets in its Step 1, not only the code samples.
2. Run them and confirm they fail for the expected reason.
3. Implement against the referenced architecture/features sections. For engine work, follow architecture.md §4.6 step by step: same check order, same helpers, same broadcast calls.
4. Run that task's tests until they pass, then run `npm run typecheck` and the **full** `npm test`. Fix any regressions before moving on.
5. Commit with the message given in the plan.

Rules:
- Never weaken, skip, or delete a test to make it pass. If you believe a test in the plan is wrong, stop and explain why instead of changing it.
- Never mark a task done without showing the passing test output.
- Keep all `RoomEngine` methods synchronous, returning `Result<T>`. Call `assertInvariants(room)` (architecture.md §4.5) in engine tests after every step.
- Respect the import matrix (architecture.md §3). `src/domain` must not import Express, Socket.IO, `node:sqlite`, or React. The client must not import `src/domain/room-code.ts`.
- Server-side relative imports use explicit `.js` extensions (NodeNext).

## 4. Non-negotiable behaviours (check each one explicitly before you finish)

1. No payload sent during `QUESTION_ACTIVE` contains `correctIndex`, `isCorrect`, `pointsAwarded`, or a total that includes the open question.
2. Points are computed when the answer arrives (server `performance.now()`, 500 ms grace, clamped elapsed). They are committed to player totals only in `closeActiveQuestion`.
3. Auto-close ("all connected non-kicked players answered, with at least 1 connected") is re-checked after every accepted answer, disconnect, and kick. A round can never close twice.
4. One live socket per identity: a rejoin rebinds and sends `session:replaced` to the old socket. `handleDisconnect` ignores sockets that are no longer bound.
5. 50 players max. The 51st gets `ROOM_FULL` (checked before the duplicate-name check). Rejoining at 50/50 works.
6. Display names follow architecture.md §4.8 exactly; duplicates are detected with `normalizeName` (NFKC + lowercase).
7. `hostToken` uses `safeEqualToken`; `HOST_PASSCODE` uses `safeEqualSecret`. Never log tokens or the passcode.
8. Players get `room:status`; only the host gets `room:lobby_update` with the roster.
9. All user text is rendered as React text. No `dangerouslySetInnerHTML` anywhere.
10. The starter quiz is seeded once per database (`app_meta.starter_seeded`).

## 5. Scope limits

Build everything in the docs and nothing in prd.md §7 (no accounts, teams, media, other question types, clustering, analytics, or payments). Do not add extra features, pages, or settings. If something seems missing, write it in `docs/IMPLEMENTATION_NOTES.md` as a suggestion rather than building it.

## 6. Stop and ask me if

- Node is below 24, or an `npm install` fails in a way that needs a different library or version than the docs name.
- A requirement in the docs is impossible as written or contradicts itself.
- You would need to change any doc's behaviour or payload shape.
- You would need a network service, API key, or account of any kind. None should be needed.

## 7. Final verification (all required before you report done)

1. `npm run typecheck && npm test && npm run build`. All must exit 0. Paste the summary lines, including the test count.
2. The 50-player integration test (`tests/integration/fifty-player-quiz.test.ts`) passes in under 10 seconds.
3. Start the production server with `npm start`, then check:
   - `GET /api/health` returns `{ "ok": true }`
   - `GET /host/live/ABCDEF` serves `index.html`
   - `GET /api/nope` returns a JSON 404
4. Browser walkthrough using the built-in browser against the running server:
   1. Open `/`. The starter quiz is listed.
   2. Create a 2-question quiz in the editor and save it.
   3. Click **Host live**. The lobby shows the code, QR code, copy link and the localhost warning.
   4. In two more tabs, join via `/join/<CODE>` as "Priya" and "Alex". Confirm that joining as " alex " is rejected.
   5. Start the game. Answer in both player tabs (one right, one wrong) and check the host counter and the auto-close.
   6. Check the reveal screens on host and players, refresh one player tab during the reveal (it must redraw the same reveal), then go to the next question and on to the final results and podium.
   7. Take screenshots of the host lobby, host reveal, player question, player reveal, and final podium.
5. Walk through prd.md §9 items 1 to 4 and features.md §7 (edge-case matrix). For each row, name the test that covers it, or write "manual" with how you checked it.

## 8. Final report

End with:
- what was built (file tree under `src/` and `tests/`)
- the verification output from §7
- the screenshots
- every judgment call or deviation, also written to `docs/IMPLEMENTATION_NOTES.md`
- anything left unverified, stated plainly

Also add a `README.md` with setup, `npm run dev` (including LAN play via `PUBLIC_URL` and `vite --host`), `npm start`, the env vars from architecture.md §10.1, and how to run the tests.
