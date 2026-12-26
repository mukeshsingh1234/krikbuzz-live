export interface User { id: string; email: string; name: string; role: 'fan' | 'admin' }
export interface Session { token: string; user: User }

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const KEY = 'krikbuzz.session';
let session: Session | null = null;
try { session = JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { /* start logged out */ }
const listeners = new Set<() => void>();

export const sessionStore = {
  get: () => session,
  subscribe(fn: () => void) { listeners.add(fn); return () => void listeners.delete(fn); },
  set(next: Session | null) {
    session = next;
    if (next) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
    listeners.forEach((fn) => fn());
  },
};

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: { 'content-type': 'application/json', ...(session ? { authorization: `Bearer ${session.token}` } : {}) },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new ApiError(0, 'network', "Can't reach the server. Check your connection and try again.");
  }
  const body = await res.json().catch(() => null);
  if (res.ok) return body;
  if (res.status === 401 && session) sessionStore.set(null);
  throw new ApiError(res.status, body?.code ?? 'error', body?.error ?? 'Something went wrong. Try again.');
}
