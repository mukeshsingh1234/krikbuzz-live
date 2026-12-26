import { Fragment, useSyncExternalStore, useState } from 'react';
import { symbol } from '../../shared/engine.ts';
import { TEAMS } from '../../shared/teams.ts';
import { api, sessionStore } from './api.ts';
import { tone } from './Scoreboard.tsx';
import type { Live } from './useMatch.ts';

export function Feed({ live, matchId, askLogin }: { live: Live; matchId: string; askLogin: () => void }) {
  const session = useSyncExternalStore(sessionStore.subscribe, sessionStore.get);
  const [show, setShow] = useState(40);
  const balls = [...live.balls].reverse();
  const s = live.summary;
  return (
    <>
      <div className="head"><h2 id="h-live">Ball by ball</h2><WicketAlerts matchId={matchId} askLogin={askLogin} /></div>
      {session?.user.role === 'admin' && <Admin matchId={matchId} />}
      {s && (
        <article className="summary">
          <h3>{s.innings === 1 ? 'First' : 'Second'} innings summary{s.game !== live.state.game && ', last match'}</h3>
          <p>{s.summary}</p>
          <ul>{s.highlights.map((h) => <li key={h}>{h}</li>)}</ul>
        </article>
      )}
      {!balls.length && <p className="empty-note">Commentary starts with the first ball.</p>}
      <ol className="feed">
        {balls.slice(0, show).map((b) => {
          const sym = symbol(b);
          return (
            <Fragment key={b.seq}>
              {b.overEnd && (
                <li className="over-end">
                  <b>{b.matchEnd ? b.result : b.inningsEnd ? 'End of innings' : `End of over ${b.over}`}</b>
                  <span>{TEAMS[b.battingTeam]!.name} {b.score.runs}/{b.score.wickets}</span>
                </li>
              )}
              <li className={`ball ${tone(sym)}`}>
                <span className="at">{b.over - 1}.{b.ball}</span>
                <span className={`bead ${tone(sym)}`}>{sym}</span>
                <p><small>{b.bowler} to {b.striker}</small>{b.commentary}</p>
              </li>
            </Fragment>
          );
        })}
      </ol>
      {balls.length > show && <button className="more" onClick={() => setShow(show + 60)}>Show earlier balls</button>}
    </>
  );
}

function Admin({ matchId }: { matchId: string }) {
  const [note, setNote] = useState('');
  const send = (body: object, done: string) => api(`/matches/${matchId}/simulate`, { body }).then(() => setNote(done), (e) => setNote(e.message));
  return (
    <fieldset className="admin">
      <legend>Admin: set the next ball</legend>
      {['0', '1', '4', '6', 'W', 'wide', 'noball'].map((o) => <button key={o} onClick={() => send({ action: 'ball', outcome: o }, `Next ball: ${o}`)}>{o}</button>)}
      {matchId !== 'demo' && <button onClick={() => send({ action: 'start' }, 'Match started')}>Start match</button>}
      <span role="status">{note}</span>
    </fieldset>
  );
}

function WicketAlerts({ matchId, askLogin }: { matchId: string; askLogin: () => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'on'>('idle');
  const [note, setNote] = useState('');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const enable = async () => {
    if (!sessionStore.get()) return askLogin();
    setState('busy');
    setNote('');
    try {
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked in your browser settings.');
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) throw new Error('Alerts are not ready yet. Reload and try again.');
      const { key } = await api('/push/key');
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw }));
      await api(`/matches/${matchId}/push`, { body: { subscription: sub.toJSON() } });
      setState('on');
    } catch (e) {
      setNote((e as Error).message);
      setState('idle');
    }
  };
  const disable = async () => {
    const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
    if (sub) {
      await api('/push', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe();
    }
    setState('idle');
  };
  return (
    <div className="alerts">
      <button className="small" disabled={state === 'busy'} aria-pressed={state === 'on'} onClick={state === 'on' ? disable : enable}>
        {state === 'on' ? 'Wicket alerts on' : 'Get wicket alerts'}
      </button>
      {note && <p role="alert">{note}</p>}
    </div>
  );
}
