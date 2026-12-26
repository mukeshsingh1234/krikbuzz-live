# Krikbuzz Live

A real-time cricket match centre: live scoreboard, ball-by-ball commentary, over predictions, fan chat and "Ask the match". A built-in simulator keeps the `demo` match live all the time.

**Live link:** https://krikbuzz-live-nine-rho.vercel.app

## Test logins

| Role | Email | Password |
|---|---|---|
| Fan | `fan@krikbuzz.test` | `fan-demo-123` |
| Admin | `admin@krikbuzz.test` | `admin-demo-123` |

These are public on purpose. They come from `.env.example`. An admin can only steer the simulated match, for example force the next ball to be a wicket.

## Setup

You need Node 24 or newer. No database is needed: without `DATABASE_URL` the app uses an embedded Postgres in `./data`.

```bash
npm install
cp .env.example .env     # add GROQ_API_KEY or GEMINI_API_KEY for AI
npm run build
npm start                # http://localhost:4000
```

For development, run `npm run dev` and `npm run dev:web` in two terminals.

With real Postgres and Redis, and two instances:

```bash
docker compose up -d
export DATABASE_URL=postgres://krikbuzz:krikbuzz@localhost:55432/krikbuzz REDIS_URL=redis://localhost:56379 JWT_SECRET=dev
PORT=4000 npm start &  PORT=4001 npm start &
node scripts/load.ts http://localhost:4000 http://localhost:4001
```

### Tests

```bash
npm test             # unit and contract tests, no services needed
npm run typecheck
npm run test:load    # 50 clients against a running server, 30 seconds
```

### Deploy

**Vercel (free plan).** `vercel.json` has everything except the database and secrets.

```bash
npx vercel link
npx vercel integration add neon       # free Postgres; sets DATABASE_URL
npx vercel env add JWT_SECRET         # also ADMIN_*, FAN_*, BALLS_KEEP and an AI key, see .env.example
npx vercel --prod
```

Vercel stops the server when no request or socket is open. The match does not notice: the first visitor makes the server bowl the balls that fell due, up to one minute's worth, before it answers. Vercel also ends each socket after 5 minutes, and the client reconnects with its last `seq`.

**An always-on server.** `Dockerfile` runs anywhere, and `render.yaml` is a Render blueprint for the free plan with an outside Postgres.

## API

Errors are `{ "error": "message", "code": "short_code" }`. Send `Authorization: Bearer <token>` where a login is needed.

| Endpoint | Login | Notes |
|---|---|---|
| `GET /api/health` | | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email,password,name}` | | 201, `{ token, user }` |
| `POST /api/auth/login` `{email,password}` | | `{ token, user }` |
| `GET /api/matches`, `GET /api/matches/:id` | | list; full scorecard |
| `GET /api/matches/:id/balls?since=<seq>` | | `{ balls }`. Add `limit` to page through all history |
| `WS /ws?matchId=<id>&since=<seq>` | | missed balls, then live. Without `since`: live only |
| `POST /api/matches/:id/predictions` `{innings,over,bucket}` | fan | 201; 409 `locked` or `duplicate`. `over` starts at 1 |
| `GET /api/matches/:id/leaderboard` | | all loops of the match; `?scope=game` for the current one |
| `POST /api/matches/:id/chat` `{text}` | fan | 201; 422 blocked; 429 over 5 in 10 seconds |
| `POST /api/matches/:id/ask` `{question}` | | `{ answer, answered, intent }` |
| `POST /api/matches/:id/simulate` `{action,outcome}` | admin | `start` (default), `stop` (not for `demo`), or `ball` with an outcome |

Other socket messages: `hello`, `commentary`, `over_end`, `chat`, `summary`, `viewers`.

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | Auth and roles | Done. Role is read from the database on every request |
| M2 | Live feed and scorecard | Done |
| M3 | Realtime and replay | Done. Two checks at once from GitHub, 100 clients on the live link, 34 of them reconnecting: no gaps, 99% of balls within 0.4 seconds, slowest 0.71 |
| M4 | Predictions | Done |
| M5 | Chat, rate limit, moderation | Done. Word list always; AI check with a key |
| M6 | Commentary and Ask | Done. **Not yet tried against a real AI provider**: tests use a stand-in model |
| M7 | Mobile UI, states, accessibility basics | Done |
| G1 | Two instances with Redis | Done, checked locally. The live site shares events over Postgres instead |
| G2 | Innings summary with 3 highlights | Done. AI wording needs a key |
| Bonus | Offline scorecard (PWA) | Done, checked in Chrome |
| Bonus | Wicket push notifications | Built. Delivery to a real device not checked yet |
| Bonus | Voice questions | Built. Not checked with a real microphone. Needs a browser with speech recognition, such as Chrome |

The teams and players are fictional, so no real player is given invented statistics.

## AI usage log

**In the product**

| Where | Model | Purpose |
|---|---|---|
| Commentary | Groq `openai/gpt-oss-20b`, then Gemini `gemini-3.1-flash-lite` | One line per ball, several balls per call |
| Ask the match | same | Turns a question into a query; code writes the answer |
| Chat moderation | same | Allow or block |
| Innings summary | same | Rewords highlights chosen by code |

The checks on each are in [ARCHITECTURE.md](ARCHITECTURE.md#how-the-ai-is-stopped-from-inventing-stats).

**In development**

| Tool | Used for |
|---|---|
| Claude Code (Claude Opus 5.6) | Wrote the code, tests and documents from the project brief, and ran the checks above |
