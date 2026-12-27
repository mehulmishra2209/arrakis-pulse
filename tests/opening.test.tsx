// @vitest-environment jsdom
import { _reloadOperatorForTests, _resetOperatorForTests, getOperator, OPERATOR_KEY } from '../src/operator';
import { MODULES } from '../src/nav';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SimulationState } from '@engine/types';
import App from '../src/App';
import { _reloadPrefsForTests, _resetPrefsForTests, getPrefs, replayIntro } from '../src/prefs';
import { _resetForTests } from '../src/store';
import { makeSim } from './helpers';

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
const settle = (ms = 40) => act(async () => { await sleep(ms); });
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }); await settle(); };
const byText = (sel: string, text: string) => [...host.querySelectorAll(sel)].find((e) => e.textContent?.trim().toLowerCase().includes(text.toLowerCase()));
const type = async (input: HTMLInputElement, v: string) => { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, v); input.dispatchEvent(new Event('input', { bubbles: true })); }); };
const submit = async () => { await act(async () => { host.querySelector('form.identify')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await settle(); };
const key = async (k: string) => { await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: k })); }); await settle(); };
const stageOf = () => ([...(host.querySelector('.intro')?.classList ?? [])].find((c) => c.startsWith('stage-')) ?? '').replace('stage-', '');
const media = (reduced: boolean) => { window.matchMedia = ((q: string) => ({ matches: reduced && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never; };

beforeEach(() => { media(false); _resetForTests(); _resetPrefsForTests(); _resetOperatorForTests(); window.location.hash = ''; window.history.replaceState(null, '', '/'); replayIntro(); installFetch(snap(makeSim()), { hold: true }); });
afterEach(async () => { if (root) { await act(async () => root!.unmount()); root = null; } host?.remove(); vi.restoreAllMocks(); });

describe('cinematic opening: scenes and operator identification', () => {
  it('starts in the awakening scene, shows the enormous title next, and scenes can be skipped', async () => {
    await render(<App />);
    expect(stageOf()).toBe('awaken');
    expect(host.querySelector('.awaken-line')).not.toBeNull();
    await click(byText('.intro-skip button', 'skip scenes'));
    expect(stageOf()).toBe('identify');
    expect(host.querySelector('.id-title')!.textContent).toMatch(/identify yourself, operator/i);
  });

  it('shows the title scene with the full name and the subtitle', async () => {
    await render(<App />);
    await act(async () => { await sleep(3000); });
    expect(stageOf()).toBe('title');
    expect(host.querySelector('.mega')!.getAttribute('aria-label')).toBe('ARRAKIS PULSE');
    expect(host.textContent).toContain('The Spice & Sand Protocol');
  });

  it('validates the name: empty, too short and unsafe input show an error and do not advance or store', async () => {
    await render(<App />);
    await click(byText('.intro-skip button', 'skip scenes'));
    const input = host.querySelector('#op-name') as HTMLInputElement;
    await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/enter a name/i);
    expect(stageOf()).toBe('identify');
    await type(input, 'A'); await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/at least/i);
    await type(input, 'Agent7'); await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/digits/i);
    await type(input, 'Op_x'); await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/letters, spaces, hyphens/i);
    await type(input, '<b>x</b>'); await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/letters, spaces, hyphens/i);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(stageOf()).toBe('identify');
    expect(getOperator()).toBeNull();
    expect(localStorage.getItem(OPERATOR_KEY)).toBeNull();
  });

  it('a valid name shows WELCOME, the initialising line, persists, and appears in the top bar after entry', async () => {
    await render(<App />);
    await click(byText('.intro-skip button', 'skip scenes'));
    await type(host.querySelector('#op-name') as HTMLInputElement, '  Mehul   Mishra '); await submit();
    expect(stageOf()).toBe('welcome');
    expect(host.querySelector('.welcome-line')!.textContent).toBe('Welcome, Mehul Mishra.');
    expect(host.querySelector('.init-line')!.textContent).toMatch(/initialising/i);
    expect(localStorage.getItem(OPERATOR_KEY)).toBe('Mehul Mishra');
    await key('Enter');
    expect(stageOf()).toBe('boot');
    expect(host.querySelector('.op-inline')!.textContent).toBe('Mehul Mishra');
    await act(async () => { await sleep(4600); });
    await click(host.querySelector('.intro-go'));
    await act(async () => { await sleep(900); });
    expect(host.querySelector('.intro')).toBeNull();
    expect(host.querySelector('.op-btn strong')!.textContent).toBe('Mehul Mishra');
  }, 15000);

  it('a returning operator is not asked again: scenes lead to "Welcome back"', async () => {
    localStorage.setItem(OPERATOR_KEY, 'Chani'); _reloadOperatorForTests();
    await render(<App />);
    await click(byText('.intro-skip button', 'skip scenes'));
    expect(stageOf()).toBe('welcome');
    expect(host.querySelector('.welcome-line')!.textContent).toBe('Welcome back, Chani.');
    expect(host.querySelector('#op-name')).toBeNull();
  });

  it('identity can be changed from the welcome screen and cleared', async () => {
    await render(<App />);
    await click(byText('.intro-skip button', 'skip scenes'));
    await type(host.querySelector('#op-name') as HTMLInputElement, 'Stilgar'); await submit();
    await click(byText('button', 'change identity'));
    expect(stageOf()).toBe('identify');
    expect(getOperator()).toBeNull();
    expect(localStorage.getItem(OPERATOR_KEY)).toBeNull();
  });

  it('onboarding cannot be skipped without a valid name: no guest path, and Escape only skips the scenes', async () => {
    await render(<App />);
    expect(byText('button', 'continue without a name')).toBeUndefined();
    expect(byText('button', 'skip intro')).toBeUndefined();
    await key('Escape');                        // scenes skipped, intro stays
    expect(stageOf()).toBe('identify');
    expect(byText('button', 'continue without a name')).toBeUndefined();
    await key('Escape');                        // still not leaving
    expect(host.querySelector('.intro')).not.toBeNull();
    expect(getPrefs().introSeen).toBe(false);
    expect(getOperator()).toBeNull();
    await type(host.querySelector('#op-name') as HTMLInputElement, 'Stilgar'); await submit();
    await key('Enter');
    expect(stageOf()).toBe('boot');
    await key('Escape'); await act(async () => { await sleep(900); }); // an identified operator may leave with Escape
    expect(host.querySelector('.intro')).toBeNull();
    expect(getPrefs().introSeen).toBe(true);
    expect(host.querySelector('.op-btn strong')!.textContent).toBe('Stilgar');
  });

  it('the identity dialog in the top bar changes the name (validated) but cannot remove it', async () => {
    await render(<App />);
    await key('Escape'); await act(async () => { await sleep(900); });
    await click(host.querySelector('.op-btn'));
    const input = host.querySelector('.op-form input') as HTMLInputElement;
    await type(input, 'Jess1ca'); await act(async () => { host.querySelector('.op-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await settle();
    expect(host.querySelector('#op-dlg-err')!.textContent).toMatch(/digits/i);
    await type(input, 'Jessica'); await act(async () => { host.querySelector('.op-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); await settle();
    expect(host.querySelector('.op-btn strong')!.textContent).toBe('Jessica');
    expect(localStorage.getItem(OPERATOR_KEY)).toBe('Jessica');
    await click(host.querySelector('.op-btn'));
    expect(byText('.op-form button', 'clear')).toBeUndefined(); // identity can be changed but not removed
  });

  it('respects reduced motion: no timed scenes, the mission is shown at once and the person advances', async () => {
    media(true);
    await render(<App />);
    expect(stageOf()).toBe('mission');
    await act(async () => { await sleep(1500); });
    expect(stageOf()).toBe('mission'); // nothing auto-advances
    expect(host.querySelectorAll('.pillars li').length).toBe(5);
    await click(byText('.intro-skip button', 'skip scenes'));
    expect(stageOf()).toBe('identify');
  });
});

async function onboard(name = 'Mehul Mishra') {
  await click(byText('.intro-skip button', 'skip scenes'));
  await type(host.querySelector('#op-name') as HTMLInputElement, name); await submit();
  await key('Enter');
  await act(async () => { await sleep(900); });
  await click(host.querySelector('.intro-go'));
  await act(async () => { await sleep(900); });
}

describe('refresh, recovery and consistency', () => {
  it('after onboarding, a refresh of the same tab does not restart it', async () => {
    await render(<App />);
    await onboard();
    expect(host.querySelector('.intro')).toBeNull();
    await act(async () => root!.unmount()); root = null; host.remove();
    _reloadOperatorForTests(); _reloadPrefsForTests();   // a reload: storage kept, memory rebuilt
    expect(getOperator()).toBe('Mehul Mishra');
    expect(getPrefs().introSeen).toBe(true);
    await render(<App />);
    expect(host.querySelector('.intro')).toBeNull();
    expect(host.querySelector('.op-btn strong')!.textContent).toBe('Mehul Mishra');
  }, 15000);

  it('a new tab session with a remembered name goes through a short welcome back, not the name screen', async () => {
    localStorage.setItem(OPERATOR_KEY, 'Chani'); sessionStorage.clear(); _reloadOperatorForTests(); _reloadPrefsForTests();
    expect(getPrefs().introSeen).toBe(false);
    await render(<App />);
    await click(byText('.intro-skip button', 'skip scenes'));
    expect(host.querySelector('.welcome-line')!.textContent).toBe('Welcome back, Chani.');
  });

  it('a session flag without a valid identity is ignored: the person returns to the name screen', async () => {
    sessionStorage.setItem('arrakis.intro', '1'); localStorage.removeItem(OPERATOR_KEY); _reloadOperatorForTests(); _reloadPrefsForTests();
    expect(getPrefs().introSeen).toBe(false);
    await render(<App />);
    expect(host.querySelector('.intro')).not.toBeNull();
  });

  it('corrupted stored identity: no crash, no broken dashboard, name screen with an explanation, and the corrupt value is gone', async () => {
    sessionStorage.setItem('arrakis.intro', '1'); localStorage.setItem(OPERATOR_KEY, '<img src=x onerror=alert(1)>');
    _reloadOperatorForTests(); _reloadPrefsForTests();
    expect(getOperator()).toBeNull();
    expect(getPrefs().introSeen).toBe(false);
    expect(localStorage.getItem(OPERATOR_KEY)).toBeNull();
    await render(<App />);
    expect(host.querySelector('.intro')).not.toBeNull();
    await click(byText('.intro-skip button', 'skip scenes'));
    expect(stageOf()).toBe('identify');
    expect(host.querySelector('.id-notice')!.textContent).toMatch(/not valid/i);
    expect(host.innerHTML).not.toContain('<img src=x');
    await type(host.querySelector('#op-name') as HTMLInputElement, 'Recovered Name'); await submit();
    expect(stageOf()).toBe('welcome');
  });

  it('blocked storage still lets a person onboard (identity then lasts for this page)', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    await render(<App />);
    await click(byText('.intro-skip button', 'skip scenes'));
    await type(host.querySelector('#op-name') as HTMLInputElement, 'Offline Operator'); await submit();
    expect(stageOf()).toBe('welcome');
    expect(getOperator()).toBe('Offline Operator');
  });

  it('if another tab clears the identity, this tab returns to the name screen instead of an unidentified dashboard', async () => {
    await render(<App />);
    await onboard('Stilgar');
    expect(host.querySelector('.intro')).toBeNull();
    await act(async () => { localStorage.removeItem(OPERATOR_KEY); window.dispatchEvent(new StorageEvent('storage', { key: OPERATOR_KEY })); await sleep(60); });
    expect(host.querySelector('.intro')).not.toBeNull();
    expect(getPrefs().introSeen).toBe(false);
  }, 15000);

  it('browser back / hash navigation during onboarding does not break it and the chosen route is shown afterwards', async () => {
    window.location.hash = '#/security';
    await render(<App />);
    await act(async () => { window.location.hash = '#/spice'; window.dispatchEvent(new HashChangeEvent('hashchange')); await sleep(30); });
    expect(host.querySelector('.intro')).not.toBeNull();
    await act(async () => { window.history.back(); await sleep(60); });
    await onboard();
    expect(host.querySelector('.intro')).toBeNull();
    expect(host.querySelector('main#main')).not.toBeNull();
  }, 15000);

  it('after onboarding every route and engine page is reachable', async () => {
    await render(<App />);
    await onboard();
    for (const m of MODULES) {
      await act(async () => { window.location.hash = `#/${m.id}`; window.dispatchEvent(new HashChangeEvent('hashchange')); await sleep(40); });
      const main = host.querySelector('main#main');
      expect(main, m.id).not.toBeNull();
      expect(main!.getAttribute('aria-label'), m.id).toBe(m.label);
    }
    expect(MODULES.length).toBe(6);
  }, 20000);
});

describe('reduced motion and animation failure', () => {
  it('reduced motion: onboarding is fully usable and the app opens', async () => {
    media(true);
    await render(<App />);
    expect(stageOf()).toBe('mission');
    await onboard('Reduced Motion');
    expect(host.querySelector('.intro')).toBeNull();
    expect(host.querySelector('.op-btn strong')!.textContent).toBe('Reduced Motion');
  }, 15000);

  it('onboarding does not depend on CSS animation events: it works when no animation ever runs', async () => {
    // jsdom runs no CSS animations at all, and the scenes advance on timers and clicks, never on animationend.
    await render(<App />);
    expect(host.querySelector('.intro')).not.toBeNull();
    await onboard('No Animation');
    expect(host.querySelector('.intro')).toBeNull();
  }, 15000);
});
