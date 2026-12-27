import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';
import { LiveFeed, decide, parseOpenMeteo } from '../server/liveData';
import type { FetchLike, LiveReading } from '../server/liveData';
import { Simulation } from '../shared/engine/simulation';
import { createHmacSigner } from '../shared/engine/crypto';

const OP = 'operator-token-123456';
const wx = (o: Partial<Record<string, number | string>> = {}) => ({ current: { time: '2026-12-17T09:00', temperature_2m: 30, relative_humidity_2m: 40, wind_speed_10m: 12, wind_gusts_10m: 20, ...o } });
const okFetch = (body: unknown): FetchLike => async () => ({ ok: true, status: 200, json: async () => body });
const mkSim = () => new Simulation({ signer: createHmacSigner('live-test-secret-0123456789'), baseTickMs: 500 });
const reading = (o: Partial<LiveReading> = {}): LiveReading => ({ windKph: 10, gustKph: 20, tempC: 30, humidityPct: 40, observedAt: 'x', ...o });

describe('parseOpenMeteo', () => {
  it('accepts a well-formed response', () => {
    expect(parseOpenMeteo(wx())).toMatchObject({ windKph: 12, gustKph: 20, tempC: 30, humidityPct: 40 });
  });
  it.each([
    ['null body', null],
    ['no current block', {}],
    ['missing field', { current: { temperature_2m: 30 } }],
    ['string number', wx({ wind_gusts_10m: '99' as unknown as number })],
    ['NaN', wx({ temperature_2m: NaN })],
    ['absurd temperature', wx({ temperature_2m: 900 })],
    ['humidity over 100', wx({ relative_humidity_2m: 140 })],
  ])('rejects %s', (_n, body) => { expect(() => parseOpenMeteo(body)).toThrow(); });
});

describe('decide (real reading -> scenario)', () => {
  it('calm conditions stay nominal', () => expect(decide(reading()).scenario).toBe('nominal'));
  it('strong gusts trigger a storm, intensity scales and is clamped to the engine range', () => {
    const a = decide(reading({ gustKph: 50 })), b = decide(reading({ gustKph: 300 }));
    expect(a.scenario).toBe('coriolis_storm');
    expect(b.stormIntensity).toBe(0.6);
    expect(b.stormIntensity!).toBeGreaterThan(a.stormIntensity!);
    expect(a.stormIntensity!).toBeGreaterThanOrEqual(0.05);
  });
  it('extreme dry heat triggers drought; heat alone or dryness alone does not', () => {
    const d = decide(reading({ tempC: 48, humidityPct: 8 }));
    expect(d.scenario).toBe('drought');
    expect(d.vaporatorEfficiency).toBeGreaterThanOrEqual(0.1);
    expect(decide(reading({ tempC: 48, humidityPct: 60 })).scenario).toBe('nominal');
    expect(decide(reading({ tempC: 20, humidityPct: 5 })).scenario).toBe('nominal');
  });
  it('storm wins over drought', () => expect(decide(reading({ gustKph: 70, tempC: 48, humidityPct: 8 })).scenario).toBe('coriolis_storm'));
});

describe('LiveFeed', () => {
  it('is off by default and does not touch the simulation or call the network', async () => {
    const sim = mkSim(); let calls = 0;
    const feed = new LiveFeed(sim, async () => { calls++; throw new Error('should not be called'); });
    expect(feed.status().state).toBe('OFF');
    await feed.poll();
    expect(calls).toBe(0);
    expect(sim.state.scenario).toBe('nominal');
  });

  it('real storm-force gusts switch the simulation to a Coriolis storm and report LIVE', async () => {
    const sim = mkSim();
    const feed = new LiveFeed(sim, okFetch(wx({ wind_gusts_10m: 62 })), 3_600_000);
    const st = await feed.setEnabled(true);
    feed.stop();
    expect(st.state).toBe('LIVE');
    expect(st.reading?.gustKph).toBe(62);
    expect(sim.state.scenario).toBe('coriolis_storm');
    expect(sim.state.scenarioConfig.stormIntensity).toBeGreaterThan(0.15);
  });

  it('calm weather leaves the simulation nominal but still reports the live readings', async () => {
    const sim = mkSim(); const feed = new LiveFeed(sim, okFetch(wx()), 3_600_000);
    const st = await feed.setEnabled(true); feed.stop();
    expect(st.state).toBe('LIVE'); expect(st.reading?.tempC).toBe(30);
    expect(sim.state.scenario).toBe('nominal');
  });

  it('falls back to the simulator on network errors, bad HTTP status and malformed data, and never throws', async () => {
    for (const f of [
      (async () => { throw new Error('ENOTFOUND'); }) as FetchLike,
      (async () => ({ ok: false, status: 503, json: async () => ({}) })) as FetchLike,
      okFetch({ nonsense: true }),
    ]) {
      const sim = mkSim(); const feed = new LiveFeed(sim, f, 3_600_000);
      const st = await feed.setEnabled(true); feed.stop();
      expect(st.state).toBe('FALLBACK');
      expect(st.lastError).toBeTruthy();
      expect(sim.state.scenario).toBe('nominal');
    }
  });

  it('an outage hands control back: a storm the feed started ends when data is lost', async () => {
    const sim = mkSim(); let fail = false;
    const feed = new LiveFeed(sim, async () => { if (fail) throw new Error('offline'); return { ok: true, status: 200, json: async () => wx({ wind_gusts_10m: 80 }) }; }, 3_600_000);
    await feed.setEnabled(true); feed.stop();
    expect(sim.state.scenario).toBe('coriolis_storm');
    fail = true; await feed.poll();
    expect(feed.status().state).toBe('FALLBACK');
    expect(sim.state.scenario).toBe('nominal');
  });

  it('never overrides a scenario an operator chose', async () => {
    const sim = mkSim(); sim.setScenario('worm_incursion', undefined, 'operator');
    const feed = new LiveFeed(sim, okFetch(wx({ wind_gusts_10m: 90 })), 3_600_000);
    const st = await feed.setEnabled(true); feed.stop();
    expect(sim.state.scenario).toBe('worm_incursion');
    expect(st.note).toMatch(/operator/);
  });

  it('an operator override after the feed took control is respected on the next poll, and switching off leaves it alone', async () => {
    const sim = mkSim();
    const feed = new LiveFeed(sim, okFetch(wx({ wind_gusts_10m: 90 })), 3_600_000);
    await feed.setEnabled(true); feed.stop();
    expect(sim.state.scenario).toBe('coriolis_storm');
    sim.setScenario('siphon_attack', undefined, 'operator');
    await feed.poll();
    expect(sim.state.scenario).toBe('siphon_attack');
    await feed.setEnabled(false);
    expect(sim.state.scenario).toBe('siphon_attack');
  });

  it('switching off releases a scenario the feed itself started', async () => {
    const sim = mkSim(); const feed = new LiveFeed(sim, okFetch(wx({ wind_gusts_10m: 90 })), 3_600_000);
    await feed.setEnabled(true); feed.stop();
    await feed.setEnabled(false);
    expect(feed.status().state).toBe('OFF');
    expect(sim.state.scenario).toBe('nominal');
  });

  it('only the built-in site list is accepted', async () => {
    const feed = new LiveFeed(mkSim(), okFetch(wx()), 3_600_000);
    await expect(feed.setEnabled(true, 'http://evil.example')).rejects.toThrow('Unknown site');
    const st = await feed.setEnabled(true, 'sahara'); feed.stop();
    expect(st.site.id).toBe('sahara');
  });

  it('requests only the fixed weather host, with coordinates from the site list', async () => {
    let seen = '';
    const feed = new LiveFeed(mkSim(), async (url) => { seen = url; return { ok: true, status: 200, json: async () => wx() }; }, 3_600_000);
    await feed.setEnabled(true, 'gobi'); feed.stop();
    const u = new URL(seen);
    expect(u.host).toBe('api.open-meteo.com');
    expect(u.searchParams.get('latitude')).toBe('43.5');
    expect(u.searchParams.get('longitude')).toBe('104');
  });
});

describe('API: /api/live', () => {
  let server: Server; let runtime: SimulationRuntime; let base: string;
  afterEach(async () => { runtime.stop(); await new Promise((r) => server.close(r)); });
  async function boot(fetchImpl: FetchLike) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-live-'));
    const config = loadConfig({ ARRAKIS_LEDGER_SECRET: 'api-ledger-secret-0123456789', ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_DATA_DIR: path.join(root, 'data') } as NodeJS.ProcessEnv, root);
    runtime = new SimulationRuntime(config);
    const feed = new LiveFeed(runtime.sim, fetchImpl, 3_600_000);
    const app = createApp(config, runtime, feed);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return feed;
  }
  const call = (method: string, url: string, body?: unknown, token?: string) =>
    fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));

  it('status is readable by viewers; switching needs an operator key', async () => {
    const feed = await boot(okFetch(wx({ wind_gusts_10m: 70 })));
    expect((await call('GET', '/api/live')).json.live.state).toBe('OFF');
    expect((await call('POST', '/api/live', { enabled: true })).status).toBe(401);
    expect(runtime.sim.state.scenario).toBe('nominal');
    const r = await call('POST', '/api/live', { enabled: true }, OP);
    expect(r.status).toBe(200);
    expect(r.json.live.state).toBe('LIVE');
    expect(r.json.state.scenario).toBe('coriolis_storm');
    feed.stop();
    expect((await call('POST', '/api/live', { enabled: false }, OP)).json.state.scenario).toBe('nominal');
  });

  it('validates input: unknown site and extra fields are 400, and the server keeps running', async () => {
    const feed = await boot(okFetch(wx()));
    const bad = await call('POST', '/api/live', { enabled: true, site: 'http://evil.example' }, OP);
    expect(bad.status).toBe(400); expect(bad.json.error.code).toBe('UNKNOWN_SITE');
    expect((await call('POST', '/api/live', { enabled: true, url: 'x' }, OP)).status).toBe(400);
    expect((await call('POST', '/api/live', {}, OP)).status).toBe(400);
    expect((await call('GET', '/api/health')).status).toBe(200);
    feed.stop();
  });

  it('a weather outage is a normal 200 with state FALLBACK, not an error', async () => {
    const feed = await boot(async () => { throw new Error('offline'); });
    const r = await call('POST', '/api/live', { enabled: true }, OP);
    expect(r.status).toBe(200); expect(r.json.live.state).toBe('FALLBACK');
    feed.stop();
  });
});
