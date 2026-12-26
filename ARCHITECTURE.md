# Architecture

```mermaid
flowchart LR
  subgraph Instance["Node instance (1 or more)"]
    R[Runner: bowls if it holds the lease]
    H[WebSocket hub: scorecard and last 3000 balls in memory]
    A[REST API]
    W[AI workers: commentary, summary, push]
  end
  R -- "1. one transaction: ball, position, points" --> DB[(Postgres)]
  R -- "2. publish after commit" --> B{{Event bus: in-process + Redis}}
  B --> H
  H -- "ball, commentary, chat, over_end" --> F[Fans: React PWA]
  F -- "predict, chat, ask" --> A
  A --> DB
  A --> B
  R -. "3. after the ball is out" .-> W
  W -. "validated text" .-> B
  W <-.-> L[Groq, then Gemini]
```

## The main idea

The balls are the only truth. `shared/engine.ts` folds stored balls into a scorecard, and the same code runs in the server, in a restarted server, and in the browser. There is no second copy of the score to drift. The tests play 200 random games and compare each innings with an independent tally.

## Data model

| Table | Key | Holds |
|---|---|---|
| `users` | `id`, unique `email` | scrypt password hash, `role` (`fan` or `admin`) |
| `matches` | `id` | `last_seq`, the latest started over (`pos_*`), the simulator lease |
| `balls` | `(match_id, seq)` | the full ball as JSON, plus `game`, `innings`, `over` |
| `predictions` | `(match_id, game, innings, over, user_id)` | bucket, points. The key itself forbids a second prediction |
| `chat` | `id` | messages that passed moderation |
| `summaries` | `(match_id, game, innings)` | innings summary and 3 highlights |
| `push_subs`, `settings` | | push subscriptions, push signing keys |

`seq` rises by 1 for every delivery for the life of a match. The demo loops, so `game` says which loop a ball belongs to. `over` starts at 1, in balls and in predictions.

## How a reconnecting fan gets missed balls

1. The client reconnects to `/ws?matchId=demo&since=<last seq>`, waiting a little longer after each failure, with a random part so that everyone does not return at once.
2. The hub sends every ball after `since` from memory, then adds the socket to the room. Both happen in one synchronous step, so no live ball can slip in between: no gap, no repeat, always in order.
3. If the hub itself misses a ball from Redis, the next `seq` shows the gap, and it reads the missing balls from Postgres before sending anything newer.
4. The browser checks `seq` too and reconnects rather than draw across a gap.

The live window is the last 3000 balls, about two hours. A client further behind is told `truncated: true` and reloads the scorecard. The whole history can be read with `GET /balls?since=&limit=`.

## Predictions

The first ball of an over and a prediction for that over both lock the same `matches` row, so they take turns: a prediction is stored before the over starts, or refused with 409. Points are written in the transaction that stores the over's last ball, and only where they are still empty. An over cut short by the end of the innings is scored on what was bowled. An over never bowled scores nothing. Any over that has not started can be predicted; the UI offers the next one.

## How the AI is stopped from inventing stats

| Feature | What the model does | What stops an invention |
|---|---|---|
| Ask the match | Turns the question into one of 24 named queries | It never sees a score or writes an answer. Code computes the answer from the balls. Predictions, other matches and unknown players are refused |
| Commentary | Writes a line from one ball's fields | The line is dropped if it has a number, name or event that is not in the ball, or a word such as "fifty" or "consecutive". The template line stays |
| Summary | Rewords highlights that code chose | Every number and name is checked against the same facts, or the template is used |
| Moderation | Answers allow or block | The message is passed as data. A word list runs first and still works if the model is down |

The name check cannot recognise every possible name at the start of a sentence. It knows both squads and a list of famous players.

## Trade-offs

- **AI commentary is batched.** The demo bowls about 34,000 balls a day, far more than a free AI quota. Every ball leaves with an instant template line, and one call every 15 seconds upgrades the recent ones, only while someone is watching and within a daily limit. The ball is never delayed.
- **One process does everything.** One service and one link are simpler to run. The lease lets several copies run without bowling twice. If the bowling instance crashes, the feed pauses for about 8 seconds while the lease runs out, and no ball is lost; on a normal restart it hands over at once.
- **Old balls are pruned on the free deployment.** 500 MB would fill in about two weeks, so `BALLS_KEEP=50000` keeps roughly the last day and a half of the looping demo. Points and summaries are kept. Without the setting, every ball is kept.
- **Serverless mode** (`SERVERLESS=1`, automatic on Vercel). The process is frozen when nobody is connected, so time is taken from the balls, not from a timer: a visitor's first request bowls what fell due, at the times it was due. After more than a minute of quiet the match resumes from one minute back. Without Redis, instances share events through a small Postgres table that each one with fans reads four times a second. `LISTEN/NOTIFY` was tried first: frozen instances never closed their direct connections, and the database ran out of them. An open socket uses the free quota, so a hidden tab disconnects after a minute and an untouched one after 45 minutes. Database connections die during a freeze, so a late heartbeat makes the instance open new ones, and Postgres itself ends a transaction left open by a frozen instance.
- **Redis is not trusted for correctness.** It only carries events quickly. Order and gaps are settled by `seq` and Postgres.
- **The leaderboard is a SQL query** at the end of each over. That is right for thousands of predictions, not for millions.

## What breaks first at 100,000 fans

1. **Fan-out from one process.** Each ball becomes 100,000 socket writes on one CPU core, and one second is the limit. Messages are encoded once and shared, but this still needs several hub instances behind a load balancer, which the Redis bus already supports. We have measured 50 clients, not 100,000.
2. **Everyone reconnecting at once** after a deploy. Replay comes from memory rather than the database, and clients spread their retries. The first page load would need a CDN and a cached scorecard.
3. **Chat.** Every message goes to every fan, so sends grow with fans times messages. It would need sampling or rooms.
4. **Predictions.** Tens of thousands of writes land in the same few seconds. Next steps are a queue in front of Postgres and a Redis sorted set for the leaderboard.
