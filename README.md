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

## Running tests and typechecks

```bash
npm run typecheck
npm test
```
