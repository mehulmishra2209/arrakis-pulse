import { randomBytes } from 'node:crypto';
import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import type { SimulationState } from '../shared/engine/types';
import type { ServerConfig } from './config';
import { Persistence } from './persistence';
import type { LoadResult } from './persistence';
import { raiseAlert } from '../shared/engine/engines/dashboardEngine';
import { verifiedSnapshotOf } from '../shared/engine/engines/securityEngine';
import { loadCatalog } from './datasets';
import type { Catalog } from './datasets';
import { loadTerrainCatalog } from './terrainDatasets';
import type { TerrainCatalog } from './terrainDatasets';

/**
 * Owns the one authoritative Simulation and its real-time clock. The browser never advances
 * the simulation; it only renders snapshots pushed from here.
 */
export class SimulationRuntime {
  readonly sim: Simulation;
  /** Result of scanning the dataset directories at start-up (rejected files are reported, never loaded). */
  readonly catalog: Catalog;
  readonly terrainCatalog: TerrainCatalog;
  private persistence: Persistence | null;
  /** How the saved state was treated at start-up (signature, rollback). Exposed to operators; never contains secrets. */
  readonly persistenceStatus: { status: LoadResult['status'] | 'disabled'; detail: string; seq: number };
  private timer: NodeJS.Timeout | null = null;
  private scheduledMs = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(json: string) => void>();
  private cached: { tick: number; version: number; json: string } | null = null;
  private version = 0;
  private consecutiveFailures = 0;
  tickErrors = 0;
  private epoch = randomBytes(6).toString('hex');

  constructor(config: ServerConfig) {
    this.persistence = config.persist ? new Persistence(config.dataDir, config.ledgerSecret) : null;
    const loaded = this.persistence?.load();
    const restored = loaded?.state ?? undefined;
    this.persistenceStatus = loaded ? { status: loaded.status, detail: loaded.detail, seq: loaded.seq } : { status: 'disabled', detail: 'persistence is off', seq: 0 };
    this.catalog = loadCatalog([
      { dir: config.datasetDir, fixtures: false },
      ...(config.allowFixtures ? [{ dir: config.fixtureDir, fixtures: true }] : []),
    ]);
    for (const r of this.catalog.rejected) console.warn(`[datasets] rejected ${r.file}: ${r.error}`);
    this.terrainCatalog = loadTerrainCatalog([
      { dir: config.terrainDir, fixtures: false },
      ...(config.allowFixtures ? [{ dir: config.terrainFixtureDir, fixtures: true }] : []),
    ]);
    for (const r of this.terrainCatalog.rejected) console.warn(`[terrain] rejected ${r.file}: ${r.error}`);
    this.sim = new Simulation({
      datasets: this.catalog.datasets,
      terrainDatasets: this.terrainCatalog.datasets,
      signer: createHmacSigner(config.ledgerSecret),
      restore: restored,
      verifiedLedger: loaded?.verifiedLedger ?? null,
      baseTickMs: config.tickMs,
    });
    // A saved state that was refused is never loaded and never silent: it raises a critical alert and is kept (quarantined) for forensics.
    if (loaded && ['unsigned-rejected', 'signature-invalid', 'rollback-detected'].includes(loaded.status)) {
      console.warn(`[persist] saved state REFUSED (${loaded.status}): ${loaded.detail}`);
      raiseAlert(this.sim.ctx, { key: `state-file-${loaded.status}`, severity: 'CRITICAL', module: 'security', title: 'Saved state refused', detail: `${loaded.status}: ${loaded.detail}. The run started from the baseline instead.`, eventSeq: null });
    }
    if (!restored && config.autostart) this.sim.ctx.commit('orchestrator', 'running', true);
    this.sim.onChange = () => this.changed();
    this.changed();
  }

  get restoredFromDisk(): boolean {
    return this.sim.state.clock.tick > 0;
  }

  private changed() {
    this.version++;
    this.reschedule();
    this.schedulePersist();
    if (this.listeners.size > 0) {
      const json = this.snapshotJson();
      for (const l of this.listeners) l(json);
    }
  }

  private reschedule() {
    const s = this.sim.state;
    const want = s.running ? s.clock.tickIntervalMs : 0;
    if (want === this.scheduledMs && (want === 0 || this.timer)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.scheduledMs = want;
    if (want > 0) {
      this.timer = setTimeout(() => this.runTick(), want);
      this.timer.unref?.();
    }
  }

  private runTick() {
    this.timer = null;
    this.scheduledMs = 0;
    try {
      this.sim.tick();
      this.consecutiveFailures = 0;
    } catch (err) {
      this.tickErrors++;
      this.consecutiveFailures++;
      console.error('[runtime] tick failed:', err);
      if (this.consecutiveFailures >= 3) {
        console.error('[runtime] pausing simulation after 3 consecutive tick failures');
        this.sim.ctx.commit('orchestrator', 'running', false);
        this.changed();
        return;
      }
      this.reschedule();
    }
  }

  snapshotJson(): string {
    if (this.cached && this.cached.version === this.version) return this.cached.json;
    const json = JSON.stringify(this.snapshot());
    this.cached = { tick: this.sim.state.clock.tick, version: this.version, json };
    return json;
  }

  snapshot(): SimulationState {
    return { ...this.sim.snapshot(), rev: this.version, epoch: this.epoch };
  }

  subscribe(listener: (json: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount() {
    return this.listeners.size;
  }

  private schedulePersist() {
    if (!this.persistence || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush();
    }, 1500);
    this.persistTimer.unref?.();
  }

  flush() {
    try {
      this.persistence?.save(this.sim.state, this.sim.state.audit.chainIntact ? verifiedSnapshotOf(this.sim.ctx) : null);
    } catch (err) {
      console.error('[persist] save failed:', err);
    }
  }

  /** Reset the simulation and discard the persisted snapshot. */
  reset(role: 'operator' | 'admin') {
    this.persistence?.clear();
    this.sim.reset(role);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.timer = null;
    this.persistTimer = null;
    this.flush();
  }
}
