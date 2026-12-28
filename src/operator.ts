import { useSyncExternalStore } from 'react';

/**
 * Operator identity: a DISPLAY NAME the person must give during onboarding.
 * It is an onboarding requirement, NOT authentication or security. Authority still comes only from the
 * server-checked access token and its role. Nothing here is trusted by the server, and the application does
 * not depend on storage to work: if storage is missing, blocked or corrupt the person simply identifies again.
 */
export const OPERATOR_KEY = 'arrakis.operator';
export const OPERATOR_MIN = 2;
export const OPERATOR_MAX = 24;

export type NameCheck = { ok: true; name: string } | { ok: false; error: string };

/**
 * Unicode letters (with their combining marks, which many scripts need, for example Devanagari), spaces, hyphens
 * and apostrophes (straight or curly). Must start with a letter. Digits and every other symbol are rejected.
 */
const ALLOWED = /^\p{L}[\p{L}\p{M} '\u2019-]*$/u;

export function validateOperatorName(raw: unknown): NameCheck {
  if (typeof raw !== 'string') return { ok: false, error: 'Enter a name to continue.' };
  const name = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, error: 'Enter a name to continue.' };
  const length = [...name].length;
  if (length < OPERATOR_MIN) return { ok: false, error: `Use at least ${OPERATOR_MIN} characters.` };
  if (length > OPERATOR_MAX) return { ok: false, error: `Use at most ${OPERATOR_MAX} characters.` };
  if (/\p{N}/u.test(name)) return { ok: false, error: 'Names cannot contain digits.' };
  if (!ALLOWED.test(name)) return { ok: false, error: "Use letters, spaces, hyphens and apostrophes only, starting with a letter." };
  return { ok: true, name };
}

let recovered = false;

/** Reads the stored identity. A value that is present but invalid (corrupt or hand-edited) is removed and never displayed. */
function read(): string | null {
  try {
    const v = localStorage.getItem(OPERATOR_KEY);
    if (v === null) return null;
    const c = validateOperatorName(v);
    if (c.ok) return c.name;
    recovered = true;
    try { localStorage.removeItem(OPERATOR_KEY); } catch { /* ignore */ }
    return null;
  } catch { return null; } // storage unavailable: no remembered identity, onboarding still works
}

let current: string | null = read();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

// Another tab changed or cleared the identity: follow it, so this tab never keeps a stale or inconsistent identity.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key === OPERATOR_KEY) { current = read(); emit(); }
  });
}

/** Returns the stored (normalised) name, or the validation error. */
export function setOperator(raw: unknown): NameCheck {
  const c = validateOperatorName(raw);
  if (!c.ok) return c;
  current = c.name;
  recovered = false;
  try { localStorage.setItem(OPERATOR_KEY, c.name); } catch { /* storage blocked: the name lasts for this page only */ }
  emit();
  return c;
}
/** Forgets the identity (used when a person asks to change it: the next step is to enter a valid one). */
export function clearOperator() {
  current = null;
  try { localStorage.removeItem(OPERATOR_KEY); } catch { /* ignore */ }
  emit();
}
export const getOperator = () => current;
/** True once if stored identity data was found invalid and discarded; lets the name screen explain why it is showing. */
export function takeRecoveryNotice(): boolean { const r = recovered; recovered = false; return r; }
export const peekRecoveryNotice = () => recovered;

export function _resetOperatorForTests() { try { localStorage.removeItem(OPERATOR_KEY); } catch { /* ignore */ } recovered = false; current = read(); emit(); }
/** Re-reads storage without clearing it: simulates a page reload. */
export function _reloadOperatorForTests() { recovered = false; current = read(); emit(); }
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
export function useOperator(): string | null { return useSyncExternalStore(subscribe, () => current); }
