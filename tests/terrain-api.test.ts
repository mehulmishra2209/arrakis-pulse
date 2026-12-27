import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';
import { buildTerrainFixtureFile } from '../scripts/make-terrain-fixture';
import { realShapedFile } from './terrain-helpers';

const OP = 'operator-token-123456';
const VIEWER = 'viewer-token-123456789';

describe('API: /api/terrain-source (real relief, always labelled)', () => {
  let server: Server; let runtime: SimulationRuntime; let base: string;
  afterEach(async () => { runtime.stop(); await new Promise((r) => server.close(r)); });

  async function boot(opts: { fixtures: boolean; real?: boolean }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-terr-'));
    const dir = path.join(root, 'terrain'); fs.mkdirSync(dir);
    const broken = buildTerrainFixtureFile({ id: 'broken-one' }); // valid, then one elevation altered after hashing
    broken.layers.elevM[3] += 1;
    fs.writeFileSync(path.join(dir, 'broken.json'), JSON.stringify(broken));
    if (opts.real) fs.writeFileSync(path.join(dir, 'shaped.json'), JSON.stringify(realShapedFile('shaped-double')));
    const config = loadConfig({
      ARRAKIS_LEDGER_SECRET: 'api-ledger-secret-0123456789', ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567',
      ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_DATA_DIR: path.join(root, 'data'), ARRAKIS_TERRAIN_DIR: dir,
      ARRAKIS_ALLOW_FIXTURES: opts.fixtures ? 'true' : 'false', ARRAKIS_RATE_LIMIT: '100000',
    });
    runtime = new SimulationRuntime(config);
    const app = createApp(config, runtime);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const call = (method: string, url: string, body?: unknown, token?: string) =>
    fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, json: (await r.json()) as any }));

  it('with no terrain files and fixtures off: SIMULATED, nothing listed, the tampered file is reported rejected', async () => {
    await boot({ fixtures: false });
    const r = await call('GET', '/api/terrain-source');
    expect(r.status).toBe(200);
    expect(r.json.mode).toBe('SIMULATED');
    expect(r.json.current).toBeNull();
    expect(r.json.datasets).toEqual([]);
    expect(r.json.rejected[0]).toMatchObject({ file: 'broken.json' });
    expect(r.json.rejected[0].error).toMatch(/layersSha256 mismatch/);
    const p = await call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge' }, OP);
    expect(p.status).toBe(400);
    expect(p.json.error.code).toBe('BAD_TERRAIN_SOURCE');
    expect(runtime.sim.state.geo).toBeUndefined();
  });

  it('fixtures are listed only when allowed, and carry their fixture label (never claimed to be real)', async () => {
    await boot({ fixtures: true });
    const d = (await call('GET', '/api/terrain-source')).json.datasets;
    expect(d.map((x: { id: string }) => x.id)).toEqual(['synthetic-fixture-ridge']);
    expect(d[0]).toMatchObject({ kind: 'fixture', sourceKind: 'fixture' });
    expect(d[0].title).toMatch(/^SYNTHETIC TEST FIXTURE/);
  });

  it('a real-shaped file is listed as satellite/real and, once selected, its elevation is DERIVED', async () => {
    await boot({ fixtures: false, real: true });
    const d = (await call('GET', '/api/terrain-source')).json.datasets;
    expect(d.map((x: { id: string }) => x.id)).toEqual(['shaped-double']);
    expect(d[0]).toMatchObject({ kind: 'real', sourceKind: 'satellite' });
    const p = await call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'shaped-double', reliefWeight: 1 }, OP);
    expect(p.status).toBe(200);
    const prov = Object.fromEntries(p.json.state.geo.provenance.map((x: any) => [x.path, x.provenance]));
    expect(prov['geo.layers.elevM']).toBe('DERIVED');
  });

  it('selecting, clamping and clearing a source round-trips and is reflected in GET', async () => {
    await boot({ fixtures: true });
    const r = await call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 50 }, OP);
    expect(r.status).toBe(200);
    expect(r.json.state.geo.reliefWeight).toBe(3);
    const g = (await call('GET', '/api/terrain-source')).json;
    expect(g.mode).toBe('REAL_RELIEF');
    expect(g.current.dataset).toMatchObject({ id: 'synthetic-fixture-ridge', kind: 'fixture' });
    const c = await call('POST', '/api/terrain-source', { mode: 'SIMULATED' }, OP);
    expect(c.status).toBe(200);
    expect('geo' in c.json.state).toBe(false);
  });

  it('is independent of the weather source (no 409 coupling)', async () => {
    await boot({ fixtures: true });
    const r = await call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge' }, OP);
    expect(r.status).toBe(200);
    expect(r.json.state.environment).toBeUndefined();
  });

  it('validates strictly: unknown fields, wrong types, a bad mode and an unknown dataset are 400', async () => {
    await boot({ fixtures: true });
    for (const body of [
      { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', extra: 1 },
      { mode: 'REAL' }, { mode: 'REAL_RELIEF', datasetId: 5 }, { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 'x' },
      { mode: 'REAL_RELIEF', datasetId: 'does-not-exist' }, {},
    ]) {
      const r = await call('POST', '/api/terrain-source', body, OP);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(runtime.sim.state.geo).toBeUndefined();
  });

  it('GET needs no token for a viewer (read-only) while POST needs an operator token', async () => {
    await boot({ fixtures: true });
    expect((await call('GET', '/api/terrain-source')).status).toBe(200);
    expect((await call('POST', '/api/terrain-source', { mode: 'SIMULATED' })).status).toBe(401);
    expect((await call('POST', '/api/terrain-source', { mode: 'SIMULATED' }, 'wrong-token-value')).status).toBe(401);
    void VIEWER;
  });
});
