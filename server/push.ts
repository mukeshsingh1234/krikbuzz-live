import * as webpush from 'web-push';
import type { Ball } from '../shared/engine.ts';
import { TEAMS } from '../shared/teams.ts';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

// The endpoint is a URL the server will call, so only real browser push services are allowed.
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;

export async function createPush(db: Db) {
  // Keys are made once and kept in the database, so every instance and restart shares them.
  await db.query(`INSERT INTO settings (key, value) VALUES ('vapid', $1) ON CONFLICT DO NOTHING`, [JSON.stringify(webpush.generateVAPIDKeys())]);
  const [row] = await db.query<{ value: { publicKey: string; privateKey: string } }>(`SELECT value FROM settings WHERE key='vapid'`);
  const vapidDetails = { subject: 'https://krikbuzz-live.example', ...row!.value };

  return {
    publicKey: row!.value.publicKey,
    async subscribe(matchId: string, userId: string, sub: any) {
      let url: URL | null = null;
      try { url = new URL(sub?.endpoint); } catch { /* refused below */ }
      const keys = sub?.keys;
      if (url?.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname) || typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string') {
        throw new HttpError(400, 'invalid_subscription', 'That is not a valid push subscription.');
      }
      await db.query(
        `INSERT INTO push_subs (endpoint, user_id, match_id, sub) VALUES ($1,$2,$3,$4)
         ON CONFLICT (endpoint) DO UPDATE SET user_id=$2, match_id=$3, sub=$4`,
        [url.href, userId, matchId, JSON.stringify({ endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } })]);
    },
    async unsubscribe(userId: string, endpoint: unknown) {
      await db.query('DELETE FROM push_subs WHERE user_id=$1 AND endpoint=$2', [userId, String(endpoint)]);
    },
    async wicket(b: Ball) {
      const subs = await db.query<{ sub: webpush.PushSubscription }>('SELECT sub FROM push_subs WHERE match_id=$1', [b.matchId]);
      const body = JSON.stringify({
        title: `WICKET! ${b.wicket!.player} is out`,
        body: `${TEAMS[b.battingTeam]!.name} ${b.score.runs}/${b.score.wickets} (${b.score.overs}). ${b.commentary ?? ''}`,
      });
      await Promise.all(subs.map(({ sub }) => webpush.sendNotification(sub, body, { vapidDetails, TTL: 60, timeout: 10_000 }).catch(async (e) => {
        // The browser dropped this subscription.
        if (e.statusCode === 404 || e.statusCode === 410) await db.query('DELETE FROM push_subs WHERE endpoint=$1', [sub.endpoint]);
        else console.warn('push:', e.statusCode ?? e.message);
      })));
    },
  };
}
