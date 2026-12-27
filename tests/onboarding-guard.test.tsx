// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SimulationState } from '@engine/types';
import { bypassActive, bypassAllowed } from '../src/onboarding';
import { _reloadOperatorForTests, _resetOperatorForTests, getOperator, OPERATOR_KEY } from '../src/operator';
import { _reloadPrefsForTests, _resetPrefsForTests, getPrefs } from '../src/prefs';
import { _resetForTests } from '../src/store';
import { makeSim } from './helpers';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLCanvasElement.prototype.getContext = (() => null) as never;
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const withQuery = (q: string) => window.history.replaceState(null, '', `/${q}`);
const setMeta = (on: boolean) => { document.querySelector('meta[name="arrakis-onboarding-bypass"]')?.remove(); if (on) { const m = document.createElement('meta'); m.name = 'arrakis-onboarding-bypass'; m.content = 'true'; document.head.appendChild(m); } };

beforeEach(() => { vi.unstubAllEnvs(); setMeta(false); withQuery(''); localStorage.clear(); sessionStorage.clear(); _resetOperatorForTests(); _resetPrefsForTests(); });
afterEach(() => { vi.unstubAllEnvs(); setMeta(false); withQuery(''); });

describe('the onboarding bypass is a dev/test facility, never a silent production skip', () => {
  it('in a production build, ?intro=0 does nothing unless the server marked the page', () => {
    vi.stubEnv('DEV', false);
    withQuery('?intro=0');
    expect(bypassAllowed()).toBe(false);
    expect(bypassActive()).toBe(false);
    _reloadPrefsForTests();
    expect(getPrefs().introSeen).toBe(false);
  });
  it('a marked page (server started with ARRAKIS_ONBOARDING_BYPASS=true) honours ?intro=0, and only with the parameter', () => {
    vi.stubEnv('DEV', false);
    setMeta(true);
    expect(bypassAllowed()).toBe(true);
    expect(bypassActive()).toBe(false);          // no parameter: normal onboarding
    withQuery('?intro=0');
    expect(bypassActive()).toBe(true);
    _reloadPrefsForTests();
    expect(getPrefs().introSeen).toBe(true);
  });
  it('a marker with any other value does not enable it', () => {
    vi.stubEnv('DEV', false);
    const m = document.createElement('meta'); m.name = 'arrakis-onboarding-bypass'; m.content = 'yes'; document.head.appendChild(m);
    withQuery('?intro=0');
    expect(bypassAllowed()).toBe(false);
    m.remove();
  });
  it('the development server allows it for troubleshooting', () => {
    vi.stubEnv('DEV', true);
    withQuery('?intro=0');
    expect(bypassActive()).toBe(true);
  });
  it('a tab session flag alone never counts as onboarded; it needs a valid stored name', () => {
    vi.stubEnv('DEV', false);
    sessionStorage.setItem('arrakis.intro', '1');
    _reloadOperatorForTests(); _reloadPrefsForTests();
    expect(getPrefs().introSeen).toBe(false);
    localStorage.setItem(OPERATOR_KEY, 'Stilgar'); _reloadOperatorForTests(); _reloadPrefsForTests();
    expect(getOperator()).toBe('Stilgar');
    expect(getPrefs().introSeen).toBe(true);
  });
});

// ---- the cinematic opening fails: a plain form still onboards ----------------------------------------
vi.mock('../src/Intro', () => ({ Intro: () => { throw new Error('cinematic opening exploded'); } }));

describe('animation / opening failure', () => {
  let root: Root | null = null; let host: HTMLDivElement;
  const snapshot = (): SimulationState => ({ ...makeSim().snapshot(), rev: 1, epoch: 'fb' });
  beforeEach(() => {
    _resetForTests();
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    const st = snapshot();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/stream')) return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(st)}\n\n`)); } }), { status: 200 });
      if (url.startsWith('/api/whoami')) return json({ ok: true, role: 'operator' });
      return json({ ok: true, result: null, state: st });
    }) as never;
  });
  afterEach(async () => { if (root) await act(async () => root!.unmount()); root = null; host?.remove(); vi.restoreAllMocks(); });

  it('shows a plain name form, still validates, and opens the application after a valid name', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { default: App } = await import('../src/App');
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    await act(async () => { root!.render(<App />); }); await act(async () => { await sleep(60); });
    const input = host.querySelector('.plain-onboarding #op-name') as HTMLInputElement;
    expect(input).not.toBeNull();
    const set = (v: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, v); input.dispatchEvent(new Event('input', { bubbles: true })); });
    const submit = () => act(async () => { host.querySelector('.plain-onboarding form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/enter a name/i);
    await set('Agent7'); await submit();
    expect(host.querySelector('#op-err')!.textContent).toMatch(/digits/i);
    expect(host.querySelector('.plain-onboarding')).not.toBeNull();
    await set('Plain Operator'); await submit(); await act(async () => { await sleep(60); });
    expect(host.querySelector('.plain-onboarding')).toBeNull();
    expect(getOperator()).toBe('Plain Operator');
    expect(getPrefs().introSeen).toBe(true);
    expect(host.querySelector('main#main')).not.toBeNull();
    expect(host.querySelector('.op-btn strong')!.textContent).toBe('Plain Operator');
  });
});
