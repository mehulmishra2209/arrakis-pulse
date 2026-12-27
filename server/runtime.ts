import { randomBytes } from 'node:crypto';
import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import type { SimulationState } from '../shared/engine/types';
import type { ServerConfig } from './config';
import { Persistence } from './persistence';

/**
 * Owns the one authoritative Simulation and its real-time clock. The browser never advances
 * the simulation; it only renders snapshots pushed from here.
 */
export class SimulationRuntime {
  readonly sim: Simulation;
  private persistence: Persistence | null;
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
    this.persistence = config.persist ? new Persistence(config.dataDir) : null;
    const restored = this.persistence?.load() ?? undefined;
    this.sim = new Simulation({
      signer: createHmacSigner(config.ledgerSecret),
      restore: restored,
      baseTickMs: config.tickMs,
    });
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
      this.persistence?.save(this.sim.state);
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
