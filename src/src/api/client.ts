import type { Role, SimulationState } from '@engine/types';

const TOKEN_KEY = 'arrakis.access';

export const tokenStore = {
  get: (): string | null => {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
  },
  set: (t: string) => { try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* storage blocked */ } },
  clear: () => { try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* storage blocked */ } },
};

/**
 * Development convenience: the server prints `/#access=<token>`. The fragment never leaves the
 * browser, and we strip it from the address bar immediately after storing it for this tab only.
 */
export function adoptTokenFromHash() {
  const m = /[#&]access=([^&]+)/.exec(window.location.hash);
  if (m) {
    tokenStore.set(decodeURIComponent(m[1]));
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

export class ApiRequestError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export interface Envelope<T = unknown> {
  ok: true;
  result: T;
  state: SimulationState;
}

function headers(json = true): HeadersInit {
  const t = tokenStore.get();
  return { ...(json ? { 'content-type': 'application/json' } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}) };
}

async function parse(res: Response) {
  let body: any = null;
  try { body = await res.json(); } catch { /* empty */ }
  if (!res.ok || body?.ok === false) {
    const e = body?.error;
    throw new ApiRequestError(res.status, e?.code ?? 'HTTP_ERROR', e?.message ?? `Request failed (${res.status})`, e?.details);
  }
  return body;
}

export async function api<T = unknown>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<Envelope<T>> {
  let res: Response;
  try {
    res = await fetch(path, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiRequestError(0, 'NETWORK', 'Cannot reach the Arrakis Pulse server.');
  }
  return parse(res);
}

export async function getJson<T>(path: string): Promise<T> {
  let res: Response;
  try { res = await fetch(path, { headers: headers(false) }); } catch { throw new ApiRequestError(0, 'NETWORK', 'Cannot reach the Arrakis Pulse server.'); }
  return parse(res);
}

export interface TokenCheck { role: Role | null; rejected: boolean; unreachable: boolean }

/** Ask the server who the current token is. Unlike whoami(), this never hides a rejected key. */
export async function checkToken(): Promise<TokenCheck> {
  try {
    const r = await getJson<{ role: Role | null }>('/api/whoami');
    return { role: r.role, rejected: false, unreachable: false };
  } catch (e) {
    if (e instanceof ApiRequestError && e.code === 'INVALID_TOKEN') return { role: null, rejected: true, unreachable: false };
    return { role: null, rejected: false, unreachable: true };
  }
}

/** Resolve the effective role. A rejected stored key is dropped and the caller falls back to the public role. */
export async function whoami(): Promise<Role | null> {
  const c = await checkToken();
  if (c.rejected) { tokenStore.clear(); return (await checkToken()).role; }
  return c.role;
}

export type Connection = 'connecting' | 'live' | 'offline' | 'denied';

/**
 * Server-sent events over fetch (so the Authorization header can be used). Reconnects with
 * backoff and treats 25 s of silence as a dead connection. There is NO local fallback
 * simulation: if the server is unreachable the UI says so rather than inventing state.
 */
export function openStream(onSnapshot: (s: SimulationState) => void, onStatus: (c: Connection) => void): () => void {
  let stopped = false;
  let ctrl: AbortController | null = null;
  let delay = 800;

  async function run() {
    while (!stopped) {
      ctrl = new AbortController();
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ctrl?.abort(), 25_000); };
      try {
        onStatus('connecting');
        const res = await fetch('/api/stream', { headers: headers(false), signal: ctrl.signal });
        if (res.status === 401 || res.status === 403) { onStatus('denied'); return; }
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        arm();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          arm();
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
            if (frame.includes('event: snapshot') && data) {
              try { onSnapshot(JSON.parse(data) as SimulationState); delay = 800; onStatus('live'); } catch { /* skip bad frame */ }
            }
          }
        }
      } catch {
        /* fall through to reconnect */
      } finally {
        clearTimeout(watchdog);
      }
      if (stopped) return;
      onStatus('offline');
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 1.7, 8000);
    }
  }
  void run();
  return () => { stopped = true; ctrl?.abort(); };
}

/** Side-effect-free server computation (optimiser preview, route solve). Returns `result` only. */
export async function query<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try { res = await fetch(path, { method: 'POST', headers: headers(), body: JSON.stringify(body) }); } catch { throw new ApiRequestError(0, 'NETWORK', 'Cannot reach the Arrakis Pulse server.'); }
  return (await parse(res)).result as T;
}
