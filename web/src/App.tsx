import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Ball } from '../../shared/engine.ts';
import { api, sessionStore } from './api.ts';
import { AuthDialog } from './AuthDialog.tsx';
import { Ask } from './Ask.tsx';
import { Chat } from './Chat.tsx';
import { Feed } from './Feed.tsx';
import { Predict } from './Predict.tsx';
import { Scoreboard } from './Scoreboard.tsx';
import { Scorecard } from './Scorecard.tsx';
import { useMatch } from './useMatch.ts';

const TABS = [['live', 'Live'], ['card', 'Scorecard'], ['predict', 'Predict'], ['chat', 'Chat'], ['ask', 'Ask']] as const;
type Tab = (typeof TABS)[number][0];

export function App() {
  const session = useSyncExternalStore(sessionStore.subscribe, sessionStore.get);
  const [matchId, setMatchId] = useState(() => new URLSearchParams(location.search).get('match') || 'demo');
  const [matches, setMatches] = useState<{ id: string; title: string; status: string }[]>([]);
  const [login, setLogin] = useState(false);

  useEffect(() => { api('/matches').then((r) => setMatches(r.matches)).catch(() => {}); }, [matchId]);
  const change = (id: string) => {
    history.replaceState(null, '', id === 'demo' ? '/' : `/?match=${encodeURIComponent(id)}`);
    setMatchId(id);
  };

  return (
    <>
      <a className="skip" href="#main">Skip to match</a>
      <header className="top">
        <h1>Krikbuzz <span>Live</span></h1>
        {matches.length > 1 && (
          <select aria-label="Match" value={matchId} onChange={(e) => change(e.target.value)}>
            {matches.map((m) => <option key={m.id} value={m.id}>{m.title}{m.status === 'live' ? ' (live)' : ''}</option>)}
          </select>
        )}
        {session
          ? <button className="plain" onClick={() => sessionStore.set(null)} title={session.user.email}>Log out<span className="who"> {session.user.name}</span></button>
          : <button className="plain" onClick={() => setLogin(true)}>Log in</button>}
      </header>
      <MatchCentre key={matchId} id={matchId} askLogin={() => setLogin(true)} />
      {login && <AuthDialog onClose={() => setLogin(false)} />}
    </>
  );
}

function MatchCentre({ id, askLogin }: { id: string; askLogin: () => void }) {
  const m = useMatch(id);
  const [tab, setTab] = useState<Tab>('live');
  const [unread, setUnread] = useState(false);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  useEffect(() => m.on((e) => { if (e.type === 'chat' && tabRef.current !== 'chat') setUnread(true); }), [m.on]);

  if (!m.live) {
    return (
      <main id="main" className="wait">
        {m.error
          ? <div role="alert"><h2>The match didn't load</h2><p>{m.error}</p><button className="primary" onClick={m.retry}>Try again</button></div>
          : <div className="skeleton" role="status" aria-label="Loading the match"><i /><i /><i /><i /></div>}
      </main>
    );
  }
  const { live } = m;
  return (
    <>
      <Scoreboard live={live} connection={m.connection} viewers={m.viewers} compact={tab !== 'live'} />
      <Announcer balls={live.balls} />
      <nav className="tabs" aria-label="Match sections">
        {TABS.map(([key, label]) => (
          <button key={key} aria-current={tab === key ? 'page' : undefined} onClick={() => { setTab(key); if (key === 'chat') setUnread(false); }}>
            {label}{key === 'chat' && unread && <span className="dot"><span className="sr">, new messages</span></span>}
          </button>
        ))}
      </nav>
      <main id="main" data-tab={tab}>
        <section className="panel p-live" aria-labelledby="h-live"><Feed live={live} matchId={id} askLogin={askLogin} /></section>
        <section className="panel p-card" aria-labelledby="h-card"><Scorecard live={live} /></section>
        <section className="panel p-predict" aria-labelledby="h-predict"><Predict matchId={id} live={live} next={m.next} on={m.on} askLogin={askLogin} /></section>
        <section className="panel p-chat" aria-labelledby="h-chat"><Chat matchId={id} on={m.on} connection={m.connection} askLogin={askLogin} /></section>
        <section className="panel p-ask" aria-labelledby="h-ask"><Ask matchId={id} /></section>
      </main>
    </>
  );
}

/** Speaks only the moments that matter: a line for every ball would talk over everything else. */
function Announcer({ balls }: { balls: Ball[] }) {
  const b = balls.at(-1);
  const [text, setText] = useState('');
  useEffect(() => {
    if (!b) return;
    const score = `${b.score.runs} for ${b.score.wickets}`;
    if (b.result) setText(b.result);
    else if (b.wicket) setText(`Wicket. ${b.wicket.player} is out. ${score}.`);
    else if (b.runs === 4 || b.runs === 6) setText(`${b.runs === 4 ? 'Four' : 'Six'}, ${b.striker}. ${score}.`);
    else if (b.overEnd) setText(`End of over ${b.over}. ${score}.`);
  }, [b?.seq]);
  return <div className="sr" role="status" aria-live="polite">{text}</div>;
}
