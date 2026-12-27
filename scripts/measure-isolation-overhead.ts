/** Measures real CPU, memory and tick-time overhead of the relief-blind reference world. Fixture terrain. Run: npx tsx scripts/measure-isolation-overhead.ts */
import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import { fixtureDs } from '../tests/terrain-helpers';

const signer = createHmacSigner('overhead-secret-0123456789');
const FX = fixtureDs();
const TICKS = 600, RUNS = 5;
function once(withRelief: boolean) {
  const s = new Simulation({ signer, strict: true, terrainDatasets: [FX] });
  if (withRelief) s.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: FX.manifest.id, reliefWeight: 2 });
  s.setAutopilot(true);
  for (let i = 0; i < 40; i++) s.tick(); // warm-up
  global.gc?.();
  const m0 = process.memoryUsage(), c0 = process.cpuUsage(), t0 = process.hrtime.bigint();
  const per: number[] = [];
  for (let i = 0; i < TICKS; i++) { const a = process.hrtime.bigint(); s.tick(); per.push(Number(process.hrtime.bigint() - a) / 1e6); }
  const wall = Number(process.hrtime.bigint() - t0) / 1e6, c1 = process.cpuUsage(c0);
  global.gc?.();
  const m1 = process.memoryUsage();
  per.sort((x, y) => x - y);
  return { wall, cpu: (c1.user + c1.system) / 1000, p50: per[Math.floor(per.length / 2)], p99: per[Math.floor(per.length * 0.99)], heap: (m1.heapUsed - m0.heapUsed) / 1048576, heapAbs: m1.heapUsed / 1048576 };
}
const med = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const res: Record<string, ReturnType<typeof once>[]> = { SIMULATED: [], RELIEF: [] };
once(false); once(true);
for (let r = 0; r < RUNS; r++) { res.SIMULATED.push(once(false)); res.RELIEF.push(once(true)); }
const row = (k: string) => { const v = res[k]; return { mode: k, ticks: TICKS, wallMs: +med(v.map((x) => x.wall)).toFixed(1), cpuMs: +med(v.map((x) => x.cpu)).toFixed(1), p50TickMs: +med(v.map((x) => x.p50)).toFixed(3), p99TickMs: +med(v.map((x) => x.p99)).toFixed(3), heapUsedMB: +med(v.map((x) => x.heapAbs)).toFixed(1) }; };
const a = row('SIMULATED'), b = row('RELIEF');
console.table([a, b]);
console.log(JSON.stringify({ wallOverheadPct: +(((b.wallMs / a.wallMs) - 1) * 100).toFixed(1), cpuOverheadPct: +(((b.cpuMs / a.cpuMs) - 1) * 100).toFixed(1), heapDeltaMB: +(b.heapUsedMB - a.heapUsedMB).toFixed(1) }));
