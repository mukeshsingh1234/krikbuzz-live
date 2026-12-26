import { applyBall, nextBall, nextOver } from './simulator.ts';
import type { MatchInfo, Outcome } from './simulator.ts';
import { newGame } from '../shared/engine.ts';
import type { Ball, GameState } from '../shared/engine.ts';
import type { Bus } from './bus.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { loadState } from './hub.ts';
import { templateLine } from './ai/commentary.ts';
import { leaderboard, scoreOver } from './predictions.ts';

/**
 * Bowls one match. Every instance runs a runner, but a lease on the match row lets
 * only one bowl; if that instance dies, another takes over when the lease expires.
 */
export class Runner {
  #db: Db;
  #bus: Bus;
  #cfg: Config;
  #match: MatchInfo;
  #onBall: (ball: Ball, state: GameState) => void;
  #watched: () => boolean;
  #state: GameState = newGame(1);
  #loaded = false;
  #holding = false;
  #stopped = false;
  #timer?: NodeJS.Timeout;
  #busy: Promise<unknown> = Promise.resolve();
  #last: Promise<unknown> = Promise.resolve();
  #catching: Promise<number> | null = null;

  constructor(db: Db, bus: Bus, cfg: Config, match: MatchInfo, onBall: (ball: Ball, state: GameState) => void, watched = () => true) {
    this.#db = db;
    this.#bus = bus;
    this.#cfg = cfg;
    this.#match = match;
    this.#onBall = onBall;
    this.#watched = watched;
  }

  start(): void {
    let due = Date.now();
    const loop = async () => {
      let next = Date.now() + this.#cfg.ballMs;
      const turn = async () => {
        if (!this.#cfg.serverless) await this.tick();
        // With no socket here the process can be frozen at any moment, so leave the bowling to
        // instances that have one. Requests still wake the match themselves.
        else if (this.#watched()) next = await this.catchUp();
        else {
          next = Date.now() + 250;
          await this.#release();
        }
      };
      this.#busy = turn().catch((e) => {
        this.#loaded = false;
        console.error(`simulator ${this.#match.id}:`, e.message);
      });
      await this.#busy;
      if (this.#stopped) return;
      // Aim at a fixed beat so slow queries do not stretch the gap between balls.
      due = this.#cfg.serverless ? Math.max(next, Date.now() + 50) : Math.max(due + this.#cfg.ballMs, Date.now());
      this.#timer = setTimeout(loop, due - Date.now());
    };
    void loop();
  }

  /** One at a time, whoever asks: the timer, or a request waking the match up. */
  tick(now?: number): Promise<Ball | null> {
    const run = this.#last.then(() => this.#tick(now));
    this.#last = run.catch(() => {});
    return run;
  }

  /**
   * On a host that freezes the process between requests, bowls the balls that fell due
   * meanwhile, at most `max`. After a longer sleep the match resumes that far back.
   */
  catchUp(max = 24): Promise<number> {
    // The timer and a request can both ask at once; two passes would bowl the same beats twice.
    return (this.#catching ??= this.#catchUp(max).finally(() => { this.#catching = null; }));
  }

  /** Returns when the next ball is due, so the timer stays in step with the balls' own times. */
  async #catchUp(max: number): Promise<number> {
    const { ballMs } = this.#cfg;
    const [row] = await this.#db.query<{ ts: string }>(
      `SELECT data->>'ts' AS ts FROM balls WHERE match_id=$1 ORDER BY seq DESC LIMIT 1`, [this.#match.id]);
    let at = Math.max(Number(row?.ts ?? 0), Date.now() - max * ballMs) + ballMs;
    // Taking over from an instance that went away mid-match: fans here are watching live, so
    // bowl now instead of sending them a ball that is already old.
    const late = Date.now() - at;
    if (this.#watched() && late > 300 && late < 2 * ballMs) at = Date.now();
    // A timer can fire a moment early; without the slack that beat would be skipped.
    for (; at <= Date.now() + 200; at += ballMs) {
      // Another instance is bowling, or has just stopped. Look again soon.
      if (!(await this.tick(Math.min(at, Date.now())))) return Date.now() + 400;
    }
    // A request on an instance without sockets must not keep the lease from one that has them.
    if (!this.#watched()) await this.#release();
    return at;
  }

  /** Gives up the lease at once: the host may freeze this process a moment from now. */
  idle(): void {
    if (this.#cfg.serverless) this.#last = this.#last.then(() => this.#release()).catch(() => {});
  }

  async #release(): Promise<void> {
    if (!this.#holding) return;
    this.#holding = false;
    await this.#db.query('UPDATE matches SET sim_holder=NULL WHERE id=$1 AND sim_holder=$2', [this.#match.id, this.#cfg.instance]);
  }

  async #tick(now = Date.now()): Promise<Ball | null> {
    const { id } = this.#match;
    const ball = await this.#db.tx(async (q) => {
      const [m] = await q.query<{ last_seq: number; forced: Outcome | null; loops: boolean }>(
        `UPDATE matches SET sim_holder=$2, sim_expires=now() + $3 * interval '1 millisecond'
         WHERE id=$1 AND running AND (sim_holder IS NULL OR sim_holder=$2 OR sim_expires < now())
         RETURNING last_seq, forced, loops`, [id, this.#cfg.instance, this.#cfg.leaseMs]);
      if (!m) return null;
      if (!this.#loaded || this.#state.seq !== m.last_seq) {
        this.#state = await loadState(q, id);
        this.#loaded = true;
      }
      const b = nextBall(this.#match, this.#state, Math.random, now, m.forced);
      b.commentary = templateLine(b);
      b.commentaryBy = 'template';
      const after = applyBall(structuredClone(this.#state), b);
      await q.query('INSERT INTO balls (match_id, seq, game, innings, over, data) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, b.seq, b.game, b.innings, b.over, JSON.stringify(b)]);
      // Once an innings ends, the position moves to "nothing started" in the next one.
      const pos = b.matchEnd ? [b.game + 1, 1, 0] : b.inningsEnd ? [b.game, 2, 0] : [b.game, b.innings, b.over];
      await q.query('UPDATE matches SET last_seq=$2, pos_game=$3, pos_innings=$4, pos_over=$5, forced=NULL, running=$6 WHERE id=$1',
        [id, b.seq, ...pos, m.loops || !b.matchEnd]);
      if (b.overEnd) await scoreOver(q, b, after.innings.at(-1)!.overs.at(-1)!.runs);
      return { b, after };
    });
    if (!ball) return null;
    this.#holding = true;
    // Only publish what is committed: a fan can never see a ball that is not stored.
    this.#state = ball.after;
    const told = this.#bus.publish({ matchId: id, event: ball.b as any });
    this.#onBall(ball.b, structuredClone(ball.after));
    await told;
    if (ball.b.overEnd) await this.#overEnd(ball.b, ball.after);
    if (ball.b.matchEnd && this.#cfg.ballsKeep) {
      await this.#db.query('DELETE FROM balls WHERE match_id=$1 AND seq <= $2 AND game < $3', [id, ball.b.seq - this.#cfg.ballsKeep, ball.b.game]);
    }
    return ball.b;
  }

  async #overEnd(b: Ball, state: GameState): Promise<void> {
    await this.#bus.publish({ matchId: b.matchId, event: {
      type: 'over_end', game: b.game, innings: b.innings, over: b.over, runs: state.innings.at(-1)!.overs.at(-1)!.runs,
      next: nextOver(state, this.#match.overs), leaderboard: await leaderboard(this.#db, b.matchId, null, 10),
    } });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await this.#busy;
    // Hand over at once instead of making the next instance wait for the lease to run out.
    await this.#release().catch(() => {});
  }
}
