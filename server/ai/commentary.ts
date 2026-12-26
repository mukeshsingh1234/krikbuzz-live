import type { Ball } from '../../shared/engine.ts';
import type { Bus } from '../bus.ts';
import type { Llm } from './llm.ts';
import { numbersGrounded, STAT_WORDS, unknownNames, wrongNames } from './guard.ts';

const last = (name: string) => name.split(' ').at(-1)!;

/** An instant line built from the ball itself. Used until, or instead of, the AI line. */
export function templateLine(b: Ball): string {
  const s = last(b.striker);
  const w = last(b.bowler);
  const say = (...lines: string[]) => lines[b.seq % lines.length]!;
  if (b.wicket) {
    const f = b.wicket.fielder ? last(b.wicket.fielder) : '';
    switch (b.wicket.kind) {
      case 'caught': return say(`In the air and taken! ${f} holds on and ${s} has to go.`, `${s} finds ${f}, and ${w} has the breakthrough.`);
      case 'bowled': return say(`Bowled! ${w} knocks over the stumps and ${s} has to go.`, `Through the gate! ${w} gets rid of ${s}.`);
      case 'lbw': return `Struck in front, up goes the finger. ${s} is lbw to ${w}.`;
      case 'run out': return `Mix-up in the middle! ${f} is quick to it and ${s} is run out.`;
      case 'stumped': return `${s} is out of the crease and ${f} whips off the bails.`;
    }
  }
  if (b.extraKind === 'wide') return b.extras > 1 ? `Wide, and it races away to the rope.` : say(`${w} strays down leg. Wide called.`, `Too far outside off, that is a wide.`);
  if (b.extraKind === 'noball') return b.runs ? `${w} oversteps, and ${s} cashes in for ${b.runs}.` : `${w} oversteps. No-ball.`;
  if (b.extraKind) return `Off ${b.extraKind === 'bye' ? 'nothing at all, past the keeper' : 'the pad'}, and they scamper through.`;
  switch (b.runs) {
    case 0: return say(`${w} keeps it tight, no run.`, `${s} defends solidly.`, `Beaten! Good ball from ${w}.`);
    case 1: return say(`${s} nudges it into the gap for a single.`, `Worked away by ${s}, they take one.`);
    case 2: return say(`${s} places it well and they come back for two.`, `Good running, two more to ${s}.`);
    case 3: return `${s} picks the gap and they run hard for three.`;
    case 4: return say(`Cracked away by ${s}! That is four.`, `${s} pierces the field, four runs.`);
    default: return say(`${s} launches ${w} into the stands! Six!`, `Clean as you like from ${s}. That is six!`);
  }
}

export const ballFacts = (b: Ball) => ({
  seq: b.seq, striker: b.striker, nonStriker: b.nonStriker, bowler: b.bowler,
  event: b.wicket ? `WICKET ${b.wicket.kind}` : b.extraKind ?? (b.runs === 4 ? 'FOUR' : b.runs === 6 ? 'SIX' : b.runs ? `${b.runs} run${b.runs > 1 ? 's' : ''}` : 'dot ball'),
  ...(b.wicket ? { out: b.wicket.player, fielder: b.wicket.fielder } : {}),
  ...(b.extras ? { extras: b.extras, runsOffBat: b.runs } : {}),
  score: `${b.score.runs}/${b.score.wickets}`, overs: b.score.overs,
});

/** Accepts an AI line only if it says nothing the ball data does not. */
export function validLine(line: unknown, b: Ball): line is string {
  if (typeof line !== 'string' || line.length < 8 || line.length > 180 || /[\n<>]/.test(line)) return false;
  const { seq: _seq, ...facts } = ballFacts(b);
  if (!numbersGrounded(line, facts) || STAT_WORDS.test(line)) return false;
  const names = [b.striker, b.nonStriker, b.bowler, b.wicket?.fielder ?? ''];
  if (unknownNames(line, names).length || wrongNames(line, names).length) return false;
  if (/\b(six|sixer|maximum)\b/i.test(line) && b.runs !== 6) return false;
  if (/\b(four|boundary)\b/i.test(line) && b.runs !== 4 && !(b.extraKind === 'wide' && b.extras === 5)) return false;
  const saysOut = /\b(wicket|dismissed|departs|caught|stumped|lbw|run out|clean bowled|knocked over|gone|walks back)\b/i.test(line);
  return !(saysOut && !b.wicket);
}

const SYSTEM = `You are a lively cricket commentator. Input: JSON list of deliveries.
Write one line (at most 20 words) for each delivery, using ONLY its own fields.
Never add statistics, milestones, history, crowd facts, shot distances or names that are not in that delivery.
Avoid numbers; the scoreboard shows them. Do not assume anyone's gender: use names.
Reply as JSON: {"lines":[{"seq":<seq>,"text":"<line>"}]}`;

/**
 * Upgrades template lines to AI lines in the background, several balls to a call so
 * that free quotas last. The ball has already been sent: this can never delay it.
 */
export class Commentator {
  #llm: Llm;
  #bus: Bus;
  #everyMs: number;
  #daily: number;
  #save: (matchId: string, lines: { seq: number; text: string }[]) => Promise<void>;
  #pending = new Map<string, Ball[]>();
  #running = new Set<string>();
  #calls = { day: '', n: 0 };

  constructor(llm: Llm, bus: Bus, opts: { everyMs: number; daily: number }, save: (matchId: string, lines: { seq: number; text: string }[]) => Promise<void>) {
    this.#llm = llm;
    this.#bus = bus;
    this.#everyMs = opts.everyMs;
    this.#daily = opts.daily;
    this.#save = save;
  }

  add(b: Ball): void {
    if (!this.#llm.enabled) return;
    const list = this.#pending.get(b.matchId) ?? [];
    list.push(b);
    this.#pending.set(b.matchId, list.slice(-12));
    if (this.#running.has(b.matchId)) return;
    this.#running.add(b.matchId);
    setTimeout(() => void this.flush(b.matchId).finally(() => this.#running.delete(b.matchId)), this.#everyMs).unref();
  }

  async flush(matchId: string): Promise<void> {
    const balls = this.#pending.get(matchId) ?? [];
    this.#pending.delete(matchId);
    const day = new Date().toISOString().slice(0, 10);
    if (this.#calls.day !== day) this.#calls = { day, n: 0 };
    if (!balls.length || this.#calls.n >= this.#daily) return;
    this.#calls.n++;
    const out = await this.#llm.json(SYSTEM, balls.map(ballFacts), { timeoutMs: 10_000, maxTokens: 1500 });
    const lines = balls.flatMap((b) => {
      const text = Array.isArray(out?.lines) ? out.lines.find((l: any) => l?.seq === b.seq)?.text : null;
      return validLine(text, b) ? [{ seq: b.seq, text: text.trim() }] : [];
    });
    if (!lines.length) return;
    try {
      await this.#save(matchId, lines);
      this.#bus.publish({ matchId, event: { type: 'commentary', lines } });
    } catch (e) {
      console.error('commentary:', (e as Error).message);
    }
  }
}
