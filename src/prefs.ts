import { useSyncExternalStore } from 'react';
import type { EnvName } from './environments/Environment';
import { getOperator } from './operator';
import { bypassActive } from './onboarding';

/** Visual effect budget: full = canvases + CSS motion, lite = static scenery, off = flat gradients. */
export type FxLevel = 'full' | 'lite' | 'off';
export type ScenePref = 'auto' | EnvName;

const FX_KEY = 'arrakis.fx';
const SCENE_KEY = 'arrakis.scene';
const INTRO_KEY = 'arrakis.intro';

interface Prefs { fx: FxLevel; fxExplicit: boolean; scene: ScenePref; introSeen: boolean }

const read = (storage: Storage | undefined, key: string): string | null => {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
};
const write = (storage: Storage | undefined, key: string, value: string | null) => {
  try { if (value === null) storage?.removeItem(key); else storage?.setItem(key, value); } catch { /* storage blocked: preference lasts for this page only */ }
};
const isFx = (v: string | null): v is FxLevel => v === 'full' || v === 'lite' || v === 'off';
const isScene = (v: string | null): v is ScenePref => v === 'auto' || v === 'desert' || v === 'mountain' || v === 'galaxy';

function initial(): Prefs {
  const query = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const qFx = query.get('fx');
  const stored = read(typeof localStorage !== 'undefined' ? localStorage : undefined, FX_KEY);
  const reduced = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const fx: FxLevel = isFx(qFx) ? qFx : isFx(stored) ? stored : reduced ? 'off' : 'full';
  const sceneStored = read(typeof localStorage !== 'undefined' ? localStorage : undefined, SCENE_KEY);
  const qScene = query.get('scene');
  return {
    fx,
    // An explicit choice (stored or in the URL) disables the automatic performance downgrade.
    fxExplicit: isFx(qFx) || isFx(stored),
    scene: isScene(qScene) ? qScene : isScene(sceneStored) ? sceneStored : 'auto',
    // Onboarding counts as done only for a permitted test/dev bypass, or for this tab's session WITH a valid stored operator name.
    // A session flag whose identity is missing or corrupt is discarded, so the person returns to the name screen.
    introSeen: bypassActive() || (read(typeof sessionStorage !== 'undefined' ? sessionStorage : undefined, INTRO_KEY) === '1' && getOperator() !== null),
  };
}

let prefs: Prefs = initial();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function setFx(level: FxLevel, explicit = true) {
  prefs = { ...prefs, fx: level, fxExplicit: explicit || prefs.fxExplicit };
  if (explicit) write(localStorage, FX_KEY, level);
  emit();
}
export function setScenePref(scene: ScenePref) {
  prefs = { ...prefs, scene };
  write(localStorage, SCENE_KEY, scene === 'auto' ? null : scene);
  emit();
}
export function markIntroSeen() {
  prefs = { ...prefs, introSeen: true };
  write(sessionStorage, INTRO_KEY, '1');
  emit();
}
export function replayIntro() {
  prefs = { ...prefs, introSeen: false };
  write(sessionStorage, INTRO_KEY, null);
  emit();
}
export const getPrefs = () => prefs;
export function _resetPrefsForTests() {
  write(localStorage, FX_KEY, null); write(localStorage, SCENE_KEY, null); write(sessionStorage, INTRO_KEY, null);
  prefs = initial();
  emit();
}
/** Re-reads storage and the URL without clearing anything: simulates a page reload. */
export function _reloadPrefsForTests() { prefs = initial(); emit(); }
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, () => prefs);
}

/** Which scene to show: the user's choice, or the module's own environment when Auto. */
export function effectiveScene(pref: ScenePref, moduleEnv: EnvName): EnvName {
  return pref === 'auto' ? moduleEnv : pref;
}
