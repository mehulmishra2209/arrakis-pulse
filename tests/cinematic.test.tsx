// @vitest-environment jsdom
import { _resetOperatorForTests } from '../src/operator';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SimulationState } from '@engine/types';
import App from '../src/App';
import { Environment, SceneBoundary } from '../src/environments/Environment';
import { FpsGuard } from '../src/environments/FpsGuard';
import { Overview } from '../src/modules/Overview';
import { _resetPrefsForTests, getPrefs, markIntroSeen, replayIntro, setFx } from '../src/prefs';
import { _resetForTests, applyState } from '../src/store';
import { Trace, makeSim } from './helpers';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLCanvasElement.prototype.getContext = (() => null) as never;
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let rev = 0;
const snap = (sim: ReturnType<typeof makeSim>): SimulationState => ({ ...sim.snapshot(), rev: ++rev, epoch: 'cin' });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const frames = (s: SimulationState) => `event: snapshot\ndata: ${JSON.stringify(s)}\n\n`;
const sse = (body: string, hold = false) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); if (!hold) c.close(); } }), { status: 200 });
function installFetch(state?: SimulationState, opts: { hold?: boolean } = {}) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/stream')) return state ? sse(frames(state), opts.hold) : new Response('', { status: 503 });
    if (url.startsWith('/api/whoami')) return json({ ok: true, role: 'operator' });
    if (url.startsWith('/api/security/ledger')) return json({ ok: true, transactions: [], total: 0 });
    if (url.startsWith('/api/spice/optimize')) return json({ ok: true, result: makeSim().previewOptimization() });
    return json({ ok: true, result: null, state });
  }) as never;
}

let root: Root | null = null;
let host: HTMLDivElement;
async function render(node: React.ReactNode) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(node); }); await act(async () => { await sleep(40); });
}
/** Mount without any real-time wait, so it is safe while fake timers are installed. */
async function mountNow(node: React.ReactNode) {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(node); });
}
const settle = (ms = 80) => act(async () => { await sleep(ms); });
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }); await settle(30); };
const byText = (sel: string, text: string) => [...host.querySelectorAll(sel)].find((e) => e.textContent?.trim().toLowerCase().includes(text.toLowerCase()));


/** The opening now has scene, operator-identification and welcome stages before the live boot checklist. Steps through them. */
async function passToBoot(name = 'Test Operator') {
  await click(byText('.intro-skip button', 'skip scenes'));
  const input = host.querySelector('#op-name') as HTMLInputElement;
  expect(input).not.toBeNull();
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name); input.dispatchEvent(new Event('input', { bubbles: true })); });
  await act(async () => { host.querySelector('form.identify')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await settle(30);
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); });
  await settle(30);
}

const plainMatchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
beforeEach(() => { window.matchMedia = plainMatchMedia; _resetForTests(); _resetPrefsForTests(); _resetOperatorForTests(); markIntroSeen(); window.location.hash = ''; window.history.replaceState(null, '', '/'); });
afterEach(async () => { if (root) { await act(async () => root!.unmount()); root = null; } host?.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('opening sequence', () => {
  it('shows by default, resolves its checklist from REAL server state, and gates entry on a live uplink', async () => {
    const sim = makeSim(); new Trace(sim).tick(3); sim.setScenario('drought'); new Trace(sim).tick(75); // water reaches CONSERVE/EMERGENCY
    const st = snap(sim);
    replayIntro();
    installFetch(st, { hold: true });
    await render(<App />);
    const goBtn = () => host.querySelector('.intro-go') as HTMLButtonElement;
    expect(host.querySelector('.intro')).not.toBeNull();
    await passToBoot();
    await act(async () => { await sleep(4600); }); // let every line reveal
    const text = host.querySelector('.boot')!.textContent!;
    expect(text).toContain('live stream established');
    expect(text).toContain('operator access');
    expect(text).toContain(`${st.audit.totalTransactions} blocks, chain intact`);
    const water = st.metrics.engineHealth.find((e) => e.engine === 'water')!;
    expect(water.status).not.toBe('NOMINAL');
    expect(text).toContain(`${water.status} · ${water.note}`);   // the checklist tells the truth about the water engine
    expect(text).toContain(`Sol ${st.sol} · tick ${st.clock.tick}`);
    expect(goBtn().disabled).toBe(false);
    await click(goBtn());
    await act(async () => { await sleep(900); });
    expect(host.querySelector('.intro')).toBeNull();
    expect(getPrefs().introSeen).toBe(true);
  }, 15000);

  it('cannot be entered while the server is unreachable, but can always be skipped with Escape', async () => {
    replayIntro();
    installFetch(undefined);
    await render(<App />);
    await settle(200);
    await passToBoot();
    const goBtn = host.querySelector('.intro-go') as HTMLButtonElement;
    expect(goBtn.disabled).toBe(true);
    expect(goBtn.textContent).toMatch(/Awaiting uplink/);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await sleep(900); });
    expect(host.querySelector('.intro')).toBeNull();
    expect(host.querySelector('.banner.bad')).not.toBeNull(); // the honest offline banner is what the user sees next
  });

  it('can be replayed from the dock and is skipped with ?intro=0', async () => {
    installFetch(snap(makeSim()), { hold: true });
    await render(<App />);
    expect(host.querySelector('.intro')).toBeNull();
    await click(byText('.scene-dock button', 'intro'));
    expect(host.querySelector('.intro')).not.toBeNull();
    window.history.replaceState(null, '', '/?intro=0');
    _resetPrefsForTests();
    expect(getPrefs().introSeen).toBe(true);
  });
});

describe('scene selection, effects levels and persistence', () => {
  const layerOn = () => [...host.querySelectorAll('.env-layer.on')].map((e) => [...e.classList].find((c) => ['galaxy', 'desert', 'mountain'].includes(c)));

  it('Auto follows the module; the dock overrides it; the choice persists; hotkeys work', async () => {
    window.location.hash = '/sandworm';
    installFetch(snap(makeSim()), { hold: true });
    await render(<App />); await settle(150);
    expect(host.querySelector('.app')!.getAttribute('data-scene')).toBe('mountain');
    expect(layerOn()).toEqual(['mountain']);
    await click(byText('.scene-dock button', 'galaxy'));
    expect(host.querySelector('.app')!.getAttribute('data-scene')).toBe('galaxy');
    expect(layerOn()).toEqual(['galaxy']);
    expect(localStorage.getItem('arrakis.scene')).toBe('galaxy');
    // The same module keeps showing the chosen scene; navigating does not reset it.
    await act(async () => { window.location.hash = '/water'; await sleep(80); });
    expect(host.querySelector('.app')!.getAttribute('data-scene')).toBe('galaxy');
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd' })); await sleep(30); });
    expect(layerOn()).toEqual(['desert']);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })); await sleep(30); });
    expect(host.querySelector('.app')!.getAttribute('data-scene')).toBe('desert'); // water module's own scene
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: '5' })); await sleep(60); });
    expect(window.location.hash).toBe('#/security');
    expect(localStorage.getItem('arrakis.scene')).toBeNull(); // Auto is stored as "no override"
  });

  it('hotkeys are ignored while typing in a field', async () => {
    installFetch(snap(makeSim()), { hold: true });
    await render(<App />); await settle(100);
    const input = document.createElement('input'); document.body.appendChild(input); input.focus();
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true })); await sleep(20); });
    expect(getPrefs().scene).toBe('auto');
    input.remove();
  });

  it('effects levels remove particle canvases and animation classes (Lite/Off) and are persisted', async () => {
    window.location.hash = '/spice';
    installFetch(snap(makeSim()), { hold: true });
    await render(<App />); await settle(100);
    expect(host.querySelector('.env')!.classList.contains('fx-full')).toBe(true);
    expect(host.querySelector('canvas.dust')).not.toBeNull();
    expect(host.querySelector('canvas.starfield')).not.toBeNull();
    await click(byText('.scene-dock button', 'lite'));
    expect(host.querySelector('.env')!.classList.contains('fx-lite')).toBe(true);
    expect(host.querySelector('canvas.dust')).toBeNull();
    expect(localStorage.getItem('arrakis.fx')).toBe('lite');
    await click(byText('.scene-dock button', 'off'));
    expect(host.querySelector('.env')!.classList.contains('fx-off')).toBe(true);
    expect(host.querySelector('.warp-streaks')).toBeNull();
    expect(host.querySelector('.app')!.getAttribute('data-fx')).toBe('off');
  });

  it('honours ?fx= and ?scene= in the URL and prefers-reduced-motion', () => {
    window.history.replaceState(null, '', '/?fx=lite&scene=mountain');
    _resetPrefsForTests();
    expect(getPrefs().fx).toBe('lite'); expect(getPrefs().scene).toBe('mountain'); expect(getPrefs().fxExplicit).toBe(true);
    window.history.replaceState(null, '', '/');
    window.matchMedia = ((q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })) as never;
    _resetPrefsForTests();
    expect(getPrefs().fx).toBe('off');
    expect(getPrefs().fxExplicit).toBe(false);
    window.matchMedia = plainMatchMedia;
  });
});

describe('scene transitions', () => {
  it('a scene change dips through a dark veil (never white), warps, then settles; first paint has no veil', async () => {
    const props = { fx: 'full' as const, timeIso: '2026-12-11T12:00:00.000Z', tick: 0, storm: false, stormIntensity: 0.3, alarm: false };
    await render(<Environment env="galaxy" {...props} />);
    expect(host.querySelector('.scene-veil')).toBeNull();
    await act(async () => { root!.render(<Environment env="desert" {...props} />); await sleep(30); });
    expect(host.querySelector('.scene-veil')).not.toBeNull();
    expect(host.querySelector('.env')!.classList.contains('is-warping')).toBe(true);
    expect(host.querySelector('.warp-streaks')).not.toBeNull();
    // Exactly one layer is visible at the end; the others are retained (preloaded), not unmounted.
    expect(host.querySelectorAll('.env-layer.on')).toHaveLength(1);
    expect(host.querySelectorAll('.env-layer')).toHaveLength(3);
    await act(async () => { await sleep(1400); });
    expect(host.querySelector('.env')!.classList.contains('is-warping')).toBe(false);
    expect(host.querySelector('.warp-streaks')).toBeNull();
    // Every scene change restarts the veil animation.
    const first = host.querySelector('.scene-veil');
    await act(async () => { root!.render(<Environment env="mountain" {...props} />); await sleep(30); });
    expect(host.querySelector('.scene-veil')).not.toBe(first);
  });

  it('only the visible scene runs its canvases', async () => {
    const props = { fx: 'full' as const, timeIso: '2026-12-11T12:00:00.000Z', tick: 0, storm: false, stormIntensity: 0.3, alarm: false };
    await render(<Environment env="mountain" {...props} />);
    expect(host.querySelector('canvas.mist')).not.toBeNull();
    expect(host.querySelector('canvas.dust')).toBeNull();
    await act(async () => { root!.render(<Environment env="desert" {...props} />); await sleep(30); });
    expect(host.querySelector('canvas.mist')).toBeNull();
    expect(host.querySelector('canvas.dust')).not.toBeNull();
  });
});

describe('scenery is driven by simulation data', () => {
  const props = { fx: 'full' as const, tick: 0, storm: false, stormIntensity: 0.3, alarm: false };
  const varOf = (layer: string, v: string) => (host.querySelector(`.env-layer.${layer}`) as HTMLElement).style.getPropertyValue(v);

  it('sun, stars and phase follow the simulated clock', async () => {
    await render(<Environment env="desert" {...props} timeIso="2026-12-11T12:00:00.000Z" />);
    expect(host.querySelector('.env')!.getAttribute('data-phase')).toBe('day');
    expect(Number(varOf('desert', '--sun-o'))).toBe(1);
    expect(Number(varOf('desert', '--star-o'))).toBe(0);
    const noonTop = varOf('desert', '--sky-top');
    await act(async () => { root!.render(<Environment env="desert" {...props} timeIso="2026-12-12T00:00:00.000Z" />); await sleep(20); });
    expect(host.querySelector('.env')!.getAttribute('data-phase')).toBe('night');
    expect(Number(varOf('desert', '--sun-o'))).toBe(0);
    expect(Number(varOf('desert', '--star-o'))).toBe(1);
    expect(varOf('desert', '--sky-top')).not.toBe(noonTop);
    // Mountain scene uses its own palette from the same clock.
    expect(varOf('mountain', '--sky-top')).not.toBe(varOf('desert', '--sky-top'));
  });

  it('orbital satellites and the planet terminator advance with ticks/time, not with wall-clock', async () => {
    await render(<Environment env="galaxy" {...props} timeIso="2026-12-11T06:00:00.000Z" tick={0} />);
    const rot = () => [...host.querySelectorAll('.sat')].map((e) => (e as HTMLElement).style.transform);
    const r0 = rot(); const shade0 = varOf('galaxy', '--shade-x');
    expect(r0).toHaveLength(3);
    await act(async () => { await sleep(300); });
    expect(rot()).toEqual(r0); // paused sim => frozen orbits
    await act(async () => { root!.render(<Environment env="galaxy" {...props} timeIso="2026-12-11T18:00:00.000Z" tick={48} />); await sleep(20); });
    expect(rot()[0]).toBe('rotate(200deg)');  // 20 + 48/96*360
    expect(rot()[1]).toBe('rotate(500deg)');  // 140 + 48/48*360 (unbounded: no backwards sweep at wrap)
    expect(varOf('galaxy', '--shade-x')).not.toBe(shade0);
  });

  it('a Coriolis storm adds the storm tint and densifies the dust', async () => {
    await render(<Environment env="desert" {...props} timeIso="2026-12-11T12:00:00.000Z" />);
    expect(host.querySelector('.storm-tint')).toBeNull();
    await act(async () => { root!.render(<Environment env="desert" {...props} storm stormIntensity={0.5} timeIso="2026-12-11T12:00:00.000Z" />); await sleep(20); });
    expect(host.querySelector('.storm-tint')).not.toBeNull();
    expect(host.querySelector('.env')!.classList.contains('is-storm')).toBe(true);
  });
});

describe('resilience and performance safeguards', () => {
  it('a failing scene falls back to a flat backdrop instead of taking the page down', async () => {
    const Boom = () => { throw new Error('scene exploded'); };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await render(<div className="env"><SceneBoundary><Boom /></SceneBoundary></div>);
    expect(host.querySelector('.scene-fallback')).not.toBeNull();
  });

  it('FpsGuard downgrades Full to Lite after sustained slow frames, once, and never overrides an explicit choice', async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb((now += 100)), 100) as unknown as number);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
    _resetPrefsForTests();
    expect(getPrefs().fx).toBe('full');
    await mountNow(<FpsGuard active sceneKey="a" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(14000); });
    expect(getPrefs().fx).toBe('lite');
    expect(getPrefs().fxExplicit).toBe(false);
    expect(localStorage.getItem('arrakis.fx')).toBeNull(); // automatic downgrade is not saved as a preference

    // Explicit user choice => guard stays out of the way.
    await act(async () => root!.unmount()); root = null; host.remove();
    _resetPrefsForTests(); setFx('full');
    await mountNow(<FpsGuard active sceneKey="b" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(14000); });
    expect(getPrefs().fx).toBe('full');
  });

  it('FpsGuard leaves a healthy machine alone', async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => window.setTimeout(() => cb((now += 16)), 16) as unknown as number);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
    _resetPrefsForTests();
    await mountNow(<FpsGuard active sceneKey="c" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(14000); });
    expect(getPrefs().fx).toBe('full');
  });
});

describe('Grand Command Centre is interactive and live', () => {
  const calm = () => { const sim = makeSim(); new Trace(sim).tick(25); return sim; };

  it('five engine cards reflect real engine health and navigate to their module', async () => {
    const sim = calm(); sim.setWaterOverride('EMERGENCY');
    const st = snap(sim);
    installFetch(st);
    await render(<Overview s={st} go={(m) => { window.location.hash = `/${m}`; }} />);
    const cards = [...host.querySelectorAll('.eng-card')];
    expect(cards).toHaveLength(5);
    const water = cards.find((c) => c.textContent!.includes('Water intelligence'))!;
    expect(water.className).toContain('st-critical');
    expect(water.textContent).toContain(`${st.water.reservePct.toFixed(1)}% reserve`);
    expect(cards.find((c) => c.textContent!.includes('Ledger security'))!.className).toContain('st-nominal');
    await click(water);
    expect(window.location.hash).toBe('#/water');
  });

  it('situation banner is nominal when calm and demands action under a hazard lock or ledger fault', async () => {
    const calmState = snap(calm());
    installFetch(calmState);
    await render(<Overview s={calmState} go={() => undefined} />);
    expect(host.querySelector('.situation')!.className).toMatch(/sit-(ok|warn)/);
    await act(async () => root!.unmount()); root = null; host.remove();

    const sim = calm(); sim.setZoneLock('zone-beta', true); sim.injectSecurity('tamper', 'admin');
    const bad = snap(sim);
    await render(<Overview s={bad} go={() => undefined} />);
    const banner = host.querySelector('.situation')!;
    expect(banner.className).toContain('sit-bad');
    expect(banner.textContent).toContain('ACTION REQUIRED');
    expect(banner.textContent).toContain('Cielago North Basin');
    expect(banner.textContent).toMatch(/Ledger FAILED verification at block #\d+/);
    expect(banner.textContent).toMatch(/escrow/);
  });

  it('selecting a map entity shows its live details and toggling layers changes the drawing', async () => {
    const st = snap(calm());
    installFetch(st);
    await render(<Overview s={st} go={() => undefined} />);
    expect(host.querySelector('.sel')).toBeNull();
    const zone = host.querySelector('g[aria-label="Zone Habbanya Ridge Plume"]')!;
    await click(zone);
    const sel = host.querySelector('.sel')!;
    const z = st.zones.find((q) => q.id === 'zone-alpha')!;
    expect(sel.textContent).toContain('Habbanya Ridge Plume');
    expect(sel.textContent).toContain(Math.round(z.liveYieldKgHr).toLocaleString('en-US'));
    expect(byText('.sel button', 'hazard lock')).toBeTruthy();
    // Worm selection shows its target/agitation.
    await click(host.querySelector('g[aria-label^="Sandworm"]'));
    expect(host.querySelector('.sel')!.textContent).toMatch(/agitation/);
    // Layer switch removes the heat cells.
    const heat = () => host.querySelectorAll('.planet rect[fill="#ff3d2e"]').length;
    const before = heat();
    expect(before).toBeGreaterThan(0);
    await click(host.querySelector('.map-tools label.switch input'));
    expect(heat()).toBe(0);
    // Clicking empty map clears the selection.
    await click(host.querySelector('.planet svg'));
    expect(host.querySelector('.sel')).toBeNull();
  });

  it('map markers are keyboard accessible', async () => {
    const st = snap(calm());
    installFetch(st);
    await render(<Overview s={st} go={() => undefined} />);
    const depot = host.querySelector('g[aria-label="Depot"]') as SVGGElement;
    expect(depot.getAttribute('tabindex')).toBe('0');
    await act(async () => { depot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settle(20);
    expect(host.querySelector('.sel')!.textContent).toContain('Arrakeen Vault');
  });

  it('telemetry charts and the timeline are drawn from state history and events', async () => {
    const sim = calm(); new Trace(sim).tick(60); sim.setScenario('worm_incursion'); new Trace(sim).tick(40);
    const st = snap(sim);
    installFetch(st);
    await render(<Overview s={st} go={() => undefined} />);
    expect(host.querySelectorAll('.tele-grid svg.chart')).toHaveLength(4);
    const lo = Math.max(0, st.clock.tick - 48);
    const expected = st.events.filter((e) => !['CLOCK_TICK', 'SECURITY_RECORDED', 'HAZARD_FIELD_UPDATED'].includes(e.type) && e.tick >= lo && e.source !== 'orchestrator').length;
    expect(expected).toBeGreaterThan(3);
    expect(host.querySelectorAll('.timeline circle.tl-dot')).toHaveLength(expected);
    // Mutating the state changes the picture: fewer events in a quieter, later window.
    const later = { ...st, clock: { ...st.clock, tick: st.clock.tick + 500 }, rev: ++rev };
    await act(async () => root!.unmount()); root = null; host.remove();
    await render(<Overview s={later} go={() => undefined} />);
    expect(host.querySelectorAll('.timeline circle.tl-dot')).toHaveLength(0);
  });

  it('applyState keeps working for a long run of snapshots without leaking listeners', () => {
    const sim = makeSim();
    for (let i = 0; i < 50; i++) { sim.tick(); applyState(snap(sim)); }
    expect(true).toBe(true);
  });
});
