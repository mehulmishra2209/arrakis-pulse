// @vitest-environment jsdom
// The engine hero visuals must be drawn from the state they are given, and only from it.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { SimulationState } from '@engine/types';
import { ChainStrip, SeismicWaterfall, SpiceField, WaterFlow } from '../src/ui/heroes';
import { SceneDock } from '../src/SceneDock';
import { Trace, makeSim } from './helpers';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement;
async function mount(node: React.ReactNode) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(node); });
}
afterEach(async () => { if (root) { await act(async () => root!.unmount()); root = null; } host?.remove(); });
const state = (ticks = 40, scenario?: 'worm_incursion'): SimulationState => {
  const sim = makeSim(); if (scenario) sim.setScenario(scenario); new Trace(sim).tick(ticks); return sim.snapshot();
};
const q = (sel: string) => host.querySelectorAll(sel);

describe('SpiceField', () => {
  it('draws one field and one label per zone, one mark per crawler, and flags exactly the locked zones', async () => {
    const s = state(60, 'worm_incursion');
    await mount(<SpiceField s={s} />);
    expect(q('[data-zone]').length).toBe(s.zones.length);
    expect(q('.fld-tag').length).toBe(s.zones.length);
    expect(q('.spice-field g > rect').length).toBeGreaterThanOrEqual(s.harvesters.length);
    expect([...q('[data-zone][data-locked]')].map((e) => (e as HTMLElement).dataset.zone).sort()).toEqual(s.zones.filter((z) => z.status === 'HAZARD_LOCK').map((z) => z.id).sort());
    expect(host.textContent).toContain('SIMULATED');
    expect(q('svg')[0].getAttribute('aria-label')).toContain(`${s.harvesters.length} crawlers`);
  });
  it('shows a stopped field honestly: no plumes for a zone with no output', async () => {
    const s = state(20);
    const dead = { ...s, zones: s.zones.map((z) => ({ ...z, liveYieldKgHr: 0 })) };
    await mount(<SpiceField s={dead} />);
    expect(q('.plume').length).toBe(0);
  });
});

describe('SeismicWaterfall', () => {
  it('has one row per sensor with one cell per stored reading, and one track per worm', async () => {
    const s = state(30);
    await mount(<SeismicWaterfall s={s} />);
    expect(q('[data-sensor]').length).toBe(s.sandworm.sensors.length);
    s.sandworm.sensors.forEach((se, i) => expect(q('[data-sensor]')[i].querySelectorAll('rect').length).toBe(se.history.length));
    expect(q('.wf-worm').length).toBe(s.sandworm.worms.length);
    expect(host.textContent).toContain(`Threat index ${s.sandworm.threatIndex}/100`);
  });
  it('renders without worms or readings', async () => {
    const s = state(5);
    await mount(<SeismicWaterfall s={{ ...s, sandworm: { ...s.sandworm, worms: [], sensors: [] } }} />);
    expect(q('.wf-worm').length).toBe(0);
    expect(host.textContent).toContain('No worm tracks');
  });
});

describe('WaterFlow', () => {
  it('prints exactly the engine breakdown and the reserve', async () => {
    const s = state(30);
    await mount(<WaterFlow s={s} />);
    const text = (k: string) => host.querySelector(`[data-flow="${k}"] .wf-num`)?.textContent;
    const f = (v: number) => `${Math.round(Math.abs(v)).toLocaleString('en-US')} L/h`;
    expect(text('Vaporators')).toBe(f(s.water.breakdown.vaporatorsLph));
    expect(text('Stillsuit reclaim')).toBe(f(s.water.breakdown.stillsuitReclaimLph));
    expect(text('Crawler cooling')).toBe(f(s.water.breakdown.harvesterCoolingDrawLph));
    expect(text('Population')).toBe(f(s.water.breakdown.populationDrawLph));
    expect(text('Evaporation & seepage')).toBe(f(s.water.breakdown.evaporationLossLph));
    expect(host.querySelector('.wf-pct')?.textContent).toBe(`${(Math.round(s.water.reservePct * 10) / 10).toFixed(1)}%`);
    expect(q('[data-flow="Rainfall (reanalysis)"]').length).toBe(0); // rainfall exists only under a stored dataset
  });
  it('adds a rainfall source, labelled as reanalysis, only when the engine reports it', async () => {
    const s = state(10);
    await mount(<WaterFlow s={{ ...s, water: { ...s.water, breakdown: { ...s.water.breakdown, rainfallLph: 12 } } }} />);
    expect(q('[data-flow="Rainfall (reanalysis)"]').length).toBe(1);
  });
  it('survives an all-zero breakdown', async () => {
    const s = state(5);
    const z = { ...s.water, breakdown: { vaporatorsLph: 0, stillsuitReclaimLph: 0, harvesterCoolingDrawLph: 0, populationDrawLph: 0, evaporationLossLph: 0 }, inflowLph: 0, outflowLph: 0 };
    await mount(<WaterFlow s={{ ...s, water: z }} />);
    expect(host.innerHTML).not.toContain('NaN');
  });
});

describe('ChainStrip', () => {
  it('shows the newest 14 blocks oldest-first with their real statuses', async () => {
    const s = state(60);
    await mount(<ChainStrip s={s} />);
    const tail = s.transactions.slice(-14);
    expect([...q('.cn')].map((e) => (e as HTMLElement).dataset.index)).toEqual(tail.map((t) => String(t.index)));
    expect([...q('.cn')].map((e) => (e as HTMLElement).dataset.status)).toEqual(tail.map((t) => t.status));
    expect(q('.cn.unlinked').length).toBe(0);
    expect(q('.cn.head').length).toBe(1);
  });
  it('detaches a node whose previous-hash link is broken and marks a tampered block', async () => {
    const s = state(60);
    const tx = s.transactions.map((t) => ({ ...t }));
    tx[tx.length - 3] = { ...tx[tx.length - 3], prevHash: 'deadbeef', status: 'TAMPERED' };
    await mount(<ChainStrip s={{ ...s, transactions: tx, audit: { ...s.audit, chainIntact: false, brokenAtIndex: tx[tx.length - 3].index } }} />);
    expect(q('.cn.unlinked').length).toBe(1);
    expect(q('.cn.st-tampered').length).toBe(1);
    expect(host.textContent).toContain('Chain broken');
  });
});

describe('SceneDock', () => {
  it('collapses to one button on narrow screens, keeps every control in the DOM and toggles aria-expanded', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('1180'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
    try {
      await mount(<SceneDock s={null} moduleEnv="desert" shown="desert" />);
      const dock = host.querySelector('.scene-dock')!;
      const toggle = host.querySelector('.dock-toggle') as HTMLButtonElement;
      expect(dock.classList.contains('collapsed')).toBe(true);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(dock.querySelectorAll('.dock-group button').length).toBe(7);
      await act(async () => { toggle.click(); });
      expect(dock.classList.contains('collapsed')).toBe(false);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
    } finally { window.matchMedia = real; }
  });
});
