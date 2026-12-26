import { oversText, runRate } from '../../shared/engine.ts';
import type { Innings } from '../../shared/engine.ts';
import { TEAMS } from '../../shared/teams.ts';
import type { Llm } from './llm.ts';
import { numbersGrounded, unknownNames, wrongNames } from './guard.ts';

export interface Summary { game: number; innings: 1 | 2; summary: string; highlights: string[]; by: 'ai' | 'template' }

export function summaryFacts(inn: Innings, result: string | null) {
  const bat = [...inn.batters].sort((a, b) => b.runs - a.runs)[0]!;
  const bowl = [...inn.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0]!;
  const over = [...inn.overs].sort((a, b) => b.runs - a.runs)[0]!;
  return {
    team: TEAMS[inn.battingTeam]!.name, opponent: TEAMS[inn.bowlingTeam]!.name, innings: inn.number,
    score: `${inn.runs}/${inn.wickets}`, overs: oversText(inn.legalBalls), runRate: runRate(inn.runs, inn.legalBalls).toFixed(2),
    target: inn.target, result,
    topScorer: { name: bat.name, runs: bat.runs, balls: bat.balls, fours: bat.fours, sixes: bat.sixes },
    bestBowler: { name: bowl.name, wickets: bowl.wickets, runs: bowl.runs, overs: oversText(bowl.balls) },
    biggestOver: { over: over.over, runs: over.runs, bowler: over.bowler },
  };
}

/** Code picks the three highlights. The model may only reword them, and is checked against the same facts. */
export async function summarise(llm: Llm, game: number, inn: Innings, result: string | null): Promise<Summary> {
  const f = summaryFacts(inn, result);
  const base = {
    summary: `${f.team} made ${f.score} in ${f.overs} overs at ${f.runRate} an over.${result ? ` ${result}.` : ''}`,
    highlights: [
      `${f.topScorer.name} top-scored with ${f.topScorer.runs} off ${f.topScorer.balls} balls.`,
      `${f.bestBowler.name} took ${f.bestBowler.wickets} for ${f.bestBowler.runs} in ${f.bestBowler.overs} overs.`,
      `Over ${f.biggestOver.over} was the biggest, with ${f.biggestOver.runs} runs off ${f.biggestOver.bowler}.`,
    ],
  };
  const out = await llm.json(
    `You write a short innings summary for cricket fans. Use ONLY the facts given. Never add a number, name or event that is not there. Write numbers as digits. Do not assume anyone's gender.
Reply as JSON: {"summary": "<two sentences>", "highlights": ["<top scorer>", "<best bowler>", "<biggest over>"]}`,
    { facts: f, draft: base }, { timeoutMs: 10_000, maxTokens: 700 });
  const lines = [out?.summary, ...(Array.isArray(out?.highlights) ? out.highlights : [])];
  const names = [f.team, f.opponent, f.topScorer.name, f.bestBowler.name, f.biggestOver.bowler, 'Over', 'Innings'];
  const good = lines.length === 4 && lines.every((l) =>
    typeof l === 'string' && l.length > 10 && l.length < 400 && numbersGrounded(l, f) && !unknownNames(l, names).length && !wrongNames(l, names).length);
  return { game, innings: inn.number, ...(good ? { summary: lines[0], highlights: lines.slice(1), by: 'ai' as const } : { ...base, by: 'template' as const }) };
}
