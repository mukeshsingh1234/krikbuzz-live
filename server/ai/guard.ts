import { TEAMS } from '../../shared/teams.ts';

/** Checks on text written by a model, before any fan sees it. */

export const numbersIn = (s: string): string[] => s.match(/\d+(?:\.\d+)?/g) ?? [];

/** Every number in the text must appear in the facts it was written from. */
export function numbersGrounded(text: string, facts: unknown): boolean {
  const known = new Set(numbersIn(JSON.stringify(facts)));
  return numbersIn(text).every((n) => known.has(n));
}

/** Words that smuggle in a statistic without using a digit. */
export const STAT_WORDS = /\b(two|three|five|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|hundred|half[- ]century|century|ton|hat[- ]?trick|maiden|milestone|record|first|second|third|fourth|fifth|consecutive|successive|another|again|in a row|average|strike rate|partnership|career|season)\b/i;

/** Capitalised words that are neither known names nor at the start of a sentence. */
export function unknownNames(text: string, known: readonly string[]): string[] {
  const ok = new Set(known.flatMap((k) => k.split(/[^\p{L}]+/u)).map((w) => w.toLowerCase()));
  return [...text.matchAll(/(^|[.!?:—–-]\s+|["“]|\s)(\p{Lu}[\p{L}]+)/gu)]
    .filter(([, before, word]) => /^\s$/.test(before!) && !ok.has(word!.toLowerCase()) && word !== word!.toUpperCase())
    .map((m) => m[2]!);
}

/**
 * A name that opens a sentence looks like any other capitalised word, so wrong names are
 * also looked up directly: everyone in the squads, plus stars a model is likely to reach for.
 */
const STARS = 'kohli virat rohit dhoni bumrah tendulkar sachin gavaskar kapil dravid ganguly sehwag yuvraj jadeja ashwin gill hardik pandya rahul siraj shami lara warne ponting stokes maxwell warner devilliers gayle babar afridi akram';
const NAMES = new Set([...STARS.split(' '), ...Object.values(TEAMS).flatMap((t) => t.players.flatMap((p) => p.name.toLowerCase().split(' ')))]);
export function wrongNames(text: string, known: readonly string[]): string[] {
  const ok = new Set(known.flatMap((k) => k.toLowerCase().split(' ')));
  return (text.toLowerCase().match(/\p{L}+/gu) ?? []).filter((w) => NAMES.has(w) && !ok.has(w));
}
