import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { applyBall, newGame } from '../shared/engine.ts';
import type { Ball, GameState } from '../shared/engine.ts';
import type { Bus, Envelope } from './bus.ts';
import type { Db } from './db.ts';

interface Client { ws: WebSocket; alive: boolean }
export interface Room {
  id: string;
  state: GameState;
  /** The newest balls, contiguous by seq, already serialised once for every socket. */
  window: { seq: number; ball: Ball; json: string }[];
  clients: Set<Client>;
  viewers: Map<string, { n: number; at: number }>;
  queue: Promise<void>;
  activeAt: number;
  /** As of the last sync. */
  running: boolean;
}

const MAX_BUFFER = 8 * 1024 * 1024;

export class Hub {
  rooms = new Map<string, Room>();
  /** Called when the last socket of a match leaves this instance. */
  onEmpty: (matchId: string) => void = () => {};
  #db: Db;
  #bus: Bus;
  #replayMax: number;
  #instance: string;
  #wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  #timers: NodeJS.Timeout[] = [];

  constructor(db: Db, bus: Bus, replayMax: number, instance: string) {
    this.#db = db;
    this.#bus = bus;
    this.#replayMax = replayMax;
    this.#instance = instance;
    bus.subscribe((e) => this.#onEvent(e));
  }

  async load(matchId: string): Promise<void> {
    if (this.rooms.has(matchId)) return;
    const room: Room = {
      id: matchId, state: newGame(1), window: [], clients: new Set(), viewers: new Map(), queue: Promise.resolve(), activeAt: 0, running: true,
    };
    await this.#fill(room);
    this.rooms.set(matchId, room);
  }

  async #fill(room: Room): Promise<void> {
    // State first, then the window cut to it: a ball stored between the two reads is
    // left for the gap filler, so both always end on the same seq.
    room.state = await loadState(this.#db, room.id);
    const rows = await this.#db.query<{ data: Ball }>(
      'SELECT data FROM (SELECT seq, data FROM balls WHERE match_id=$1 ORDER BY seq DESC LIMIT $2) t ORDER BY seq', [room.id, this.#replayMax]);
    room.window = rows.filter((r) => r.data.seq <= room.state.seq).map(({ data }) => ({ seq: data.seq, ball: data, json: JSON.stringify(data) }));
  }

  /** Reads balls that other instances stored while this one was asleep or cut off. */
  sync(room: Room): Promise<void> {
    room.queue = room.queue.then(async () => {
      const [m] = await this.#db.query<{ last_seq: number; running: boolean }>('SELECT last_seq, running FROM matches WHERE id=$1', [room.id]);
      if (m) room.running = m.running;
      if (!m || m.last_seq <= room.state.seq) return;
      // Nobody can be mid-feed after so long, so start from a fresh window.
      if (m.last_seq - room.state.seq > 500 && !room.clients.size) return this.#fill(room);
      const missed = await this.#db.query<{ data: Ball }>('SELECT data FROM balls WHERE match_id=$1 AND seq>$2 ORDER BY seq', [room.id, room.state.seq]);
      for (const { data } of missed) if (data.seq === room.state.seq + 1) this.#push(room, data);
    }).catch((e) => console.error('sync:', e.message));
    return room.queue;
  }

  /** Balls after since, from memory. truncated means older ones have left the live window. */
  since(room: Room, since: number): { balls: Room['window']; truncated: boolean } {
    const first = room.window[0]?.seq ?? 1;
    return { balls: room.window.slice(Math.max(0, since + 1 - first)), truncated: since + 1 < first };
  }

  /** True while anyone is watching or calling the API; AI commentary is not worth paying for otherwise. */
  watched(room: Room): boolean {
    return this.viewers(room) > 0 || Date.now() - room.activeAt < 120_000;
  }

  viewers(room: Room): number {
    let n = room.clients.size;
    for (const [id, v] of room.viewers) if (id !== this.#instance && Date.now() - v.at < 15_000) n += v.n;
    return n;
  }

  #onEvent({ matchId, event }: Envelope): void {
    const room = this.rooms.get(matchId);
    if (!room) return;
    if (event.type === 'ball') {
      // Balls are taken strictly one at a time, so filling a gap cannot reorder the feed.
      room.queue = room.queue.then(() => this.#ingest(room, event as unknown as Ball)).catch((e) => console.error('ingest:', e));
      return;
    }
    if (event.type === '_viewers') {
      room.viewers.set(event.instance as string, { n: event.n as number, at: Date.now() });
      return;
    }
    if (event.type === 'commentary') {
      for (const line of event.lines as { seq: number; text: string }[]) {
        const entry = room.window[line.seq - (room.window[0]?.seq ?? 0)];
        if (!entry) continue;
        entry.ball = { ...entry.ball, commentary: line.text, commentaryBy: 'ai' };
        entry.json = JSON.stringify(entry.ball);
      }
    }
    this.#broadcast(room, JSON.stringify(event));
  }

  async #ingest(room: Room, ball: Ball): Promise<void> {
    const last = room.state.seq;
    if (ball.seq <= last) return;
    if (ball.seq > last + 1) {
      const missed = await this.#db.query<{ data: Ball }>(
        'SELECT data FROM balls WHERE match_id=$1 AND seq>$2 AND seq<$3 ORDER BY seq', [room.id, last, ball.seq]);
      for (const m of missed) this.#push(room, m.data);
    }
    this.#push(room, ball);
  }

  #push(room: Room, ball: Ball): void {
    applyBall(room.state, ball);
    const json = JSON.stringify(ball);
    room.window.push({ seq: ball.seq, ball, json });
    if (room.window.length > this.#replayMax) room.window.shift();
    this.#broadcast(room, json);
  }

  #broadcast(room: Room, json: string): void {
    // One shared buffer: the message is encoded once however many fans there are.
    const data = Buffer.from(json);
    for (const c of room.clients) this.#send(c, data);
  }

  #send(c: Client, data: Buffer | string): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    // A client too slow to keep up is cut off; it reconnects with its last seq and loses nothing.
    if (c.ws.bufferedAmount > MAX_BUFFER) return c.ws.terminate();
    c.ws.send(data, { binary: false });
  }

  /** ready runs before a socket joins, so its replay includes everything up to now. */
  attach(server: Server, ready: (room: Room) => Promise<void> = async () => {}, syncMs = 0): void {
    server.on('upgrade', async (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      if (url.pathname !== '/ws') return refuse('404 Not Found');
      const room = this.rooms.get(url.searchParams.get('matchId') ?? '');
      if (!room) return refuse('404 Not Found');
      const raw = url.searchParams.get('since');
      const since = raw === null || raw === '' ? null : Number(raw);
      if (since !== null && (!Number.isSafeInteger(since) || since < 0)) return refuse('400 Bad Request');
      socket.on('error', () => socket.destroy());
      await ready(room).catch((e) => console.error('ready:', e.message));
      if (socket.destroyed) return;
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#join(room, ws, since));
    });
    // A safety net under the bus: if its messages stop, balls still arrive from the database.
    if (syncMs) this.#timers.push(setInterval(() => {
      for (const room of this.rooms.values()) {
        const at = room.window.at(-1)?.ball.ts ?? 0;
        if (room.clients.size && Date.now() - at > 3200) void this.sync(room);
      }
    }, syncMs));
    this.#timers.push(
      setInterval(() => {
        for (const room of this.rooms.values()) for (const c of room.clients) {
          if (!c.alive) { c.ws.terminate(); continue; }
          c.alive = false;
          c.ws.ping();
        }
      }, 25_000),
      setInterval(() => {
        for (const room of this.rooms.values()) {
          if (room.clients.size || room.viewers.get(this.#instance)?.n) void this.#bus.publish({ matchId: room.id, event: { type: '_viewers', instance: this.#instance, n: room.clients.size } });
          if (room.clients.size) this.#broadcast(room, JSON.stringify({ type: 'viewers', count: this.viewers(room) }));
        }
      }, 5000),
    );
  }

  /**
   * Replay and joining happen in one synchronous step. No ball can arrive between
   * reading the window and entering the room, so there is no gap and no duplicate.
   */
  #join(room: Room, ws: WebSocket, since: number | null): void {
    const c: Client = { ws, alive: true };
    ws.on('pong', () => { c.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => { if (room.clients.delete(c) && !room.clients.size) this.onEmpty(room.id); });
    const { balls, truncated } = since === null ? { balls: [], truncated: false } : this.since(room, since);
    ws.send(JSON.stringify({
      type: 'hello', matchId: room.id, node: this.#instance.slice(0, 8), lastSeq: room.state.seq, oldestSeq: room.window[0]?.seq ?? null,
      replay: balls.length, truncated, viewers: this.viewers(room) + 1,
    }));
    for (const b of balls) ws.send(b.json);
    room.clients.add(c);
  }

  close(): void {
    this.#timers.forEach(clearInterval);
    for (const room of this.rooms.values()) for (const c of room.clients) c.ws.close(1001, 'restarting');
    this.#wss.close();
  }
}

/** Rebuilds the scorecard of the game in progress from its stored balls. */
export async function loadState(q: Pick<Db, 'query'>, matchId: string): Promise<GameState> {
  const rows = await q.query<{ data: Ball }>(
    'SELECT data FROM balls WHERE match_id=$1 AND game=(SELECT max(game) FROM balls WHERE match_id=$1) ORDER BY seq', [matchId]);
  return rows.reduce((s, r) => applyBall(s, r.data), newGame(rows[0]?.data.game ?? 1));
}
