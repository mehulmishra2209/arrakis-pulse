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
