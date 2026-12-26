import { applyBall, isLegal, newInnings, nextOver, oversText, runRate } from '../shared/engine.ts';
import type { Ball, ExtraKind, GameState, WicketKind } from '../shared/engine.ts';
import { innings as sides } from '../shared/teams.ts';

export const OUTCOMES = ['0', '1', '2', '3', '4', '6', 'W', 'wide', 'noball'] as const;
export type Outcome = (typeof OUTCOMES)[number];
export interface MatchInfo { id: string; teams: [string, string]; overs: number }

const pick = <T>(rng: () => number, table: readonly (readonly [T, number])[]): T => {
  let r = rng() * table.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, weight] of table) if ((r -= weight) < 0) return value;
  return table[0]![0];
};

/**
 * Bowls the next delivery for a state. Pure apart from rng and now: it does not
 * touch the state, and returns the ball complete with the score after it.
 */
export function nextBall(
  match: MatchInfo, state: GameState, rng: () => number = Math.random, now = Date.now(), forced?: Outcome | null,
): Ball {
  const fresh = !!state.result;
  const game = fresh ? state.game + 1 : state.game;
  const cur = fresh ? undefined : state.innings.at(-1);
  const number: 1 | 2 = !cur ? 1 : cur.closed ? 2 : cur.number;
  const { bat, bowl } = sides(match.teams, game, number);
  const inn = cur && !cur.closed ? cur : newInnings(number, bat.code, bowl.code, number === 2 ? cur!.runs + 1 : null);

  // The next two batters who have not been in yet, for an opening or after a wicket.
  const waiting = bat.players.filter((p) => !inn.batters.some((b) => b.name === p.name)).map((p) => p.name);
  const striker = inn.striker ?? waiting.shift()!;
  const nonStriker = inn.nonStriker ?? waiting.shift()!;

  const starting = !inn.overs.length || inn.legalBalls === inn.overs.at(-1)!.over * 6;
  const over = starting ? inn.overs.length + 1 : inn.overs.at(-1)!.over;
  let bowler = inn.bowler!;
  if (starting) {
    const quota = Math.ceil(match.overs / 5) * 6;
    const options = bowl.players.filter(
      (p) => p.bowl && p.name !== inn.bowler && (inn.bowlers.find((b) => b.name === p.name)?.balls ?? 0) < quota);
    // Fewest overs first keeps the quota reachable for the whole innings.
    const used = (n: string) => inn.bowlers.find((b) => b.name === n)?.balls ?? 0;
    const least = Math.min(...options.map((p) => used(p.name)));
    const pool = options.filter((p) => used(p.name) === least);
    bowler = pool[Math.floor(rng() * pool.length)]!.name;
  }

  const skill = bat.players.find((p) => p.name === striker)!.bat;
  const death = over > match.overs * 0.8 ? 1.4 : 1;
  const outcome: Outcome = forced ?? pick<Outcome>(rng, [
    ['0', 33 / skill], ['1', 36], ['2', 8], ['3', 0.6], ['4', 11 * skill * death], ['6', 5 * skill * death],
    ['W', (4.2 * death) / skill], ['wide', 3.5], ['noball', 0.6],
  ]);

  let runs = 0;
  let extras = 0;
  let extraKind: ExtraKind | null = null;
  let wicket: Ball['wicket'] = null;
  const fielder = () => bowl.players.filter((p) => p.name !== bowler)[Math.floor(rng() * 10)]!.name;
  if (outcome === 'W') {
    const kind = pick<WicketKind>(rng, [['caught', 58], ['bowled', 21], ['lbw', 11], ['run out', 7], ['stumped', 3]]);
    wicket = { kind, player: striker, fielder: kind === 'bowled' || kind === 'lbw' ? null : fielder() };
  } else if (outcome === 'wide') {
    extraKind = 'wide';
    extras = rng() < 0.05 ? 5 : 1;
  } else if (outcome === 'noball') {
    extraKind = 'noball';
    extras = 1;
    runs = pick(rng, [[0, 5], [1, 3], [4, 1], [6, 1]]);
  } else {
    runs = Number(outcome);
    // Some singles come off the pad or past the keeper.
    if (!forced && runs === 1 && rng() < 0.06) {
      extraKind = rng() < 0.7 ? 'legbye' : 'bye';
      extras = 1;
      runs = 0;
    }
  }

  const total = inn.runs + runs + extras;
  const wickets = inn.wickets + (wicket ? 1 : 0);
  const legal = inn.legalBalls + (isLegal({ extraKind }) ? 1 : 0);
  const chased = inn.target !== null && total >= inn.target;
  const inningsEnd = wickets === 10 || legal === match.overs * 6 || chased;
  const matchEnd = inningsEnd && number === 2;
  let result: string | null = null;
  if (matchEnd) {
    const margin = inn.target! - 1 - total;
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    result = chased ? `${bat.name} won by ${plural(10 - wickets, 'wicket')}`
      : margin === 0 ? 'Match tied'
      : `${bowl.name} won by ${plural(margin, 'run')}`;
  }
  return {
    type: 'ball', matchId: match.id, seq: state.seq + 1, game, innings: number, over, ball: legal - (over - 1) * 6,
    battingTeam: bat.code, bowlingTeam: bowl.code, striker, nonStriker, bowler, runs, extras, extraKind, wicket,
    score: { runs: total, wickets, overs: oversText(legal), runRate: runRate(total, legal), target: inn.target },
    overEnd: inningsEnd || (isLegal({ extraKind }) && legal % 6 === 0), inningsEnd, matchEnd, result, ts: now,
  };
}

export { applyBall, nextOver };
