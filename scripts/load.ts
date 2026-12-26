/**
 * Fan-out check against running servers, in about 35 seconds.
 *   node scripts/load.ts [url ...]     CLIENTS=50 SECONDS=30
 * Clients are spread over the urls. A third of them drop out part-way and reconnect with
 * their last seq. Fails if any client misses, repeats or reorders a ball, or gets it late.
 * Latency is measured from each ball's own ts, so it includes any clock difference with a remote server.
 */
import { WebSocket } from 'ws';

const urls = process.argv.slice(2);
if (!urls.length) urls.push('http://localhost:4000');
const CLIENTS = Number(process.env.CLIENTS ?? 50);
const SECONDS = Number(process.env.SECONDS ?? 30);
const fans = Array.from({ length: CLIENTS }, (_, i) => ({ i, url: urls[i % urls.length]!, seqs: [] as number[], drops: 0 }));
const lags: number[] = [];
const lastAt = new Map<number, number>();
let longestWait = 0;
const firstSeen = new Map<number, number>();
const spread = new Map<number, number>();
let errors = 0;
let ending = false;

function connect(fan: (typeof fans)[number]): WebSocket {
  const since = fan.seqs.length ? `&since=${fan.seqs.at(-1)}` : '';
  const ws = new WebSocket(`${fan.url.replace(/^http/, 'ws')}/ws?matchId=demo${since}`);
  let replayTo = Infinity;
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === 'hello') replayTo = m.lastSeq;
    if (m.type !== 'ball') return;
    fan.seqs.push(m.seq);
    if (m.seq <= replayTo) return;
    const now = Date.now();
    if (lastAt.has(fan.i)) longestWait = Math.max(longestWait, now - lastAt.get(fan.i)!);
    lastAt.set(fan.i, now);
    lags.push(now - m.ts);
    if (!firstSeen.has(m.seq)) firstSeen.set(m.seq, now);
    spread.set(m.seq, now - firstSeen.get(m.seq)!);
  });
  ws.on('error', (e) => { errors++; if (errors < 4) console.error(e.message); });
  ws.on('close', () => { if (!ending && !leaving.has(ws)) errors++; });
  return ws;
}
const leaving = new Set<WebSocket>();
const socks = fans.map(connect);
setTimeout(() => fans.filter((f) => f.i % 3 === 0).forEach((f) => {
  leaving.add(socks[f.i]!);
  socks[f.i]!.terminate();
  f.drops++;
  lastAt.delete(f.i);
  setTimeout(() => { socks[f.i] = connect(f); }, 6000);
}), (SECONDS * 1000) / 3);

setTimeout(() => {
  ending = true;
  socks.forEach((s) => s.close());
  const broken = fans.filter((f) => !f.seqs.length || f.seqs.some((s, i) => i > 0 && s !== f.seqs[i - 1]! + 1));
  const newest = Math.max(...fans.map((f) => f.seqs.at(-1) ?? 0));
  const behind = fans.filter((f) => (f.seqs.at(-1) ?? 0) < newest - 1);
  lags.sort((a, b) => a - b);
  const pct = (p: number) => lags[Math.min(lags.length - 1, Math.floor(lags.length * p))];
  const ok = !broken.length && !behind.length && !errors && (lags.at(-1) ?? Infinity) < 1000;
  console.log({
    clients: CLIENTS, balls: firstSeen.size, deliveries: lags.length, reconnected: fans.filter((f) => f.drops).length,
    clientsWithGaps: broken.length, clientsBehind: behind.length, errors,
    latencyMs: { p50: pct(0.5), p99: pct(0.99), max: lags.at(-1) }, worstSpreadMs: Math.max(...spread.values()), longestWaitMs: longestWait,
  });
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}, SECONDS * 1000);
