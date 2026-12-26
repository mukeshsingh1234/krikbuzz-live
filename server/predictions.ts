import { BUCKETS, pointsFor } from '../shared/engine.ts';
import type { Ball, Bucket } from '../shared/engine.ts';
import type { Db, Query } from './db.ts';
import { HttpError } from './errors.ts';

export async function predict(db: Db, matchId: string, userId: string, body: any) {
  const { innings, over, bucket } = body ?? {};
  if (innings !== 1 && innings !== 2) throw new HttpError(400, 'invalid_innings', 'innings must be 1 or 2.');
  if (!BUCKETS.includes(bucket)) throw new HttpError(400, 'invalid_bucket', 'bucket must be 0-5, 6-10 or 11+.');
  return db.tx(async (q) => {
    // The simulator updates this same row in the transaction that stores an over's first
    // ball. The shared lock makes the two take turns: a prediction is in before it, or refused.
    const [m] = await q.query('SELECT * FROM matches WHERE id=$1 FOR SHARE', [matchId]);
    if (!m) throw new HttpError(404, 'not_found', 'No such match.');
    if (!Number.isInteger(over) || over < 1 || over > m.overs) throw new HttpError(400, 'invalid_over', `over must be from 1 to ${m.overs}.`);
    const open = innings > m.pos_innings || (innings === m.pos_innings && over > m.pos_over);
    if (!open) throw new HttpError(409, 'locked', 'That over has already started, so predictions for it are locked.');
    const [row] = await q.query(
      `INSERT INTO predictions (match_id, game, innings, over, user_id, bucket) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING RETURNING game, innings, over, bucket, points`, [matchId, m.pos_game, innings, over, userId, bucket]);
    if (!row) throw new HttpError(409, 'duplicate', 'You have already predicted that over.');
    return row;
  });
}

/** Runs in the transaction that stores the over's last ball. "points IS NULL" makes a repeat harmless. */
export async function scoreOver(q: Query, ball: Ball, runs: number): Promise<void> {
  const p = (b: Bucket) => pointsFor(b, runs);
  await q.query(
    `UPDATE predictions SET over_runs=$5, points=CASE bucket WHEN '0-5' THEN $6::int WHEN '6-10' THEN $7::int ELSE $8::int END
     WHERE match_id=$1 AND game=$2 AND innings=$3 AND over=$4 AND points IS NULL`,
    [ball.matchId, ball.game, ball.innings, ball.over, runs, p('0-5'), p('6-10'), p('11+')]);
}

/** game null means every loop of the match added together. */
export async function leaderboard(q: Query, matchId: string, game: number | null, limit = 50) {
  const rows = await q.query(
    `SELECT p.user_id AS "userId", u.name, COALESCE(sum(p.points),0)::int AS points, count(*)::int AS predictions,
            count(*) FILTER (WHERE p.points=10)::int AS correct
     FROM predictions p JOIN users u ON u.id=p.user_id
     WHERE p.match_id=$1 AND ($2::int IS NULL OR p.game=$2)
     GROUP BY p.user_id, u.name ORDER BY points DESC, correct DESC, min(p.created_at) LIMIT $3`, [matchId, game, limit]);
  let rank = 0;
  return rows.map((r, i) => {
    if (i === 0 || r.points !== rows[i - 1]!.points) rank = i + 1;
    return { rank, ...r };
  });
}
