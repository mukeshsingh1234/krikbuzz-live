import { oversText, runRate } from '../../shared/engine.ts';
import { TEAMS } from '../../shared/teams.ts';
import type { Connection, Live } from './useMatch.ts';

export const tone = (s: string) => (s.includes('W') ? 'w' : s === '4' ? 'four' : s === '6' ? 'six' : /[a-z]/.test(s) ? 'ex' : '');

const STATUS: Record<Connection, string> = { live: 'Live', connecting: 'Connecting', reconnecting: 'Reconnecting', offline: 'Offline', paused: 'Paused' };

export function Scoreboard({ live, connection, viewers, compact }: { live: Live; connection: Connection; viewers: number; compact: boolean }) {
  const { state, match, savedAt } = live;
  const inn = state.innings.at(-1);
  const over = inn?.overs.at(-1);
  const stale = connection !== 'live' && connection !== 'connecting';
  const status = match.status === 'live' || connection !== 'live' ? STATUS[connection] : match.status === 'completed' ? 'Finished' : 'Not started';
  return (
    <div className={compact ? 'board compact' : 'board'}>
      <div className="board-in">
        <p className={`status ${connection}`}>
          <b>{status}</b>
          {connection === 'live' && viewers > 0 && <span>{viewers.toLocaleString('en-IN')} watching</span>}
          {stale && <span>Score as of {new Date(savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. {connection === 'paused' ? 'Tap anywhere to resume.' : "We'll catch you up."}</span>}
        </p>
        {!inn || !over ? (
          <div className="score"><h2>{match.title}</h2><p className="chase">The first ball hasn't been bowled yet.</p></div>
        ) : (
          <>
            <div className="score">
              <h2>{TEAMS[inn.battingTeam]!.name}</h2>
              <p className="big">
                <span className="runs">{inn.runs}/{inn.wickets}</span>
                <span className="overs">{oversText(inn.legalBalls)}<small> of {match.overs} ov</small></span>
              </p>
              <p className="chase">
                Run rate {runRate(inn.runs, inn.legalBalls).toFixed(2)}
                {state.result ? <b>{state.result}</b>
                  : inn.closed ? <b>Innings over. {TEAMS[inn.bowlingTeam]!.name} need {inn.runs + 1}</b>
                  : inn.target !== null ? <b>Need {inn.target - inn.runs} from {match.overs * 6 - inn.legalBalls} balls</b>
                  : <span>{TEAMS[inn.bowlingTeam]!.name} bowling</span>}
              </p>
            </div>
            <div className="now">
              <ol className="beads" aria-label={`Over ${over.over}, ${over.runs} runs`}>
                {over.balls.map((s, i) => <li key={i} className={tone(s)}>{s}</li>)}
                {Array.from({ length: Math.max(0, over.over * 6 - inn.legalBalls) }, (_, i) => <li key={`e${i}`} className="empty" aria-hidden="true" />)}
              </ol>
              <dl>
                {inn.batters.filter((b) => !b.out && (b.name === inn.striker || b.name === inn.nonStriker)).map((b) => (
                  <div key={b.name}><dt>{b.name}{b.name === inn.striker && <span className="strike"> on strike</span>}</dt><dd>{b.runs} <small>({b.balls})</small></dd></div>
                ))}
                {inn.bowlers.filter((b) => b.name === inn.bowler).map((b) => (
                  <div key={b.name} className="bowl"><dt>{b.name}</dt><dd>{b.wickets}/{b.runs} <small>({oversText(b.balls)})</small></dd></div>
                ))}
              </dl>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
