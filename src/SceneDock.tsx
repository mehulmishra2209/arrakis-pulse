import { useState } from 'react';
import type { SimulationState } from '@engine/types';
import type { EnvName } from './environments/Environment';
import { localHours, sunState } from './environments/lighting';
import { replayIntro, setFx, setScenePref, usePrefs } from './prefs';
import type { FxLevel, ScenePref } from './prefs';
import { title } from './ui/format';

const SCENES: Array<{ id: ScenePref; label: string; key: string; hint: string }> = [
  { id: 'auto', label: 'Auto', key: 'A', hint: 'Each module picks its own environment' },
  { id: 'desert', label: 'Desert', key: 'D', hint: 'Dunes, dust and the Arrakis sun' },
  { id: 'mountain', label: 'Mountain', key: 'M', hint: 'Ridges, clouds and mist' },
  { id: 'galaxy', label: 'Galaxy', key: 'G', hint: 'Orbit, nebulae and the planet limb' },
];
const FX: Array<{ id: FxLevel; label: string; hint: string }> = [
  { id: 'full', label: 'Full', hint: 'Particles, parallax and motion' },
  { id: 'lite', label: 'Lite', hint: 'Static scenery, no particle canvases' },
  { id: 'off', label: 'Off', hint: 'Flat backdrop, no animation' },
];

/**
 * Scene selector, effects budget and live environment readouts. Everything shown is derived from
 * simulation state (local time, sun elevation) or the user's own preferences; nothing is decorative.
 */
export function SceneDock({ s, moduleEnv, shown }: { s: SimulationState | null; moduleEnv: EnvName; shown: EnvName }) {
  const prefs = usePrefs();
  // On narrow or short screens (phones, 13-inch laptops) the dock starts as a single button so it cannot cover content; the controls stay in the DOM.
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 1180px), (max-height: 820px)').matches);
  const sun = s ? sunState(localHours(s.timestamp)) : null;
  const hh = sun ? Math.floor(sun.hours).toString().padStart(2, '0') : '--';
  const mm = sun ? Math.round((sun.hours % 1) * 60).toString().padStart(2, '0') : '--';
  return (
    <aside id="scene-dock-body" className={`scene-dock ${collapsed ? 'collapsed' : ''}`} aria-label="Scene and effects controls">
      <button type="button" className="dock-toggle" aria-expanded={!collapsed} aria-controls="scene-dock-body" onClick={() => setCollapsed((c) => !c)}>{collapsed ? 'Scene · FX ▴' : 'Hide ▾'}</button>
      <div className="dock-group" role="group" aria-label="Scene">
        <span className="dock-label">Scene</span>
        {SCENES.map((sc) => (
          <button key={sc.id} type="button" className={prefs.scene === sc.id ? 'on' : ''} aria-pressed={prefs.scene === sc.id} title={`${sc.hint} (key ${sc.key})`} onClick={() => setScenePref(sc.id)}>
            {sc.label}{sc.id === 'auto' && prefs.scene === 'auto' ? <small> · {title(moduleEnv)}</small> : null}
          </button>
        ))}
      </div>
      <div className="dock-group" role="group" aria-label="Visual effects">
        <span className="dock-label">FX</span>
        {FX.map((f) => (
          <button key={f.id} type="button" className={prefs.fx === f.id ? 'on' : ''} aria-pressed={prefs.fx === f.id} title={f.hint} onClick={() => setFx(f.id)}>{f.label}</button>
        ))}
      </div>
      <div className="dock-read" title="Derived from the simulation clock: pause the simulation and the sun stops">
        <span>{title(shown)}</span>
        <b>{hh}:{mm}</b>
        <span>{sun ? `${sun.phase} · sun ${sun.degrees >= 0 ? '+' : ''}${Math.round(sun.degrees)}°` : 'no signal'}</span>
      </div>
      <button type="button" className="dock-intro" onClick={replayIntro} title="Replay the opening sequence">▶ Intro</button>
    </aside>
  );
}
