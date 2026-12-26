import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyBall, bucketFor, isLegal, newGame, nextOver, oversText, pointsFor, runRate, symbol } from '../shared/engine.ts';
import type { Ball } from '../shared/engine.ts';
import { nextBall } from '../server/simulator.ts';
import type { Outcome } from '../server/simulator.ts';
import { seeded } from './helpers.ts';

const MATCH = { id: 'm', teams: ['MUM', 'DEL'] as [string, string], overs: 20 };

function bowl(outcomes: Outcome[], overs = 20) {
  const state = newGame(1);
  // rng 0.4 never picks a 5-wide, and gives no-balls no runs off the bat.
  for (const o of outcomes) applyBall(state, nextBall({ ...MATCH, overs }, state, () => 0.4, 0, o));
  return state;
}

test('overs count legal balls only', () => {
  const inn = bowl(['1', 'wide', '4', 'noball', '0']).innings[0]!;
  assert.equal(inn.legalBalls, 3);
  assert.equal(oversText(inn.legalBalls), '0.3');
  assert.equal(inn.runs, 1 + 1 + 4 + 1 + 0);
  assert.equal(inn.overs[0]!.balls.length, 5);
});

test('a wide is not a ball faced, a no-ball is', () => {
  const inn = bowl(['wide', 'noball', '0']).innings[0]!;
  assert.equal(inn.batters[0]!.balls, 2);
  assert.equal(inn.bowlers[0]!.balls, 1);
  assert.equal(inn.bowlers[0]!.runs, 2);
});

test('strike rotates on odd runs and at the end of an over', () => {
  assert.equal(bowl(['1']).innings[0]!.striker, 'Kabir Naik');
  assert.equal(bowl(['2']).innings[0]!.striker, 'Arjun Salvi');
  assert.equal(bowl(['0', '0', '0', '0', '0', '0']).innings[0]!.striker, 'Kabir Naik');
  assert.equal(bowl(['0', '0', '0', '0', '0', '1']).innings[0]!.striker, 'Arjun Salvi');
});

test('a wicket brings in the next batter and resets the partnership', () => {
  const inn = bowl(['4', 'W', '2']).innings[0]!;
  assert.equal(inn.wickets, 1);
  assert.ok(inn.batters[0]!.out);
  assert.equal(inn.batters.find((b) => b.name === 'Rohan Pradhan')!.runs, 2);
  assert.deepEqual(inn.partnership, { runs: 2, balls: 1 });
});

test('a maiden is credited', () => {
  assert.equal(bowl(['0', '0', '0', '0', '0', '0']).innings[0]!.bowlers[0]!.maidens, 1);
  assert.equal(bowl(['0', '0', '0', '0', '0', 'wide', '0']).innings[0]!.bowlers[0]!.maidens, 0);
});

test('run rate, buckets and points', () => {
  assert.equal(runRate(45, 30), 9);
  assert.equal(runRate(0, 0), 0);
  assert.deepEqual([0, 5, 6, 10, 11, 36].map(bucketFor), ['0-5', '0-5', '6-10', '6-10', '11+', '11+']);
  assert.deepEqual([pointsFor('0-5', 5), pointsFor('0-5', 6), pointsFor('0-5', 11), pointsFor('11+', 10), pointsFor('6-10', 0)], [10, 3, 0, 3, 3]);
});

test('200 random games obey the laws and match an independent tally', () => {
  const rng = seeded(7);
  const state = newGame(1);
  const balls: Ball[] = [];
  const results = new Set<string>();
  while (state.game <= 200) {
    const expected = nextOver(state, 20);
    const b = nextBall(MATCH, state, rng, 0);
    assert.equal(b.seq, state.seq + 1);
    const prev = balls.at(-1);
    if (prev?.overEnd) {
      assert.equal(b.over, prev.inningsEnd ? 1 : prev.over + 1);
      if (!prev.inningsEnd) assert.notEqual(b.bowler, prev.bowler);
      if (expected) assert.deepEqual({ innings: b.innings, over: b.over }, expected);
    }
    applyBall(state, b);
    balls.push(b);
    if (!b.inningsEnd) continue;

    const mine = balls.filter((x) => x.game === b.game && x.innings === b.innings);
    const inn = state.innings[b.innings - 1]!;
    const runs = mine.reduce((s, x) => s + x.runs + x.extras, 0);
    const legal = mine.filter(isLegal).length;
    assert.equal(inn.runs, runs);
    assert.deepEqual([b.score.runs, b.score.wickets, b.score.overs], [runs, mine.filter((x) => x.wicket).length, oversText(legal)]);
    assert.equal(inn.legalBalls, legal);
    assert.ok(legal <= 120 && inn.wickets <= 10);
    const extras = Object.values(inn.extras).reduce((s, x) => s + x, 0);
    assert.equal(inn.batters.reduce((s, x) => s + x.runs, 0) + extras, runs);
    assert.equal(inn.bowlers.reduce((s, x) => s + x.runs, 0) + inn.extras.bye + inn.extras.legbye, runs);
    assert.equal(inn.overs.reduce((s, x) => s + x.runs, 0), runs);
    assert.ok(inn.bowlers.every((x) => x.balls <= 24));
    assert.equal(new Set(inn.batters.map((x) => x.name)).size, inn.batters.length);
    if (b.matchEnd) {
      const [a, c] = state.innings.map((i) => i.runs) as [number, number];
      assert.match(b.result!, a === c ? /tied/ : c > a ? /wicket/ : /by \d+ run/);
      results.add(/tied|wicket|run/.exec(b.result!)![0]);
    }
  }
  assert.ok(results.has('wicket') && results.has('run'));
});

test('symbols', () => {
  const b = { runs: 0, extras: 0, extraKind: null, wicket: null };
  assert.equal(symbol(b), '•');
  assert.equal(symbol({ ...b, runs: 6 }), '6');
  assert.equal(symbol({ ...b, extras: 1, extraKind: 'wide' }), '1wd');
});
