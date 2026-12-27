import { useSyncExternalStore } from 'react';
import type { Role, SimulationState } from '@engine/types';
import { adoptTokenFromHash, api, ApiRequestError, openStream, tokenStore, whoami } from './api/client';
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
  const role = await whoami();
  set({ role, hasToken: !!tokenStore.get() });
}

export function start() {
  if (started) return;
  started = true;
  adoptTokenFromHash();
  void refreshRole();
  stopStream = openStream(applyState, (c) => {
    set({ connection: c });
    if (c === 'live' && !snap.role) void refreshRole();
  });
}

export function restartStream() {
  stopStream?.();
  stopStream = openStream(applyState, (c) => set({ connection: c }));
}

export async function setAccessToken(token: string | null) {
  if (token) tokenStore.set(token);
  else tokenStore.clear();
  await refreshRole();
  restartStream();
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
