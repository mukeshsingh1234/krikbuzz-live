import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, sessionStore } from './api.ts';

export function AuthDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';
  useEffect(() => { if (!ref.current!.open) ref.current!.showModal(); }, []);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      sessionStore.set(await api(`/auth/${mode}`, { body: Object.fromEntries(new FormData(e.currentTarget)) }));
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => { if (e.target === ref.current) onClose(); }} aria-labelledby="h-auth">
      <form onSubmit={submit}>
        <h2 id="h-auth">{signup ? 'Create an account' : 'Log in'}</h2>
        <p>Predict every over and join the chat.</p>
        {signup && <label>Name<input name="name" required maxLength={40} autoComplete="name" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={signup ? 6 : 1} autoComplete={signup ? 'new-password' : 'current-password'} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{signup ? 'Create account' : 'Log in'}</button>
        <button type="button" className="link" onClick={() => { setMode(signup ? 'login' : 'signup'); setError(''); }}>
          {signup ? 'I already have an account' : 'Create an account instead'}
        </button>
        <button type="button" className="link" onClick={onClose}>Not now</button>
      </form>
    </dialog>
  );
}
