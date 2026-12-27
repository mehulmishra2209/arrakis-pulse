import { useSyncExternalStore } from 'react';
import type { Role, SimulationState } from '@engine/types';
import { adoptTokenFromHash, api, ApiRequestError, checkToken, openStream, tokenStore } from './api/client';
import type { Connection } from './api/client';

export interface Toast { id: number; kind: 'ok' | 'error'; text: string }

export interface AppSnapshot {
  state: SimulationState | null;
  connection: Connection;
  role: Role | null;
  hasToken: boolean;
  toasts: Toast[];
  busy: number;
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
let snap: AppSnapshot = { state: null, connection: 'connecting', role: null, hasToken: false, toasts: [], busy: 0 };
const listeners = new Set<() => void>();
let toastId = 1;
let started = false;
let stopStream: (() => void) | null = null;

function set(patch: Partial<AppSnapshot>) {
  snap = { ...snap, ...patch };
  listeners.forEach((l) => l());
}

/** Accept a snapshot only if it is newer than what we hold (or from a restarted server). */
export function applyState(next: SimulationState) {
  const cur = snap.state;
  if (cur && cur.epoch === next.epoch && (next.rev ?? 0) <= (cur.rev ?? 0)) return;
  set({ state: next });
}

export function toast(kind: Toast['kind'], text: string) {
  const id = toastId++;
  set({ toasts: [...snap.toasts.slice(-3), { id, kind, text }] });
  setTimeout(() => set({ toasts: snap.toasts.filter((t) => t.id !== id) }), kind === 'error' ? 6000 : 2800);
}

async function refreshRole() {
  const c = await checkToken();
  if (c.rejected) {
    // A stored or URL-supplied key the server no longer accepts: drop it, say so, and fall back to the public role.
    tokenStore.clear();
    toast('error', 'The stored access key was rejected by the server. Open Access to enter a valid operator key.');
    const pub = await checkToken();
    set({ role: pub.role, hasToken: false });
    return;
  }
  // On a transient network failure keep the last known role rather than demoting a signed-in operator.
  if (c.unreachable) { set({ hasToken: !!tokenStore.get() }); return; }
  set({ role: c.role, hasToken: !!tokenStore.get() });
}

export function start() {
  if (started) return;
  started = true;
  adoptTokenFromHash();
  // Validate the key BEFORE opening the stream: a stale or mistyped key would otherwise make the stream 401 and the
  // app would sit on the splash screen. refreshRole drops a rejected key, so the stream then opens as a viewer.
  void refreshRole().then(() => {
    if (!started) return;
    stopStream = openStream(applyState, (c) => {
      set({ connection: c });
      if (c === 'live' && !snap.role) void refreshRole();
    });
  });
}

export function restartStream() {
  stopStream?.();
  stopStream = openStream(applyState, (c) => set({ connection: c }));
}

export interface LoginResult { ok: boolean; role: Role | null; error?: string }

/**
 * Sign in (token) or out (null). The key is verified with the server BEFORE it is kept: a wrong key leaves the
 * previous session untouched and reports why, instead of silently dropping the user into read-only mode.
 */
export async function setAccessToken(token: string | null): Promise<LoginResult> {
  const previous = tokenStore.get();
  if (!token) {
    tokenStore.clear();
    await refreshRole();
    restartStream();
    return { ok: true, role: snap.role };
  }
  tokenStore.set(token);
  const c = await checkToken();
  const restore = () => { if (previous) tokenStore.set(previous); else tokenStore.clear(); };
  if (c.rejected) { restore(); return { ok: false, role: snap.role, error: 'That key was not recognised by the server.' }; }
  if (c.unreachable) { restore(); return { ok: false, role: snap.role, error: 'Cannot reach the Arrakis Pulse server to verify the key.' }; }
  set({ role: c.role, hasToken: true });
  restartStream();
  if (c.role === 'viewer') return { ok: true, role: c.role, error: 'Key accepted, but it only grants viewer access.' };
  return { ok: true, role: c.role };
}

/**
 * Issue a command. The server's returned snapshot is applied immediately (subject to rev ordering).
 * Resolves to `{ result }` on success (result may legitimately be null) and to `null` on failure,
 * so callers can tell "succeeded with no payload" apart from "rejected".
 */
export async function act<T = unknown>(
  method: 'POST' | 'PATCH',
  path: string,
  body?: unknown,
  okText?: string,
): Promise<{ result: T } | null> {
  set({ busy: snap.busy + 1 });
  try {
    const env = await api<T>(method, path, body);
    applyState(env.state);
    if (okText) toast('ok', okText);
    return { result: env.result };
  } catch (e) {
    const msg = e instanceof ApiRequestError
      ? e.code === 'AUTH_REQUIRED' || e.code === 'INVALID_TOKEN'
        ? 'Operator access key required. Open Access and enter your key.'
        : e.code === 'VALIDATION_FAILED'
          ? 'Rejected: ' + ((e.details as Array<{ path: string; message: string }> | undefined)?.map((d) => `${d.path} ${d.message}`).join('; ') ?? e.message)
          : e.message
      : 'Unexpected error';
    toast('error', msg);
    return null;
  } finally {
    set({ busy: snap.busy - 1 });
  }
}

const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
export function useApp(): AppSnapshot {
  return useSyncExternalStore(subscribe, () => snap);
}
export function can(role: Role | null, min: Role) {
  return role ? RANK[role] >= RANK[min] : false;
}
export function useCan(min: Role) {
  return can(useApp().role, min);
}
export const getApp = () => snap;
export function _resetForTests() {
  snap = { state: null, connection: 'connecting', role: null, hasToken: false, toasts: [], busy: 0 };
  started = false;
}
