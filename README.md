# LiveQuiz

Live, host-led multiplayer quiz web platform for up to 50 concurrent players per room. Participants join with a 6-character room code or QR scan and score 500 to 1000 points for correct answers scaled by server-measured response speed.

## Prerequisites

- Node.js `>= 24.0.0` (uses built-in `node:sqlite`)
- npm

## Setup

```bash
npm install
```

## Development

Run the API/Socket.IO server (`3001`) and Vite dev server (`5173`) together:

```bash
npm run dev
```

Vite runs with `--host`, so phones on the same Wi-Fi can join by visiting `http://<your-lan-ip>:5173/join` or by scanning the lobby QR code when `PUBLIC_URL` is set:

```bash
PUBLIC_URL=http://<your-lan-ip>:5173 npm run dev
```

## Production build and run

```bash
npm run build
npm start
```

For LAN play against the production server, pass `PUBLIC_URL`:

```bash
PUBLIC_URL=http://<your-lan-ip>:3001 npm start
```

## Deploy to Render

`render.yaml` is a Render Blueprint: one always-on Node web service (Singapore, closest to a Supabase project in Mumbai) that serves the app, the API and the live game connection from one address.

1. Push this repository to GitHub, GitLab or Bitbucket.
2. In Render: **New → Blueprint**, pick the repository. Render reads `render.yaml`.
3. Fill in the values it asks for: `DATABASE_URL` (Supabase session pooler URL, password URL-encoded), `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and `PUBLIC_URL` (the service's address, e.g. `https://livequiz.onrender.com`; you can set it after the first deploy shows the address).
4. After the first deploy, add that address to Supabase → Authentication → URL Configuration (**Site URL** and **Redirect URLs**) so confirmation and password-reset emails link back to it.

Keep the service at **one instance** and on an **always-on plan** (`starter` or above): live rooms live in the server's memory, so a sleeping instance or a second instance would drop or split games. A redeploy also ends any rooms in progress, so deploy between games. Quizzes and accounts are in Supabase and are unaffected.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | HTTP and Socket.IO listening port |
| `DB_PATH` | `./data/quiz.sqlite` | SQLite database file path |
| `HOST_PASSCODE` | unset | Optional shared secret required for host dashboard and quiz API routes |
| `CORS_ORIGIN` | unset | Allowed origin when serving the SPA from a separate origin |
| `PUBLIC_URL` | unset | Base URL used in lobby share links and QR codes (for example `http://192.168.1.20:3001`) |
| `TRUST_PROXY` | unset | Express `trust proxy` setting (`1`, `true`, `loopback`, etc.) behind reverse proxies |
| `STATIC_DIR` | `dist/client` | Override directory containing the built SPA |
| `DATABASE_URL` | unset | Postgres URL (e.g. Supabase session pooler). When set, quizzes are stored there in a private `livequiz` schema (RLS on, no public grants) instead of SQLite |
| `SUPABASE_URL` | unset | Supabase project URL. With `SUPABASE_PUBLISHABLE_KEY`, turns on host accounts |
| `SUPABASE_PUBLISHABLE_KEY` | unset | Supabase publishable (public) key. Hosts then sign up / log in at `/login` and each sees only their own quizzes; `HOST_PASSCODE` is ignored |

The server reads a `.env` file in the working directory if present (see `.env.example`; `.env` is gitignored).

### Host accounts (Supabase Auth)

- Sign up at `/signup`, log in at `/login`, reset a password at `/login` → *Forgot password?* (the email link opens `/reset-password`).
- Every quiz belongs to the account that created it. Other accounts get `404` for it, and only its owner can open a live room for it. Players never need an account.
- Each new account starts with the sample quiz once.
- In Supabase → Authentication → URL Configuration, add the app's URL (for example `http://localhost:3001` and your LAN/production URL) to **Redirect URLs** so confirmation and reset links return to LiveQuiz. Turn off **Confirm email** under Authentication → Providers → Email if hosts should be logged in straight after sign-up.
- Without the two Supabase variables the app runs exactly as before: one shared quiz list behind the optional `HOST_PASSCODE`.

## Running tests and typechecks

```bash
npm run typecheck
npm test
```
