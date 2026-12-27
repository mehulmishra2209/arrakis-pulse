import { useEffect } from 'react';
import { getPrefs, setFx } from '../prefs';
import { toast } from '../store';

/**
 * Samples real frame times while effects are 'full'. If the machine cannot keep up (median
 * frame interval > 42 ms, i.e. below ~24 fps, in two consecutive windows) it drops to 'lite' once
 * and says so. Never runs when the user chose an effects level explicitly.
 */
export function FpsGuard({ active, sceneKey }: { active: boolean; sceneKey: string }) {
  useEffect(() => {
    if (!active || getPrefs().fxExplicit) return;
    let raf = 0, last = 0, strikes = 0, windowStart = 0;
    let deltas: number[] = [];
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      if (document.hidden) { last = 0; return; }
      if (last) deltas.push(t - last);
      last = t;
      if (!windowStart) windowStart = t;
      if (t - windowStart >= 3500) {
        const s = [...deltas].sort((a, b) => a - b);
        const median = s[Math.floor(s.length / 2)] ?? 16;
        if (s.length > 20 && median > 42) strikes++; else strikes = 0;
        deltas = []; windowStart = t;
        if (strikes >= 2) {
          setFx('lite', false);
          toast('ok', 'Visual effects reduced to Lite to keep the interface responsive. Change this in the scene dock.');
        }
      }
    };
    // Give a freshly mounted scene a moment to settle before measuring.
    const start = window.setTimeout(() => { raf = requestAnimationFrame(loop); }, 1500);
    return () => { clearTimeout(start); cancelAnimationFrame(raf); };
  }, [active, sceneKey]);
  return null;
}
