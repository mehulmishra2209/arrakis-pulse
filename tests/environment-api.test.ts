import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';
import { LiveFeed } from '../server/liveData';
import { buildFixtureFile } from '../scripts/make-fixture';

const OP = 'operator-token-123456';
const wx = { current: { time: '2026-12-17T09:00', temperature_2m: 30, relative_humidity_2m: 40, wind_speed_10m: 12, wind_gusts_10m: 20 } };

describe('API: /api/environment (hybrid real + simulated data)', () => {
  let server: Server; let runtime: SimulationRuntime; let base: string; let feed: LiveFeed;
  afterEach(async () => { feed?.stop(); runtime.stop(); await new Promise((r) => server.close(r)); });

  async function boot(opts: { fixtures: boolean }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-env-'));
    const dsDir = path.join(root, 'datasets'); fs.mkdirSync(dsDir);
    fs.writeFileSync(path.join(dsDir, 'broken.json'), JSON.stringify(buildFixtureFile({ badHash: true, id: 'broken-one' })));
    const config = loadConfig({
      ARRAKIS_LEDGER_SECRET: 'api-ledger-secret-0123456789', ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567',
      ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_DATA_DIR: path.join(root, 'data'), ARRAKIS_DATASET_DIR: dsDir,
      ARRAKIS_ALLOW_FIXTURES: opts.fixtures ? 'true' : 'false', ARRAKIS_RATE_LIMIT: '100000',
    });
    runtime = new SimulationRuntime(config);
    feed = new LiveFeed(runtime.sim, async () => ({ ok: true, status: 200, json: async () => wx }), 3_600_000);
    const app = createApp(config, runtime, feed);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const call = (method: string, url: string, body?: unknown, token?: string) =>
    fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, json: (await r.json()) as any }));

  it('lists datasets and reports rejected files; fixtures stay hidden unless explicitly allowed', async () => {
    await boot({ fixtures: false });
    const r = await call('GET', '/api/environment');
    expect(r.status).toBe(200);
    expect(r.json.mode).toBe('SIMULATED');
    expect(r.json.current).toBeNull();
    expect(r.json.datasets).toEqual([]);
    expect(r.json.rejected[0]).toMatchObject({ file: 'broken.json' });
    expect(r.json.rejected[0].error).toMatch(/sha256 mismatch/);
    expect((await call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' }, OP)).status).toBe(400);
  });

  it('with fixtures allowed the fixture is listed and labelled as one', async () => {
    await boot({ fixtures: true });
    const d = (await call('GET', '/api/environment')).json.datasets;
    expect(d.map((x: { id: string }) => x.id).sort()).toEqual(['synthetic-fixture-7d', 'synthetic-fixture-gale-3d']);
    for (const x of d) {
      expect(x).toMatchObject({ kind: 'fixture', sourceKind: 'fixture' });
      expect(x.title).toMatch(/^SYNTHETIC TEST FIXTURE/);
    }
  });

  it('a wind what-if round-trips through the API, is clamped, and shows up in the hazard state', async () => {
    await boot({ fixtures: true });
    const r = await call('POST', '/api/environment', { mode: 'HYBRID', datasetId: 'synthetic-fixture-gale-3d', startTime: '2000-06-02T08:00:00Z', perturbation: { windScale: 50 } }, OP);
    expect(r.status).toBe(200);
    expect(r.json.state.environment.perturbation.windScale).toBe(3);
    expect(r.json.state.hazard.atmosphere).toBeDefined();
    const g = (await call('GET', '/api/environment')).json;
    expect(g.mode).toBe('HYBRID');
  });

  it('switching needs an operator key and validates input strictly', async () => {
    await boot({ fixtures: true });
    expect((await call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' })).status).toBe(401);
    for (const bad of [{}, { mode: 'LIVE' }, { mode: 'REPLAY', datasetId: 5 }, { mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', perturbation: { tempOffsetC: 'hot' } }, { mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', perturbation: { windScale: 'gale' } }, { mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', perturbation: { windSpeed: 5 } }, { mode: 'REPLAY', extra: 1 }, { mode: 'REPLAY', datasetId: 'x'.repeat(200) }]) {
      expect((await call('POST', '/api/environment', bad, OP)).status).toBe(400);
    }
    expect((await call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'unknown-set' }, OP)).json.error?.code ?? 'BAD_ENVIRONMENT').toBe('BAD_ENVIRONMENT');
    expect(runtime.sim.state.environment).toBeUndefined();
  });

  it('REPLAY then HYBRID then SIMULATED round-trip through the API and show up in the public snapshot', async () => {
    await boot({ fixtures: true });
    const a = await call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T15:00:00Z' }, OP);
    expect(a.status).toBe(200);
    expect(a.json.state.environment).toMatchObject({ mode: 'REPLAY', dataset: { kind: 'fixture' } });
    expect((await call('GET', '/api/state')).json.environment.mode).toBe('REPLAY');
    const b = await call('POST', '/api/environment', { mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', perturbation: { tempOffsetC: 5 } }, OP);
    expect(b.json.state.environment.perturbation.tempOffsetC).toBe(5);
    const c = await call('POST', '/api/environment', { mode: 'SIMULATED' }, OP);
    expect(c.json.state.environment).toBeUndefined();
    expect((await call('GET', '/api/environment')).json.mode).toBe('SIMULATED');
  });

  it('live weather and a stored dataset are mutually exclusive, in both directions', async () => {
    await boot({ fixtures: true });
    await call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' }, OP);
    const live = await call('POST', '/api/live', { enabled: true }, OP);
    expect(live.status).toBe(409);
    expect(live.json.error.code).toBe('ENVIRONMENT_CONFLICT');
    await call('POST', '/api/environment', { mode: 'SIMULATED' }, OP);
    expect((await call('POST', '/api/live', { enabled: true }, OP)).status).toBe(200);
    const back = await call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' }, OP);
    expect(back.status).toBe(409);
    expect(runtime.sim.state.environment).toBeUndefined();
  });
});
