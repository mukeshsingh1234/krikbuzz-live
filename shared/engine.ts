/**
 * The scoring engine. The scorecard is never stored: it is a pure fold over the
 * stored balls, so server, restarted server and browser always agree.
 */
export type ExtraKind = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'run out' | 'stumped';
export type Bucket = '0-5' | '6-10' | '11+';
export const BUCKETS: readonly Bucket[] = ['0-5', '6-10', '11+'];

export interface Ball {
  type: 'ball';
  matchId: string;
  /** Increases by exactly 1 per delivery for the life of the match, across loops. */
  seq: number;
  /** Which loop of the match this ball belongs to, from 1. */
  game: number;
  innings: 1 | 2;
  /** 1-based over number; predictions use the same numbering. */
  over: number;
  /** Legal balls bowled in this over after this delivery (0 if it opened with a wide). */
  ball: number;
  battingTeam: string;
  bowlingTeam: string;
  striker: string;
  nonStriker: string;
  bowler: string;
  /** Runs off the bat. */
  runs: number;
  extras: number;
  extraKind: ExtraKind | null;
  wicket: { kind: WicketKind; player: string; fielder: string | null } | null;
  /** Everything after this ball, so one message is enough to draw the scoreboard. */
  score: { runs: number; wickets: number; overs: string; runRate: number; target: number | null };
  overEnd: boolean;
  inningsEnd: boolean;
  matchEnd: boolean;
  result: string | null;
  /** Epoch ms at which the ball was bowled. */
  ts: number;
  commentary?: string;
  commentaryBy?: 'ai' | 'template';
}

export interface Batter { name: string; runs: number; balls: number; fours: number; sixes: number; out: string | null }
export interface Bowler { name: string; balls: number; runs: number; wickets: number; maidens: number; overRuns: number }
export interface OverSummary { over: number; runs: number; wickets: number; bowler: string; balls: string[] }
export interface Innings {
  number: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: Record<ExtraKind, number>;
  batters: Batter[];
  bowlers: Bowler[];
  overs: OverSummary[];
  fallOfWickets: { wicket: number; score: number; overs: string; player: string }[];
  partnership: { runs: number; balls: number };
  target: number | null;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  closed: boolean;
}
export interface GameState { game: number; seq: number; innings: Innings[]; result: string | null }

export const isLegal = (b: Pick<Ball, 'extraKind'>): boolean => b.extraKind !== 'wide' && b.extraKind !== 'noball';
export const oversText = (legal: number): string => `${Math.floor(legal / 6)}.${legal % 6}`;
export const runRate = (runs: number, legal: number): number => (legal ? Math.round((runs * 600) / legal) / 100 : 0);
export const bucketFor = (runs: number): Bucket => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

/** 10 for the right bucket, 3 for a neighbouring one, otherwise 0. */
export function pointsFor(guess: Bucket, runs: number): number {
  const gap = Math.abs(BUCKETS.indexOf(guess) - BUCKETS.indexOf(bucketFor(runs)));
  return gap === 0 ? 10 : gap === 1 ? 3 : 0;
}

/** Short symbol for the over strip: 4, 6, W, 1wd, 2nb, 1lb, or a dot. */
export function symbol(b: Pick<Ball, 'runs' | 'extras' | 'extraKind' | 'wicket'>): string {
  const total = b.runs + b.extras;
  if (b.wicket) return total ? `${total}W` : 'W';
  if (b.extraKind) return `${total}${{ wide: 'wd', noball: 'nb', bye: 'b', legbye: 'lb' }[b.extraKind]}`;
  return total ? String(total) : '•';
}

export const newGame = (game: number): GameState => ({ game, seq: 0, innings: [], result: null });

export const newInnings = (number: 1 | 2, battingTeam: string, bowlingTeam: string, target: number | null): Innings => ({
  number, battingTeam, bowlingTeam, target,
  runs: 0, wickets: 0, legalBalls: 0,
  extras: { wide: 0, noball: 0, bye: 0, legbye: 0 },
  batters: [], bowlers: [], overs: [], fallOfWickets: [],
  partnership: { runs: 0, balls: 0 },
  striker: null, nonStriker: null, bowler: null, closed: false,
});

function batter(inn: Innings, name: string): Batter {
  let b = inn.batters.find((x) => x.name === name);
  if (!b) inn.batters.push((b = { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: null }));
  return b;
}

/** Folds one ball into the state, in place. A ball from a newer game resets it. */
export function applyBall(state: GameState, b: Ball): GameState {
  if (b.game !== state.game) Object.assign(state, newGame(b.game));
  let inn = state.innings[b.innings - 1];
  if (!inn) {
    const first = state.innings[0];
    inn = newInnings(b.innings, b.battingTeam, b.bowlingTeam, b.innings === 2 && first ? first.runs + 1 : null);
    state.innings[b.innings - 1] = inn;
  }
  const legal = isLegal(b);
  const total = b.runs + b.extras;
  const striker = batter(inn, b.striker);
  batter(inn, b.nonStriker);
  let bowler = inn.bowlers.find((x) => x.name === b.bowler);
  if (!bowler) inn.bowlers.push((bowler = { name: b.bowler, balls: 0, runs: 0, wickets: 0, maidens: 0, overRuns: 0 }));
  let over = inn.overs.at(-1);
  if (!over || over.over !== b.over) {
    inn.overs.push((over = { over: b.over, runs: 0, wickets: 0, bowler: b.bowler, balls: [] }));
    bowler.overRuns = 0;
  }

  inn.runs += total;
  if (legal) inn.legalBalls++;
  if (b.extraKind) inn.extras[b.extraKind] += b.extras;
  // A wide is not a ball faced; a no-ball is.
  if (b.extraKind !== 'wide') striker.balls++;
  striker.runs += b.runs;
  if (b.runs === 4) striker.fours++;
  if (b.runs === 6) striker.sixes++;

  // Byes and leg byes are not charged to the bowler.
  const charged = b.extraKind === 'bye' || b.extraKind === 'legbye' ? b.runs : total;
  bowler.runs += charged;
  bowler.overRuns += charged;
  if (legal) bowler.balls++;

  over.runs += total;
  over.balls.push(symbol(b));
  inn.partnership.runs += total;
  if (b.extraKind !== 'wide') inn.partnership.balls++;

  // Batters cross on odd completed runs. The one run of a wide or no-ball itself is not run.
  const ran = b.runs + (b.extraKind === 'wide' || b.extraKind === 'noball' ? b.extras - 1 : b.extras);
  let on: string | null = b.striker;
  let off: string | null = b.nonStriker;
  if (ran % 2 === 1) [on, off] = [off, on];

  if (b.wicket) {
    inn.wickets++;
    over.wickets++;
    if (b.wicket.kind !== 'run out') bowler.wickets++;
    const { kind, player, fielder } = b.wicket;
    batter(inn, player).out =
      kind === 'caught' ? `c ${fielder} b ${b.bowler}`
      : kind === 'stumped' ? `st ${fielder} b ${b.bowler}`
      : kind === 'run out' ? `run out (${fielder})`
      : `${kind === 'lbw' ? 'lbw ' : ''}b ${b.bowler}`;
    inn.fallOfWickets.push({ wicket: inn.wickets, score: inn.runs, overs: oversText(inn.legalBalls), player });
    inn.partnership = { runs: 0, balls: 0 };
    if (on === player) on = null;
    if (off === player) off = null;
  }
  if (b.overEnd) {
    [on, off] = [off, on];
    if (bowler.overRuns === 0 && inn.legalBalls % 6 === 0) bowler.maidens++;
  }
  inn.striker = on;
  inn.nonStriker = off;
  inn.bowler = b.bowler;
  inn.closed = b.inningsEnd;
  state.seq = b.seq;
  state.result = b.result;
  return state;
}

/** The next over that has not started, which is the one fans should be predicting. */
export function nextOver(state: GameState, maxOvers: number): { innings: 1 | 2; over: number } | null {
  if (state.result) return null;
  const inn = state.innings.at(-1);
  if (!inn) return { innings: 1, over: 1 };
  if (inn.closed) return inn.number === 1 ? { innings: 2, over: 1 } : null;
  const over = (inn.overs.at(-1)?.over ?? 0) + 1;
  if (over <= maxOvers) return { innings: inn.number, over };
  return inn.number === 1 ? { innings: 2, over: 1 } : null;
}
