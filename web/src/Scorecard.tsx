import { useState } from 'react';
import { oversText, runRate } from '../../shared/engine.ts';
import { TEAMS } from '../../shared/teams.ts';
import type { Live } from './useMatch.ts';

export function Scorecard({ live }: { live: Live }) {
  const { innings } = live.state;
  const [picked, setPicked] = useState<number | null>(null);
  const inn = innings[picked ?? innings.length - 1] ?? innings.at(-1);
  const extras = inn && Object.values(inn.extras).reduce((a, b) => a + b, 0);
  return (
    <>
      <div className="head"><h2 id="h-card">Scorecard</h2></div>
      {!inn ? <p className="empty-note">The scorecard fills in once play starts.</p> : (
        <>
          {innings.length > 1 && (
            <div className="seg" role="group" aria-label="Innings">
              {innings.map((i, n) => <button key={n} aria-pressed={i === inn} onClick={() => setPicked(n)}>{TEAMS[i.battingTeam]!.name}</button>)}
            </div>
          )}
          <table>
            <caption className="sr">{TEAMS[inn.battingTeam]!.name} batting</caption>
            <thead><tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead>
            <tbody>
              {inn.batters.map((b) => (
                <tr key={b.name} className={b.out ? '' : 'in'}>
                  <th scope="row">{b.name}<small>{b.out ?? 'not out'}</small></th>
                  <td><b>{b.runs}</b></td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td>
                  <td>{b.balls ? ((b.runs * 100) / b.balls).toFixed(0) : '-'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr><th scope="row">Extras<small>wd {inn.extras.wide}, nb {inn.extras.noball}, b {inn.extras.bye}, lb {inn.extras.legbye}</small></th><td><b>{extras}</b></td><td colSpan={4} /></tr>
              <tr><th scope="row">Total<small>{oversText(inn.legalBalls)} overs, run rate {runRate(inn.runs, inn.legalBalls).toFixed(2)}</small></th><td><b>{inn.runs}/{inn.wickets}</b></td><td colSpan={4} /></tr>
            </tfoot>
          </table>
          <table>
            <caption className="sr">{TEAMS[inn.bowlingTeam]!.name} bowling</caption>
            <thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">M</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th></tr></thead>
            <tbody>
              {inn.bowlers.map((b) => (
                <tr key={b.name}><th scope="row">{b.name}</th><td>{oversText(b.balls)}</td><td>{b.maidens}</td><td>{b.runs}</td><td><b>{b.wickets}</b></td><td>{runRate(b.runs, b.balls).toFixed(1)}</td></tr>
              ))}
            </tbody>
          </table>
          {inn.fallOfWickets.length > 0 && (
            <div className="fow"><h3>Fall of wickets</h3><p>{inn.fallOfWickets.map((f) => `${f.score}/${f.wicket} ${f.player} (${f.overs})`).join(', ')}</p></div>
          )}
        </>
      )}
    </>
  );
}
