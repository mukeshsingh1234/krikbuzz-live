import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { BUCKETS, pointsFor } from '../../shared/engine.ts';
import type { Bucket } from '../../shared/engine.ts';
import { TEAMS } from '../../shared/teams.ts';
import { api, sessionStore } from './api.ts';
import type { Listener, Live, Row } from './useMatch.ts';

interface Mine { game: number; innings: number; over: number; bucket: Bucket; points: number | null; overRuns: number | null }
interface Props {
  matchId: string; live: Live; next: { innings: 1 | 2; over: number } | null;
  on: (fn: Listener) => () => void; askLogin: () => void;
}

export function Predict({ matchId, live, next, on, askLogin }: Props) {
  const session = useSyncExternalStore(sessionStore.subscribe, sessionStore.get);
  const userId = session?.user.id;
  const [mine, setMine] = useState<Mine[]>([]);
  const [board, setBoard] = useState<Row[] | null>(null);
  const [scope, setScope] = useState<'all' | 'game'>('all');
  const [boardError, setBoardError] = useState(false);
  const [busy, setBusy] = useState<Bucket | null>(null);
  const [error, setError] = useState('');

  const loadBoard = useCallback(() => {
    api(`/matches/${matchId}/leaderboard${scope === 'game' ? '?scope=game' : ''}`)
      .then((r) => { setBoard(r.leaderboard); setBoardError(false); }, () => setBoardError(true));
  }, [matchId, scope]);
  useEffect(loadBoard, [loadBoard]);
  useEffect(() => {
    setMine([]);
    if (userId) api(`/matches/${matchId}/predictions`).then((r) => setMine(r.predictions), () => {});
  }, [matchId, userId]);
  useEffect(() => on((e) => {
    if (e.type !== 'over_end') return;
    // The server sends the over's runs, so each browser can settle its own prediction without a request.
    setMine((list) => list.map((p) => (p.game === e.game && p.innings === e.innings && p.over === e.over && p.points === null
      ? { ...p, points: pointsFor(p.bucket, e.runs), overRuns: e.runs } : p)));
    if (scope === 'all') setBoard((old) => [...e.leaderboard, ...(old ?? []).filter((r) => !e.leaderboard.some((x: Row) => x.userId === r.userId) && r.rank > 10)]);
    else loadBoard();
  }), [on, scope, loadBoard]);

  const game = live.state.game + (live.state.result ? 1 : 0);
  const target = next ?? { innings: 1 as const, over: 1 };
  const current = mine.find((p) => p.game === game && p.innings === target.innings && p.over === target.over);
  const inn = live.state.innings.at(-1);
  const batting = inn && (inn.number === target.innings ? inn.battingTeam : inn.bowlingTeam);
  const ballsLeft = inn && !inn.closed && inn.number === target.innings ? inn.overs.at(-1)!.over * 6 - inn.legalBalls : 0;

  const choose = async (bucket: Bucket) => {
    if (!session) return askLogin();
    setBusy(bucket);
    setError('');
    try {
      const { prediction } = await api(`/matches/${matchId}/predictions`, { body: { ...target, bucket } });
      setMine((list) => [prediction, ...list]);
      loadBoard();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="head"><h2 id="h-predict">Predict the next over</h2></div>
      <div className="pick">
        <p>
          How many runs in <b>over {target.over}</b>{batting && next && <> for {TEAMS[batting]!.name}</>}?
          <small>{ballsLeft > 0 ? `Locks in ${ballsLeft} ${ballsLeft === 1 ? 'ball' : 'balls'}` : 'Locks when the over starts'}</small>
        </p>
        <div className="buckets" role="group" aria-label={`Runs in over ${target.over}`}>
          {BUCKETS.map((b) => (
            <button key={b} aria-pressed={current?.bucket === b} disabled={!!busy || !!current} onClick={() => choose(b)}>{b}</button>
          ))}
        </div>
        <p className="hint" role="status">
          {error || (current ? `You're in with ${current.bucket}. Result after over ${current.over}.` : '10 points for the right range, 3 for the one next to it.')}
        </p>
      </div>
      {mine.length > 0 && (
        <ul className="mine" aria-label="Your recent predictions">
          {mine.slice(0, 5).map((p) => (
            <li key={`${p.game}-${p.innings}-${p.over}`}>
              <span>Over {p.over}, innings {p.innings}: {p.bucket}</span>
              <span>{p.points === null ? 'Waiting' : <>{p.overRuns} {p.overRuns === 1 ? 'run' : 'runs'} <b className={p.points ? 'won' : ''}>+{p.points}</b></>}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="head sub">
        <h3>Leaderboard</h3>
        <div className="seg" role="group" aria-label="Leaderboard period">
          <button aria-pressed={scope === 'all'} onClick={() => setScope('all')}>All time</button>
          <button aria-pressed={scope === 'game'} onClick={() => setScope('game')}>This match</button>
        </div>
      </div>
      {boardError ? <p className="empty-note">The leaderboard didn't load. <button className="link" onClick={loadBoard}>Try again</button></p>
        : !board ? <p className="empty-note" role="status">Loading the leaderboard</p>
        : !board.length ? <p className="empty-note">Nobody has predicted yet. Pick a range and take the lead.</p>
        : (
          <ol className="leaders">
            {board.slice(0, 20).map((r) => (
              <li key={r.userId} className={r.userId === userId ? 'me' : ''}>
                <span className="rank">{r.rank}</span><span className="name">{r.name}{r.userId === userId && ' (you)'}</span>
                <small>{r.correct} of {r.predictions} right</small><b>{r.points}</b>
              </li>
            ))}
          </ol>
        )}
    </>
  );
}
