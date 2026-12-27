import { useEffect, useState } from 'react';
import type { ModuleId } from '@engine/types';
import type { EnvName } from './environments/Environment';

export const MODULES: Array<{ id: ModuleId; label: string; short: string; env: EnvName; glyph: string; blurb: string }> = [
  { id: 'overview', label: 'Grand Command', short: 'Command', env: 'galaxy', glyph: '◉', blurb: 'Whole-civilisation situational picture' },
  { id: 'spice', label: 'Spice Economy', short: 'Spice', env: 'desert', glyph: '◆', blurb: 'Extraction, yield forecasting, market' },
  { id: 'sandworm', label: 'Sandworm Watch', short: 'Sandworm', env: 'mountain', glyph: '≋', blurb: 'Seismic threat, hazard zones, locks' },
  { id: 'water', label: 'Water Control', short: 'Water', env: 'desert', glyph: '◒', blurb: 'Reservoirs, allocation, sustainability' },
  { id: 'security', label: 'Ledger Security', short: 'Security', env: 'galaxy', glyph: '⬢', blurb: 'Hash-chain, signatures, tamper alerts' },
  { id: 'pathfinding', label: 'Route Command', short: 'Routes', env: 'mountain', glyph: '⌖', blurb: 'A* routing, fleet, terrain intelligence' },
];

const ids = new Set(MODULES.map((m) => m.id as string));

function read(): ModuleId {
  const h = window.location.hash.replace(/^#\/?/, '').split(/[?&]/)[0];
  return (ids.has(h) ? h : 'overview') as ModuleId;
}

export function useModule(): [ModuleId, (m: ModuleId) => void] {
  const [m, setM] = useState<ModuleId>(read);
  useEffect(() => {
    const on = () => setM(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [m, (next) => { window.location.hash = `/${next}`; }];
}
