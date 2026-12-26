import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { api, sessionStore } from './api.ts';
import type { ChatMessage, Connection, Listener } from './useMatch.ts';

export function Chat({ matchId, on, connection, askLogin }: { matchId: string; on: (fn: Listener) => () => void; connection: Connection; askLogin: () => void }) {
  const session = useSyncExternalStore(sessionStore.subscribe, sessionStore.get);
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  const merge = (list: ChatMessage[]) => setMessages((old) => {
    const all = new Map([...(old ?? []), ...list].map((m) => [m.id, m]));
    return [...all.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-150);
  });

  // Loaded again after every reconnect, to pick up what was said in between.
  useEffect(() => {
    if (connection === 'live') api(`/matches/${matchId}/chat`).then((r) => merge(r.messages), () => setMessages((m) => m ?? []));
  }, [matchId, connection]);
  useEffect(() => on((e) => { if (e.type === 'chat') merge([e.message]); }), [on]);
  useEffect(() => { if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!session) return askLogin();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const { message } = await api(`/matches/${matchId}/chat`, { body: { text } });
      stick.current = true;
      merge([message]);
      setText('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="head"><h2 id="h-chat">Fan chat</h2></div>
      <ol className="chat" ref={box} tabIndex={0} aria-label="Messages" onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        {!messages && <li className="empty-note" role="status">Loading messages</li>}
        {messages?.length === 0 && <li className="empty-note">No messages yet. Say something about that last ball.</li>}
        {messages?.map((m) => (
          <li key={m.id} className={m.userId === session?.user.id ? 'me' : ''}>
            <small>{m.name} <time dateTime={m.at}>{new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time></small>
            <p>{m.text}</p>
          </li>
        ))}
      </ol>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="row" onSubmit={send}>
        <input aria-label="Message" placeholder={session ? 'Say something' : 'Log in to chat'} value={text} maxLength={300} enterKeyHint="send" autoComplete="off" onChange={(e) => setText(e.target.value)} />
        <button className="primary" disabled={busy}>{session ? 'Send' : 'Log in'}</button>
      </form>
    </>
  );
}
