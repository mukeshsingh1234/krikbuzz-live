import { useRef, useState } from 'react';
import { api } from './api.ts';

const IDEAS = ['Who is the top scorer?', 'Who is the best bowler?', 'What happened in the last over?', "What's the run rate?"];
const Recognition: any = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

export function Ask({ matchId }: { matchId: string }) {
  const [question, setQuestion] = useState('');
  const [log, setLog] = useState<{ id: number; q: string; a: string | null; failed?: boolean }[]>([]);
  const [listening, setListening] = useState(false);
  const [note, setNote] = useState('');
  const id = useRef(0);
  const mic = useRef<any>(null);

  const ask = async (q: string, aloud = false) => {
    if (!q.trim()) return;
    const mine = ++id.current;
    setQuestion('');
    setNote('');
    setLog((l) => [{ id: mine, q, a: null }, ...l].slice(0, 10));
    const done = (a: string, failed = false) => setLog((l) => l.map((x) => (x.id === mine ? { ...x, a, failed } : x)));
    try {
      const { answer } = await api(`/matches/${matchId}/ask`, { body: { question: q } });
      done(answer);
      if (aloud && 'speechSynthesis' in window) {
        speechSynthesis.cancel();
        speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(answer), { lang: 'en-IN' }));
      }
    } catch (e) {
      done((e as Error).message, true);
    }
  };

  const listen = () => {
    if (listening) return mic.current?.stop();
    const r = new Recognition();
    mic.current = r;
    r.lang = 'en-IN';
    r.onresult = (e: any) => void ask(e.results[0][0].transcript, true);
    r.onerror = (e: any) => setNote(e.error === 'not-allowed' ? 'Allow the microphone to ask by voice.' : "Didn't catch that. Try again.");
    r.onend = () => setListening(false);
    setNote('');
    setListening(true);
    r.start();
  };

  return (
    <>
      <div className="head"><h2 id="h-ask">Ask the match</h2></div>
      <form className="row" onSubmit={(e) => { e.preventDefault(); void ask(question); }}>
        <input aria-label="Your question" placeholder={listening ? 'Listening' : 'Ask about this match'} value={question} maxLength={300} enterKeyHint="go" autoComplete="off" onChange={(e) => setQuestion(e.target.value)} />
        {Recognition && <button type="button" aria-pressed={listening} onClick={listen}>{listening ? 'Stop' : 'Speak'}</button>}
        <button className="primary">Ask</button>
      </form>
      {note && <p className="error" role="alert">{note}</p>}
      <div className="ideas">{IDEAS.map((q) => <button key={q} onClick={() => ask(q)}>{q}</button>)}</div>
      <div className="answers" aria-live="polite">
        {!log.length && <p className="empty-note">Answers come only from this match's recorded balls.</p>}
        {log.map((x) => <article key={x.id}><h3>{x.q}</h3><p className={x.failed ? 'error' : ''}>{x.a ?? 'Checking the scorecard'}</p></article>)}
      </div>
    </>
  );
}
