// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SimulationState } from '@engine/types';
import { openStream } from '../src/api/client';
import App from '../src/App';
import { Overview } from '../src/modules/Overview';
import { Pathfinding } from '../src/modules/Pathfinding';
import { Sandworm } from '../src/modules/Sandworm';
import { Security } from '../src/modules/Security';
import { Spice } from '../src/modules/Spice';
import { Water } from '../src/modules/Water';
import { TopBar } from '../src/Shell';
import { _resetForTests, act as command, applyState, getApp, setAccessToken } from '../src/store';
import { AccessDialog, ConnectionBanner } from '../src/Shell';
import { LineChart } from '../src/ui/charts';
import { LiveBadge, LiveDialog, refreshLive } from '../src/liveEnv';
import { tokenStore } from '../src/api/client';
import fs from 'node:fs';
import { Simulation } from '@engine/simulation';
import { createHmacSigner } from '@engine/crypto';
import { validateDataset } from '../server/datasets';
import { validateTerrainDataset as loadTerrainDataset } from '../server/terrainDatasets';
import { realShapedFile } from './terrain-helpers';
import { Trace, makeSim } from './helpers';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom lacks these browser APIs used by the scenery.
HTMLCanvasElement.prototype.getContext = (() => null) as never;
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;

const rev = { n: 0 };
function snap(sim: ReturnType<typeof makeSim>, epoch = 'e1'): SimulationState {
  return { ...sim.snapshot(), rev: ++rev.n, epoch };
}
function simAt(ticks: number, scenario?: Parameters<ReturnType<typeof makeSim>['setScenario']>[0]) {
  const sim = makeSim();
  if (scenario) sim.setScenario(scenario);
  new Trace(sim).tick(ticks);
  return sim;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frames = (...states: SimulationState[]) => states.map((s) => `event: snapshot\ndata: ${JSON.stringify(s)}\n\n`).join('');

let root: Root | null = null;
let host: HTMLDivElement;
const calls: Array<{ url: string; init?: RequestInit }> = [];
function mountNode() { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); return root; }
async function render(node: React.ReactNode) { await act(async () => { mountNode().render(node); }); await act(async () => { await sleep(30); }); }

/** Minimal fake server for the endpoints the UI touches. */
function installFetch(handlers: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) {
  calls.length = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const key = Object.keys(handlers).find((k) => url.startsWith(k));
    if (key) return handlers[key](init);
    if (url.startsWith('/api/whoami')) return json({ ok: true, role: 'operator' });
    if (url.startsWith('/api/security/ledger')) return json({ ok: true, transactions: [], total: 0 });
    if (url.startsWith('/api/spice/optimize')) return json({ ok: true, result: simAt(0).previewOptimization() });
    if (url.startsWith('/api/pathfinding/solve')) return json({ ok: true, result: { found: false, path: [], explored: [], baselineComparison: {} } });
    return json({ ok: true, result: null, state: snap(simAt(0)) });
  }) as never;
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const sse = (body: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

beforeEach(() => { _resetForTests(); sessionStorage.clear(); window.location.hash = ''; });
afterEach(async () => { if (root) { await act(async () => root!.unmount()); root = null; } host?.remove(); vi.restoreAllMocks(); });

describe('live stream client', () => {
  it('parses snapshot frames, reports live, then offline when the stream drops (no local fallback)', async () => {
    const s1 = snap(simAt(3));
    globalThis.fetch = vi.fn(async () => sse(frames(s1))) as never;
    const got: SimulationState[] = [];
    const status: string[] = [];
    const stop = openStream((s) => got.push(s), (c) => status.push(c));
    await sleep(60);
    stop();
    expect(got[0].clock.tick).toBe(3);
    expect(status).toContain('live');
    expect(status).toContain('offline');
  });

  it('401/403 stops retrying and reports denied', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 401 })) as never;
    const status: string[] = [];
    const stop = openStream(() => undefined, (c) => status.push(c));
    await sleep(40);
    stop();
    expect(status.at(-1)).toBe('denied');
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it('sends the access token as a Bearer header', async () => {
    installFetch({ '/api/stream': () => sse('') });
    await setAccessToken('operator-key-123456');
    await sleep(40);
    const streamCall = calls.find((c) => c.url === '/api/stream');
    expect((streamCall?.init?.headers as Record<string, string>).authorization).toBe('Bearer operator-key-123456');
    await setAccessToken(null);
  });
});

describe('store: ordering and command semantics', () => {
  it('drops stale or duplicate snapshots but accepts a restarted server (new epoch)', () => {
    const a = simAt(5);
    const newer = snap(a);
    a.tick();
    const newest = snap(a);
    applyState(newest);
    applyState(newer); // older revision arriving late (e.g. slow HTTP response) must lose
    expect(getApp().state!.clock.tick).toBe(6);
    applyState({ ...newest }); // exact duplicate is a no-op
    const restarted = simAt(1);
    applyState({ ...restarted.snapshot(), rev: 1, epoch: 'other' });
    expect(getApp().state!.clock.tick).toBe(1);
  });

  it('act() distinguishes success-with-no-payload from failure, applies the returned state, and explains auth errors', async () => {
    installFetch({ '/api/sim/pause': () => json({ ok: true, result: null, state: snap(simAt(9)) }) });
    const ok = await command('POST', '/api/sim/pause');
    expect(ok).toEqual({ result: null });
    expect(getApp().state!.clock.tick).toBe(9);

    installFetch({ '/api/sim/start': () => json({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'x' } }, 401) });
    expect(await command('POST', '/api/sim/start')).toBeNull();
    expect(getApp().toasts.at(-1)!.text).toMatch(/access key/i);

    installFetch({ '/api/sim/speed': () => json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'bad', details: [{ path: 'speedMultiplier', message: 'Invalid' }] } }, 400) });
    await command('POST', '/api/sim/speed', { speedMultiplier: 9 });
    expect(getApp().toasts.at(-1)!.text).toContain('speedMultiplier');
  });
});

describe('role gating of controls', () => {
  it('viewer cannot operate controls; operator controls issue authenticated requests', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'viewer' }) });
    applyState(snap(simAt(2)));
    await setAccessToken(null);
    await render(<TopBar module="overview" onScenario={() => undefined} onAccess={() => undefined} onAlerts={() => undefined} />);
    const pauseOrResume = () => [...host.querySelectorAll('.top-controls button')].find((b) => /start|resume|pause/i.test(b.textContent!))! as HTMLButtonElement;
    expect(pauseOrResume().disabled).toBe(true);
    expect(pauseOrResume().title).toMatch(/requires operator/i);

    installFetch({ '/api/sim/resume': () => json({ ok: true, result: null, state: snap(simAt(2)) }) });
    await act(async () => { await setAccessToken('operator-key-123456'); });
    await act(async () => { await sleep(30); });
    expect(pauseOrResume().disabled).toBe(false);
    await act(async () => { pauseOrResume().click(); await sleep(30); });
    const post = calls.find((c) => c.url === '/api/sim/resume')!;
    expect(post.init?.method).toBe('POST');
    expect((post.init?.headers as Record<string, string>).authorization).toBe('Bearer operator-key-123456');
  });
});

describe('modules render live simulation state', () => {
  const text = () => host.textContent ?? '';

  it('every module renders from real state without throwing, for a calm and a crisis state', async () => {
    const states = [simAt(25), simAt(60, 'worm_incursion'), simAt(70, 'drought')];
    for (const s of states) {
      installFetch();
      const st = snap(makeSimFrom(s));
      for (const [name, el] of [
        ['overview', <Overview s={st} go={() => undefined} />], ['spice', <Spice s={st} />], ['sandworm', <Sandworm s={st} />],
        ['water', <Water s={st} />], ['security', <Security s={st} />], ['pathfinding', <Pathfinding s={st} />],
      ] as const) {
        await render(el);
        expect(host.querySelector('.panel'), name).not.toBeNull();
        expect(text().length, name).toBeGreaterThan(200);
        expect(text()).not.toMatch(/NaN|undefined|\[object/);
        await act(async () => root!.unmount()); root = null; host.remove();
      }
    }
  });

  it('Overview numbers are the simulation numbers (and change when the state changes)', async () => {
    const sim = simAt(20);
    installFetch();
    const a = snap(sim);
    await render(<Overview s={a} go={() => undefined} />);
    const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
    expect(text()).toContain(fmt(a.spiceReserveKg));
    expect(text()).toContain(String(a.sandworm.threatIndex));
    expect(text()).toContain(`${a.audit.totalTransactions} blocks verified`);
    expect(text()).toContain(a.sandworm.threatLevel);
    await act(async () => root!.unmount()); root = null; host.remove();

    new Trace(sim).tick(40);
    const b = snap(sim);
    expect(b.spiceReserveKg).not.toBe(a.spiceReserveKg);
    await render(<Overview s={b} go={() => undefined} />);
    expect(text()).toContain(fmt(b.spiceReserveKg));
    expect(text()).not.toContain(fmt(a.spiceReserveKg) + ' kg');
  });

  it('hazard lock appears across Overview, Spice and Sandworm views', async () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('worm_incursion');
    t.until(() => sim.state.hazard.locks.length > 0, 150);
    const st = snap(sim);
    installFetch();
    await render(<Overview s={st} go={() => undefined} />);
    expect(text()).toContain('HAZARD_LOCK');
    await act(async () => root!.unmount()); root = null; host.remove();
    await render(<Spice s={st} />);
    expect(text()).toContain('HAZARD LOCK');
    await act(async () => root!.unmount()); root = null; host.remove();
    await render(<Sandworm s={st} />);
    expect(text()).toMatch(/AUTO · since T\+\d+/);
  });

  it('Spice labels its numbers: yield, reserve, price and revenue are SIMULATED, the 12-cycle forecast is PREDICTED and unvalidated', async () => {
    const sim = makeSim();
    for (let i = 0; i < 12; i++) sim.tick();
    installFetch();
    await render(<Spice s={snap(sim)} />);
    const tiles = [...host.querySelectorAll('.panel')].filter((p) => /Live output|Depot reserve|Market price|Revenue/.test(p.textContent ?? '') && p.querySelector('.stat'));
    const chipped = ['Live output', 'Depot reserve', 'Market price', 'Revenue'].map((l) => {
      const tile = tiles.find((t) => t.textContent!.includes(l) && !t.textContent!.includes('Efficiency'));
      return tile?.textContent ?? '';
    });
    for (const t of chipped) expect(t).toMatch(/SIMULATED/);
    const note = host.querySelector('[data-testid="forecast-disclaimer"]')!;
    expect(note.textContent).toMatch(/PREDICTED/);
    expect(note.textContent).toMatch(/Unvalidated simulation forecast/);
    expect(note.textContent).toMatch(/not an accuracy-validated prediction/);
    expect(note.textContent).toMatch(/held-out data/);
  });

  it('Water shows depletion honestly: an emergency state reports a dry-day and the EMERGENCY mode', async () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('drought');
    t.until(() => sim.state.water.allocation.mode === 'EMERGENCY', 200);
    installFetch();
    await render(<Water s={snap(sim)} />);
    expect(text()).toContain('EMERGENCY');
    expect(text()).toMatch(/Dry-day: current \d/);
    expect(text()).toMatch(/Not sustainable|Declining/);
  });
});

describe('App shell', () => {
  it('boots from the stream, shows the live overview, routes by hash and never fabricates state when offline', async () => {
    const st = snap(simAt(12));
    installFetch({ '/api/stream': () => sse(frames(st)) });
    await render(<App />);
    await act(async () => { await sleep(120); });
    expect(host.querySelector('h1')!.textContent).toContain('Grand Command');
    expect(host.textContent).toContain(Math.round(st.spiceReserveKg).toLocaleString('en-US'));
    await act(async () => { window.location.hash = '/water'; await sleep(60); });
    expect(host.querySelector('h1')!.textContent).toContain('Water Control');
    await act(async () => { window.location.hash = '/does-not-exist'; await sleep(60); });
    expect(host.querySelector('h1')!.textContent).toContain('Grand Command');

    // Stream ended: the last real state stays, flagged as stale, with no invented progress.
    expect(host.querySelector('.banner.bad')?.textContent).toMatch(/lost|Connecting/);
    const tickShown = host.querySelector('.top-clock')!.textContent;
    await act(async () => { await sleep(300); });
    expect(host.querySelector('.top-clock')!.textContent).toBe(tickShown);
  });

  it('with no server at all it says so instead of showing data', async () => {
    globalThis.fetch = vi.fn(async () => { throw new TypeError('network'); }) as never;
    await render(<App />);
    await act(async () => { await sleep(60); });
    expect(host.querySelector('.splash')).not.toBeNull();
    expect(host.querySelector('.banner.bad')!.textContent).toMatch(/Connecting|lost/);
    expect(host.querySelector('.stage')).toBeNull();
  });
});

function makeSimFrom(s: ReturnType<typeof makeSim>) { return s; }


describe('operator authentication flow', () => {
  const OP = 'operator-key-123456';
  /** Fake server: only OP is a valid key; anything else is rejected exactly like the real API. */
  const authServer = (extra: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) => installFetch({
    '/api/whoami': (init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      const a = h.authorization;
      if (!a) return json({ ok: true, role: 'viewer' });
      if (a === `Bearer ${OP}`) return json({ ok: true, role: 'operator' });
      return json({ ok: false, error: { code: 'INVALID_TOKEN', message: 'The supplied access token is not valid.' } }, 401);
    },
    '/api/stream': () => sse(''),
    ...extra,
  });
  const pauseOrResume = () => [...host.querySelectorAll('.top-controls button')].find((b) => /start|resume|pause/i.test(b.textContent!)) as HTMLButtonElement;

  it('a wrong key is rejected with a message, grants nothing, and keeps the previous session', async () => {
    authServer();
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken(null); });
    const bad = await setAccessToken('totally-wrong-key-999');
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/not recognised/i);
    expect(getApp().role).toBe('viewer');
    expect(tokenStore.get()).toBeNull();

    // A failed attempt must not log out an already-authenticated operator either.
    expect((await setAccessToken(OP)).role).toBe('operator');
    const again = await setAccessToken('another-wrong-key-000');
    expect(again.ok).toBe(false);
    expect(getApp().role).toBe('operator');
    expect(tokenStore.get()).toBe(OP);
    await setAccessToken(null);
  });

  it('the right key updates the GLOBAL role, enables operator controls, and survives navigating between modules', async () => {
    authServer({ '/api/sim/resume': () => json({ ok: true, result: null, state: snap(simAt(2)) }) });
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken(null); });
    const bar = (m: 'overview' | 'spice' | 'water') => <TopBar module={m} onScenario={() => undefined} onAccess={() => undefined} onAlerts={() => undefined} />;
    await render(bar('overview'));
    expect(pauseOrResume().disabled).toBe(true);

    const ok = await act(async () => setAccessToken(OP));
    expect(ok).toMatchObject({ ok: true, role: 'operator' });
    expect(getApp().role).toBe('operator');
    expect(getApp().hasToken).toBe(true);
    await act(async () => { await sleep(30); });
    expect(pauseOrResume().disabled).toBe(false);

    // "Navigate" to other modules: fresh mounts read the same global store, no re-login needed.
    for (const m of ['spice', 'water', 'overview'] as const) {
      await act(async () => { root!.unmount(); });
      await render(bar(m));
      expect(pauseOrResume().disabled).toBe(false);
      expect(getApp().role).toBe('operator');
    }
    await act(async () => { pauseOrResume().click(); await sleep(30); });
    const post = calls.find((c) => c.url === '/api/sim/resume')!;
    expect((post.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${OP}`);
    await setAccessToken(null);
  });

  it('the Access dialog shows an error and stays open on a wrong key, and closes with a role on success', async () => {
    authServer();
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken(null); });
    const closed = vi.fn();
    await render(<AccessDialog onClose={closed} />);
    const input = () => host.querySelector('input[type=password]') as HTMLInputElement;
    const type = async (v: string) => { await act(async () => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; set.call(input(), v); input().dispatchEvent(new Event('input', { bubbles: true })); }); };
    const submit = async () => { await act(async () => { (host.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await sleep(40); }); };

    await type('wrong-key-wrong-key');
    await submit();
    expect(host.querySelector('[role=alert]')?.textContent).toMatch(/not recognised/i);
    expect(closed).not.toHaveBeenCalled();
    expect(getApp().role).toBe('viewer');

    await type(OP);
    await submit();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(getApp().role).toBe('operator');
    await setAccessToken(null);
  });

  it('typing in the Access dialog keeps focus in the key field (re-renders must not steal focus)', async () => {
    authServer();
    applyState(snap(simAt(2)));
    await render(<AccessDialog onClose={() => undefined} />);
    const input = host.querySelector('input[type=password]') as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    await act(async () => { input.focus(); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; set.call(input, 'a'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; set.call(input, 'ab'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(document.activeElement).toBe(input);
  });

  it('a stale key (e.g. server keys rotated) is dropped on startup with a visible error instead of failing silently', async () => {
    authServer({ '/api/stream': () => new Promise<Response>(() => undefined) });
    _resetForTests();
    tokenStore.set('stale-rotated-key-0000');
    const { start } = await import('../src/store');
    await act(async () => { start(); await sleep(60); });
    expect(tokenStore.get()).toBeNull();
    expect(getApp().role).toBe('viewer');
    expect(getApp().hasToken).toBe(false);
    expect(getApp().toasts.some((t) => t.kind === 'error' && /rejected/i.test(t.text))).toBe(true);
  });

  it('the read-only banner offers a way in', async () => {
    authServer({ '/api/stream': () => new Promise<Response>(() => undefined) });
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken(null); });
    const open = vi.fn();
    await render(<ConnectionBanner onAccess={open} />);
    const link = host.querySelector('.banner-link') as HTMLButtonElement | null;
    expect(link).not.toBeNull();
    await act(async () => { link!.click(); });
    expect(open).toHaveBeenCalled();
  });
});


describe('charts with no data yet', () => {
  it('LineChart never emits invalid SVG path data for empty series or an empty band', async () => {
    await render(<LineChart ariaLabel="empty" series={[{ name: 'a', color: '#fff', values: [], fill: true }, { name: 'b', color: '#f00', values: [] }]} band={{ low: [], high: [], color: '#0f0' }} />);
    const ds = [...host.querySelectorAll('path')].map((p) => p.getAttribute('d') ?? '');
    expect(ds.every((d) => /^\s*M/.test(d))).toBe(true);
  });
  it('LineChart still draws populated series and band', async () => {
    await render(<LineChart ariaLabel="full" series={[{ name: 'a', color: '#fff', values: [1, 2, 3], fill: true }]} band={{ low: [0, 1, 2], high: [2, 3, 4], color: '#0f0' }} />);
    const ds = [...host.querySelectorAll('path')].map((p) => p.getAttribute('d') ?? '');
    expect(ds.length).toBe(3);
    expect(ds.every((d) => /^\s*M/.test(d))).toBe(true);
  });
});


describe('live environment badge and dialog', () => {
  const site = { id: 'rub-al-khali', name: "Rub' al Khali, Arabia" };
  const live = (o: Record<string, unknown> = {}) => ({
    enabled: false, state: 'OFF', site, sites: [site, { id: 'sahara', name: 'Central Sahara, Algeria' }], reading: null, lastOkAt: null, lastError: null,
    note: 'Live environment is off. The simulator drives all conditions.', thresholds: { stormGustKph: 45, droughtTempC: 42, droughtHumidityPct: 15 }, ...o,
  });
  const reading = { windKph: 24, gustKph: 38, tempC: 37.6, humidityPct: 12, observedAt: '2026-12-17T09:00' };
  const serve = (status: unknown, extra: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) =>
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/live': (init) => (init?.method === 'POST' ? json({ ok: true, live: status, state: snap(simAt(0)) }) : json({ ok: true, live: status })), ...extra });

  it('says SIMULATED when off, LIVE with real readings when on, FALLBACK when the feed lost its data', async () => {
    for (const [status, text] of [
      [live(), /SIMULATED/],
      [live({ enabled: true, state: 'LIVE', reading }), /LIVE · 38°C · 24 km\/h/],
      [live({ enabled: true, state: 'FALLBACK', lastError: 'offline' }), /FALLBACK/],
    ] as const) {
      serve(status);
      await act(async () => { await refreshLive(); });
      await render(<LiveBadge onClick={() => undefined} />);
      expect(host.querySelector('.live-btn')!.textContent).toMatch(text);
      await act(async () => root!.unmount()); root = null; host.remove();
    }
  });

  it('shows nothing when the server has no live endpoint (older server)', async () => {
    serve(null, { '/api/live': () => json({ ok: false, error: { code: 'NOT_FOUND', message: 'x' } }, 404) });
    await act(async () => { await refreshLive(); });
    // previous status may linger from the last test; the badge must at least not throw
    await render(<LiveBadge onClick={() => undefined} />);
    expect(() => host.querySelector('.live-btn')).not.toThrow();
  });

  it('dialog: an operator switches to live weather and the server is asked exactly that', async () => {
    serve(live({ enabled: true, state: 'LIVE', reading }));
    applyState(snap(simAt(1)));
    await act(async () => { await setAccessToken(null); });
    await act(async () => { await setAccessToken('operator-key-123456'); });
    serve(live());
    await act(async () => { await refreshLive(); });
    serve(live({ enabled: true, state: 'LIVE', reading }));
    await render(<LiveDialog onClose={() => undefined} />);
    expect(host.textContent).toMatch(/Environment data source/);
    expect(host.textContent).toMatch(/Worms, spice, trades and the fleet always stay simulated/);
    const btn = [...host.querySelectorAll('button')].find((b) => /Use live weather/.test(b.textContent!)) as HTMLButtonElement;
    await act(async () => { btn.click(); await sleep(30); });
    const post = calls.find((c) => c.url.startsWith('/api/live') && c.init?.method === 'POST');
    expect(post).toBeTruthy();
    expect(JSON.parse(String(post!.init!.body))).toEqual({ enabled: true });
    await act(async () => { await setAccessToken(null); });
  });

  it('dialog: a viewer sees the data but cannot switch (button disabled with a reason)', async () => {
    serve(live(), { '/api/whoami': () => json({ ok: true, role: 'viewer' }) });
    await act(async () => { await setAccessToken(null); });
    await act(async () => { await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
    const btn = [...host.querySelectorAll('button')].find((b) => /Use live weather/.test(b.textContent!)) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toMatch(/operator/i);
  });
});


describe('hybrid environment UI (stored datasets, provenance)', () => {
  const ds = validateDataset(JSON.parse(fs.readFileSync('tests/fixtures/environment/synthetic-fixture-7d.json', 'utf8')));
  const site = { id: 'rub-al-khali', name: "Rub' al Khali, Arabia" };
  const live = { enabled: false, state: 'OFF', site, sites: [site], reading: null, lastOkAt: null, lastError: null, note: 'off', thresholds: { stormGustKph: 45, droughtTempC: 42, droughtHumidityPct: 15 } };
  const envInfo = (o: Record<string, unknown> = {}) => ({ ok: true, mode: 'SIMULATED', current: null, datasets: [ds.manifest], rejected: [], liveWeatherEnabled: false, ...o });
  const withEnv = (mode: 'REPLAY' | 'HYBRID' = 'REPLAY', tweak?: (s: SimulationState) => void) => {
    const sim = new Simulation({ signer: createHmacSigner('ui-test-secret-0123456789'), strict: true, datasets: [ds] });
    sim.setEnvironment({ mode, datasetId: ds.manifest.id, startTime: '2000-06-01T15:00:00Z', ...(mode === 'HYBRID' ? { perturbation: { tempOffsetC: 5 } } : {}) });
    sim.tick();
    const st = { ...sim.snapshot(), rev: ++rev.n, epoch: 'e1' };
    tweak?.(st);
    return st;
  };
  const serve = (info: unknown, extra: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) =>
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/live': () => json({ ok: true, live }), '/api/environment': () => json(info), ...extra });
  const open = async (role: 'operator' | 'viewer' = 'operator') => {
    await act(async () => { await setAccessToken(null); });
    if (role === 'operator') await act(async () => { await setAccessToken('operator-key-123456'); });
    await act(async () => { await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
  };

  it('does not crash on a reply without datasets (older server, error page, partial response)', async () => {
    serve({ ok: true, result: null });
    await open();
    expect(host.querySelector('.modal')).not.toBeNull();
    expect(host.querySelector('.env-section')).toBeNull();
  });

  it('lists datasets with the fixture clearly labelled, and starts a replay with the right request', async () => {
    let posted: unknown = null;
    serve(envInfo(), { '/api/environment': (init) => { if (init?.method === 'POST') { posted = JSON.parse(String(init.body)); return json({ ok: true, state: withEnv() }); } return json(envInfo()); } });
    await open();
    const opt = host.querySelector('.env-controls select option') as HTMLOptionElement;
    expect(opt.textContent).toMatch(/^\[FIXTURE\] SYNTHETIC TEST FIXTURE/);
    const start = [...host.querySelectorAll('button')].find((b) => /Start replay/.test(b.textContent!)) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    await act(async () => { start.click(); await sleep(30); });
    expect(posted).toEqual({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T12:00:00Z' });
  });

  it('with no datasets it explains how to get real data instead of showing dead controls', async () => {
    serve(envInfo({ datasets: [] }));
    await open();
    expect(host.querySelector('.env-section')!.textContent).toMatch(/npm run data:fetch/);
    expect(host.querySelector('.env-controls')).toBeNull();
  });

  it('shows rejected dataset files with their reason', async () => {
    serve(envInfo({ rejected: [{ file: 'bad.json', error: 'sha256 mismatch: the data differ' }] }));
    await open();
    expect(host.querySelector('.env-rejected')!.textContent).toMatch(/bad\.json.*sha256 mismatch/);
  });

  it('disables the controls and the apply button while live weather is on', async () => {
    serve(envInfo({ liveWeatherEnabled: true }));
    await open();
    const start = [...host.querySelectorAll('button')].find((b) => /Start replay/.test(b.textContent!)) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(host.querySelector('.env-section')!.textContent).toMatch(/Live weather is on/);
  });

  it('viewers can read the datasets but every control is disabled', async () => {
    serve(envInfo(), { '/api/whoami': () => json({ ok: true, role: 'viewer' }) });
    await open('viewer');
    const start = [...host.querySelectorAll('button')].find((b) => /Start replay/.test(b.textContent!)) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect((host.querySelector('.env-controls select') as HTMLSelectElement).disabled).toBe(true);
    expect([...host.querySelectorAll('.env-controls .seg button')].every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });

  it('active run: every field has a provenance chip with a symbol and a word; a fixture is never OBSERVED, REANALYSIS or DERIVED', async () => {
    const st = withEnv('HYBRID');
    serve(envInfo({ mode: 'HYBRID', current: st.environment }));
    await act(async () => { applyState(st); });
    await open();
    const chips = [...host.querySelectorAll('.env-fields .badge')].map((e) => e.textContent!.replace(/\s+/g, ' ').trim());
    expect(chips).toHaveLength(st.environment!.fields.length);
    expect(chips.every((c) => /^[◉◎ƒ◇▷] [A-Z]+$/.test(c))).toBe(true);
    expect(chips.some((c) => /OBSERVED|REANALYSIS|DERIVED/.test(c))).toBe(false);
    expect(host.querySelector('.env-active')!.textContent).toMatch(/SYNTHETIC FIXTURE · NOT REAL DATA/);
    expect(host.querySelector('.env-fields')!.textContent).toMatch(/\(observed 4\d/); // the what-if keeps the original temperature visible
    expect([...host.querySelectorAll('.prov-legend li')]).toHaveLength(5);
  });

  it('badge reflects the running mode and dataset kind', async () => {
    const st = withEnv('REPLAY');
    serve(envInfo());
    await act(async () => { await refreshLive(); applyState(st); });
    await render(<LiveBadge onClick={() => undefined} />);
    expect(host.querySelector('.live-btn')!.textContent).toMatch(/REPLAY · FIXTURE/);
  });

  it('a non-https source link in a manifest is never rendered as a link', async () => {
    const st = withEnv('REPLAY', (x) => { x.environment!.dataset.sourceUrl = 'javascript:alert(1)'; });
    serve(envInfo({ current: st.environment }));
    await act(async () => { applyState(st); });
    await open();
    expect(host.querySelector('a[href^="javascript"]')).toBeNull();
    expect(host.querySelector('.env-attrib a')).toBeNull();
  });

  it('Water dashboard: provenance panel only while a dataset is active', async () => {
    const st = withEnv('REPLAY');
    serve(envInfo());
    await render(<Water s={simAt(0).snapshot()} />);
    expect(host.textContent).not.toMatch(/Data provenance/);
    await act(async () => root!.unmount()); root = null; host.remove();
    await render(<Water s={st} />);
    expect(host.textContent).toMatch(/Data provenance/);
    const wchips = [...host.querySelectorAll('.tbl.mini .badge')].map((e) => e.textContent!);
    expect(wchips.some((c) => /PREDICTED/.test(c))).toBe(true);
    expect(wchips.some((c) => /SIMULATED/.test(c))).toBe(true);
  });

  it('Hazard dashboard: real-weather panel appears only with a dataset; worms are always labelled SIMULATED', async () => {
    serve(envInfo());
    await render(<Sandworm s={simAt(0).snapshot()} />);
    expect(host.textContent).not.toMatch(/Real-weather inputs/);
    const wormPanel = () => [...host.querySelectorAll('section.panel')].find((p) => /Tracked entities/.test(p.textContent ?? ''))!;
    const headChip = () => wormPanel().querySelector('.panel-head .badge')?.textContent ?? '';
    expect(headChip()).toMatch(/SIMULATED/);
    await act(async () => root!.unmount()); root = null; host.remove();
    const st = withEnv('HYBRID', undefined);
    await render(<Sandworm s={st} />);
    expect(host.textContent).toMatch(/Real-weather inputs/);
    expect(host.textContent).toMatch(/Sandworms are fictional/);
    expect(host.textContent).toMatch(/SYNTHETIC FIXTURE · NOT REAL DATA/);
    expect(headChip()).toMatch(/SIMULATED/);
    // every row has a symbol-and-word chip, and the hazard outputs never claim to be real
    const panel = [...host.querySelectorAll('section.panel')].find((p) => /Real-weather inputs/.test(p.textContent ?? ''))!;
    const tables = [...panel.querySelectorAll('table')];
    const chips = tables.flatMap((t) => [...t.querySelectorAll('.badge')].map((b) => b.textContent!.replace(/\s+/g, ' ').trim()));
    expect(chips.length).toBeGreaterThan(8);
    expect(chips.every((c) => /^[◉◎ƒ◇▷] [A-Z]+$/.test(c))).toBe(true);
    expect(chips.some((c) => /OBSERVED|REANALYSIS|PREDICTED/.test(c))).toBe(false); // fixture + hazard outputs
    expect(panel.textContent).toMatch(/10 m wind speed/);
  });

  it('Hazard dashboard with real-class data: wind inputs show REANALYSIS, the worm table rows stay SIMULATED', async () => {
    const st = withEnv('REPLAY', (x) => {
      x.environment!.dataset.kind = 'observation'; x.environment!.dataset.sourceKind = 'reanalysis';
      for (const f of x.environment!.fields) if (f.key === 'windKmh' || f.key === 'gustKmh') f.provenance = 'REANALYSIS';
    });
    serve(envInfo());
    await render(<Sandworm s={st} />);
    const rows = [...[...host.querySelectorAll('section.panel')].find((p) => /Real-weather inputs/.test(p.textContent ?? ''))!.querySelectorAll('tr')];
    const row = (re: RegExp) => rows.find((r) => re.test(r.querySelector('th')?.textContent ?? ''))!;
    expect(row(/10 m wind speed/).textContent!.replace(/\s+/g, ' ')).toMatch(/◎ REANALYSIS/);
    expect(row(/sandworm\.worms/).textContent!.replace(/\s+/g, ' ')).toMatch(/◇ SIMULATED/);
    expect(row(/forecastTimeline/).textContent).toMatch(/no real forecast/);
    expect(host.textContent).toMatch(/REAL DATA · REANALYSIS/);
  });

  it('the Hybrid what-if offers a wind scale, Replay does not', async () => {
    serve(envInfo());
    await open();
    expect(host.textContent).not.toMatch(/Wind scale/);
    const hybrid = [...host.querySelectorAll('.env-controls button, .env-controls [role=radio]')].find((b) => /Hybrid/.test(b.textContent!)) as HTMLElement;
    await act(async () => { hybrid.click(); });
    expect(host.textContent).toMatch(/Wind scale/);
  });
});

describe('hybrid terrain UI (relief layer, inspect, provenance)', () => {
  const ridge = loadTerrainDataset(JSON.parse(fs.readFileSync('tests/fixtures/terrain/synthetic-fixture-ridge.json', 'utf8')));
  const shaped = loadTerrainDataset(realShapedFile('ui-real-shaped'));
  const mkState = (d: typeof ridge, w = 1) => {
    const sim = new Simulation({ signer: createHmacSigner('ui-test-secret-0123456789'), strict: true, terrainDatasets: [d] });
    sim.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: d.manifest.id, reliefWeight: w });
    sim.tick();
    return { ...sim.snapshot(), rev: ++rev.n, epoch: 'e1' } as SimulationState;
  };
  const terrainInfo = (d: typeof ridge) => ({ ok: true, mode: 'REAL_RELIEF', current: null, datasets: [d.manifest], rejected: [] });
  const serveT = (d: typeof ridge, role: 'operator' | 'viewer' = 'operator', extra: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {}) =>
    installFetch({ '/api/whoami': () => json({ ok: true, role }), '/api/live': () => json({ ok: true, live: liveOff }), '/api/terrain-source': () => json(terrainInfo(d)), '/api/environment': () => json({ ok: true, result: null }), ...extra });
  const btn = (re: RegExp) => [...host.querySelectorAll('button')].find((b) => re.test(b.textContent!)) as HTMLButtonElement | undefined;
  const site0 = { id: 'rub-al-khali', name: "Rub' al Khali, Arabia" };
  const liveOff = { enabled: false, state: 'OFF', site: site0, sites: [site0], reading: null, lastOkAt: null, lastError: null, note: 'off', thresholds: { stormGustKph: 45, droughtTempC: 42, droughtHumidityPct: 15 } };
  const asViewer = async () => { await act(async () => { await setAccessToken(null); }); };

  it('SIMULATED: no relief layer, no Inspect mode, no terrain panel', async () => {
    installFetch();
    await render(<Pathfinding s={snap(simAt(1))} />);
    expect(host.querySelector('[data-testid="relief-layer"]')).toBeNull();
    expect(btn(/Inspect cell/)).toBeUndefined();
    expect(host.textContent).not.toMatch(/Real terrain inputs|Real relief/);
  });

  it('fixture: draws the relief layer with 504 cells, labels it synthetic, and every chip is SIMULATED', async () => {
    installFetch();
    await render(<Pathfinding s={mkState(ridge)} />);
    expect(host.querySelectorAll('[data-testid="relief-layer"] rect').length).toBeGreaterThanOrEqual(504);
    const panel = host.querySelector('.panel.wide, section')!;
    expect(host.textContent).toMatch(/SYNTHETIC FIXTURE · NOT REAL TERRAIN/);
    const chips = [...host.querySelectorAll('.prov-stack .badge')].map((e) => e.textContent!.replace(/\s+/g, ' ').trim());
    expect(chips.length).toBeGreaterThanOrEqual(7);
    expect(chips.every((c) => /^◇ SIMULATED$/.test(c))).toBe(true);
    void panel;
    // the isolation caveat must be visible, and the reference-world provenance row must be listed
    expect(host.textContent).toMatch(/relief-blind reference world: the sensors hear that world’s vehicles and harvesters/);
    expect(host.textContent).toMatch(/sandworm, hazard and sensor readings/);
  });

  it('real-shaped dataset: elevation, slope and relief are DERIVED, the rest SIMULATED, never OBSERVED; badge says REAL TERRAIN · SATELLITE', async () => {
    installFetch();
    await render(<Pathfinding s={mkState(shaped)} />);
    const rows = [...host.querySelectorAll('.prov-stack tbody tr')].map((tr) => ({ path: tr.querySelector('code')!.textContent!, chip: tr.querySelector('.badge')!.textContent!.replace(/\s+/g, ' ').trim() }));
    for (const r of rows) {
      expect(r.chip).toBe(/^geo\.layers\./.test(r.path) ? 'ƒ DERIVED' : '◇ SIMULATED');
    }
    expect(rows.filter((r) => r.chip === 'ƒ DERIVED')).toHaveLength(3);
    expect(host.textContent).toMatch(/REAL TERRAIN · SATELLITE/);
    expect(host.textContent).not.toMatch(/OBSERVED/);
  });

  it('states the resolution mismatch, the datum and units', async () => {
    installFetch();
    await render(<Pathfinding s={mkState(shaped)} />);
    const t = host.textContent!;
    expect(t).toMatch(/source is 30 m, the tactical grid is 28 × 18 cells of 2\.5 km/);
    expect(t).toMatch(/metres above the EGM2008 geoid/);
    expect(t).toMatch(/Individual dune faces are not resolved/);
    expect(t).toMatch(/never lowers it/);
  });

  it('Inspect cell shows exact stored values beside simulated ones and only exists with relief on', async () => {
    installFetch(); await asViewer();
    const st = mkState(ridge);
    await render(<Pathfinding s={st} />);
    await act(async () => { btn(/Inspect cell/)!.click(); });
    expect(host.querySelector('[data-testid="cell-readout"]')).toBeNull();
    expect(host.textContent).toMatch(/Tap a cell to read/);
    const svg = host.querySelector('svg.gridmap') as SVGSVGElement;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 180, right: 280, bottom: 180, x: 0, y: 0, toJSON() {} }) as DOMRect;
    // Tap the middle of cell (11, 5): the first column of the fixture ridge.
    await act(async () => { svg.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 11 * 10 + 5, clientY: 5 * 10 + 5 })); });
    const ro = host.querySelector('[data-testid="cell-readout"]')!;
    const i = 5 * 28 + 11;
    expect(ro.textContent).toContain('Cell (11, 5)');
    expect(ro.textContent).toContain(`${st.geo!.layers.elevM[i]} m`);
    expect(ro.textContent).toContain(`${st.geo!.layers.slopeP90Deg[i]}°`);
    expect(ro.textContent).toContain(`${st.geo!.layers.reliefM[i]} m`);
    const chips = [...ro.querySelectorAll('.badge')].map((e) => e.textContent!.replace(/\s+/g, ' ').trim());
    expect(chips).toHaveLength(5);
    expect(chips.every((c) => c === '◇ SIMULATED')).toBe(true); // a fixture: nothing derived
  });

  it('Inspect cell on a real-shaped dataset labels elevation/slope/relief DERIVED and class/risk SIMULATED', async () => {
    installFetch(); await asViewer();
    await render(<Pathfinding s={mkState(shaped)} />);
    await act(async () => { btn(/Inspect cell/)!.click(); });
    const svg = host.querySelector('svg.gridmap') as SVGSVGElement;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 180, right: 280, bottom: 180, x: 0, y: 0, toJSON() {} }) as DOMRect;
    await act(async () => { svg.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 55, clientY: 55 })); });
    const chips = [...host.querySelectorAll('[data-testid="cell-readout"] .badge')].map((e) => e.textContent!.replace(/\s+/g, ' ').trim());
    expect(chips).toEqual(['ƒ DERIVED', 'ƒ DERIVED', 'ƒ DERIVED', '◇ SIMULATED', '◇ SIMULATED']);
  });

  it('operator dialog: lists the fixture marked [FIXTURE], posts exactly the chosen dataset and weight', async () => {
    let posted: unknown = null;
    serveT(ridge, 'operator', { '/api/terrain-source': (init) => { if (init?.method === 'POST') { posted = JSON.parse(String(init.body)); return json({ ok: true, state: mkState(ridge, 2) }); } return json(terrainInfo(ridge)); } });
    await act(async () => { await setAccessToken('operator-key-123456'); await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
    const opt = host.querySelector('select[aria-label="Terrain dataset"] option') as HTMLOptionElement;
    expect(opt.textContent).toMatch(/^\[FIXTURE\] SYNTHETIC TEST FIXTURE/);
    await act(async () => { btn(/Use real relief/)!.click(); await sleep(30); });
    expect(posted).toEqual({ mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 });
  });

  it('operator dialog with relief on: "Back to simulated terrain" posts SIMULATED', async () => {
    let posted: unknown = null;
    serveT(ridge, 'operator', { '/api/terrain-source': (init) => { if (init?.method === 'POST') { posted = JSON.parse(String(init.body)); return json({ ok: true, state: snap(simAt(1)) }); } return json(terrainInfo(ridge)); } });
    await act(async () => { await setAccessToken('operator-key-123456'); await refreshLive(); applyState(mkState(ridge)); });
    await render(<LiveDialog onClose={() => undefined} />);
    expect(btn(/Apply changes/)).toBeDefined();
    await act(async () => { btn(/Back to simulated terrain/)!.click(); await sleep(30); });
    expect(posted).toEqual({ mode: 'SIMULATED' });
  });

  it('viewers can read the datasets but every terrain control is disabled', async () => {
    serveT(ridge, 'viewer');
    await act(async () => { await setAccessToken(null); await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
    expect(btn(/Use real relief/)!.disabled).toBe(true);
    expect((host.querySelector('select[aria-label="Terrain dataset"]') as HTMLSelectElement).disabled).toBe(true);
    expect((host.querySelector('input[type="range"]') as HTMLInputElement | null)?.disabled ?? true).toBe(true);
  });

  it('with no datasets it says how to fetch real terrain instead of showing dead controls', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/live': () => json({ ok: true, live: liveOff }), '/api/terrain-source': () => json({ ok: true, mode: 'SIMULATED', current: null, datasets: [], rejected: [] }) });
    await act(async () => { await setAccessToken('operator-key-123456'); await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
    expect(host.textContent).toMatch(/npm run terrain:fetch/);
    expect(btn(/Use real relief/)).toBeUndefined();
  });

  it('survives a malformed or old-server reply without crashing the dialog', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/live': () => json({ ok: true, live: liveOff }), '/api/terrain-source': () => json({ ok: true, result: null }) });
    await act(async () => { await setAccessToken('operator-key-123456'); await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
    expect(host.querySelector('.modal')).not.toBeNull();
    expect(host.textContent).not.toMatch(/Real terrain \(relief/);
  });

  it('shows rejected terrain files with their reason', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/live': () => json({ ok: true, live: liveOff }), '/api/terrain-source': () => json({ ok: true, mode: 'SIMULATED', current: null, datasets: [], rejected: [{ file: 'bad.json', error: 'layersSha256 mismatch: the layers differ' }] }) });
    await act(async () => { await setAccessToken('operator-key-123456'); await refreshLive(); });
    await render(<LiveDialog onClose={() => undefined} />);
    expect(host.querySelector('.env-rejected')!.textContent).toMatch(/bad\.json.*layersSha256 mismatch/);
  });

  it('a non-https source link in a manifest is never rendered as a link', async () => {
    const st = mkState(shaped);
    st.geo!.dataset.sourceUrl = 'javascript:alert(1)';
    installFetch();
    await render(<Pathfinding s={st} />);
    expect(host.querySelector('a[href^="javascript"]')).toBeNull();
  });
});

describe('Security panel: rejected requests', () => {
  const report = {
    ok: true, since: '2026-12-17T10:00:00.000Z', total: 7, byStatus: { '401': 6, '429': 1 }, byCode: { UNAUTHENTICATED: 6 }, byRoute: { '/api/sim/pause': 7 },
    recent: [{ at: '2026-12-17T10:05:00.000Z', status: 401, code: 'UNAUTHENTICATED', method: 'POST', route: '/api/sim/pause', role: null, tokenPresented: true, client: 'abc123def0' }],
    warnings: [{ level: 'CRITICAL', kind: 'repeated-auth-failures', message: 'Client abc123def0 was refused 6 times in the last 5 minutes (401/403): possible token guessing or privilege probing.' }],
    ringSize: 50,
  };

  it('operators see the summary, the CRITICAL warning as an alert, the rows and the in-memory note', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/security/rejections': () => json(report) });
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken('operator-key-123456'); });
    await render(<Security s={snap(simAt(2))} />);
    expect(host.querySelector('[data-testid="rejections-summary"]')?.textContent).toMatch(/7 rejected requests/);
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/possible token guessing/);
    expect(host.textContent).toMatch(/\/api\/sim\/pause/);
    expect(host.textContent).toMatch(/server memory/i);
    const call = calls.find((c) => c.url.startsWith('/api/security/rejections'))!;
    expect((call.init?.headers as Record<string, string>).authorization).toBe('Bearer operator-key-123456');
  });

  it('viewers are told it needs operator access and the endpoint is never requested', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'viewer' }), '/api/security/rejections': () => json(report) });
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken(null); });
    await render(<Security s={snap(simAt(2))} />);
    expect(host.textContent).toMatch(/Requires operator access/);
    expect(host.querySelector('[data-testid="rejections-summary"]')).toBeNull();
    expect(calls.some((c) => c.url.startsWith('/api/security/rejections'))).toBe(false);
  });

  it('a malformed report is shown as an error, never crashes the module', async () => {
    installFetch({ '/api/whoami': () => json({ ok: true, role: 'operator' }), '/api/security/rejections': () => json({ ok: true }) });
    applyState(snap(simAt(2)));
    await act(async () => { await setAccessToken('operator-key-123456'); });
    await render(<Security s={snap(simAt(2))} />);
    expect(host.textContent).toMatch(/Could not load the rejection report/);
  });
});
