import { useEffect, useRef, useState } from 'react';
import { applyBall, nextOver } from '../../shared/engine.ts';
import type { Ball, GameState } from '../../shared/engine.ts';
import { api } from './api.ts';

export interface Match {
  id: string; title: string; venue: string; overs: number; status: 'live' | 'completed' | 'upcoming';
  teams: { code: string; name: string }[];
}
export interface Summary { game: number; innings: 1 | 2; summary: string; highlights: string[]; by: 'ai' | 'template' }
export interface ChatMessage { id: string; userId: string; name: string; text: string; at: string }
export interface Row { rank: number; userId: string; name: string; points: number; predictions: number; correct: number }
export interface Live {
  match: Match; state: GameState; balls: Ball[]; summary: Summary | null; savedAt: number;
}
export type Connection = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'paused';
export type Listener = (event: any) => void;

const FEED = 200;
const store = (id: string) => `krikbuzz.match.${id}`;
const saved = (id: string): Live | null => {
  try { return JSON.parse(localStorage.getItem(store(id)) ?? 'null'); } catch { return null; }
};

export function useMatch(id: string) {
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [viewers, setViewers] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const listeners = useRef(new Set<Listener>());

  useEffect(() => {
    let data: Live | null = null;
    let ws: WebSocket | null = null;
    let closed = false;
    let paused = false;
    let tries = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let paint: ReturnType<typeof setTimeout> | undefined;
    let heard = Date.now();
    let alarm: ReturnType<typeof setTimeout> | undefined;
    let hidden: ReturnType<typeof setTimeout> | undefined;
    let touched = Date.now();

    // A replay can bring hundreds of balls at once; draw them together, not one by one.
    const draw = () => {
      paint ??= setTimeout(() => {
        paint = undefined;
        if (closed || !data) return;
        data.savedAt = Date.now();
        setLive({ ...data, state: structuredClone(data.state), balls: [...data.balls] });
        try { localStorage.setItem(store(id), JSON.stringify({ ...data, balls: data.balls.slice(-30) })); } catch { /* storage full */ }
      }, 16);
    };

    const later = () => {
      if (closed) return;
      // Some hosts end every socket after a few minutes. Do not alarm anyone over a blink.
      clearTimeout(alarm);
      alarm = setTimeout(() => setConnection(navigator.onLine ? 'reconnecting' : 'offline'), navigator.onLine ? 2500 : 0);
      clearTimeout(retry);
      // The random part spreads out fans who all lost the server at the same moment.
      retry = setTimeout(start, Math.min(15_000, 500 * 2 ** tries++) * (0.5 + Math.random()));
    };

    const load = async () => {
      const r = await api(`/matches/${id}`);
      if (closed) return;
      data = { match: r.match, state: r.state, balls: r.balls, summary: r.summary, savedAt: Date.now() };
      draw();
    };

    const connect = () => {
      const mine = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?matchId=${encodeURIComponent(id)}&since=${data!.state.seq}`);
      ws = mine;
      heard = Date.now();
      mine.onmessage = (e) => {
        if (closed || ws !== mine || !data) return;
        heard = Date.now();
        const m = JSON.parse(e.data);
        if (m.type === 'hello') {
          tries = 0;
          clearTimeout(alarm);
          setConnection('live');
          setViewers(m.viewers);
          // Away longer than the replay window, or the server's history was reset: start again.
          if (m.truncated || m.lastSeq < data.state.seq) { data = null; drop(); void start(); return; }
        } else if (m.type === 'ball') {
          if (m.seq <= data.state.seq) return;
          // Never draw across a gap: reconnecting asks for exactly what is missing.
          if (m.seq > data.state.seq + 1) { drop(); later(); return; }
          applyBall(data.state, m);
          data.balls = [...data.balls, m].slice(-FEED);
          draw();
        } else if (m.type === 'commentary') {
          const lines = new Map<number, string>(m.lines.map((l: any) => [l.seq, l.text]));
          data.balls = data.balls.map((b) => (lines.has(b.seq) ? { ...b, commentary: lines.get(b.seq), commentaryBy: 'ai' } : b));
          draw();
        } else if (m.type === 'summary') {
          data.summary = m;
          draw();
        } else if (m.type === 'viewers') setViewers(m.count);
        listeners.current.forEach((fn) => fn(m));
      };
      mine.onclose = () => { if (ws === mine) { ws = null; later(); } };
    };
    const drop = () => { const old = ws; ws = null; old?.close(); };

    const start = async (): Promise<void> => {
      if (closed) return;
      try {
        if (!data) await load();
        if (closed) return;
        setError(null);
        connect();
      } catch (e) {
        if (closed) return;
        const old = saved(id);
        if (old) setLive((cur) => cur ?? old);
        else setError((e as Error).message);
        later();
      }
    };
    void start();

    // A forgotten tab should not hold a server open for days.
    const pause = () => { drop(); clearTimeout(retry); clearTimeout(alarm); paused = true; setConnection('paused'); };
    const touch = () => { touched = Date.now(); if (paused) wake(); };
    const wake = () => {
      clearTimeout(hidden);
      if (document.visibilityState === 'hidden') hidden = setTimeout(pause, 60_000);
      else touched = Date.now();
      if (document.visibilityState !== 'visible' || (ws && Date.now() - heard < 6000)) return;
      drop();
      paused = false;
      clearTimeout(retry);
      tries = 0;
      void start();
    };
    const offline = () => { drop(); later(); };
    // A phone that changes network can hold a dead socket open; silence gives it away.
    const watch = setInterval(() => {
      if (!paused && Date.now() - touched > 45 * 60_000) return pause();
      if (ws && Date.now() - heard > 12_000) { drop(); later(); } }, 3000);
    for (const e of ['pointerdown', 'keydown', 'scroll']) window.addEventListener(e, touch, { passive: true });
    window.addEventListener('online', wake);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', wake);
    return () => {
      closed = true;
      drop();
      clearTimeout(retry);
      clearTimeout(paint);
      clearTimeout(alarm);
      clearTimeout(hidden);
      for (const e of ['pointerdown', 'keydown', 'scroll']) window.removeEventListener(e, touch);
      clearInterval(watch);
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [id, attempt]);

  return {
    live, error, connection, viewers,
    next: live && nextOver(live.state, live.match.overs),
    retry: () => { setError(null); setAttempt((n) => n + 1); },
    on: useRef((fn: Listener) => { listeners.current.add(fn); return () => void listeners.current.delete(fn); }).current,
  };
}
